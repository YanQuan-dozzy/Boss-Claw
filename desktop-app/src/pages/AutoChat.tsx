/**
 * 【主模块：自动沟通】导航 key = 'autochat'（浏览器自动化批量代投，模块级单例跨页持久运行）
 * 子模块：
 * - 页头状态栏（执行模式 / 隐身引擎就绪 / 风控冷却 三个 status-pill）
 * - 隐身引擎投递控制卡（开始批量沟通 / 停止 / 检测状态 + 待沟通/已沟通/失败指标 + 各平台登录态与扫码登录 autochat-platform-grid）
 * - 待沟通岗位队列卡（job-card 列表：平台/岗位/优先级/状态，招呼语可编辑，选中进行沟通；
 *   已沟通岗位默认收起，可展开查看并逐条删除，避免长期累积把待沟通岗位挤出可视区）
 * - 沟通与附件设置卡（打招呼语非空红线、附件开关与水印、图片简历上传、AI 跟聊监听开关）
 * - 沟通信息卡（AI 跟聊引用：薪资期望/面试时间/到岗时间等人工填写）
 * - 防封号节奏限制卡（岗位间隔 / 每分动作 / 冷却 / 每日上限等 Rate Limit）
 */
import { useEffect, useState, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import {
  Alert, Button, Card, Input, InputNumber, Modal, Space, Switch, Tag, Tooltip, Typography, Upload, message, Progress,
} from 'antd';
import {
  MessageOutlined, QrcodeOutlined,
  ReloadOutlined, SafetyCertificateOutlined, StopOutlined, DeleteOutlined,
  UploadOutlined, CheckOutlined, CaretRightOutlined,
  LockOutlined, EyeOutlined, PictureOutlined, FileTextOutlined,
  UsergroupAddOutlined, FieldTimeOutlined,
  ThunderboltOutlined, HourglassOutlined, PlusOutlined, CodeOutlined,
  RobotOutlined, SyncOutlined,
  ClockCircleOutlined, CoffeeOutlined, InfoCircleOutlined, DesktopOutlined,
} from '@ant-design/icons';
import { ChevronDown } from '@/components/ChevronDown';
import GreetingEditor from '@/components/GreetingEditor';
import { useShallow } from 'zustand/react/shallow';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useAutoChatStore } from '@/store/useAutoChatStore';
import {
  camoufoxStatus, camoufoxLogin, camoufoxLogout, camoufoxView,
  type CamoufoxStatus,
} from '@/lib/bossclaw/camoufox';
import { electronApi } from '@/lib/electronApi';
import {
  isLockedOut, cooldownRemaining, SAFETY_LIMITS,
} from '@/lib/bossclaw/safety';
// 活跃时段 / 批次休息默认值（唯一权威在 activityWindow.ts；此处仅作 UI 兜底，避免 `??` 处写字面量）
import { DEFAULT_ACTIVE_HOURS, DEFAULT_BATCH_REST } from '@/lib/bossclaw/activityWindow';
import { rerankPending } from '@/lib/bossclaw/priority';
import { shouldPreferStealthChannel } from '@/lib/bossclaw/engineRouting';
import { isDeliveryClaimed } from '@/lib/bossclaw/deliveryLock';
import { cleanTitle, cleanSalary, formatMetaLine } from '@/lib/bossclaw/jobDisplay';
import { getErrorMessage } from '@/lib/bossclaw/helpers';
import { PLATFORM_META, PLATFORM_IDS, platformLabel, platformEnabled, sortedEnabledPlatforms, type JobPlatform } from '@/lib/bossclaw/platforms';
import type { PendingItem, ImageResume } from '@/lib/bossclaw/types';
// 长列表窗口化：已沟通岗位可累积上千条，首屏只渲染前 N 张、滚到底自动增量
import { useListWindow } from '@/lib/hooks';
import { sliceWindow, windowLabel } from '@/lib/listWindow';
import { EmptyState } from '@/components/feedback';
import { ChatLogPanel } from '@/components/ChatLogPanel';
import PlatformChip from '@/components/PlatformChip';
import ProgressStageSelect from '@/components/ProgressStageSelect';

const { Text, Paragraph } = Typography;

// 图片简历上限：张数与单张体积。放在模块级 —— 写在组件体内会让每个读取它的 useCallback
// 依赖一个「每渲染都新建的绑定」，既触发 exhaustive-deps，也让回调无谓重建。
const MAX_IMAGE_RESUMES = 4;
const MAX_IMAGE_BYTES = 1024 * 1024;

const STATUS_TAG: Record<string, { color: string; label: string }> = {
  pending: { color: 'gold', label: '待确认' },
  approved: { color: 'processing', label: '待沟通' },
  approved_queue: { color: 'cyan', label: '沟通中' },
  opened: { color: 'geekblue', label: '已打开' },
  failed: { color: 'error', label: '失败' },
  sent: { color: 'success', label: '已沟通' },
  skipped: { color: 'default', label: '已跳过' },
  ignored: { color: 'default', label: '已忽略' },
};

/** 会话身份归一：去全部空白 + 转小写（通知聚焦、会话匹配共用同一口径） */
function normConvKey(v: unknown): string {
  return String(v || '').replace(/\s+/g, '').toLowerCase();
}

export default function AutoChat() {
  // ===== Store 订阅（按字段选择并使用 useShallow 避免全量重渲染） =====
  const pending = useDataStore(useShallow((s) => s.pending));
  const updatePending = useDataStore((s) => s.updatePending);
  const chatLogs = useRuntimeLogsStore(useShallow((s) => s.chatLogs));
  const clearChatLogs = useRuntimeLogsStore((s) => s.clearChatLogs);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const recomputeStats = useDataStore((s) => s.recomputeStats);
  const removePending = useDataStore((s) => s.removePending);
  const imageResumes = useDataStore(useShallow((s) => s.imageResumes));
  const addImageResume = useDataStore((s) => s.addImageResume);
  const removeImageResume = useDataStore((s) => s.removeImageResume);
  const storeCommunicationInfo = useDataStore((s) => s.communicationInfo);
  const setCommunicationInfo = useDataStore((s) => s.setCommunicationInfo);
  const setPending = useDataStore((s) => s.setPending);
  const profile = useDataStore((s) => s.profile);

  const config = useSettingsStore(useShallow((s) => s.config));
  const setConfig = useSettingsStore((s) => s.setConfig);

  // ===== 自动沟通后台引擎（全局持久：切页仍继续运行，工作台新批准岗位自动加入）=====
  const chatRunning = useAutoChatStore((s) => s.chatRunning);
  const activeChatId = useAutoChatStore((s) => s.activeChatId);
  const watchRunning = useAutoChatStore((s) => s.watchRunning);
  const watchActiveId = useAutoChatStore((s) => s.watchActiveId);
  const conversationFocus = useAutoChatStore((s) => s.conversationFocus);
  const clearConversationFocus = useAutoChatStore((s) => s.clearConversationFocus);
  const progress = useAutoChatStore((s) => s.progress);
  const chatOne = useAutoChatStore((s) => s.chatOne);
  const start = useAutoChatStore((s) => s.start);
  const setWatch = useAutoChatStore((s) => s.setWatch);
  const stop = useAutoChatStore((s) => s.stop);

  // ===== Camoufox 隐身引擎状态 =====
  const [cfx, setCfx] = useState<CamoufoxStatus | null>(null);
  const [cfxLoading, setCfxLoading] = useState(false);
  const cfxConfig = useMemo(
    () => config.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false },
    [config.camoufox]
  );

  // ===== 多平台适配：各平台 Camoufox 登录态（与设置页「招聘平台」联动，本模块独立验证）=====
  const [cfxPlatformLogin, setCfxPlatformLogin] = useState<Record<string, CamoufoxStatus | null>>({});
  const [cfxPlatformLogining, setCfxPlatformLogining] = useState<Record<string, boolean>>({});
  const refreshPlatformStatus = useCallback(async (p: string) => {
    try {
      const s = await camoufoxStatus(p);
      setCfxPlatformLogin((prev) => ({ ...prev, [p]: s }));
      return s;
    } catch {
      return null;
    }
  }, []);
  const isPlatformLoggedIn = useCallback((p: string): boolean => Boolean(cfxPlatformLogin[p]?.engine?.loggedIn), [cfxPlatformLogin]);

  useEffect(() => { recomputeStats(); }, [pending, recomputeStats]);

  const refreshCamoufox = useCallback(async (silent = false) => {
    if (!silent) setCfxLoading(true);
    // M-38：探测失败必须复位 loading（原实现无 catch，挂载时的 fire-and-forget 失败会让 cfxLoading 卡住）
    try {
      const s = await camoufoxStatus();
      setCfx(s);
      // 依赖安装中不算「不可用」，不自动关闭引擎开关。
      // Camoufox 模式下探活失败也保留用户选择：静默置 false 会让采集回退内置浏览器，
      // 用户会误以为隐身采集生效。真实原因由采集入口提示「引擎未就绪」。
      if (!s.ready && !s.installing && cfxConfig.enabled && config.engineMode !== 'camoufox') {
        setConfig({ camoufox: { ...cfxConfig, enabled: false } });
      }
      return s;
    } catch {
      /* 探测失败：保持上一次状态，不打断页面 */
      return null;
    } finally {
      if (!silent) setCfxLoading(false);
    }
  }, [cfxConfig, config.engineMode, setConfig]);

  // 页面挂载时静默刷新引擎状态：跨路由重挂载后 `cfx` 会被重置为 null，导致误显示「引擎未就绪」。
  // 后台已预热，此处会即时返回就绪。
  // 依赖刻意留空：refreshCamoufox 依赖 cfxConfig / engineMode，而它内部失败时会 setConfig 关掉增强，
  // 一旦把函数写进依赖，就会「探测 → 改配置 → 探测」自激。这里只要挂载时那一次。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { refreshCamoufox(true); }, []);
  // 多平台：挂载时加载各平台登录态
  useEffect(() => {
    PLATFORM_IDS.forEach((p) => refreshPlatformStatus(p));
  }, [refreshPlatformStatus]);

  // ===== 多平台：各平台扫码登录 / 退出 =====
  const onPlatformLogin = useCallback(async (p: string) => {
    setCfxPlatformLogining((prev) => ({ ...prev, [p]: true }));
    try {
      const r = await camoufoxLogin(180, cfxConfig.os, p);
      if (r.ok && r.loggedIn) message.success(`${platformLabel(p as JobPlatform)} 登录成功，会话 Cookie 已持久化`);
      else message.warning(r.message || r.error || '登录未完成（可能超时或取消）');
    } catch (e: unknown) {
      message.error(`登录失败：${getErrorMessage(e)}`);
    } finally {
      setCfxPlatformLogining((prev) => ({ ...prev, [p]: false }));
      refreshPlatformStatus(p);
    }
  }, [cfxConfig.os, refreshPlatformStatus]);

  const onPlatformLogout = useCallback(async (p: string) => {
    await camoufoxLogout(p);
    message.success(`${platformLabel(p as JobPlatform)} 已退出登录`);
    refreshPlatformStatus(p);
  }, [refreshPlatformStatus]);

  // ===== 图片简历管理 =====
  const onImageResumeFile = useCallback((file: File) => {
    if (imageResumes.length >= MAX_IMAGE_RESUMES) { message.warning(`最多保存 ${MAX_IMAGE_RESUMES} 张图片简历`); return; }
    if (!/image\/(jpeg|jpg|png)/.test(file.type || '')) { message.warning('仅支持 JPG / PNG 图片简历'); return; }
    if (file.size > MAX_IMAGE_BYTES) { message.warning('单张图片简历请控制在 1MB 以内'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      addImageResume({ id: `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, name: file.name, data: String(reader.result || ''), createdAt: Date.now() });
      message.success(`已添加图片简历：${file.name}`);
    };
    reader.onerror = () => message.error('图片读取失败');
    reader.readAsDataURL(file);
  }, [imageResumes.length, addImageResume]);

  // ===== 派生计算与队列过滤缓存 =====
  // 「已沟通」默认从队列收起：sent 是终态，长期累积会把待沟通岗位挤出可视区。
  // 需要查看或清理时用卡片右上角的「显示已沟通」展开（记录仍在工作台/任务进度里）。
  const [showSent, setShowSent] = useState(false);
  const queueItems = useMemo(() => {
    return rerankPending(pending, config)
      .filter((p) => ['pending', 'approved', 'approved_queue', 'opened', 'failed', 'sent'].includes(p.status))
      .filter((p) => showSent || p.status !== 'sent');
  }, [pending, config, showSent]);

  // 窗口化：已沟通（sent）长期累积可到上千条，全量挂载会让本卡滚动明显掉帧。
  // 口径与工作台一致（lib/listWindow.ts）；哨兵在卡内滚动容器里，滚到底才触发。
  const queueWindow = useListWindow(queueItems.length, showSent ? 'sent-on' : 'sent-off');
  const visibleQueueItems = useMemo(
    () => sliceWindow(queueItems, queueWindow.shown),
    [queueItems, queueWindow.shown]
  );

  const batchQueue = useMemo(() => {
    // 与后台引擎分工：本控制台只处理「已批准待沟通(approved)」与「已打开未发打招呼语(opened)」；
    // 投递中(approved_queue)归工作台「一键投递」，待确认(pending)不自动投递。
    // 按平台优先级（数字小=靠前）串行消费：完成 P1 平台全部 approved 才切下一个平台；
    // 已停用平台（设置页取消勾选）的岗位不进入批次。
    return rerankPending(pending, config).filter(
      (p) => (p.status === 'approved' || p.status === 'opened') && platformEnabled(config, String(p.job?.platform || 'boss') as JobPlatform)
    );
  }, [pending, config]);

  const queueCount = useMemo(
    () => pending.filter((p) => (p.status === 'approved' || p.status === 'opened') && platformEnabled(config, String(p.job?.platform || 'boss') as JobPlatform)).length,
    [pending, config]
  );
  const sentCount = useMemo(() => pending.filter((p) => p.status === 'sent').length, [pending]);
  const failedCount = useMemo(() => pending.filter((p) => p.status === 'failed').length, [pending]);
  // 「可批准的待确认」数（启用平台的 pending）：零已批准但有待确认时，「开始批量沟通」
  // 不再死禁用——点击走「批准全部并开始」确认框。
  const approvableCount = useMemo(
    () => pending.filter((p) => p.status === 'pending' && platformEnabled(config, String(p.job?.platform || 'boss') as JobPlatform)).length,
    [pending, config]
  );

  // ===== 队列岗位删除（全状态可删，仅「在途」拒删）=====
  // 此前只有「已沟通 / 失败」两态有删除按钮，待沟通/已打开/待确认没有出口。
  // 确认改用居中 Modal.confirm（Popconfirm 在系统「减少动画」下弹层停在屏幕外，点了毫无反馈）。
  // 删除仅移除本地记录，不影响已发出的消息与平台上的实际投递。
  const onDeleteQueueItem = useCallback((p: PendingItem) => {
    // 在途守卫 1：自动沟通引擎正在处理该岗位——删除后引擎收口会写一条已不存在的记录（状态与动作脱节）
    if (p.id === activeChatId) {
      message.warning('该岗位正在沟通中，请先停止批量沟通后再删除');
      return;
    }
    // 在途守卫 2：工作台投递引擎持有该岗位的共享投递锁（deliveryLock，两引擎同口径）
    if (isDeliveryClaimed(p.id, String(p.job?.platform || 'boss'))) {
      message.warning('该岗位正在投递中，请先暂停投递引擎后再删除');
      return;
    }
    Modal.confirm({
      title: `删除岗位记录「${cleanTitle(p.job?.title, p.job?.salary)}」？`,
      content: `仅删除本地记录（${STATUS_TAG[p.status]?.label || p.status}），不影响已发出的消息与平台上的实际投递；删除后相关计数同步减少。`,
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removePending(p.id);
        addLog('warn', `已删除岗位记录（${STATUS_TAG[p.status]?.label || p.status}）：${cleanTitle(p.job?.title, p.job?.salary)}${p.job?.company ? ` @ ${p.job.company}` : ''}`);
        message.success('已删除该岗位记录');
        recomputeStats();
      },
    });
  }, [activeChatId, addLog, recomputeStats, removePending]);

  // ===== 队列滚动展示：卡片撑满列高（底边与右列对齐），超出部分在容器内滚动 =====
  // 高度不再由 JS 量测卡片并按「固定 3 张」写死 max-height —— 那种做法一旦量到的卡片高度偏小
  // （例如 antd `Input.TextArea` 的 autoSize 在 passive 相位才生效，layout 相位读到的是未撑开的高度），
  // 队列区就被压到一张卡，差额全部变成卡底空白。现在布局交给 CSS：
  //   .autochat-main { contain: size }                 ← 行高只由右列决定，队列再长也不拉长整页
  //   .setting-card:last-child { flex: 1 1 0 }         ← 卡片撑满左列，底边与右列对齐
  //   .autochat-queue-scroll { flex: 1 1 auto }        ← 列表区吃掉卡内剩余高度（不留空白）
  // 这里只做一件事：探测列表是否真的溢出，用于决定底部「向下滚动查看全部」提示是否出现。
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const [queueScrollable, setQueueScrollable] = useState(false);

  useLayoutEffect(() => {
    const el = queueScrollRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      const over = el.scrollHeight > el.clientHeight + 1;
      setQueueScrollable((prev) => (prev === over ? prev : over));
    };
    measure();
    // 补一次下一帧复测：autoSize（passive 相位）晚于本 effect（layout 相位），首测可能还没撑开
    raf = window.requestAnimationFrame(measure);
    // 卡片高度随招呼语行数 / 失败提示变化，逐个监听卡片尺寸以便跟随判定
    const ro = new ResizeObserver(measure);
    Array.from(el.children).forEach((c) => ro.observe(c as HTMLElement));
    window.addEventListener('resize', measure);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [queueItems]);

  // 通知点击 → 聚焦会话（HR 回复提醒）：滚动到对应岗位卡，并在 10 秒后自动撤掉高亮。
  // 依赖 queueItems.length：通知点击时队列可能还没渲染完（刚切到本页），列表就位后要再试一次。
  useEffect(() => {
    if (!conversationFocus) return;
    // 通知一定来自「已沟通」会话：先展开已沟通，否则高亮目标被默认收起，点击后看起来没反应。
    // showSent 变化会改变 queueItems.length，下面的依赖会再跑一次并完成滚动。
    setShowSent(true);
    const el = queueScrollRef.current?.querySelector<HTMLElement>('.job-card.is-focus');
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    // 高亮只是「我刚提醒的是这条」，不需要常驻；用户没动过也该自己消失，避免被当成运行态高亮
    const timer = window.setTimeout(() => clearConversationFocus(), 10_000);
    return () => window.clearTimeout(timer);
  }, [conversationFocus, queueItems.length, clearConversationFocus]);

  const handleStartBatch = useCallback(async () => {
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return; }
    if (isLockedOut(config)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(config) / 60000)} 分钟），暂不能自动沟通`);
      return;
    }
    const st = await camoufoxStatus();
    setCfx(st); // 顺带把页头/平台卡状态校准到最新，避免旧状态继续误导
    if (!st.ready) {
      message.warning('隐身引擎未就绪：' + (st.message || '请先下载 Camoufox 隐身引擎内核（暂未下载）'));
      return;
    }
    // 批量只消费「已批准」岗位；待确认岗位在此页没有批准入口（工作台才有）——
    // 二者都空才是真没岗位；只有待确认时给一条显式路径：确认框内批准并开始。
    const waitingApprove = pending.filter((p) => p.status === 'pending' && platformEnabled(config, String(p.job?.platform || 'boss') as JobPlatform));
    if (!batchQueue.length && !waitingApprove.length) {
      message.info('没有待沟通的岗位（请先在工作台采集岗位并确认）');
      return;
    }
    if (!batchQueue.length) {
      // 前置闸（引擎就绪/登录）先于批准流程：闸不过只提示原因，不动队列状态。
      const involved0 = [...new Set(waitingApprove.map((p) => String(p.job?.platform || 'boss')))];
      for (const pf of involved0) {
        if (pf === 'boss') {
          if (!st.engine?.loggedIn) { message.warning('BOSS 未登录或登录态已失效：请先在上方「BOSS 直聘」卡片扫码登录后再启动'); return; }
          continue;
        }
        let pst = cfxPlatformLogin[pf];
        if (!pst) pst = await refreshPlatformStatus(pf);
        if (!pst?.engine?.loggedIn) { message.warning(`平台「${platformLabel(pf as JobPlatform)}」未登录，请先在下方扫码登录后再启动`); return; }
      }
      Modal.confirm({
        title: `待沟通队列为空：${waitingApprove.length} 个岗位还在「待确认」`,
        content: '批量沟通只处理已批准的岗位。点击下方按钮将批准全部待确认岗位（缺招呼语的会留在待确认）并立即开始批量沟通。',
        okText: '批准全部并开始',
        cancelText: '取消',
        onOk: () => {
          // 与工作台「批量确认」同口径：无招呼语者不入队（保持待确认），不静默兜底
          const noGreeting: string[] = [];
          const approvedIds = new Set(
            waitingApprove
              .filter((p) => {
                const g = String(p.deliveryGreeting || p.analysis?.greeting || '').trim();
                if (!g) { noGreeting.push(p.job?.title || p.id); return false; }
                return true;
              })
              .map((p) => p.id),
          );
          if (!approvedIds.size) {
            message.warning('待确认岗位均无求职招呼语，请先补充后再批量沟通');
            return;
          }
          // 注意状态用 'approved'（自动沟通引擎只消费 approved/opened）；
          // 'approved_queue' 是工作台投递队列的态，用错会掉出批量沟通队列。
          const next = rerankPending(
            pending.map((p) => (approvedIds.has(p.id) ? { ...p, status: 'approved' as const, approvedAt: Date.now() } : p)),
            useSettingsStore.getState().config,
          );
          setPending(next);
          addLog('success', `已批量批准 ${approvedIds.size} 个岗位并开始批量沟通${noGreeting.length ? `（另有 ${noGreeting.length} 个缺招呼语留在待确认）` : ''}`);
          if (noGreeting.length) message.warning(`${noGreeting.length} 个岗位缺少招呼语，未入队（留在「待确认」）`);
          start();
        },
      });
      return;
    }
    // 多平台适配：验证队列中各平台均已登录（独立验证，未登录平台阻断启动）
    // BOSS 与其他平台走同一口径：**未登录就不要启动**，否则只会打开浏览器后
    // 被平台以「身份验证失效 / 重新登录」拒掉，用户白等一轮还看不出原因。
    const involved = [...new Set(batchQueue.map((p) => String(p.job?.platform || 'boss')))];
    for (const pf of involved) {
      if (pf === 'boss') {
        if (!st.engine?.loggedIn) {
          message.warning('BOSS 未登录或登录态已失效：请先在上方「BOSS 直聘」卡片扫码登录后再启动');
          return;
        }
        continue;
      }
      let pst = cfxPlatformLogin[pf];
      if (!pst) pst = await refreshPlatformStatus(pf);
      if (!pst?.ready) {
        message.warning(`平台「${platformLabel(pf as JobPlatform)}」隐身引擎未就绪：${pst?.message || '请到设置页检测'}`);
        return;
      }
      if (!pst?.engine?.loggedIn) {
        message.warning(`平台「${platformLabel(pf as JobPlatform)}」未登录，请先在下方扫码登录后再启动`);
        return;
      }
    }
    // 启动后台持久沟通：切到工作台仍继续运行，新批准的岗位会自动加入
    start();
  }, [profile, config, pending, batchQueue, start, cfxPlatformLogin, refreshPlatformStatus, setPending, addLog]);

  // ===== AI 跟聊监听：常驻巡检已投递的 BOSS 会话，HR 回消息即带上下文自动回复 =====
  const handleToggleWatch = useCallback(async (on: boolean) => {
    if (!on) { setWatch(false); return; }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return; }
    if (isLockedOut(config)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(config) / 60000)} 分钟），暂不能开启跟聊监听`);
      return;
    }
    const st = await camoufoxStatus();
    if (!st.ready) {
      message.warning('隐身引擎未就绪：' + (st.message || '请先下载 Camoufox 隐身引擎内核（暂未下载）'));
      return;
    }
    if (!st.engine?.loggedIn) {
      message.warning('BOSS 未登录，请先在上方扫码登录后再开启跟聊监听');
      return;
    }
    setWatch(true);
  }, [profile, config, setWatch]);

  // 活跃时段折算小时数（**仅用于界面提示**）。真正的时段判定权威仍是 activityWindow.ts；
  // 日抖动只平移边界、不改变跨度，故此处直接用起止小时做差，跨午夜（end <= start）时 +24 归一。
  const activeHoursCfg = config.activeHours ?? DEFAULT_ACTIVE_HOURS;
  const activeHoursPerDay = ((activeHoursCfg.endHour - activeHoursCfg.startHour + 24) % 24) || 24;

  return (
    <main className="page" aria-label="自动沟通控制台">
      {/* 顶部 Header 状态控制栏 */}
      <header className="page-head">
        <div>
          <h1 className="page-title">
            <MessageOutlined className="page-title-icon" aria-hidden="true" />自动沟通控制台
          </h1>
          <Paragraph className="page-sub">
            真正的浏览器自动化沟通：唤起独立可见窗口，模拟真实点击「立即沟通」并发送打招呼语，逐条批量代投已确认岗位。
          </Paragraph>
        </div>
        <div className="page-head-extra">
          <Space size={8}>
            <span className={`status-pill ${config.executionMode === 'auto' ? 'is-auto' : ''}`}>
              <span className="led-dot" />
              {config.executionMode === 'auto' ? '模式：全自动投递' : '模式：人工确认'}
            </span>
            <span className={`status-pill ${cfx?.ready ? 'is-ready' : 'is-warning'}`}>
              <span className="led-dot" />
              {cfx?.ready ? '隐身引擎已就绪' : '引擎未就绪'}
            </span>
            <span className={`status-pill ${isLockedOut(config) ? 'is-danger' : 'is-ready'}`}>
              <span className="led-dot" />
              {isLockedOut(config) ? '风控冷却中' : '安全监控正常'}
            </span>
          </Space>
        </div>
      </header>

      <div className="autochat-grid">
        {/* ===== 左侧主区域 (Main Console Stage) ===== */}
        <div className="autochat-main">
          {/* 隐身引擎控制卡片 */}
          <Card size="small" className="setting-card">
            <div className="autochat-control-bar">
              <span className="autochat-control-label">隐身引擎投递控制</span>
              <div className="autochat-actions">
                {chatRunning ? (
                  <Button type="primary" danger icon={<StopOutlined />} onClick={stop} className="btn-uniform">
                    停止沟通
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    icon={<CaretRightOutlined />}
                    onClick={handleStartBatch}
                    disabled={queueCount === 0 && approvableCount === 0}
                    className="btn-uniform btn-start-batch"
                  >
                    开始批量沟通
                  </Button>
                )}
                <Button onClick={() => refreshCamoufox()} loading={cfxLoading} icon={<ReloadOutlined />} className="btn-uniform">
                  检测状态
                </Button>
              </div>

              <div className="autochat-metrics-row">
                <div className="autochat-metric-badge cyan">
                  待沟通 <span className="autochat-metric-num">{queueCount}</span>
                </div>
                <div className="autochat-metric-badge green">
                  已沟通 <span className="autochat-metric-num">{sentCount}</span>
                </div>
                <div className="autochat-metric-badge red">
                  失败 <span className="autochat-metric-num">{failedCount}</span>
                </div>
              </div>
            </div>

            {cfx?.installing ? (
              <Alert
                type="info"
                showIcon
                style={{ borderRadius: 10, marginTop: 12, marginBottom: 0 }}
                message="正在安装隐身引擎依赖"
                description={cfx?.message || '首次使用需安装 Python 依赖（playwright/camoufox），完成后请点击「检测状态」。'}
              />
            ) : cfx?.ready ? (
              <Paragraph type="secondary" style={{ margin: '12px 0 0', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Tag color="green" style={{ margin: 0, borderRadius: 4, fontWeight: 600 }}>
                  <RobotOutlined style={{ marginRight: 4 }} />
                  {cfx.engine?.kernel || '隐身内核就绪'}
                </Tag>
                <span>{cfx.engine?.kernelMessage || cfx.message}</span>
              </Paragraph>
            ) : (
              <Alert
                type="warning"
                showIcon
                style={{ borderRadius: 10, marginTop: 12, marginBottom: 0 }}
                message="隐身引擎当前不可用"
                description={cfx?.message || '请先下载 Camoufox 隐身引擎内核（暂未下载），或点击「检测状态」重新检查。'}
              />
            )}

            {/* ===== 多平台：各平台登录态与扫码登录（独立验证；按设置优先级排序） ===== */}
            <div className="autochat-platform-grid">
              {sortedEnabledPlatforms(config).map((p) => {
                const loggedIn = isPlatformLoggedIn(p);
                const ready = Boolean(cfxPlatformLogin[p]?.ready);
                return (
                  <div key={p} className="autochat-platform-card">
                    <Tag color={loggedIn ? 'green' : 'default'} className="autochat-platform-name">{PLATFORM_META[p].label}</Tag>
                    <span className="autochat-platform-status">
                      {!ready ? '引擎未就绪' : (loggedIn ? '已登录' : '未登录')}
                    </span>
                    <div className="autochat-platform-action">
                      {!loggedIn && (
                        <Button
                          size="small"
                          type="link"
                          icon={<QrcodeOutlined />}
                          loading={Boolean(cfxPlatformLogining[p])}
                          onClick={() => onPlatformLogin(p)}
                        >
                          登录
                        </Button>
                      )}
                      {loggedIn && (
                        <Button size="small" type="link" danger onClick={() => onPlatformLogout(p)}>退出</Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {chatRunning && progress.total > 0 && (
              <div style={{ marginTop: 12, padding: '12px 16px', background: 'var(--hover-bg)', borderRadius: 10, border: '1px dashed var(--border-brand)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Progress
                    percent={Math.round((progress.index / progress.total) * 100)}
                    size="small"
                    style={{ flex: 1 }}
                    strokeColor={{ from: '#14B8A6', to: '#0D9488' }}
                  />
                  <Text style={{ fontSize: 13, fontWeight: 700, fontFamily: 'monospace' }}>
                    {progress.index} / {progress.total}
                  </Text>
                  <Tag color="processing" icon={<SyncOutlined spin />} style={{ margin: 0, borderRadius: 6, fontWeight: 600 }}>
                    独立窗口自动化沟通中...
                  </Tag>
                </div>
              </div>
            )}
          </Card>

          {/* 自动沟通岗位队列 */}
          <Card
            size="small"
            className="setting-card"
            title={
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span>
                  <MessageOutlined style={{ color: 'var(--brand)', marginRight: 8 }} />
                  待沟通岗位队列
                </span>
                <Space size={8}>
                  {(sentCount > 0 || showSent) && (
                    <Button
                      size="small"
                      type="text"
                      icon={<EyeOutlined />}
                      onClick={() => setShowSent((v) => !v)}
                      title={showSent
                        ? '收起已沟通岗位（记录仍保留在工作台 / 任务进度）'
                        : '已沟通岗位默认收起，避免长期累积把待沟通岗位挤出可视区'}
                    >
                      {showSent ? '收起已沟通' : `显示已沟通（${sentCount}）`}
                    </Button>
                  )}
                  <Tag color="cyan" style={{ margin: 0, borderRadius: 10, fontWeight: 600 }}>
                    {queueCount} 个岗位
                  </Tag>
                </Space>
              </div>
            }
          >
            {queueItems.length === 0 ? (
              <EmptyState
                title="暂无待沟通岗位"
                description={sentCount > 0
                  ? `已沟通 ${sentCount} 个岗位已从队列收起，可点右上角「显示已沟通」查看或删除。`
                  : '请先在工作台搜索采集岗位并确认加入队列。'}
              />
            ) : (
              <>
                {/* 卡片撑满列高、队列在卡内滚动（可视条数随窗口自适应，不写死张数） */}
                <div ref={queueScrollRef} className="wb-jobs autochat-queue-scroll">
                  {visibleQueueItems.map((p: PendingItem) => {
                    const st = STATUS_TAG[p.status] || { color: 'default', label: p.status };
                    const isActive = p.id === activeChatId
                      || (!!watchActiveId && [p.job?.recruiterName, p.job?.company]
                        .some((v) => String(v || '').replace(/\s+/g, '') === String(watchActiveId).replace(/\s+/g, '')));
                    // 通知点击聚焦：「HR 名 / 公司名」按去空白小写归一比对（与浏览器端会话匹配口径一致）
                    const focusKey = conversationFocus ? normConvKey(conversationFocus.key) : '';
                    const isFocused = !!focusKey && [p.job?.recruiterName, p.job?.company]
                      .some((v) => normConvKey(v) === focusKey);
                    const canChat = p.status !== 'sent';
                    // 薪资：cleanSalary 已还原 BOSS 直聘的字体混淆（PUA 数字），并过滤无效/占位值
                    const salaryText = cleanSalary(p.job?.salary);
                    return (
                      <div key={p.id} className={'job-card' + (isActive ? ' is-active' : '') + (isFocused ? ' is-focus' : '')} style={{ marginBottom: 12 }}>
                        <div className="job-header">
                          <div className="job-header-main" style={{ minWidth: 0 }}>
                            <div className="job-title-row">
                              <div className="job-title">
                                <PlatformChip platform={p.job?.platform} compact />
                                {cleanTitle(p.job?.title, p.job?.salary)}
                                {salaryText && <span className="job-salary-tag">{salaryText}</span>}
                              </div>
                              {p.priorityRank != null && <span className="score-rank">#{p.priorityRank}</span>}
                            </div>
                            <div className="job-company">{formatMetaLine(p.job?.company, p.job?.location, null)}</div>
                          </div>
                          <Tag color={st.color} style={{ margin: 0, flex: '0 0 auto', borderRadius: 6, fontWeight: 600 }}>
                            {st.label}
                          </Tag>
                        </div>
                        <div className="job-body" style={{ paddingTop: 10 }}>
                          {/* 求职进展（P1-6）：与投递状态正交，只做 HR 侧流程跟踪；未沟通的岗位不展示 */}
                          {(p.status === 'sent' || p.progressStage) && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                              <span style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>求职进展</span>
                              <ProgressStageSelect item={p} onChange={(patch) => updatePending(p.id, patch)} />
                            </div>
                          )}
                          <div className="job-greeting-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                            <span>
                              <MessageOutlined style={{ color: 'var(--brand)', marginRight: 4 }} />
                              {isActive ? '正在沟通中，请勿遮挡浏览器窗口' : '沟通招呼语（可编辑）'}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--fg-subtle)' }}>
                              {(p.deliveryGreeting || p.analysis?.greeting || '').length} 字
                            </span>
                          </div>
                          <GreetingEditor
                            value={p.deliveryGreeting || p.analysis?.greeting || ''}
                            onCommit={(v) => updatePending(p.id, { deliveryGreeting: v })}
                            minRows={2}
                            maxRows={5}
                            disabled={p.status === 'sent'}
                          />
                        </div>
                        {p.error && <div className="job-error">⚠ {p.error}</div>}
                        <div className="job-actions" style={{ marginTop: 10 }}>
                          <div className="job-actions-right">
                            {canChat ? (
                              <Button
                                size="small"
                                type="primary"
                                icon={<MessageOutlined />}
                                loading={isActive}
                                disabled={chatRunning && !isActive}
                                onClick={() => chatOne(p)}
                                style={{ borderRadius: 6 }}
                              >
                                沟通
                              </Button>
                            ) : (
                              <Button size="small" type="primary" icon={<CheckOutlined />} disabled style={{ borderRadius: 6 }}>
                                已沟通
                              </Button>
                            )}
                          </div>
                          <div className="job-actions-left">
                            <Button
                              size="small"
                              icon={<EyeOutlined />}
                              onClick={() => {
                                const url = p.job?.url;
                                if (!url) return;
                                // 隐身模式下走隐身浏览器打开（带登录态，免重复登录）；
                                // 查看是用户主动行为 → 窗口必可见（camoufoxView 内部 background=false）。
                                const cfg = useSettingsStore.getState().config;
                                if (shouldPreferStealthChannel(cfg)) {
                                  void camoufoxView(url, String(p.job?.platform || 'boss'), cfg.camoufox?.os)
                                    .then((r) => {
                                      if (r.ok) return;
                                      message.warning(r.error || '隐身查看失败，已改用系统浏览器打开');
                                      electronApi.external.open(url);
                                    });
                                  return;
                                }
                                electronApi.external.open(url);
                              }}
                              style={{ borderRadius: 6 }}
                            >
                              打开岗位
                            </Button>
                            {/* 全状态可删（在途守卫在 onDeleteQueueItem 内）；确认走 Modal.confirm，不用 Popconfirm */}
                            <Button
                              size="small"
                              danger
                              icon={<DeleteOutlined />}
                              onClick={() => onDeleteQueueItem(p)}
                              style={{ borderRadius: 6 }}
                            >
                              删除
                            </Button>
                            {canChat && (
                              <Button
                                size="small"
                                danger
                                icon={<StopOutlined />}
                                onClick={() => updatePending(p.id, { status: 'skipped', error: p.error || '用户手动跳过' })}
                                style={{ borderRadius: 6 }}
                              >
                                跳过
                              </Button>
                            )}
                            {p.status === 'failed' && !p.riskBlocked && (
                              <Button
                                size="small"
                                icon={<ReloadOutlined />}
                                onClick={() => updatePending(p.id, { status: 'pending', retryCount: (p.retryCount || 0) + 1, error: '' })}
                                style={{ borderRadius: 6 }}
                              >
                                重试
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {/* P2-4：窗口化哨兵 + 兜底按钮（滚到底自动追加，不依赖滚动行为） */}
                  {queueWindow.hasMore && (
                    <div ref={queueWindow.sentinelRef} className="autochat-queue-more">
                      <Button size="small" type="link" onClick={queueWindow.grow}>
                        {windowLabel(queueWindow.shown, queueWindow.total)} · 显示更多
                      </Button>
                    </div>
                  )}
                </div>

                {/* 仅当列表真的溢出（还有看不到的岗位）时才提示可滚动 */}
                {queueScrollable && (
                  <div className="autochat-queue-more">
                    <ChevronDown size={13} style={{ marginRight: 6 }} aria-hidden="true" />
                    <span>共 {queueItems.length} 个岗位，向下滚动查看全部</span>
                  </div>
                )}
              </>
            )}
          </Card>
        </div>

        {/* ===== 右侧配置与专属终端日志侧栏 (Sidebar Panel Stage) ===== */}
        <div className="autochat-side">
          {/* 1. 沟通与附件设置 */}
          <Card size="small" className="setting-card" title={<><SafetyCertificateOutlined style={{ color: 'var(--brand)', marginRight: 6 }} /> 沟通与附件设置</>}>
            <div className="setting-row">
              <div className="setting-row__main">
                <div className="setting-row__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <PictureOutlined style={{ color: 'var(--brand)' }} />
                  发送简历图片附件
                </div>
                <div className="setting-row__desc">沟通气泡确认后自动发送</div>
              </div>
              <div className="setting-row__control"><Switch checked={config.sendResumeImage} onChange={(v) => setConfig({ sendResumeImage: v })} /></div>
            </div>
            <div className="setting-row">
              <div className="setting-row__main">
                <div className="setting-row__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <FileTextOutlined style={{ color: 'var(--brand)' }} />
                  发送在线简历
                </div>
                <div className="setting-row__desc">同步 BOSS 直聘在线简历</div>
              </div>
              <div className="setting-row__control"><Switch checked={config.sendOnlineResume} onChange={(v) => setConfig({ sendOnlineResume: v })} /></div>
            </div>
            <div className="setting-row">
              <div className="setting-row__main">
                <div className="setting-row__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <UsergroupAddOutlined style={{ color: 'var(--brand)' }} />
                  排除猎头岗位
                </div>
                <div className="setting-row__desc">自动跳过猎头招聘岗位</div>
              </div>
              <div className="setting-row__control"><Switch checked={config.excludeHeadhunters} onChange={(v) => setConfig({ excludeHeadhunters: v })} /></div>
            </div>

            <div className="setting-row">
              <div className="setting-row__main">
                <div className="setting-row__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MessageOutlined style={{ color: 'var(--brand)' }} />
                  HR 回复自动跟聊
                </div>
                <div className="setting-row__desc">关闭后只自动发初次招呼语；HR 已有回复的会话转人工处理（跟聊监听同时停止，不会补发招呼语）</div>
              </div>
              <div className="setting-row__control">
                <Switch
                  checked={config.hrAutoReply !== false}
                  onChange={(v) => {
                    setConfig({ hrAutoReply: v });
                    // 关掉总开关即停在跑监听：不留一个空转的常驻会话页
                    if (!v) setWatch(false);
                  }}
                />
              </div>
            </div>

            <div className="setting-row">
              <div className="setting-row__main">
                <div className="setting-row__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <RobotOutlined style={{ color: 'var(--brand)' }} />
                  AI 跟聊监听
                  {watchRunning && <Tag color="processing" icon={<SyncOutlined spin />} style={{ margin: 0, borderRadius: 6 }}>监听中</Tag>}
                </div>
                <div className="setting-row__desc">常驻 BOSS 会话页扫描全部 HR 会话，有新消息即结合聊天记录自动回复（不占用当日投递上限）</div>
              </div>
              <div className="setting-row__control"><Switch checked={watchRunning} onChange={(v) => { void handleToggleWatch(v); }} /></div>
            </div>

            {/* 图片简历 2x2 缩略图网格 */}
            <div className="field-group" style={{ marginTop: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>图片简历附件 ({imageResumes.length}/4)</span>
                <Upload accept=".jpg,.jpeg,.png" showUploadList={false} beforeUpload={(f) => { onImageResumeFile(f as unknown as File); return false; }}>
                  <Button size="small" icon={<UploadOutlined />} disabled={imageResumes.length >= MAX_IMAGE_RESUMES}>
                    上传
                  </Button>
                </Upload>
              </div>

              <div className="image-resume-grid">
                {imageResumes.map((r: ImageResume) => (
                  <div key={r.id} className="image-resume-card">
                    <img src={r.data} alt={r.name} />
                    <div className="ir-overlay">
                      <span className="ir-name-overlay">{r.name}</span>
                      <Button
                        size="small"
                        type="primary"
                        danger
                        shape="circle"
                        icon={<DeleteOutlined />}
                        onClick={() => removeImageResume(r.id)}
                      />
                    </div>
                  </div>
                ))}

                {imageResumes.length < MAX_IMAGE_RESUMES && (
                  <Upload
                    accept=".jpg,.jpeg,.png"
                    showUploadList={false}
                    beforeUpload={(f) => { onImageResumeFile(f as unknown as File); return false; }}
                    style={{ width: '100%' }}
                  >
                    <div className="image-resume-upload-card">
                      <PlusOutlined style={{ fontSize: 18 }} />
                      <span style={{ fontSize: 11, fontWeight: 500 }}>上传简历图片</span>
                    </div>
                  </Upload>
                )}
              </div>
            </div>
          </Card>

          {/* 沟通信息（AI 跟聊引用：面试时间/到岗时间等，用户自行填写） */}
          <Card
            size="small"
            className="setting-card"
            title={<><CodeOutlined style={{ color: 'var(--brand)', marginRight: 6 }} /> 沟通信息（AI 跟聊引用）</>}
          >
            <Paragraph type="secondary" style={{ margin: '0 0 8px', fontSize: 12 }}>
              填写你要提供给 HR 的真实信息（如薪资期望、面试时间、到岗时间等）。AI 跟聊回复 HR 时会引用其中填写的内容；留空则维持原有回复风格，不承诺任何这类信息。输入后自动保存。
            </Paragraph>
            <Input.TextArea
              value={storeCommunicationInfo}
              onChange={(e) => setCommunicationInfo(e.target.value)}
              rows={4}
              placeholder={'例：\n薪资期望：XK 或面议\n可面试时间：本周工作日晚上或周末\n可到岗时间：随时可到岗（或 3 月 1 日）'}
              style={{
                fontSize: 12,
                lineHeight: 1.6,
                borderRadius: 8,
                background: 'var(--bg)',
              }}
            />
          </Card>

          {/* 账号安全与防封号 Rate Limit Cards */}
          <Card size="small" className="setting-card" title={<><LockOutlined style={{ color: 'var(--brand)', marginRight: 6 }} /> 防封号节奏限制</>}>
            {isLockedOut(config) && (
              <Alert
                type="warning"
                showIcon
                style={{ borderRadius: 8, marginBottom: 12 }}
                message={`账号处于冷却期，剩余约 ${Math.ceil(cooldownRemaining(config) / 60000)} 分钟`}
              />
            )}
            {/*
              生效范围声明（用户反馈「不知道设置是自动沟通生效还是工作台一起生效」）。
              这不是临时提示而是**字段级语义**：卡片挂在「自动沟通」页，容易被误读成只作用于本页 ——
              实际上这五项都是**账号级**限制，工作台投递与自动沟通共用同一套配置与同一套判定。
              故必须常驻（不适用 AGENTS.md 的「说明类文案走顶部 notification」），且只写一次（不逐卡重复）。
            */}
            <div className="sic-scope">
              <InfoCircleOutlined />
              <span>
                生效范围：<DesktopOutlined style={{ margin: '0 2px' }} /><b>工作台投递</b>
                <span style={{ margin: '0 6px' }}>+</span>
                <MessageOutlined style={{ marginRight: 2 }} /><b>自动沟通</b>
                <span style={{ marginLeft: 6 }}>—— 两者共用同一套限制，改一处两边同时生效</span>
              </span>
            </div>

            {/* 基础节奏：三格等宽等高磁贴。数值与单位同行（原来输入框 width:100% 会把
                「秒 / 次/分 / 分钟」挤到独占一行，卡片内留下大片空档）。
                「风控冷却」的长说明改为标签旁的提示图标（字段级解释走 Tooltip，见 AGENTS.md §3.4）——
                原先它常驻在卡底，把同排三格拉成不等高，前两格底部各留一块空白。 */}
            <div className="sic-tiles">
              <div className="stat-input-card">
                <span className="sic-label">
                  <FieldTimeOutlined className="sic-icon" />
                  岗位间隔
                </span>
                <div className="sic-input-wrap">
                  <InputNumber
                    min={15}
                    max={600}
                    value={config.betweenJobsSeconds}
                    onChange={(v) => setConfig({ betweenJobsSeconds: v ?? 20 })}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <span className="sic-unit">秒</span>
                </div>
              </div>

              <div className="stat-input-card">
                <span className="sic-label">
                  <ThunderboltOutlined className="sic-icon" />
                  每分动作
                </span>
                <div className="sic-input-wrap">
                  <InputNumber
                    min={1}
                    max={SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE}
                    value={config.maxActionsPerMinute}
                    onChange={(v) => setConfig({ maxActionsPerMinute: Math.min(SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE, Math.max(1, v ?? 6)) })}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <span className="sic-unit">次/分</span>
                </div>
              </div>

              <div className="stat-input-card">
                <span className="sic-label">
                  <HourglassOutlined className="sic-icon" />
                  风控冷却
                  {/* 下界锁 30 分钟而不是 5：冷却遵循「只放大、不缩短」（safety.ts::resolveCooldownMs）——
                      低于 30 分钟对各风险码的预设保护时长没有任何效果，给这个区间只会造成
                      「调了但看不出变化」的误解。 */}
                  <Tooltip title="调大可延长冷却时长；不会缩短各风险码的保护下限">
                    <InfoCircleOutlined className="sic-hint" />
                  </Tooltip>
                </span>
                <div className="sic-input-wrap">
                  <InputNumber
                    min={30}
                    max={720}
                    value={config.autoCooldownMinutes}
                    onChange={(v) => setConfig({ autoCooldownMinutes: v ?? 30 })}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <span className="sic-unit">分钟</span>
                </div>
              </div>
            </div>

            {/*
              作息与批次休息（详见 activityWindow.ts）：
              操作时间戳是**服务端可见的账号级长期统计** —— 指纹可以伪装，
              但「24 小时无睡眠」「连续上百次投递不中断」这类作息异常骗不过时间序列分析。
              故这两项必须与工作台同口径（见文件顶部生效范围声明）。

              布局用**单列整行**而不是并排两列：侧栏宽度是固定 420px（.autochat-side），
              卡内可用宽度约 388px，而「批次休息」一行有 8 个控件（开关 + 4 个数字 + 3 个单位）
              约需 336px —— 并排两列时每列只有 ~189px，必然折行成锯齿，甚至右侧整段被裁掉
              （旧版用户截图里「个休息」之后的区间直接消失）。
              整行铺开后：开关与标题同排（开关右对齐，与卡片右缘对齐），数值独占一行，
              任何容器宽度下都不会裁切或乱折。`.sic-input-wrap` 的 flex-wrap 作为兜底保留。
            */}
            <div className="sic-rows">
              <div className="stat-input-card">
                <div className="sic-row-head">
                  <span className="sic-label">
                    <ClockCircleOutlined className="sic-icon" />
                    活跃时段
                  </span>
                  <Switch
                    size="small"
                    checked={config.activeHours?.enabled !== false}
                    onChange={(v) => setConfig({ activeHours: { ...(config.activeHours ?? DEFAULT_ACTIVE_HOURS), enabled: v } })}
                  />
                </div>
                <div className="sic-input-wrap">
                  <InputNumber
                    min={0}
                    max={23}
                    style={{ width: 64 }}
                    disabled={config.activeHours?.enabled === false}
                    value={config.activeHours?.startHour ?? DEFAULT_ACTIVE_HOURS.startHour}
                    onChange={(v) => setConfig({ activeHours: { ...(config.activeHours ?? DEFAULT_ACTIVE_HOURS), startHour: v ?? DEFAULT_ACTIVE_HOURS.startHour } })}
                  />
                  <span className="sic-unit">至</span>
                  <InputNumber
                    min={0}
                    max={23}
                    style={{ width: 64 }}
                    disabled={config.activeHours?.enabled === false}
                    value={config.activeHours?.endHour ?? DEFAULT_ACTIVE_HOURS.endHour}
                    onChange={(v) => setConfig({ activeHours: { ...(config.activeHours ?? DEFAULT_ACTIVE_HOURS), endHour: v ?? DEFAULT_ACTIVE_HOURS.endHour } })}
                  />
                  <span className="sic-unit">点</span>
                  {/* 折算提示既补足信息，也让这一行的行尾与下一行（批次休息）齐平 */}
                  <span className="sic-note">每天约 {activeHoursPerDay} 小时</span>
                </div>
              </div>

              <div className="stat-input-card">
                <div className="sic-row-head">
                  <span className="sic-label">
                    <CoffeeOutlined className="sic-icon" />
                    批次休息
                  </span>
                  <Switch
                    size="small"
                    checked={config.batchRest?.enabled !== false}
                    onChange={(v) => setConfig({ batchRest: { ...(config.batchRest ?? DEFAULT_BATCH_REST), enabled: v } })}
                  />
                </div>
                <div className="sic-input-wrap">
                  <span className="sic-unit">每</span>
                  <InputNumber
                    min={3}
                    max={200}
                    style={{ width: 62 }}
                    disabled={config.batchRest?.enabled === false}
                    value={config.batchRest?.everyNJobs ?? DEFAULT_BATCH_REST.everyNJobs}
                    onChange={(v) => setConfig({ batchRest: { ...(config.batchRest ?? DEFAULT_BATCH_REST), everyNJobs: v ?? DEFAULT_BATCH_REST.everyNJobs } })}
                  />
                  <span className="sic-unit">个休息</span>
                  <InputNumber
                    min={1}
                    max={60}
                    style={{ width: 62 }}
                    disabled={config.batchRest?.enabled === false}
                    value={config.batchRest?.minMinutes ?? DEFAULT_BATCH_REST.minMinutes}
                    onChange={(v) => setConfig({ batchRest: { ...(config.batchRest ?? DEFAULT_BATCH_REST), minMinutes: v ?? DEFAULT_BATCH_REST.minMinutes } })}
                  />
                  <span className="sic-unit">–</span>
                  <InputNumber
                    min={1}
                    max={60}
                    style={{ width: 62 }}
                    disabled={config.batchRest?.enabled === false}
                    value={config.batchRest?.maxMinutes ?? DEFAULT_BATCH_REST.maxMinutes}
                    onChange={(v) => setConfig({ batchRest: { ...(config.batchRest ?? DEFAULT_BATCH_REST), maxMinutes: v ?? DEFAULT_BATCH_REST.maxMinutes } })}
                  />
                  <span className="sic-unit">分钟</span>
                </div>
              </div>
            </div>
          </Card>

          {/* 4. 实时沟通专属终端日志 */}
          <ChatLogPanel
            logs={chatLogs}
            onClear={clearChatLogs}
            isRunning={chatRunning}
            maxHeight="100%"
          />
        </div>
      </div>
    </main>
  );
}
