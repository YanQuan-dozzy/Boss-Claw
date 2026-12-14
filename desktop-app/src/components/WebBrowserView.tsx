// WebBrowserView.tsx —— Web 模式（无 Electron）下的工作台右侧招聘浏览器
// ---------------------------------------------------------------------------
// 本组件只做「受约束的手动浏览」：
//   · 服务端会话由 desktop-app/web/browser.mjs 驱动，前端通过 POST /api/browser 调用；
//   · HTTP 服务负责该路由的鉴权（必须校验头 X-BossClaw: 1 与登录态）；
//   · 页面以服务端截图呈现，点击/输入/按键/滚动都转成真实鼠标键盘事件；
//   · 「读取岗位」只读抽取当前页正文，可预览后调用原 onJoinTask / onJobExtracted 工作流。
//
// 明确不做：自动登录、自动投递、自动发送消息、验证码绕过、文件上传/下载、多标签、
// 平台内部接口、任意脚本/选择器。按钮与文案直接展示这些限制，避免「没做」被误认为「坏了」。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Modal, Select, Spin, Tag, Tooltip, Typography } from 'antd';
import {
  ArrowLeftOutlined, ArrowRightOutlined, CameraOutlined,
  DesktopOutlined, EnterOutlined, FormOutlined, PlusCircleOutlined, PoweroffOutlined,
  ReadOutlined, ReloadOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { PLATFORM_META, resolvePlatform, type JobPlatform } from '@/lib/bossclaw/platforms';
import type { Props as BrowserViewProps, WebviewApi } from '@/components/BrowserView';

/** 单页会话固定 tab id：让原 Workbench 的 apiRef 契约保持可用。 */
const TAB_ID = 'web-main';
const API_ENDPOINT = '/api/browser';

const STATIC_LIMITS = [
  '仅允许 BOSS直聘 / 猎聘 / 智联招聘 / 前程无忧 官方域名的 HTTPS 页面。',
  '单页面会话：不提供多标签、文件上传/下载、Cookie 导入导出与平台内部接口。',
  '不自动登录、不自动投递、不自动发送消息；扫码/账号登录与发送动作必须由你手动完成。',
  '不绕过验证码、不注入反检测补丁；页面要求验证时请在画面中手动处理。',
  '暂不提供拖拽动作（如滑块验证码）；需要拖动的验证请在桌面版或官方 App 中完成。',
  '不读取/写入剪贴板；输入内容通过浏览器键盘/文本输入事件发送。',
  '点击/输入/滚动都通过浏览器原生鼠标/键盘/输入事件完成；不会执行用户提供的脚本或选择器。',
  '浏览器只在点击「启动浏览器」后启动；登录态保存在服务端私有 dataDir 的持久 profile 中。',
];

const KEY_OPTIONS = [
  { value: 'Enter', label: 'Enter 回车（可能提交表单/发送消息）' },
  { value: 'Tab', label: 'Tab 切换焦点' },
  { value: 'Escape', label: 'Escape 关闭弹层' },
  { value: 'Backspace', label: 'Backspace 退格' },
  { value: 'Delete', label: 'Delete 删除' },
  { value: 'ArrowUp', label: '↑ 上' },
  { value: 'ArrowDown', label: '↓ 下' },
  { value: 'ArrowLeft', label: '← 左' },
  { value: 'ArrowRight', label: '→ 右' },
  { value: 'PageUp', label: 'PageUp 上翻页' },
  { value: 'PageDown', label: 'PageDown 下翻页' },
  { value: 'Home', label: 'Home 回到顶部' },
  { value: 'End', label: 'End 回到底部' },
];

interface WebJob {
  platform?: string;
  url?: string;
  title?: string;
  company?: string;
  salary?: string;
  location?: string;
  description?: string;
  jobId?: string;
  hrActive?: string;
  welfare?: string[];
  isListPage?: boolean;
  listCardCount?: number;
}

interface BrowserResult {
  ok?: boolean;
  code?: string;
  error?: string;
  warning?: string;
  notice?: string;
  action?: string;
  running?: boolean;
  launched?: boolean;
  url?: string;
  title?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  screenshot?: string;
  viewport?: { width: number; height: number };
  blockedRequests?: number;
  lastBlocked?: { url?: string; reason?: string; at?: number };
  limits?: string[];
  capabilities?: Record<string, boolean>;
  bodyText?: string;
  job?: WebJob;
  listCards?: Array<{ title?: string; company?: string; salary?: string; url?: string; location?: string }>;
  links?: Array<{ text?: string; href?: string }>;
  listCount?: number;
  loginWall?: boolean;
}

async function requestBrowser(body: Record<string, unknown>): Promise<BrowserResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const response = await fetch(API_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        // HTTP 服务必须校验该头；它不是访问令牌，真正的会话鉴权仍由HTTP 服务负责。
        'X-BossClaw': '1',
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, error: `服务端返回的不是 JSON（HTTP ${response.status}）。` };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `服务端返回格式不正确（HTTP ${response.status}）。` };
    }
    const result = parsed as BrowserResult;
    if (!response.ok) {
      return { ...result, ok: false, error: result.error || `服务端请求失败（HTTP ${response.status}）。` };
    }
    return result;
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    return {
      ok: false,
      error: aborted
        ? '浏览器操作超过 90 秒未返回；可能是页面加载卡住，请刷新画面或重新打开页面。'
        : `无法连接浏览器服务：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function platformLabel(id?: string): string {
  if (!id) return '未识别平台';
  return PLATFORM_META[id as JobPlatform]?.label || id;
}

export default function WebBrowserView({
  defaultPlatform = 'boss',
  onNavigate,
  onJoinTask,
  onJobExtracted,
  onCollectProgress,
  onCollectDone,
  apiRef,
}: BrowserViewProps) {
  const [snapshot, setSnapshot] = useState<BrowserResult>({ ok: true, running: false, launched: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewJob, setPreviewJob] = useState<WebJob | null>(null);
  const [previewBody, setPreviewBody] = useState('');
  const [typeOpen, setTypeOpen] = useState(false);
  const [typeText, setTypeText] = useState('');
  const [keyValue, setKeyValue] = useState('Enter');
  const [limitsOpen, setLimitsOpen] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const snapshotRef = useRef<BrowserResult>(snapshot);
  const busyRef = useRef(false);
  const readCacheRef = useRef<{ at: number; url: string; data: BrowserResult } | null>(null);
  const extractingRef = useRef(false);
  const lastNavRef = useRef<{ url: string; title: string } | null>(null);
  const propsRef = useRef({ onNavigate, onJoinTask, onJobExtracted, onCollectProgress, onCollectDone });

  snapshotRef.current = snapshot;
  propsRef.current = { onNavigate, onJoinTask, onJobExtracted, onCollectProgress, onCollectDone };

  const run = useCallback(async (body: Record<string, unknown>): Promise<BrowserResult | null> => {
    if (busyRef.current && body.action !== 'status') return null;
    busyRef.current = true;
    setBusy(true);
    if (body.action !== 'status') setError('');
    try {
      const data = await requestBrowser(body);
      if (data.error) setError(data.error);
      if (data.warning) setNotice(data.warning);
      else if (data.notice) setNotice(data.notice);
      else if (body.action !== 'status') setNotice('');
      if (data.ok !== false || data.screenshot || data.running === false) {
        setSnapshot((prev) => {
          const next = { ...prev, ...data };
          // 页面动作之后，上一次 read 的正文/登录墙/列表计数已经失效；不要拿旧数据误导预览。
          if (data.action && data.action !== 'read') {
            delete next.bodyText;
            delete next.job;
            delete next.listCount;
            delete next.loginWall;
          }
          return next;
        });
      }
      if (typeof data.url === 'string' && data.url) setUrlInput(data.url);
      return data;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const closeBrowserSession = useCallback(async () => {
    const data = await run({ action: 'close' });
    if (data?.ok !== false) {
      setSnapshot({ ok: true, running: false, launched: false, url: '', title: '', screenshot: '' });
      setUrlInput('');
      setNotice('');
      setError('');
      readCacheRef.current = null;
    }
  }, [run]);

  const readCurrent = useCallback(async (force = false): Promise<BrowserResult> => {
    const cached = readCacheRef.current;
    if (!force && cached && Date.now() - cached.at < 2000 && cached.url === (snapshotRef.current.url || '')) {
      return cached.data;
    }
    const data = await requestBrowser({ action: 'read' });
    if (data.ok) {
      readCacheRef.current = { at: Date.now(), url: data.url || '', data };
    }
    return data;
  }, []);

  const extractForWorkflow = useCallback(async () => {
    if (extractingRef.current) return;
    extractingRef.current = true;
    try {
      const data = await readCurrent(true);
      if (data.ok && data.loginWall) {
        setError('当前页面命中登录墙，未加入任务；请先在画面中手动登录，再重新读取岗位。');
      } else if (data.ok && data.job) {
        setError('');
        propsRef.current.onJobExtracted?.(data.job);
      } else if (data.error) {
        setError(data.error);
      }
    } finally {
      extractingRef.current = false;
    }
  }, [readCurrent]);

  const readPageForApi = useCallback(async () => {
    const data = await readCurrent();
    if (!data.ok) return { error: data.error || '读取页面失败', url: data.url || '' };
    return {
      url: data.url || '',
      title: data.title || '',
      bodyText: data.bodyText || '',
      listCards: Array.isArray(data.listCards) ? data.listCards : [],
      links: Array.isArray(data.links) ? data.links : [],
      listCount: Number(data.listCount) || 0,
    };
  }, [readCurrent]);

  const pageStatusForApi = useCallback(async () => {
    const data = await readCurrent();
    if (!data.ok) return { error: data.error || '页面状态读取失败', url: data.url || '' };
    return {
      url: data.url || '',
      title: data.title || '',
      // 页面已经完成一次 DOM 抽取；这里只报告可验证的只读事实，不假装有 preload。
      readyState: 'complete',
      bodyLen: String(data.bodyText || '').length,
      cards: Number(data.listCount) || 0,
      counts: {},
      listRootCls: '',
      skeleton: 0,
      loginWall: Boolean(data.loginWall),
    };
  }, [readCurrent]);

  const navigateRef = useRef<(url: string) => void>(() => {});
  const extractRef = useRef<() => void>(() => {});
  const readPageRef = useRef<() => Promise<unknown>>(async () => ({}));
  const pageStatusRef = useRef<() => Promise<unknown>>(async () => ({}));

  navigateRef.current = (url: string) => {
    if (!url) return;
    void run({ action: 'navigate', url });
  };
  extractRef.current = () => { void extractForWorkflow(); };
  readPageRef.current = readPageForApi;
  pageStatusRef.current = pageStatusForApi;

  // 把 Web 单页会话适配成原 Workbench 使用的 WebviewApi 子集。
  // 不支持的指令会留下可见提示；绝不伪装成已执行（尤其 start-apply / platform-apply）。
  const api = useMemo<WebviewApi>(() => ({
    send: (channel: string) => {
      if (channel === 'extract-job') {
        extractRef.current();
        return;
      }
      setNotice(`Web 模式不支持页面指令「${channel}」；仅支持手动浏览与只读正文读取。`);
    },
    loadURL: (url: string) => navigateRef.current(url),
    closeTab: () => undefined,
    openInNewTab: (url?: string) => {
      if (url) navigateRef.current(url);
      return TAB_ID;
    },
    openEngineTab: () => '',
    loadURLInTab: (_id: string, url: string) => navigateRef.current(url),
    sendInTab: (_id: string, channel: string) => {
      if (channel === 'extract-job') {
        extractRef.current();
        return;
      }
      if (channel === 'visual-collect') {
        setNotice('Web 模式不支持自动采集：请手动浏览岗位，并用「读取岗位」加入任务。');
        // 明确结束 Workbench 的采集等待，避免它在不支持的模式下空等 15 分钟。
        propsRef.current.onCollectProgress?.({
          phase: 'login-required',
          status: 'Web 模式不支持自动采集：请手动浏览岗位并使用「读取岗位」。',
        });
        propsRef.current.onCollectDone?.({ error: 'Web 模式不支持自动采集' });
        return;
      }
      setNotice(`Web 模式不支持页面指令「${channel}」；自动采集/自动投递请改用桌面版。`);
    },
    hasTab: (id: string) => id === TAB_ID,
    isPreloadReady: () => Boolean(snapshotRef.current.running),
    isLoading: () => busyRef.current,
    getMainTabId: () => TAB_ID,
    getDetailTabIds: () => [],
    getActiveTabId: () => TAB_ID,
    getFirstTabId: () => TAB_ID,
    findTabByPlatform: (platform: JobPlatform) => {
      const url = snapshotRef.current.url || '';
      return url && resolvePlatform(url) === platform ? TAB_ID : '';
    },
    bossApi: async () => ({
      error: 'Web 模式不提供平台内部接口：只能读取当前官方页面的可见正文，不会代发 BOSS/猎聘等内部请求。',
    }),
    platformApply: async () => ({
      ok: false,
      stage: 'failed',
      needsReview: true,
      error: 'Web 模式不支持自动投递：请在官方页面人工核对并投递；本服务不会代点投递按钮或发送消息。',
    }),
    readPage: async () => readPageRef.current(),
    pageStatus: async () => pageStatusRef.current(),
  }), []);

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = api;
    return () => {
      if (apiRef.current === api) apiRef.current = null;
    };
  }, [api, apiRef]);

  // 首次只查状态，不启动浏览器（不自动启动是硬约束）。
  useEffect(() => {
    void run({ action: 'status' });
  }, [run]);

  // 把 URL/标题变化同步给 Workbench（与原 BrowserView 的 onNavigate 同口径）。
  useEffect(() => {
    const url = snapshot.url || '';
    const title = snapshot.title || '';
    if (!url) return;
    const previous = lastNavRef.current;
    if (previous && previous.url === url && previous.title === title) return;
    lastNavRef.current = { url, title };
    propsRef.current.onNavigate?.({ url, title });
  }, [snapshot.url, snapshot.title]);

  // 滚轮转成服务端真实鼠标滚轮；节流合并，避免一次手势打出几十个请求。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let delta = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (event: WheelEvent) => {
      if (!snapshotRef.current.running || busyRef.current) return;
      event.preventDefault();
      delta += event.deltaY;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { delta = 0; }, 200);
      if (Math.abs(delta) < 120) return;
      const dy = Math.trunc(Math.max(-2000, Math.min(2000, delta)));
      delta = 0;
      if (dy !== 0) void run({ action: 'scroll', dy });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (timer) clearTimeout(timer);
    };
  }, [run]);

  const startBrowser = useCallback(() => {
    const home = PLATFORM_META[defaultPlatform]?.homeUrl || 'https://www.zhipin.com';
    void run({ action: 'open', url: home });
  }, [defaultPlatform, run]);

  const goToUrl = useCallback(() => {
    const target = urlInput.trim();
    if (!target) {
      setError('请输入要打开的平台网址。');
      return;
    }
    void run({ action: 'navigate', url: target });
  }, [run, urlInput]);

  const readJob = useCallback(async () => {
    const data = await run({ action: 'read' });
    if (!data?.ok || !data.job) return;
    setPreviewJob(data.job);
    setPreviewBody(String(data.bodyText || data.job.description || ''));
    setPreviewOpen(true);
  }, [run]);

  const joinFromPreview = useCallback(() => {
    if (snapshotRef.current.loginWall) {
      setError('当前页面命中登录墙，未加入任务；请先手动登录后重新读取。');
      return;
    }
    if (!previewJob?.url) {
      setError('当前没有识别到岗位详情地址；请先打开具体岗位页。');
      return;
    }
    if (previewJob.isListPage) {
      setError('当前读取到的是岗位列表页，请先打开具体岗位详情后再加入任务。');
      return;
    }
    if (snapshotRef.current.url && previewJob.url !== snapshotRef.current.url) {
      setError('页面已经变化，请重新点击「读取岗位」后再加入任务。');
      return;
    }
    propsRef.current.onJoinTask?.({ url: previewJob.url, title: previewJob.title || '手动添加岗位' });
    setPreviewOpen(false);
  }, [previewJob]);

  const joinCurrent = useCallback(async () => {
    // 先做一次只读抽取再入队：登录墙/列表页不应被原工作流当成单个岗位。
    const data = await run({ action: 'read' });
    if (!data?.ok) return;
    if (data.loginWall) {
      setError('当前页面命中登录墙，未加入任务；请先手动登录后重新读取岗位。');
      return;
    }
    if (data.job?.isListPage) {
      setError('当前是岗位列表页，未加入任务；请先打开具体岗位详情。');
      return;
    }
    const url = data.job?.url || data.url || snapshotRef.current.url || '';
    if (!url) {
      setError('当前没有可加入任务的页面，请先启动浏览器并打开岗位详情。');
      return;
    }
    propsRef.current.onJoinTask?.({ url, title: data.job?.title || data.title || '手动添加岗位' });
  }, [run]);

  const submitType = useCallback(async () => {
    if (busyRef.current) return;
    if (!typeText) {
      setError('请输入要输入到页面的文字。');
      return;
    }
    const text = typeText;
    setTypeText('');
    setTypeOpen(false);
    await run({ action: 'type', text });
  }, [run, typeText]);

  const submitKey = useCallback(async () => {
    if (busyRef.current) return;
    setTypeOpen(false);
    setTypeText('');
    await run({ action: 'key', key: keyValue });
  }, [keyValue, run]);

  const handleImageClick = useCallback((event: React.MouseEvent<HTMLImageElement>) => {
    if (!snapshotRef.current.running || busyRef.current) return;
    const image = event.currentTarget;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const naturalWidth = image.naturalWidth || rect.width;
    const naturalHeight = image.naturalHeight || rect.height;
    const x = Math.round((event.clientX - rect.left) * (naturalWidth / rect.width));
    const y = Math.round((event.clientY - rect.top) * (naturalHeight / rect.height));
    void run({ action: 'click', x, y });
  }, [run]);

  const running = Boolean(snapshot.running);
  const limits = snapshot.limits && snapshot.limits.length ? snapshot.limits : STATIC_LIMITS;
  const platformText = platformLabel(snapshot.url ? resolvePlatform(snapshot.url) : previewJob?.platform);
  const previewStale = Boolean(previewJob?.url && snapshot.url && previewJob.url !== snapshot.url);

  return (
    <div className="workbench-browser">
      <div className="browser-tabs-strip">
        <div className="browser-tabs-list" role="tablist" aria-label="Web 模式招聘浏览器">
          <div
            className="browser-tab is-active"
            role="tab"
            aria-selected
            title="服务端单页会话（无 Electron）"
          >
            <span className="browser-tab-title">招聘浏览器 · Web</span>
          </div>
        </div>
        <Tag color={running ? 'green' : 'default'} style={{ marginInlineEnd: 4 }}>
          {running ? '服务端会话运行中' : '未启动'}
        </Tag>
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>手动模式</Tag>
      </div>

      <div className="browser-bar">
        {!running ? (
          <Button size="small" type="primary" icon={<DesktopOutlined />} loading={busy} onClick={startBrowser}>
            启动浏览器
          </Button>
        ) : (
          <Button size="small" danger icon={<PoweroffOutlined />} loading={busy} onClick={() => { void closeBrowserSession(); }}>
            关闭浏览器
          </Button>
        )}
        <Tooltip title="后退">
          <Button
            size="small"
            type="text"
            icon={<ArrowLeftOutlined />}
            aria-label="后退"
            disabled={!running || !snapshot.canGoBack || busy}
            onClick={() => { void run({ action: 'back' }); }}
          />
        </Tooltip>
        <Tooltip title="前进">
          <Button
            size="small"
            type="text"
            icon={<ArrowRightOutlined />}
            aria-label="前进"
            disabled={!running || !snapshot.canGoForward || busy}
            onClick={() => { void run({ action: 'forward' }); }}
          />
        </Tooltip>
        <Tooltip title="刷新页面">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            aria-label="刷新页面"
            disabled={!running || busy}
            onClick={() => { void run({ action: 'reload' }); }}
          />
        </Tooltip>
        <Tooltip title="重新截取当前画面">
          <Button
            size="small"
            type="text"
            icon={<CameraOutlined />}
            aria-label="刷新画面"
            disabled={!running || busy}
            onClick={() => { void run({ action: 'snapshot' }); }}
          />
        </Tooltip>
        <Input
          size="small"
          value={urlInput}
          onChange={(event) => setUrlInput(event.target.value)}
          onPressEnter={goToUrl}
          disabled={!running}
          placeholder="输入官方平台 HTTPS 网址后回车"
          prefix={<span style={{ fontSize: 11, opacity: 0.6 }}>链接</span>}
        />
        <Button size="small" onClick={goToUrl} disabled={!running || busy}>前往</Button>
        <Button size="small" icon={<ReadOutlined />} onClick={() => { void readJob(); }} disabled={!running || busy}>
          读取岗位
        </Button>
        <Button size="small" icon={<PlusCircleOutlined />} onClick={joinCurrent} disabled={!running || busy}>
          加入任务
        </Button>
        <Tooltip title="Web 模式不支持自动投递：请在官方页面人工核对并操作">
          <span>
            <Button size="small" disabled icon={<ThunderboltOutlined />}>自动投递不可用</Button>
          </span>
        </Tooltip>
        <Button size="small" icon={<FormOutlined />} onClick={() => setTypeOpen(true)} disabled={!running || busy}>
          输入文字
        </Button>
        <Button size="small" onClick={() => setLimitsOpen(true)}>查看限制</Button>
      </div>

      <div style={{ padding: '8px 12px 0' }}>
        <Alert
          type="info"
          showIcon
          message="Web 手动浏览模式"
          description={(
            <>
              <div>仅允许四个官方招聘平台的 HTTPS 页面；点击画面等于真实鼠标点击，文字输入后需在「输入文字」窗口单独发送 Enter。</div>
              <div style={{ marginTop: 2, opacity: 0.82 }}>
                不支持：自动登录、自动投递、自动发送消息、验证码绕过、文件上传/下载、多标签、平台内部接口。
              </div>
            </>
          )}
        />
        {error ? (
          <Alert
            style={{ marginTop: 8 }}
            type="error"
            showIcon
            closable
            message={error}
            onClose={() => setError('')}
          />
        ) : null}
        {notice ? (
          <Alert
            style={{ marginTop: 8 }}
            type="warning"
            showIcon
            closable
            message={notice}
            onClose={() => setNotice('')}
          />
        ) : null}
        {running ? (
          <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {platformText}{snapshot.title ? ` · ${snapshot.title}` : ''}
            </Typography.Text>
            {snapshot.blockedRequests ? (
              <Tag color="orange" style={{ margin: 0 }}>已拦截 {snapshot.blockedRequests} 个越界请求</Tag>
            ) : null}
            {snapshot.lastBlocked?.reason ? (
              <Typography.Text type="secondary" style={{ fontSize: 11 }} ellipsis={{ tooltip: snapshot.lastBlocked.url }}>
                最近拦截：{snapshot.lastBlocked.reason}
              </Typography.Text>
            ) : null}
          </div>
        ) : null}
      </div>

      <div ref={viewportRef} className="browser-viewport" style={{ marginTop: 8 }}>
        {!running ? (
          <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            <div style={{ maxWidth: 460, textAlign: 'center' }}>
              <DesktopOutlined style={{ fontSize: 42, opacity: 0.35 }} />
              <div style={{ marginTop: 10, fontSize: 15, fontWeight: 600 }}>服务端 Chromium 尚未启动</div>
              <div style={{ marginTop: 6, fontSize: 12, opacity: 0.68, lineHeight: 1.7 }}>
                为避免后台常驻和误访问，只有点击「启动浏览器」才会启动；
                不会自动登录、自动投递或自动发送消息。
              </div>
              <Button style={{ marginTop: 14 }} type="primary" icon={<DesktopOutlined />} loading={busy} onClick={startBrowser}>
                启动浏览器
              </Button>
            </div>
          </div>
        ) : (
          <div style={{ position: 'relative', height: '100%', overflow: 'auto', background: '#1f1f1f', padding: 8 }}>
            {snapshot.screenshot ? (
              <img
                src={snapshot.screenshot}
                alt="招聘浏览器当前页面截图"
                draggable={false}
                onClick={handleImageClick}
                style={{ display: 'block', width: '100%', height: 'auto', cursor: busy ? 'wait' : 'crosshair', userSelect: 'none' }}
              />
            ) : (
              <div style={{ height: '100%', minHeight: 260, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#bbb' }}>
                <div style={{ textAlign: 'center' }}>
                  <div>暂未获取到页面画面</div>
                  <Button size="small" style={{ marginTop: 10 }} icon={<CameraOutlined />} onClick={() => { void run({ action: 'snapshot' }); }}>
                    刷新画面
                  </Button>
                </div>
              </div>
            )}
            {busy ? (
              <div style={{
                position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.25)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none',
              }}>
                <Spin size="large" />
              </div>
            ) : null}
          </div>
        )}
      </div>

      <Modal
        open={typeOpen}
        title="向当前页面输入文字"
        okText="只输入（不回车）"
        cancelText="取消"
        onOk={() => { void submitType(); }}
        onCancel={() => { setTypeOpen(false); setTypeText(''); }}
        destroyOnClose
      >
        <Alert
          type="warning"
          showIcon
          message="先点击画面里的输入框，再在这里输入"
          description="本操作只发送键盘文字，不会自动回车、不会自动发送消息。需要回车时请重新打开本窗口，用下方「发送按键」。"
        />
        <Input.TextArea
          style={{ marginTop: 12 }}
          rows={3}
          maxLength={2000}
          showCount
          value={typeText}
          onChange={(event) => setTypeText(event.target.value)}
          placeholder="最多 2000 字符；换行会被拒绝，请用 Enter 按键单独发送"
        />
        <div style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Select
            size="small"
            style={{ minWidth: 230 }}
            value={keyValue}
            onChange={setKeyValue}
            options={KEY_OPTIONS}
          />
          <Button size="small" icon={<EnterOutlined />} onClick={() => { void submitKey(); }}>
            发送按键
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            Enter 可能提交表单或发送消息，请确认光标位置。
          </Typography.Text>
        </div>
      </Modal>

      <Modal
        open={previewOpen}
        title="当前岗位（只读抽取）"
        width={760}
        onCancel={() => setPreviewOpen(false)}
        footer={[
          <Button key="close" onClick={() => setPreviewOpen(false)}>关闭</Button>,
          <Button
            key="join"
            type="primary"
            icon={<PlusCircleOutlined />}
            disabled={Boolean(previewJob?.isListPage) || previewStale || Boolean(snapshot.loginWall)}
            onClick={joinFromPreview}
          >
            加入任务
          </Button>,
        ]}
      >
        {previewJob ? (
          <div>
            {snapshot.loginWall ? (
              <Alert
                style={{ marginBottom: 10 }}
                type="warning"
                showIcon
                message="当前页面命中登录墙"
                description="请先在画面中手动扫码/登录，再重新读取岗位；本服务不会自动登录。"
              />
            ) : null}
            {previewJob.isListPage ? (
              <Alert
                style={{ marginBottom: 10 }}
                type="warning"
                showIcon
                message="当前更像岗位列表页"
                description="请先点击具体岗位进入详情页，再读取正文并加入任务；列表页不会作为单个岗位加入。"
              />
            ) : null}
            {previewStale ? (
              <Alert
                style={{ marginBottom: 10 }}
                type="warning"
                showIcon
                message="页面已经变化"
                description="预览的岗位地址与当前页面不一致，请关闭后重新点击「读取岗位」。"
              />
            ) : null}
            <div style={{ display: 'grid', gridTemplateColumns: '88px 1fr', gap: '6px 10px', fontSize: 13 }}>
              <span style={{ opacity: 0.62 }}>平台</span><span>{platformLabel(previewJob.platform)}</span>
              <span style={{ opacity: 0.62 }}>标题</span><span>{previewJob.title || '未识别'}</span>
              <span style={{ opacity: 0.62 }}>公司</span><span>{previewJob.company || '未识别'}</span>
              <span style={{ opacity: 0.62 }}>薪资</span><span>{previewJob.salary || '未识别'}</span>
              <span style={{ opacity: 0.62 }}>地点</span><span>{previewJob.location || '未识别'}</span>
              <span style={{ opacity: 0.62 }}>HR 活跃</span><span>{previewJob.hrActive || '未识别'}</span>
              <span style={{ opacity: 0.62 }}>岗位地址</span>
              <span style={{ wordBreak: 'break-all' }}>{previewJob.url || snapshot.url || '未识别'}</span>
              {previewJob.welfare && previewJob.welfare.length ? (
                <>
                  <span style={{ opacity: 0.62 }}>福利标签</span>
                  <span>{previewJob.welfare.join(' / ')}</span>
                </>
              ) : null}
            </div>
            <div style={{ marginTop: 12, fontSize: 12, opacity: 0.65 }}>
              正文预览（只读，最多 6000 字；不滚动、不点击、不请求平台内部接口）
            </div>
            <pre style={{
              marginTop: 6, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              background: 'var(--hover-bg)', border: '1px solid var(--border)', borderRadius: 6,
              padding: 10, fontSize: 12, lineHeight: 1.65,
            }}>
              {previewBody || '（未读取到正文；可能是登录墙、列表页或页面尚未加载完成）'}
            </pre>
          </div>
        ) : (
          <Typography.Text type="secondary">未读取到岗位信息。</Typography.Text>
        )}
      </Modal>

      <Modal
        open={limitsOpen}
        title="Web 模式能力与限制"
        onCancel={() => setLimitsOpen(false)}
        footer={<Button onClick={() => setLimitsOpen(false)}>知道了</Button>}
      >
        <Alert
          type="info"
          showIcon
          message="手动浏览优先"
          description="以下限制是安全边界，不是临时故障：本模式刻意不提供自动化投递/发送/绕过验证码能力。"
        />
        <ul style={{ margin: '12px 0 0', paddingLeft: 20, lineHeight: 1.8, fontSize: 13 }}>
          {limits.map((line) => <li key={line}>{line}</li>)}
        </ul>
        {snapshot.capabilities ? (
          <div style={{ marginTop: 14, fontSize: 12, opacity: 0.75, lineHeight: 1.7 }}>
            可用：手动导航、真实点击/输入/滚动、截图、只读正文与岗位抽取。<br />
            不可用：自动启动、自动登录、自动投递、自动发消息、多标签、文件上传/下载、Cookie 导入导出、
            平台内部接口、任意脚本/选择器、验证码绕过、反检测补丁。
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
