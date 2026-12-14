// BossClaw 内置浏览器封装（多标签版）：<webview> 标签栏，默认加载 BOSS 直聘。
//
// 相比旧版的关键修复：
//   1. 前进/后退/刷新按钮：状态由 webview preload 的 SPA 历史栈经 'nav' 消息实时上报，
//      canGoBack/canGoForward 基于真实索引；按钮经 preload 调 history.back/forward，
//      兼容 BOSS 这类 pushState 单页应用（原生 webview.goBack 在 SPA 内无效）。
//   2. 网站点击无反应：handleRegister 改用 useCallback ref 模式，
//      确保所有事件回调始终引用最新版本的 patchTab/onNavigate 等函数，
//      避免闭包捕获首次渲染时的旧引用。
//   3. preload 路径：模块顶层一次性读取，(window as any).electron 在 app.cjs 注入后即固定，
//      不会因 React 重渲染导致 undefined。
//   4. 多标签：main 标签永存（采集页），detail 标签为沟通详情页（自动开/自动关）。
//      多标签堆叠采用 visibility:hidden + z-index（CSS .browser-pane），
//      禁止 display:none（会销毁 webContents，导致 IPC 监听器失效）。
//   5. 加载状态遮罩：每个标签独立维护 loading 状态，
//      初始加载期间显示 spinner 覆盖层，防止用户在 webview 未完全就绪时误操作；
//      did-stop-loading 后进入淡出动画再移除，避免闪烁。
//      同时修复 webview CSS display:block（Electron webview 不能使用 flex），
//      强制 will-change:transform 触发 GPU 合成层，解决 offscreen 初始点击无响应问题。
//
// 对外 apiRef 契约（Workbench 使用）：send / loadURL / closeTab / openInNewTab / openEngineTab /
// loadURLInTab / sendInTab / hasTab / isPreloadReady / findTabByPlatform / getActiveTabId / getFirstTabId / bossApi。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Tooltip, Select, message } from 'antd';
import {
  ArrowLeftOutlined, ArrowRightOutlined, ReloadOutlined, ExportOutlined,
  PlusCircleOutlined, ThunderboltOutlined, CloseOutlined,
} from '@ant-design/icons';
import { useAppStore } from '@/store/useAppStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import electronApi from '@/lib/electronApi';
import { PLATFORM_META, PLATFORM_IDS, PLATFORM_CHIP_PALETTE, platformEnabled, resolvePlatform, type JobPlatform } from '@/lib/bossclaw/platforms';
import { isWhitelistedUrl, whitelistSitesOf, WHITELIST_GROUPS, type BrowserSite as BrowserWhitelistSite } from '@/lib/bossclaw/browserWhitelist';
import { registerBrowser, unregisterBrowser, type BrowserApplyOutcome } from '@/lib/browserRegistry';
import CloakView from '@/components/CloakView';
import BrowserNewTabPage, { type NewTabGroup } from '@/components/BrowserNewTabPage';
import WebBrowserView from '@/components/WebBrowserView';

// 默认加载 BOSS 直聘（多平台：按 defaultPlatform 加载对应平台首页）
const BOSS_HOME = PLATFORM_META.boss.homeUrl;

// 空白标签页（便签页）占位 URL，同时作为下拉的常驻选项 value：选择后新建空白标签，用户自行输入网址访问（受白名单约束）
const NEW_TAB_PAGE_URL = '__newtab__';
type NewTabSelection = JobPlatform | typeof NEW_TAB_PAGE_URL;

// ===== 加载遮罩生命周期计时 =====
// 遮罩由 webview 加载事件驱动。旧实现只依赖 did-finish-load（页面 load 事件），
// 且 3s「兜底」在 finish 回调内才开始计时——BOSS 这类站点若有慢子资源拖住 load，
// 遮罩会无限期转圈。现改为「导航序号 + 多级兜底」：
//   · load 完成（finish/did-stop-loading）→ 立即淡出，不再额外空等；
//   · dom-ready（HTML 解析完，defer/module 脚本已执行）→ 给足首屏窗口后软兜底淡出；
//   · 每次导航开始 → 硬兜底，加载挂起/网络黑洞时遮罩也有明确上限；
//   · did-fail-load（断网/连接被重置/证书错误）→ 立即淡出，杜绝永久转圈。
const LOADING_FADE_MS = 300;               // 淡出动画窗口（匹配 CSS transition 0.25s，略留余量）
const HIDE_AFTER_DOM_READY_MS = 1800;      // dom-ready 后软兜底：给 SPA 首屏渲染窗口
const HARD_HIDE_MS = 15000;                // 导航级硬兜底：加载挂起时遮罩最长展示时长

// 加载动画徽标短名（方块内展示；未收录平台回退 label 去常见后缀）
const PLATFORM_SHORT: Partial<Record<JobPlatform, string>> = {
  boss: 'BOSS',
  liepin: '猎聘',
  zhaopin: '智联',
  job51: '无忧',
};
const platformShort = (platform: JobPlatform): string =>
  PLATFORM_SHORT[platform] || PLATFORM_META[platform]?.label.replace(/(直聘|招聘|无忧)$/, '') || PLATFORM_META[platform]?.label || '加载';

// ===== 非 BOSS「一键投递」详情页就绪上限 =====
// 上限 25s：与投递看门狗（60s 无进展即跳岗）留足余量，超时后仍取不到「页面可用」的客观事实才交人工。
const APPLY_PAGE_READY_MS = 25000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 详情页就绪失败时的诊断串。
 * 规范（对齐采集侧）：失败原因**禁止只报「详情页加载超时」**，必须带末次页面探测事实，
 * 否则日志无法区分「preload 没注入」「遮罩没收敛」「页面真没加载出来」三种根因。
 */
const describeApplyProbe = (st: any): string => {
  if (!st || st.error) return '，末次探测无响应（preload 未注入或页面未加载）';
  const parts = [
    `末次探测 URL=${String(st.url || '').slice(0, 120) || '未知'}`,
    `readyState=${st.readyState || '?'}`,
    `正文 ${Number(st.bodyLen) || 0} 字`,
  ];
  if (Number.isFinite(Number(st.cards))) parts.push(`列表卡片 ${st.cards}`);
  if (st.loginWall) parts.push('命中登录特征');
  return '，' + parts.join('，');
};

// ===== preload 路径：模块顶层一次性读取，避免 React 重渲染导致 undefined =====
// webview 标签 preload 属性协议必须是 file:（Electron 硬性要求）；Windows 反斜杠绝对路径会被拒绝加载，
// 这里做协议规范化兜底（兼容旧 app.cjs 返回的裸路径）
const toFileUrl = (p: string): string => {
  if (!p) return '';
  if (/^file:/i.test(p)) return p;
  if (/^[a-zA-Z]:[\\/]/.test(p)) return 'file:///' + p.replace(/\\/g, '/');
  return p;
};
const WEBVIEW_PRELOAD = toFileUrl(electronApi.webview.preloadPath());

export interface NavInfo {
  url: string;
  title: string;
}

export interface WebviewApi {
  send: (channel: string, ...args: any[]) => void;
  loadURL: (url: string) => void;
  /** 关闭指定标签（main 标签不会真正删除，仅清空重置；detail 标签完整移除并 webview.remove()） */
  closeTab: (id?: string) => void;
  /** 在新标签打开 URL（默认 kind=detail，自动关闭；返回新 tabId） */
  openInNewTab: (url?: string, title?: string, kind?: 'main' | 'detail') => string;
  openEngineTab: () => string;
  loadURLInTab: (id: string, url: string) => void;
  sendInTab: (id: string, channel: string, ...args: any[]) => void;
  hasTab: (id: string) => boolean;
  isPreloadReady: (id: string) => boolean;
  /** 该标签的加载遮罩是否仍在展示（true = 页面尚未就绪，仍不可交互） */
  isLoading: (id: string) => boolean;
  /** 主标签（采集页，永不被自动关闭） */
  getMainTabId: () => string;
  /** 所有 detail 标签 id */
  getDetailTabIds: () => string[];
  getActiveTabId: () => string;
  getFirstTabId: () => string;
  /**
   * 查找**已打开**且属于指定平台的标签（按 URL hostname 判定，与 platforms.ts::resolvePlatform 同口径）。
   * 多平台采集靠它复用已有标签，避免每次为同一平台新开标签；未命中返回 ''。
   * 优先返回 kind==='main' 的标签（detail 标签有 5 分钟空闲自动关闭策略，不适合长采集）。
   */
  findTabByPlatform: (platform: JobPlatform) => string;
  /** 在指定标签页面上下文执行 BOSS 官方 API，返回原始响应（{code, zpData, ...} 或 {error}） */
  bossApi: (action: string, params?: Record<string, any>, tabId?: string) => Promise<any>;
  /**
   * 非 BOSS 平台「一键投递」：为该平台新建 detail 标签打开岗位详情，等 preload 就绪后下发
   * platform-apply，终态经 platform-apply-result 回传 resolve。返回 {ok, stage, external?, code?, message?, error?, tabId}。
   * stage: success | external | skip | stop | risk | failed。
   */
  platformApply: (url: string, platform: JobPlatform, job: any, greeting?: string) => Promise<{
    ok: boolean; stage: string; external?: boolean; code?: number; message?: string; error?: string; tabId?: string; needsReview?: boolean;
  }>;
  /**
   * 只读探测页面自身的就绪事实（readyState / 岗位卡片命中数 / 选择器计数 / 骨架屏启发式）。
   * 采集侧以此为**权威**判定「搜索页是否真的加载完成」——加载遮罩状态机只作参考，
   * 避免事件序列异常时一直误判「加载中」。返回 {error} 表示探测失败（preload 未就绪等）。
   */
  pageStatus: (tabId?: string) => Promise<any>;
  /**
   * 只读读取当前页面正文（preload 的 page-read：URL / 标题 / bodyText 前 12k / 列表卡摘要）。
   * 企业工商信息（A 层）用它取公司主页正文，解析放在渲染层（companyProfile.ts）——
   * 这样解析逻辑能离线回归，而 preload 里的代码没法单测。不滚动、不点击、不改页面。
   */
  readPage: (tabId?: string) => Promise<any>;
}

export interface Props {
  /** 初始标签加载的招聘平台（默认 boss；多平台：liepin/zhaopin/job51 加载各自首页） */
  defaultPlatform?: JobPlatform;
  onNavigate?: (info: NavInfo) => void;
  onJoinTask?: (info: { url: string; title: string }) => void;
  onJobExtracted?: (job: any) => void;
  onApplyStage?: (stage: string, data: any, tabId?: string) => void;
  onLoginState?: (data: any) => void;
  onCollectProgress?: (data: any) => void;
  onCollectDone?: (data: any) => void;
  onDomDump?: (data: any) => void;
  apiRef?: React.MutableRefObject<WebviewApi | null>;
  /**
   * 采集/投递期间抑制「正在加载 XX…」遮罩：可视化采集的价值就在于让用户看到逐卡片
   * 滚动/高亮/展开动画，遮罩会在每次切换搜索组合时盖住整页，反而让人以为「卡在加载动画」。
   * 抑制仅影响遮罩渲染，加载状态机与事件照常运行（isLoading 仍可查询）。
   */
  overlaySuppressed?: boolean;
}

interface TabState {
  id: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /** main = 采集主标签，永不被自动关闭；detail = 沟通详情标签（自动开/自动关） */
  kind: 'main' | 'detail';
}

let tabSeq = 0;
const makeTab = (url: string, title = '', kind: 'main' | 'detail' = 'main'): TabState => ({
  id: `tab_${Date.now().toString(36)}_${(tabSeq += 1).toString(36)}`,
  url,
  title,
  canGoBack: false,
  canGoForward: false,
  kind,
});


export default function BrowserView(props: Props) {
  const engineMode = useSettingsStore((s) => s.config.engineMode);
  // Web 模式（无 Electron）由父代理提供 /api/browser；先于 cloak 分支，避免 Web 下
  // 误读桌面端 engineMode 而尝试加载 webview/cloak 组件。
  if (import.meta.env.MODE === 'web') {
    return <WebBrowserView {...props} />;
  }
  if (engineMode === 'cloak') {
    return <CloakView {...props} />;
  }
  return <BrowserViewImpl {...props} />;
}

function BrowserViewImpl({ defaultPlatform = 'boss', onNavigate, onJoinTask, onJobExtracted, onApplyStage, onLoginState, onCollectProgress, onCollectDone, onDomDump, apiRef, overlaySuppressed = false }: Props) {
  const homeMeta = PLATFORM_META[defaultPlatform] || PLATFORM_META.boss;
  const [tabs, setTabs] = useState<TabState[]>(() => {
    const tab = makeTab(homeMeta.homeUrl, homeMeta.label, 'main');
    return [tab];
  });
  const [activeId, setActiveId] = useState(() => tabs[0]?.id ?? '');

  // ===== 多平台适配：新建标签时选择的平台（与设置页「招聘平台」启用状态联动）=====
  const config0 = useSettingsStore((s) => s.config);
  const enabledPlatforms = useMemo<JobPlatform[]>(
    () => PLATFORM_IDS.filter((p) => platformEnabled(config0, p)),
    [config0],
  );
  const [newTabPlatform, setNewTabPlatform] = useState<NewTabSelection>('boss');
  useEffect(() => {
    if (newTabPlatform !== NEW_TAB_PAGE_URL && !platformEnabled(config0, newTabPlatform)) setNewTabPlatform('boss');
  }, [config0, newTabPlatform]);

  // 便签页白名单分组：平台（按启用状态过滤）+ 综合/中高端 + 应届生/实习 + 蓝领/兼职/生活
  const newTabGroups = useMemo<NewTabGroup[]>(() => {
    const platformSites: BrowserWhitelistSite[] = enabledPlatforms.map((p) => {
      const m = PLATFORM_META[p];
      return { domain: m.domain, label: m.label, homeUrl: m.homeUrl, group: 'platform' as const, groupLabel: '平台' };
    });
    const groups: NewTabGroup[] = [{ label: '平台', sites: platformSites }];
    for (const g of WHITELIST_GROUPS) {
      groups.push({ label: g.label, sites: whitelistSitesOf(g.group) });
    }
    return groups;
  }, [enabledPlatforms]);

  // 每个标签独立的加载状态：加载中 = true，加载完成 = false
  // 初始时所有标签都处于加载中（BOSS_HOME 尚未加载完毕）
  const [loadingTabs, setLoadingTabs] = useState<Set<string>>(() => {
    const s = new Set<string>();
    tabs.forEach((t) => s.add(t.id));
    return s;
  });
  // 淡出动画阶段（已停止加载但遮罩还在淡出中）
  const [fadingTabs, setFadingTabs] = useState<Set<string>>(new Set());
  // 加载态的 ref 镜像：供 WebviewApi.isLoading 同步查询（避免把 state 闭包进 apiRef 拿到旧值）
  const loadingTabsRef = useRef<Set<string>>(new Set());
  useEffect(() => { loadingTabsRef.current = loadingTabs; }, [loadingTabs]);

  // ===== 加载遮罩生命周期控制（导航序号 + 多级兜底）=====
  // loadSeqRef：每个标签的「当前导航序号」。did-start-navigation 时 +1；
  // 所有“隐藏遮罩”的定时器到期后先校验序号——期间若发生新导航（序号变化）
  // 则该定时器自动失效，避免旧导航残留的定时器误清新导航的 loading 态（遮罩提前消失/闪烁）。
  const loadSeqRef = useRef<Record<string, number>>({});
  // 遮罩定时器统一登记 + 卸载清理：原实现每个导航排的 setTimeout 既不记录也不清理，
  // 卸载后仍会触发 setState（浪费 + 潜在告警），长会话里还会积累大量已失效的定时器。
  const overlayTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const trackTimeout = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      overlayTimersRef.current.delete(t);
      fn();
    }, ms);
    overlayTimersRef.current.add(t);
    return t;
  }, []);
  useEffect(() => () => {
    for (const t of overlayTimersRef.current) clearTimeout(t);
    overlayTimersRef.current.clear();
  }, [trackTimeout]);
  // 立即进入淡出阶段，FADE_MS 后真正卸载节点（带序号校验）
  const hideLoading = useCallback((id: string, seq: number) => {
    setFadingTabs((prev) => { if (prev.has(id)) return prev; const s = new Set(prev); s.add(id); return s; });
    trackTimeout(() => {
      if ((loadSeqRef.current[id] || 0) !== seq) return; // 期间已有新导航：放弃本次隐藏
      setLoadingTabs((prev) => { if (!prev.has(id)) return prev; const s = new Set(prev); s.delete(id); return s; });
      setFadingTabs((prev) => { if (!prev.has(id)) return prev; const s = new Set(prev); s.delete(id); return s; });
    }, LOADING_FADE_MS);
  }, [trackTimeout]);
  // 定时淡出（快照当前序号，到期校验）；被更新的导航接管时自动失效
  const scheduleHide = useCallback((id: string, afterMs: number) => {
    const seq = loadSeqRef.current[id] || 0;
    trackTimeout(() => {
      if ((loadSeqRef.current[id] || 0) !== seq) return;
      hideLoading(id, seq);
    }, afterMs);
  }, [hideLoading, trackTimeout]);

  const markLoading = useCallback((id: string, loading: boolean) => {
    if (loading) {
      // 新加载开始：进入 loading 并中断可能残留的淡出
      setLoadingTabs((prev) => { if (prev.has(id)) return prev; const s = new Set(prev); s.add(id); return s; });
      setFadingTabs((prev) => { if (!prev.has(id)) return prev; const s = new Set(prev); s.delete(id); return s; });
    } else {
      hideLoading(id, loadSeqRef.current[id] || 0);
    }
  }, [hideLoading]);
  // handleRegister 只依赖 patchTab（不能随渲染重建，否则 webview 重复解绑/绑监听）；
  // 事件回调统一经本 ref 取最新版计时函数
  const loadingCtlRef = useRef({ markLoading, hideLoading, scheduleHide });
  loadingCtlRef.current = { markLoading, hideLoading, scheduleHide };

  // 挂载标记：投递前就绪探测循环（最长 ~25s、每 300ms 一轮）必须在卸载/关标签后立即退出，
  // 否则切页后仍在后台空转、并对已卸载组件写状态。
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  // 确保 activeId 与 tabs 同步
  const activeTab = useMemo(() => tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null, [tabs, activeId]);

  // ===== 事件回调全部用 ref，避免闭包捕获旧值 =====
  const callbacksRef = useRef({
    onNavigate, onJobExtracted, onApplyStage, onLoginState, onCollectProgress, onCollectDone, onDomDump,
  });
  useEffect(() => {
    callbacksRef.current = { onNavigate, onJobExtracted, onApplyStage, onLoginState, onCollectProgress, onCollectDone, onDomDump };
  });

  // ===== onNavigate 变化去重：webview 高频回传 nav（URL/标题未变的导航事件、SPA 内重复上报）=====
  // 若每次都调用，Workbench 的 setNav 会以新对象触发整树重渲染（该页是最大组件之一）。
  // 只在 URL 或标题真正变化时回调一次，URL 未变（如 title 保持空串）的消息直接丢弃。
  const lastNavReportRef = useRef<{ url: string; title: string } | null>(null);
  const reportNavigate = useCallback((url: string, title: string) => {
    const t = String(title || '');
    const prev = lastNavReportRef.current;
    if (prev && prev.url === url && prev.title === t) return;
    lastNavReportRef.current = { url, title: t };
    callbacksRef.current.onNavigate?.({ url, title: t });
  }, []);

  // 监听侧边栏收起/展开状态与 viewport 尺寸变化
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  // ===== 强制重绘 webview 视口 Bounds（修复侧边栏收起/页面加载中 webview 未铺满问题）=====
  const forceResizeWebview = useCallback((targetTabId?: string) => {
    const idToResize = targetTabId || activeIdRef.current;
    if (!idToResize) return;
    const el = webviewEls.current[idToResize];
    if (!el) return;
    try {
      if (typeof el.send === 'function') {
        el.send('force-resize');
      }
    } catch {}
  }, []);

  // 侧边栏收起/展开状态改变时，触发 webview resize 重绘
  useEffect(() => {
    forceResizeWebview();
    const t1 = setTimeout(() => forceResizeWebview(), 100);
    const t2 = setTimeout(() => forceResizeWebview(), 300);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [sidebarCollapsed, forceResizeWebview]);

  // Viewport 容器 DOM 尺寸变化监听 (ResizeObserver)
  useEffect(() => {
    const container = viewportRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    let rafId: number;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        forceResizeWebview();
      });
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(rafId);
    };
  }, [forceResizeWebview]);

  // ===== patchTab：更新单个 tab 字段（始终使用 setState 最新引用）=====
  // 性能：逐键比较，值与现值一致（含值为 undefined 的键）时直接返回 prev，
  // 避免 webview 高频 nav 消息（URL 未变但事件触发）造成无效 re-render 整棵浏览器子树。
  const patchTab = useCallback((id: string, patch: Partial<TabState>) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      if (idx < 0) return prev;
      const cur = prev[idx];
      const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
      if (!entries.length) return prev;
      let changed = false;
      for (const [k, v] of entries) {
        if ((cur as any)[k] !== v) { changed = true; break; }
      }
      if (!changed) return prev;
      const next = [...prev];
      next[idx] = { ...cur, ...patch };
      return next;
    });
  }, []);

  // ===== webview 元素注册表（ref 而非 state，避免触发重渲染）=====
  const webviewEls = useRef<Record<string, any>>({});
  // preload 就绪标记（ref 而非 state，避免触发重渲染）
  const preloadReady = useRef<Record<string, boolean>>({});
  // 事件绑定防重复（每个 tabId 只绑定一次）
  const registeredTabs = useRef<Record<string, boolean>>({});
  // boss-api 的 seq → resolve 映射
  const apiResolvers = useRef<Map<string, (v: any) => void>>(new Map());
  // L-28：seq → 超时定时器句柄，供卸载时统一清理（原实现未决 Promise + 定时器最长滞留 26s）
  const apiTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seqRef = useRef(0);

  // L-28：卸载时清理未决的 seq 等待与超时定时器 —— 原实现两者都不清理，
  // 未决 Promise 与定时器最长滞留 26s，且回调在组件卸载后仍会 resolve/操作已卸载状态。
  useEffect(() => () => {
    for (const t of apiTimers.current.values()) { try { clearTimeout(t); } catch { /* 忽略 */ } }
    for (const resolve of apiResolvers.current.values()) { try { resolve({ error: '页面已卸载' }); } catch { /* 忽略 */ } }
    apiTimers.current.clear();
    apiResolvers.current.clear();
  }, []);

  // ===== 活跃 tab 引用（始终是最新的）=====
  const activeIdRef = useRef(activeId);
  const tabsRef = useRef(tabs);
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);

  // ===== 闲置标签自动关闭（设置约束 autoCloseIdleTabs / idleCloseMinutes）=====
  // 每个标签的「最近活跃时间戳」（激活 / 导航 / 切换标签时刷新）。仅 webview 模式生效；
  // 巡检不关激活标签、标签数 ≤1 不关；关闭逻辑复用 closeTab（含 webview destroy 与注册表清理）。
  const lastActivityRef = useRef<Record<string, number>>({});
  const touchTab = useCallback((id: string) => {
    lastActivityRef.current[id] = Date.now();
  }, []);
  // 新标签创建时补充初始活跃时间（makeTab 无时间戳字段，用副作用统一登记）
  useEffect(() => {
    const now = Date.now();
    for (const t of tabsRef.current) {
      if (lastActivityRef.current[t.id] == null) lastActivityRef.current[t.id] = now;
    }
  }, [tabs]);
  // 切换激活标签视为活跃
  const activateTab = useCallback((id: string) => {
    touchTab(id);
    setActiveId((prev) => (prev === id ? prev : id));
  }, [touchTab]);


  // ===== 注册 webview 元素 + 绑定事件监听 =====
  // 关键：事件回调一律**在触发时**读 `callbacksRef.current`，绝不在此处一次性捕获成常量。
  // 铁律：`ref={tabRef(t.id)}` 改成「身份稳定 ref 回调」后（见下方 tabRef 注释），
  // handleRegister 对每个标签**一辈子只跑一次**，此时把 `callbacksRef.current` 存进 `const cb` 就等于
  // 把「注册那一刻的 onApplyStage 闭包」永久冻结：其闭包里的 Workbench `activeId` 会一直停在旧值
  // （首个岗位常为 null）→ `handleApplyStage` 开头的 `if (!activeId || !active) return` 把**整个岗位
  // 的 apply-stage 全部静默丢弃**→ 页面照常把招呼语发出去，工作台却只能干等 55s 兜底超时报
  // 「DOM 沟通投递超时（55s）」并把岗位标成失败（=「能正常投递，但不能变成已投递」）。
  const handleRegister = useCallback((tabId: string, el: any) => {
    if (!el) {
      // 元素卸载/null 时同步清理注册态，避免同 tabId 重建时「新元素不绑监听 + 旧元素残留」致 IPC 静默失效
      delete webviewEls.current[tabId];
      delete preloadReady.current[tabId];
      delete registeredTabs.current[tabId];
      return;
    }
    webviewEls.current[tabId] = el;
    if (registeredTabs.current[tabId]) return;
    registeredTabs.current[tabId] = true;

    // ===== preload 属性防御性修复 =====
    // 症状：preload 属性为空/协议非 file: → webview 所有 IPC（采集/Dump DOM）静默失效。
    // 根因：webview 标签 preload 属性协议必须是 file:（Electron 硬性要求）。
    // 修复：挂载时重新读取并补设 file:// 格式的 preload 属性（webview 重新导航时读取）。
    const existingPreload = String(el.getAttribute?.('preload') || '');
    const bridgePreload = String((window as any).electron?.webviewPreload || '');
    if (!/^file:/i.test(existingPreload) && bridgePreload) {
      try { el.setAttribute('preload', toFileUrl(bridgePreload)); } catch {}
    }

    // ===== IPC 消息处理（从 webview preload 回传）=====
    // 注意：Electron <webview> 的 ipc-message 事件只传单个 event 对象（event.channel / event.args），
    // 不能写成 (channel, payload) —— 那样 channel 永远是 undefined，所有 preload 回传会被静默丢弃。
    const handleIpc = (channel: string, payload: any) => {
      switch (channel) {
        case 'nav': {
          const nextUrl = payload?.url;
          const nextTitle = payload?.title;
          if (nextUrl || nextTitle) {
            touchTab(tabId); // 页面导航视为活跃
            patchTab(tabId, {
              url: nextUrl || undefined,
              title: nextTitle || undefined,
              canGoBack: Boolean(payload?.canGoBack),
              canGoForward: Boolean(payload?.canGoForward),
            });
          }
          if (tabId === activeIdRef.current && nextUrl) {
            reportNavigate(nextUrl, nextTitle || '');
          }
          break;
        }
        case 'login-state':
          callbacksRef.current.onLoginState?.(payload);
          break;
        case 'job-extracted':
          callbacksRef.current.onJobExtracted?.(payload);
          break;
        case 'apply-stage':
          callbacksRef.current.onApplyStage?.(payload?.stage, payload, tabId);
          break;
        case 'collect-progress':
          callbacksRef.current.onCollectProgress?.(payload);
          break;
        case 'collect-done':
          callbacksRef.current.onCollectDone?.(payload);
          break;
        case 'preload-ready':
          // preload 顶层脚本执行完毕 = IPC 监听器已注册（最权威的就绪信号）。
          // 兜底 dom-ready 未按预期到达（重定向/子框架干扰）时采集侧仍能判定页面可注入。
          preloadReady.current[tabId] = true;
          break;
        case 'dom-dump':
          callbacksRef.current.onDomDump?.(payload);
          break;
        case 'boss-api-result': {
          const resolve = apiResolvers.current.get(String(payload?.seq));
          if (resolve) {
            apiResolvers.current.delete(String(payload?.seq));
            resolve(payload);
          }
          break;
        }
        case 'platform-apply-result': {
          const resolve = apiResolvers.current.get(String(payload?.seq));
          if (resolve) {
            apiResolvers.current.delete(String(payload?.seq));
            resolve(payload);
          }
          break;
        }
        case 'page-read-result':
        case 'page-status-result':
        case 'prefill-greeting-result':
        // ui-eval-result：通用 UI 接管（query/click/type/scroll）的回执。此前 preload 侧
        // webview.cjs 会 notify('ui-eval-result')，但此处漏了该 case → cmdOnce('ui-eval') 的
        // seq 永不 resolve、必然超时，导致控制桥对内置浏览器的 UI 接管全链路失效（一并修复）。
        case 'ui-eval-result': {
          const resolve = apiResolvers.current.get(String(payload?.seq));
          if (resolve) {
            apiResolvers.current.delete(String(payload?.seq));
            resolve(payload);
          }
          break;
        }
      }
    };

    el.addEventListener('ipc-message', (event: any) => {
      const channel = String(event?.channel || '');
      const payload = event?.args?.[0];
      handleIpc(channel, payload);
    });

    // ===== preload 加载失败诊断（webview 原生事件）=====
    // preload 脚本路径错误 / 语法错误 / sandbox 限制时触发，给出 Chromium 错误码
    el.addEventListener('preload-error', (event: any) => {
      callbacksRef.current.onDomDump?.({
        type: 'preload-error',
        error: String(event?.error || ''),
        errorCode: Number(event?.errorCode ?? -1),
      });
    });

    // ===== 加载状态机与 preload 就绪标记 =====
    // did-start-navigation：新页面开始加载（preload 尚未就绪）→ 重新进入 loading + 启动导航级硬兜底
    // dom-ready：preload 脚本顶层已执行完（IPC 监听器已注册）→ 启动 dom-ready 软兜底
    // did-finish-load / did-stop-loading：首屏资源就绪 → 立即淡出遮罩（不等多余子资源，避免转圈空耗）
    // did-fail-load：加载失败（断网/重置/证书）→ 立即淡出，杜绝永久转圈
    const markReady = () => {
      preloadReady.current[tabId] = true;
      forceResizeWebview(tabId);
    };
    const ctl = () => loadingCtlRef.current;
    // did-start-navigation：**仅主框架**导航才重置「preload 就绪」与遮罩。
    // 根因修复：旧实现未过滤子框架，页面内嵌 iframe/广告子框架导航会把 preloadReady 置 false，
    // 而 dom-ready 只对主框架触发 → 标记可能永久停在 false，采集侧等待 preload 一路超时
    // （表现为逐个搜索组合全部「搜索页加载超时，跳过该组合」、最终处理 0 个岗位）。
    el.addEventListener('did-start-navigation', ((event: any, _url?: string, _isInPlace?: boolean, legacyIsMainFrame?: boolean) => {
      const isMainFrame = typeof event?.isMainFrame === 'boolean' ? event.isMainFrame : legacyIsMainFrame !== false;
      if (!isMainFrame) return;
      preloadReady.current[tabId] = false;
      loadSeqRef.current[tabId] = (loadSeqRef.current[tabId] || 0) + 1; // 导航代际 +1，令旧定时器失效
      ctl().markLoading(tabId, true);
      ctl().scheduleHide(tabId, HARD_HIDE_MS); // 硬兜底：加载挂起/黑洞时遮罩最长展示 HARD_HIDE_MS
    }) as any);
    el.addEventListener('dom-ready', () => {
      markReady();
      // 软兜底：HTML 已解析且 defer/module 脚本已执行（SPA 首屏通常已完成），
      // 给足首屏渲染窗口后若 finish 仍未到（被慢子资源拖住），强制淡出让用户看到真实页面
      ctl().scheduleHide(tabId, HIDE_AFTER_DOM_READY_MS);
    });
    el.addEventListener('did-finish-load', () => {
      markReady();
      // 加载完成：先 resize 再立即淡出遮罩（确保 webview 尺寸已确定）
      forceResizeWebview(tabId);
      const t1 = setTimeout(() => { forceResizeWebview(tabId); }, 150);
      const t2 = setTimeout(() => forceResizeWebview(tabId), 600);
      ctl().markLoading(tabId, false);
      // 不需要清理这些 timeout，它们会自然过期
      void t1; void t2;
    });
    el.addEventListener('did-stop-loading', () => {
      forceResizeWebview(tabId);
      ctl().markLoading(tabId, false);
    });
    el.addEventListener('did-fail-load', () => {
      forceResizeWebview(tabId);
      ctl().markLoading(tabId, false);
    });
    el.addEventListener('did-frame-finish-load', () => forceResizeWebview(tabId));
    // 初始挂载兜底：首个 src 的首次导航若不触发 did-start-navigation，
    // 也保证遮罩有明确上限（序号为 0，无导航抢占时正常生效）
    ctl().scheduleHide(tabId, HARD_HIDE_MS);


    // ===== 前进/后退状态实时同步 =====
    // 状态由 preload 的 SPA 历史栈经 'nav' 消息上报（canGoBack/canGoForward 基于真实索引）；
    // 此处仅做 URL 兜底同步。did-go-back/did-go-forward 在 SPA 内基本不触发，留作整页导航兜底。
    el.addEventListener('did-navigate', (event: any) => {
      const url = event?.url;
      if (!url) return;
      touchTab(tabId);
      patchTab(tabId, { url });
      if (tabId === activeIdRef.current) reportNavigate(url, '');
      forceResizeWebview(tabId);
    });
    el.addEventListener('did-navigate-in-page', (event: any) => {
      if (event?.isMainFrame !== false) {
        const url = event?.url;
        if (url) {
          touchTab(tabId);
          patchTab(tabId, { url });
          if (tabId === activeIdRef.current) reportNavigate(url, '');
        }
        forceResizeWebview(tabId);
      }
    });
    el.addEventListener('did-go-back', () => {
      // SPA 内 goneBack 实际由 preload 的 history.back() 驱动；此处仅做兜底 URL 同步
      const url = (el as any).getURL?.() || '';
      if (url) patchTab(tabId, { url });
    });
    el.addEventListener('did-go-forward', () => {
      const url = (el as any).getURL?.() || '';
      if (url) patchTab(tabId, { url });
    });

    // ===== 页面标题同步 =====
    el.addEventListener('page-title-updated', (_: any, title: string) => {
      const t = String(title || '').trim();
      if (t) patchTab(tabId, { title: t });
    });

    // ===== target=_blank / window.open 弹窗处理（已移至主进程）=====
    // 注意：Electron <webview> 不会派发 new-window DOM 事件（webViewEvents 白名单不含它，
    // v31 实测该监听永不触发），且未设 allowpopups 时 guest 的新窗口请求被静默 deny，
    // 表现为智联等站点的 target=_blank 链接「点了没反应」。真正处理在主进程
    // did-attach-webview 的 guest.setWindowOpenHandler：http(s) 弹窗在当前标签内 loadURL，
    // 其余 deny。此处不再挂无效监听。
  }, [patchTab, touchTab, reportNavigate, forceResizeWebview]); // 四个都是 `[]` 依赖的稳定 useCallback，列入不会引起重建

  // ===== 每标签一个「身份稳定」的 ref 回调 =====
  // 根因（非 BOSS「一键投递」恒报「详情页加载超时」）：
  //   `<webview ref={(el) => handleRegister(t.id, el)}>` 的行内箭头**每次渲染都是新引用**，
  //   而 react-dom 的 markRef 条件是 `current.ref !== workInProgress.ref` —— 命中即先以
  //   `null` 调用旧 ref（safelyDetachRef），再以元素调用新 ref。于是**每次重渲染**都会走一遍
  //   handleRegister(tabId, null)：抹掉 preloadReady / registeredTabs / webviewEls，然后重新注册。
  //   后果：① dom-ready 刚置上的 preloadReady 会在随后的任意一次重渲染（loadingTabs/fadingTabs/
  //   日志/遮罩状态几乎每帧都在变）里被清空，且 dom-ready 不再重放 → 就绪标记恒为 false，
  //   宿主轮询 25s 后误判「详情页加载超时」（页面其实 2s 内就已可用）；
  //   ② 每次重渲染重绑一整套 webview 事件监听 → 监听器持续累积。
  // 修复：Map 缓存「同一 tabId 恒返回同一个函数引用」，React 便不再做 detach/attach。
  // ⚠️ 与本修复**强绑定**的铁律（踩过，非 BOSS 链路改动引入、却让 BOSS 工作台投递全废）：
  //   ref 一旦「身份稳定」，handleRegister 对每个标签就只跑一次，**任何在 handleRegister 内部
  //   把 `callbacksRef.current` 存成常量（`const cb = ...`）的写法都会把回调永久冻结**。
  //   被冻结的 onApplyStage 闭包里的 Workbench `activeId` 会停在旧值（首个岗位常为 null），
  //   于是 apply-stage 被 `if (!activeId || !active) return` 全量丢弃 —— 页面照常发出招呼语，
  //   工作台只能干等 55s 兜底超时并判失败（「能正常投递，但不能变成已投递」）。
  //   故：① 事件回调必须**在触发时**读 `callbacksRef.current`；
  //       ② 再改「非 BOSS 就绪判定 / webview ref / 标签生命周期」时，务必回头确认 BOSS 工作台投递未被波及。
  const tabRefCallbacks = useRef<Map<string, (el: any) => void>>(new Map());
  const handleRegisterRef = useRef(handleRegister);
  handleRegisterRef.current = handleRegister;
  const tabRef = useCallback((tabId: string) => {
    let fn = tabRefCallbacks.current.get(tabId);
    if (!fn) {
      fn = (el: any) => handleRegisterRef.current(tabId, el);
      tabRefCallbacks.current.set(tabId, fn);
    }
    return fn;
  }, []);

  // ===== 创建标签页（多标签版本）=====
  const createTab = useCallback((url: string, title: string, activate: boolean, kind: 'main' | 'detail' = 'main'): string => {
    const fallbackTitle = PLATFORM_META[resolvePlatform(url)]?.label || 'BOSS直聘';
    const tab = makeTab(url, title || fallbackTitle, kind);
    setTabs((prev) => [...prev, tab]);
    // M-40：原实现忽略 activate 恒抢焦点 —— 后台开引擎标签会打断用户当前浏览（与 CloakView 行为不一致）。
    // 现按入参决定是否激活；不激活时保持当前激活标签不变。
    if (activate) setActiveId(tab.id);
    else setActiveId((prev) => prev || tab.id); // 无激活标签时（首个标签）仍需激活，避免空白
    return tab.id;
  }, []);

  // 白名单拦截：非白名单网址不允许在内置浏览器访问，可转系统浏览器
  const confirmOpenExternal = useCallback((url: string) => {
    const host = (() => { try { return new URL(url).hostname; } catch { return url; } })();
    Modal.confirm({
      title: '该网址不在内置浏览器白名单内',
      content: `「${host}」不在白名单中。内置浏览器仅允许访问白名单内的招聘平台与背调核查站点，可在系统浏览器中打开。`,
      okText: '在系统浏览器打开',
      cancelText: '取消',
      onOk: () => { electronApi.external.open(url); },
    });
  }, []);

  // ===== 用户点 + 号：选中「空白标签页」走便签页，否则按所选平台新建 main 标签（采集多任务并发用）=====
  const addTab = useCallback(() => {
    if (newTabPlatform === NEW_TAB_PAGE_URL) {
      // 空白标签页（便签页）：新建占位标签，用户自行输入网址访问（受白名单约束）；React 页面非 webview，不出加载遮罩
      const id = createTab(NEW_TAB_PAGE_URL, '新标签页', true, 'main');
      setLoadingTabs((prev) => { const s = new Set(prev); s.delete(id); return s; });
      setFadingTabs((prev) => { const s = new Set(prev); s.delete(id); return s; });
      return id;
    }
    const meta = PLATFORM_META[newTabPlatform] || PLATFORM_META.boss;
    createTab(meta.homeUrl, meta.label, true, 'main');
  }, [createTab, newTabPlatform]);

  // ===== 在新标签打开 URL：默认 detail（沟通详情页，完成后自动关闭）；非白名单网址拦截 =====
  const openInNewTab = useCallback((url?: string, title?: string, kind: 'main' | 'detail' = 'detail'): string => {
    const target = url || BOSS_HOME;
    // 白名单约束：仅招聘平台与背调核查站点允许在内置浏览器新建标签（其余可转系统浏览器）
    if (url && !isWhitelistedUrl(target)) {
      confirmOpenExternal(target);
      return '';
    }
    const fallbackTitle = PLATFORM_META[resolvePlatform(target)]?.label || 'BOSS直聘';
    return createTab(target, title || fallbackTitle, true, kind);
  }, [createTab, confirmOpenExternal]);

  // ===== 右键菜单「在新标签打开链接」→ 主进程经 jc:webview-open-link 转发到此处 =====
  useEffect(() => {
    if (!window.electron?.on) return;
    const off = window.electron.on('jc:webview-open-link', (payload: any) => {
      const url = String(payload?.url || '');
      if (url) openInNewTab(url, '', 'detail');
    });
    return off;
  }, [openInNewTab]);

  // ===== 右键菜单「查看网页源码」→ 主进程经 jc:webview-source 回传 outerHTML，本页 Modal 展示 =====
  const [srcModal, setSrcModal] = useState<{ url: string; html: string; error?: string } | null>(null);
  useEffect(() => {
    if (!window.electron?.on) return;
    const off = window.electron.on('jc:webview-source', (payload: any) => {
      setSrcModal({ url: String(payload?.url || ''), html: String(payload?.html || '') });
    });
    return off;
  }, []);

  const openEngineTab = useCallback((): string => {
    // 「空白标签页」不适用于引擎标签内部通道，回退默认平台首页
    const meta = PLATFORM_META[(newTabPlatform === NEW_TAB_PAGE_URL ? 'boss' : newTabPlatform)] || PLATFORM_META.boss;
    return createTab(meta.homeUrl, meta.label, false, 'main');
  }, [createTab, newTabPlatform]);

  // ===== 在指定标签页加载 URL（按 tabId 真正派发）=====
  const loadURLInTab = useCallback((id: string, url: string) => {
    const tabId = id || tabsRef.current.find((t) => t.kind === 'main')?.id || tabsRef.current[0]?.id;
    if (!tabId) return;
    const el = webviewEls.current[tabId];
    if (el) {
      try { (el.loadURL(url) as unknown as Promise<unknown>).catch(() => {}); } catch {}
    }
    patchTab(tabId, { url, canGoForward: false });
  }, [patchTab]);

  // ===== 向指定标签页发送 IPC 消息（按 tabId 真正派发）=====
  const sendInTab = useCallback((id: string, channel: string, ...args: any[]) => {
    const tabId = id || tabsRef.current.find((t) => t.kind === 'main')?.id || tabsRef.current[0]?.id;
    if (!tabId) return false;
    const el = webviewEls.current[tabId];
    if (!el) return false;
    try { el.send(channel, ...args); return true; } catch { return false; }
  }, []);

  const send = useCallback((channel: string, ...args: any[]) => {
    // 默认行为：发给主标签（采集页），与旧单标签兼容
    sendInTab('', channel, ...args);
  }, [sendInTab]);

  const navigate = useCallback((raw: string) => {
    const target = raw.trim();
    if (!target) return;
    const finalUrl = /^https?:\/\//.test(target) ? target : 'https://' + target;
    // 用户输入的 URL 总是导航到主标签，避免 detail 标签被覆盖
    const mainId = tabsRef.current.find((t) => t.kind === 'main')?.id || activeIdRef.current;
    loadURLInTab(mainId, finalUrl);
  }, [loadURLInTab]);

  // ===== 用户级导航入口（白名单拦截）：地址栏前往/回车、便签页输入框统一走这里 =====
  // 白名单内 → 正常加载（有 tabId 则加载到指定标签，否则加载到主标签）；白名单外 → 拦截并确认转系统浏览器
  const userNavigate = useCallback((raw: string, tabId?: string) => {
    const target = raw.trim();
    if (!target) return;
    const finalUrl = /^https?:\/\//.test(target) ? target : 'https://' + target;
    if (!isWhitelistedUrl(finalUrl)) {
      confirmOpenExternal(finalUrl);
      return;
    }
    if (tabId) loadURLInTab(tabId, finalUrl);
    else navigate(finalUrl);
  }, [confirmOpenExternal, loadURLInTab, navigate]);

  const loadURL = useCallback((url: string) => navigate(url), [navigate]);

  // ===== 关闭标签：只要还剩至少一个标签就真正移除；（最后一个标签保底重置为首页，始终保留一个 webview）=====
  // 修复：原实现 main 标签永远只「重置回 BOSS 首页」不关闭，导致无法关闭标签。现改为——
  //   若 tabs 数量 > 1：真正 remove webview 并从列表移除（main/detail 一视同仁）；
  //   若是最后一个标签：仅导航回首页占位（不销毁 webContents，避免没有 webview 可用）。
  const closeTab = useCallback((id: string) => {
    const target = tabsRef.current.find((t) => t.id === id);
    if (!target) return;
    const hasOthers = tabsRef.current.length > 1;
    if (!hasOthers) {
      // 最后一个标签：退化为占位（导航回当前默认平台首页，保留一个 webview/登录态）
      const home = PLATFORM_META[newTabPlatform === NEW_TAB_PAGE_URL ? 'boss' : newTabPlatform] || PLATFORM_META.boss;
      patchTab(id, { url: home.homeUrl, title: home.label, canGoBack: false, canGoForward: false });
      const el = webviewEls.current[id];
      if (el) {
        try { (el.loadURL(home.homeUrl) as unknown as Promise<unknown>).catch(() => {}); } catch {}
      }
      return;
    }
    // 有其余标签：真正移除该标签
    const el = webviewEls.current[id];
    if (el) {
      try { el.remove?.(); } catch {}
      delete webviewEls.current[id];
      delete preloadReady.current[id];
      delete registeredTabs.current[id];
    }
    delete lastActivityRef.current[id];
    tabRefCallbacks.current.delete(id); // 释放稳定 ref 回调，避免映射表随开关标签无限增长
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      return next.length ? next : prev;
    });
    if (activeIdRef.current === id) {
      const nextMain = tabsRef.current.find((t) => t.id !== id);
      setActiveId(nextMain?.id || tabsRef.current[0]?.id || '');
    }
  }, [patchTab, newTabPlatform]);

  const closeTabById = useCallback((id?: string) => {
    closeTab(id || activeIdRef.current);
  }, [closeTab]);

  // ===== 闲置标签自动关闭巡检（设置约束 autoCloseIdleTabs / idleCloseMinutes）=====
  // 仅 webview 引擎模式生效（cloak/camoufox 的标签有自己的生命周期管理，不受本巡检影响）；
  // 每 30s 巡检一次：存在「非激活」且「lastActivity 超过 idleCloseMinutes」的标签 → closeTab。
  // 安全护栏：不关激活标签、标签总数 ≤1 不关、用户未开启时不注册定时器。
  useEffect(() => {
    if (!config0.autoCloseIdleTabs) return;
    if (config0.engineMode !== 'webview') return;
    const thresholdMs = Math.max(1, Number(config0.idleCloseMinutes) || 5) * 60_000;
    const timer = setInterval(() => {
      const list = tabsRef.current;
      if (list.length <= 1) return;
      const now = Date.now();
      for (const t of list) {
        if (t.id === activeIdRef.current) continue; // 不关当前激活标签
        if (t.kind === 'main') continue; // 采集岗位主标签固定化，永不自动关闭
        const last = lastActivityRef.current[t.id];
        if (last != null && now - last > thresholdMs) {
          closeTab(t.id);
          break; // 列表已变化，下一个巡检轮次再处理其余
        }
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [config0.autoCloseIdleTabs, config0.engineMode, config0.idleCloseMinutes, closeTab]);

  const hasTab = useCallback((id: string) => {
    return tabsRef.current.some((t) => t.id === id);
  }, []);

  const isPreloadReady = useCallback((id: string) => {
    const tabId = id || tabsRef.current.find((t) => t.kind === 'main')?.id || tabsRef.current[0]?.id;
    return Boolean(tabId && preloadReady.current[tabId]);
  }, []);

  const isLoading = useCallback((id: string) => {
    const tabId = id || tabsRef.current.find((t) => t.kind === 'main')?.id || tabsRef.current[0]?.id;
    return Boolean(tabId && loadingTabsRef.current.has(tabId));
  }, []);

  const getMainTabId = useCallback(() => {
    return tabsRef.current.find((t) => t.kind === 'main')?.id || tabsRef.current[0]?.id || '';
  }, []);

  const getDetailTabIds = useCallback(() => {
    return tabsRef.current.filter((t) => t.kind === 'detail').map((t) => t.id);
  }, []);

  /**
   * `boss-api` 通道的**目标标签**选择（唯一入口，禁止再写 `tabsRef.current[0]` 兜底）。
   *
   * 为什么不能默认「第一个标签」：该通道在 preload 里用**相对路径**请求 BOSS 官方 wapi
   * （`fetch('/wapi/zpgeek/…')`），相对路径按**标签自身的 origin** 解析 —— 落到智联 / 猎聘 /
   * 前程无忧标签上会打到这些域名的同名路径，只能得到 404 / HTML，上层看到的永远是
   * 「岗位列表获取失败」，无法归因为「选错标签」（issue #30）。
   *
   * 优先级：显式 tabId → BOSS 主标签 → 任一 BOSS 标签 → 主标签 → 首个标签（存量兜底）。
   */
  const bossApiTabId = useCallback((tabId?: string): string => {
    if (tabId) return tabId;
    const list = tabsRef.current;
    const isBoss = (t: { url: string }) => resolvePlatform(t.url) === 'boss';
    const pick =
      list.find((t) => t.kind === 'main' && isBoss(t)) ||
      list.find(isBoss) ||
      list.find((t) => t.kind === 'main') ||
      list[0];
    return pick?.id || '';
  }, []);

  // ===== BOSS 官方 API（promise 化）=====
  const bossApi = useCallback((action: string, params: Record<string, any> = {}, tabId?: string): Promise<any> => {
    const tabIdToUse = bossApiTabId(tabId);
    // 无标签时立即回错：旧实现会把请求发往空 id 再白等 16s 超时，用户/agent 都看不出真实原因
    if (!tabIdToUse) return Promise.resolve({ error: '无可用标签页（请先在内置浏览器打开 BOSS 页面）' });
    return new Promise((resolve) => {
      const seq = String((seqRef.current += 1));
      const timer = setTimeout(() => {
        if (apiResolvers.current.has(seq)) {
          apiResolvers.current.delete(seq);
          apiTimers.current.delete(seq);
          resolve({ error: 'boss-api 超时（15s）' });
        }
      }, 16000);
      apiTimers.current.set(seq, timer);
      apiResolvers.current.set(seq, (payload: any) => { clearTimeout(timer); apiTimers.current.delete(seq); resolve(payload); });
      sendInTab(tabIdToUse, 'boss-api', { seq, action, params });
    });
  }, [sendInTab, bossApiTabId]);

  // ===== 控制桥所需：webview 只读探索 / 半自动预填 / 全自动投递（经 browserRegistry 暴露给 controlRuntime）=====
  // 与 bossApi 相同的 seq 关联回执：由 preload 在 page-read/prefill-greeting 通道回传结果。
  const cmdOnce = useCallback((channel: string, args: Record<string, any>, timeoutMs = 15000, tabId?: string) => {
    return new Promise<any>((resolve) => {
      const id = tabId || activeIdRef.current || tabsRef.current[0]?.id || '';
      if (!id) return resolve({ error: '无可用标签页' });
      const seq = String((seqRef.current += 1));
      const timer = setTimeout(() => {
        if (apiResolvers.current.has(seq)) {
          apiResolvers.current.delete(seq);
          apiTimers.current.delete(seq);
          resolve({ error: `${channel} 超时（${timeoutMs}ms）` });
        }
      }, timeoutMs);
      apiTimers.current.set(seq, timer);
      apiResolvers.current.set(seq, (payload: any) => { clearTimeout(timer); apiTimers.current.delete(seq); resolve(payload); });
      sendInTab(id, channel, { seq, ...args });
    });
  }, [sendInTab]);

  const readPage = useCallback((tabId?: string) => cmdOnce('page-read', {}, 15000, tabId), [cmdOnce]);
  // 页面就绪事实探测：短超时（6s）——探测失败本身也是有效信息（preload 未就绪）
  const pageStatus = useCallback((tabId?: string) => cmdOnce('page-status', {}, 6000, tabId), [cmdOnce]);

  // ===== 非 BOSS 平台「一键投递」：新标签页 DOM 投递（promise 通道，终态经 platform-apply-result）=====
  // 为该平台新建 detail 标签打开岗位详情 → 等页面可用 → 下发 platform-apply；
  // 终态由 webview.cjs 经 platform-apply-result 回传（复用 seqRef/apiResolvers）。
  //
  // 就绪判定口径与采集侧 waitTabReady 对齐：宿主标记（preload-ready / 加载遮罩）**只作参考**，
  // 以「页面自身事实」（page-status 探测有响应）为权威。原实现只信宿主标记 `isPreloadReady`，
  // 一旦该标记因任何原因未置位（详见 handleRegister 上方「身份稳定 ref 回调」的根因说明），
  // 就会把「页面 2s 内早已可用」误判成「详情页加载超时」——本次报告的智联投递失败即此。
  const platformApply = useCallback(
    (url: string, platform: JobPlatform, job: any, greeting = ''): Promise<{ ok: boolean; stage: string; external?: boolean; code?: number; message?: string; error?: string; tabId?: string; needsReview?: boolean }> =>
      new Promise((resolve) => {
        const tabId = openInNewTab(url, PLATFORM_META[platform]?.label || '岗位投递', 'detail');
        if (!tabId) {
          // 白名单拦截 / 标签上限：旧实现拿到空 tabId 会静默等到超时，这里直接给出真实原因
          resolve({ ok: false, stage: 'failed', error: '未创建投递标签页（网址不在白名单内或标签数已达上限）' });
          return;
        }
        const startedAt = Date.now();
        const start = () => {
          const seq = String((seqRef.current += 1));
          const timer = setTimeout(() => {
            if (apiResolvers.current.has(seq)) {
              apiResolvers.current.delete(seq);
              // 猎聘 chat 口径要在会话里完成「填入招呼语 → 可信点击发送 → 确认新增气泡」，
              // 26s 不够用；超时后一律交人工核对，绝不猜成功。
              resolve({ ok: false, stage: 'failed', error: '投递结果未在规定时间内确认，请人工核对', needsReview: platform === 'liepin', tabId });
            }
          }, platform === 'liepin' ? 55000 : 26000);
          apiResolvers.current.set(seq, (payload: any) => {
            clearTimeout(timer);
            resolve({ ...(payload || {}), tabId });
          });
          sendInTab(tabId, 'platform-apply', {
            seq,
            platform,
            job,
            greeting,
            externalApplyHints: PLATFORM_META[platform]?.externalApplyHints || [],
          });
        };
        void (async () => {
          let lastProbe: any = null;
          let preloadFlag = false;
          let overlay = false;
          while (aliveRef.current && Date.now() - startedAt < APPLY_PAGE_READY_MS) {
            await sleep(300);
            if (!aliveRef.current) break;
            preloadFlag = isPreloadReady(tabId);
            overlay = isLoading(tabId);
            if (preloadFlag && !overlay) { start(); return; } // 快路径：宿主标记齐全，不额外探测
            const st = await pageStatus(tabId);
            if (st && !st.error) {
              lastProbe = st;
              // 探测有响应 ⇒ preload 已注入（比宿主标记更可靠）；文档已解析（非 loading）且正文成形
              const usable = String(st.readyState || '') !== 'loading'
                && (Number(st.bodyLen) > 200 || Number(st.cards) > 0);
              // 页面已可用但遮罩状态没收敛：宽限 2s 后按页面事实放行（遮罩只是观感，不影响页内 DOM 动作）
              if (usable && (!overlay || Date.now() - startedAt > 2000)) { start(); return; }
            }
          }
          resolve({
            ok: false,
            stage: 'failed',
            error: aliveRef.current
              ? `详情页加载超时（preload ${preloadFlag ? '就绪' : '未就绪'}，加载遮罩 ${overlay ? '未收敛' : '已隐藏'}${describeApplyProbe(lastProbe)}）`
              : '组件已卸载 / 标签页已关闭，投递探测中止',
            tabId,
          });
        })();
      }),
    [openInNewTab, isPreloadReady, isLoading, sendInTab, pageStatus],
  );

  // ===== 暴露 apiRef（多标签版本）=====
  // 位置要求：必须在 pageStatus / cmdOnce 等成员定义之后（否则 TDZ 报错）
  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = {
      send,
      loadURL,
      closeTab: closeTabById,
      openInNewTab,
      openEngineTab,
      loadURLInTab,
      sendInTab,
      hasTab,
      isPreloadReady,
      isLoading,
      getMainTabId,
      getDetailTabIds,
      bossApi,
      platformApply,
      pageStatus,
      readPage,
      getActiveTabId: () => activeIdRef.current || '',
      getFirstTabId: () => tabsRef.current[0]?.id || '',
      // 多平台采集入口复用标签：优先 main 标签（detail 标签会被空闲回收），其次任意同平台标签
      findTabByPlatform: (platform: JobPlatform) => {
        const list = tabsRef.current;
        const main = list.find((t) => t.kind === 'main' && resolvePlatform(t.url) === platform);
        return (main || list.find((t) => resolvePlatform(t.url) === platform))?.id || '';
      },
    };
  }, [apiRef, send, loadURL, closeTabById, openInNewTab, openEngineTab, loadURLInTab, sendInTab, hasTab, isPreloadReady, isLoading, getMainTabId, getDetailTabIds, bossApi, platformApply, pageStatus, readPage]);
  const prefillGreeting = useCallback((greeting: string) => cmdOnce('prefill-greeting', { greeting }, 20000), [cmdOnce]);
  const runDomDump = useCallback((tabId?: string) => {
    sendInTab(tabId || '', 'webview-command', { action: 'dom-dump' });
    return { ok: true, note: '已触发 DOM 诊断（结果见日志区）' };
  }, [sendInTab]);
  const sendApply = useCallback((payload: Record<string, any> = {}): Promise<BrowserApplyOutcome> => {
    const id = activeIdRef.current || tabsRef.current[0]?.id || '';
    if (!id) return Promise.resolve({ ok: false, accepted: false, sent: false, reason: '无可用标签页' });
    if (!sendInTab(id, 'start-apply', payload)) {
      return Promise.resolve({ ok: false, accepted: false, sent: false, reason: '当前标签页不可用，投递请求未派发' });
    }
    // domApply 自带招呼语非空/外部网申跳过/气泡确认/风控即停；触发后结果经 apply-stage 回传。
    // Electron 的 send() 只确认请求已派发；真实发送结果仍以 preload verify_result 为准。
    return Promise.resolve({ ok: true, accepted: true, sent: null, hint: '已派发自动投递请求，发送结果见 apply-stage/日志；首次成功会自动暂停验收' });
  }, [sendInTab]);

  // ===== 通用 UI 接管（ui-eval）：对 webview 页面执行白名单 DOM 操作（query/click/type/scroll）=====
  const uiExec = useCallback(
    (op: 'query' | 'click' | 'type' | 'scroll', args: Record<string, any> = {}, timeoutMs = 10000, tabId?: string) =>
      cmdOnce('ui-eval', { op, ...args }, timeoutMs, tabId),
    [cmdOnce]
  );

  // ===== 把浏览器句柄注册进全局注册表（供 controlRuntime 只读探索 / 投递动作）=====
  useEffect(() => {
    registerBrowser({
      mode: 'webview',
      activeTab: () => {
        const t = tabsRef.current.find((x) => x.id === activeIdRef.current) || tabsRef.current[0];
        if (!t) return null;
        return { ...t, active: t.id === activeIdRef.current };
      },
      tabs: () => tabsRef.current.map((t) => ({ ...t, active: t.id === activeIdRef.current })),
      loadURL: (url, tabId) => {
        const id = tabId || tabsRef.current.find((t) => t.kind === 'main')?.id || activeIdRef.current || '';
        if (id) loadURLInTab(id, url);
      },
      joblist: (q, city, page, pageSize, platform) => {
        // 平台路由：`joblist` 只有 BOSS 官方 wapi 一种实现（preload 用相对路径打 /wapi/zpgeek/…，
        // 按标签 origin 解析）。非 BOSS 平台**当场回错**，绝不静默发到别的平台标签 ——
        // 打到智联 / 猎聘 origin 只会得到 404 / HTML，上层只能看到「获取失败」（issue #30）。
        if (platform && platform !== 'boss') {
          return Promise.resolve({
            error:
              `browserSearch 仅支持 BOSS 官方 joblist 接口；` +
              `${PLATFORM_META[platform]?.label || platform} 没有同源列表接口，` +
              '多平台岗位请在内置浏览器按平台标签走「可视化采集」',
          });
        }
        return bossApi('joblist', { query: q, city, page, pageSize });
      },
      jobCard: (jid) => bossApi('jobCard', { encryptJobId: jid }),
      readPage,
      domDump: runDomDump,
      prefillGreeting,
      sendApply,
      uiExec,
    });
    return () => unregisterBrowser();
  }, [loadURLInTab, bossApi, readPage, runDomDump, prefillGreeting, sendApply, uiExec]);

  const setAutoAssist = useAppStore((s) => s.setAutoAssist);
  const autoAssist = useAppStore((s) => s.autoAssist);
  const updateActiveUrl = useCallback((url: string) => {
    // 地址栏编辑只更新当前激活标签 URL（用户操作）
    const tabId = activeIdRef.current;
    if (tabId) patchTab(tabId, { url });
  }, [patchTab]);

  // ===== 导航按钮处理函数 =====
  const handleGoBack = useCallback(() => {
    const tab = activeTab;
    if (!tab || !tab.canGoBack) return;
    const el = webviewEls.current[tab.id];
    // 走 preload 的 History API（history.back），兼容 SPA pushState 导航；
    // 原生 el.goBack() 只认整页导航，在 BOSS 这类 SPA 内无效。
    if (el) {
      try { el.send('spa-back'); } catch {}
    }
  }, [activeTab]);

  const handleGoForward = useCallback(() => {
    const tab = activeTab;
    if (!tab || !tab.canGoForward) return;
    const el = webviewEls.current[tab.id];
    if (el) {
      try { el.send('spa-forward'); } catch {}
    }
  }, [activeTab]);

  const handleReload = useCallback(() => {
    const tab = activeTab;
    if (!tab) return;
    const el = webviewEls.current[tab.id];
    if (el) {
      try { el.reload(); } catch {}
    }
  }, [activeTab]);

  const handleOpenExternal = useCallback(() => {
    const tab = activeTab;
    if (tab?.url) {
      electronApi.external.open(tab.url);
    }
  }, [activeTab]);

  // ===== 关闭 detail 标签（X 按钮）=====
  const handleCloseTab = useCallback((tabId: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    closeTab(tabId);
  }, [closeTab]);

  return (
    <div className="workbench-browser">
      {/* ===== 标签栏（多标签：main 永存，detail 自动关闭） ===== */}
      <div className="browser-tabs-strip">
        <div className="browser-tabs-list" role="tablist" aria-label="Browser tabs">
          {tabs.map((t) => (
            <div
              key={t.id}
              role="tab"
              aria-selected={t.id === activeId}
              tabIndex={t.id === activeId ? 0 : -1}
              className={'browser-tab' + (t.id === activeId ? ' is-active' : '') + (t.kind === 'detail' ? ' is-detail' : '')}
              onClick={() => activateTab(t.id)}
              onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activateTab(t.id); } }}
              title={(t.title || t.url) + (t.kind === 'detail' ? '（沟通详情，完成后自动关闭）' : '')}
            >
              <span className="browser-tab-title">{t.title || 'BOSS直聘'}</span>
              <button
                type="button"
                className="browser-tab-close"
                aria-label="关闭标签"
                title={t.kind === 'detail' ? '关闭详情标签' : '关闭标签（至少保留一个）'}
                onClick={(e) => handleCloseTab(t.id, e)}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <CloseOutlined />
              </button>
            </div>
          ))}
        </div>
        <Tooltip title="新标签页">
          <Select
            size="small"
            style={{ width: 112 }}
            value={newTabPlatform}
            onChange={(v) => setNewTabPlatform(v as NewTabSelection)}
            options={[
              { value: NEW_TAB_PAGE_URL, label: '空白标签页' },
              ...enabledPlatforms.map((p) => ({ value: p, label: PLATFORM_META[p].label })),
            ]}
          />
          <Button size="small" type="text" icon={<PlusCircleOutlined />} onClick={addTab} aria-label="新标签页" />
        </Tooltip>
      </div>

      {/* ===== 浏览器工具栏 ===== */}
      <div className="browser-bar">
        <Tooltip title="后退">
          <Button
            size="small"
            type="text"
            disabled={!activeTab?.canGoBack}
            onClick={handleGoBack}
            icon={<ArrowLeftOutlined />}
          />
        </Tooltip>
        <Tooltip title="前进">
          <Button
            size="small"
            type="text"
            disabled={!activeTab?.canGoForward}
            onClick={handleGoForward}
            icon={<ArrowRightOutlined />}
          />
        </Tooltip>
        <Tooltip title="刷新">
          <Button
            size="small"
            type="text"
            onClick={handleReload}
            icon={<ReloadOutlined />}
          />
        </Tooltip>
        <Tooltip title="在系统浏览器中打开">
          <Button size="small" type="text" icon={<ExportOutlined />} onClick={handleOpenExternal} />
        </Tooltip>
        <Input
          size="small"
          value={activeTab?.url || ''}
          onChange={(ev) => updateActiveUrl(ev.target.value)}
          onPressEnter={() => activeTab && userNavigate(activeTab.url)}
          placeholder="输入网址后回车"
          prefix={<span style={{ fontSize: 11, opacity: 0.6 }}>链接</span>}
        />
        <Button size="small" type="primary" onClick={() => activeTab && userNavigate(activeTab.url)}>前往</Button>
        <Tooltip title="把当前页面加入投递任务">
          <Button
            size="small"
            icon={<PlusCircleOutlined />}
            onClick={() => activeTab && onJoinTask?.({ url: activeTab.url, title: activeTab.title })}
          >
            加入任务
          </Button>
        </Tooltip>
        <Tooltip title={autoAssist ? '点击暂停投递引擎' : '启动投递引擎，开始投递队列中的岗位'}>
          <Button
            size="small"
            type={autoAssist ? 'primary' : 'default'}
            icon={<ThunderboltOutlined />}
            onClick={() => setAutoAssist(!autoAssist)}
          >
            {autoAssist ? '暂停投递' : '开始投递'}
          </Button>
        </Tooltip>
      </div>

      {/* ===== webview 视口 ===== */}
      <div ref={viewportRef} className="browser-viewport">
        {tabs.map((t) => {
          // 空白标签页（便签页）：React 渲染的白名单快捷页，无 <webview>
          if (t.kind === 'main' && t.url === NEW_TAB_PAGE_URL) {
            return (
              <div key={t.id} className={'browser-pane browser-pane-newtab' + (t.id === activeId ? ' is-active' : '')}>
                <BrowserNewTabPage
                  groups={newTabGroups}
                  onOpenSite={(site) => loadURLInTab(t.id, site.homeUrl)}
                  onNavigate={(raw) => userNavigate(raw, t.id)}
                />
              </div>
            );
          }
          const isLoading = loadingTabs.has(t.id);
          const isFading = fadingTabs.has(t.id);
          // 加载动画按「标签当前 URL」所在平台动态展示（默认 BOSS，未知域名自动回退）
          const pf = resolvePlatform(t.url);
          const pfMeta = PLATFORM_META[pf] || PLATFORM_META.boss;
          const pfPalette = PLATFORM_CHIP_PALETTE[pfMeta.chipKey] || PLATFORM_CHIP_PALETTE.brand;
          const pfColor = pfPalette.fg;
          return (
            <div key={t.id} className={'browser-pane' + (t.id === activeId ? ' is-active' : '')}>
              {/* ⚠️ 核心红线约束：<webview> 元素必须保持 display: flex 容器级联，严禁行内或 CSS 设置 display: block */}
              {/* ⚠️ ref 必须是「身份稳定」的 tabRef(t.id)，**禁止改回行内箭头** `ref={(el) => handleRegister(t.id, el)}`：
                  行内箭头每次渲染都是新引用 → 反复 detach/attach → 每次重渲染抹掉 preloadReady → 非 BOSS 一键投递恒报「详情页加载超时」。
                  配套铁律：handleRegister 内部**禁止**把 `callbacksRef.current` 一次性存成常量（那会把 BOSS 工作台投递的 apply-stage 全量冻死，见 handleRegister / tabRef 两处注释）。 */}
              <webview
                ref={tabRef(t.id)}
                preload={WEBVIEW_PRELOAD}
                partition="persist:bossclaw"
                // backgroundThrottling=no：工作台切到其它模块时隐藏但保持挂载，
                // 禁用 Chromium 后台节流，保证采集/投递的 guest 页 setTimeout/rAF 全速运行
                //
                // ⚠️ sandbox=no 为**硬约束，不可改为 yes**（已评估）：
                //   electron/preload/webview.cjs 依赖本地 `require('./platform-adapters.cjs')` /
                //   `require('./humanize.cjs')`；沙箱化 preload 只允许 `require('electron')`，
                //   本地相对 require 会被禁 → 采集/投递 preload 全废。
                //   风险与补偿：guest 承载第三方站点且注入 preload 运行在非沙箱上下文，一旦 Chromium
                //   漏洞被利用影响面更大。补偿措施 = 渲染层 navigate/openExternal 均走
                //   browserWhitelist.ts 白名单 + 主进程 guest setWindowOpenHandler；宿主主窗口
                //   （mainWindow.webContents）仍保持默认沙箱。彻底收敛需把 preload 依赖打包内联，属待办。
                webpreferences="sandbox=no, backgroundThrottling=no"
                src={t.url}
              />
              {/* 加载中遮罩：仅在 active 标签且正在加载时可见，避免影响其他标签。
                  采集期间由 overlaySuppressed 抑制——遮罩会盖住可视化采集的滚动/高亮动画。 */}
              {t.id === activeId && !overlaySuppressed && (isLoading || isFading) && (
                <div
                  className={
                    'browser-loading-overlay' +
                    (isFading && !isLoading ? ' is-fading' : '')
                  }
                  aria-hidden="true"
                >
                  {/* 平台徽标 + 品牌色环绕转圈：按当前加载的平台动态取色/命名 */}
                  <div className="browser-loading-stage">
                    <span
                      className="browser-loading-ring"
                      style={{ borderColor: pfColor + '2e', borderTopColor: pfColor }}
                    />
                    <span
                      className="browser-loading-badge"
                      style={{ background: pfColor, boxShadow: `0 4px 14px ${pfColor}40` }}
                    >
                      {platformShort(pf)}
                    </span>
                  </div>
                  <span className="browser-loading-text">
                    正在加载 <span style={{ color: pfColor, fontWeight: 600 }}>{pfMeta.label}</span>…
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* ===== 右键「查看网页源码」Modal：主进程回传 outerHTML，本页弹窗展示（不跳新标签页）===== */}
      <Modal
        open={Boolean(srcModal)}
        onCancel={() => setSrcModal(null)}
        footer={null}
        width={960}
        title={
          <span style={{ fontSize: 13 }}>
            网页源码{srcModal?.url ? ` · ${srcModal.url.replace(/^https?:\/\//, '').slice(0, 80)}` : ''}
          </span>
        }
        styles={{ body: { padding: 12 } }}
      >
        {srcModal && (
          <div className="view-source-wrap">
            {srcModal.html ? (
              <>
                <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'flex-end' }}>
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => {
                      const html = srcModal?.html || '';
                      if (!html) return;
                      Promise.resolve(electronApi.ipc.invoke('jc:clipboard-write', html)).then((r: any) => {
                        if (r?.ok) message.success('源码已复制到剪贴板');
                        else message.error('复制失败');
                      });
                    }}
                  >
                    复制源码
                  </Button>
                </div>
                <pre
                  style={{
                    maxHeight: '62vh',
                    overflow: 'auto',
                    background: '#f6f8fa',
                    border: '1px solid #e5e6eb',
                    borderRadius: 6,
                    padding: 12,
                    fontSize: 12,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    margin: 0,
                  }}
                >
                  {srcModal.html}
                </pre>
              </>
            ) : (
              <div className="soft-block" style={{ padding: 24, textAlign: 'center' }}>
                源码获取失败{srcModal.error ? `：${srcModal.error}` : ''}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
