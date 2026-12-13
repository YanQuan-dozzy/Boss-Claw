/**
 * 【主模块：任务进度】导航 key = 'tasks'
 * 子模块：
 * - 执行任务列表（执行任务列表卡：采集任务/投递任务，进度条、开始/继续/删除）
 * - 岗位筛选工具栏（Segmented 状态筛选 + 显示已忽略/已跳过 + 计数）
 * - 岗位记录列表（taskJobs 记录：优先序、目标 HR、附件水印、已投递/失败处理等）
 * - 岗位详情预览（选中岗位的目标 HR/附件/打招呼语编辑等，视文件内实现）
 */
import { useEffect, useMemo, useState } from 'react';
import { Button, Card, Checkbox, DatePicker, Input, Modal, Progress, Segmented, Select, Space, Tag, Tooltip, Typography, message } from 'antd';
import dayjs from 'dayjs';
import type { Dayjs } from 'dayjs';
import {
  ReloadOutlined,
  EyeOutlined,
  StopOutlined,
  RocketOutlined,
  ProfileOutlined,
  ForwardOutlined,
  FilterOutlined,
  CaretRightOutlined,
  DeleteOutlined,
  CheckOutlined,
  WarningOutlined,
  CheckCircleFilled,
  UndoOutlined,
  CalendarOutlined,
} from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { useAppStore } from '@/store/useAppStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useScheduleStore } from '@/store/useScheduleStore';
import { rerankPending, promoteApprovedToQueue } from '@/lib/bossclaw/priority';
import { pendingStatusMeta } from '@/lib/bossclaw/taskState';
import { jobCardStatus, scoreChip, JOB_ACTION_TIPS } from '@/lib/bossclaw/statusMeta';
import PlatformChip from '@/components/PlatformChip';
import { cleanTitle, cleanSalary } from '@/lib/bossclaw/jobDisplay';
import { detectWorkSchedule } from '@/lib/bossclaw/workSchedule';
import {
  describeInterview, countdownText, upcomingInterviews,
  type InterviewMode, type InterviewPlan,
} from '@/lib/bossclaw/interviewSchedule';
import { fitLevelLabel } from '@/lib/bossclaw/fitLevel';
import type { FitLevel } from '@/lib/bossclaw/fitLevel';
import { EmptyState } from '@/components/feedback';
import { electronApi } from '@/lib/electronApi';
import type { JobPlatform, MatchDimensionEvidence, PendingItem, PendingStatus, TaskRun } from '@/lib/bossclaw/types';

const { Text } = Typography;

const STATUS_COLOR: Record<string, { color: string; label: string }> = {
  approved: { color: 'blue', label: '待投递' },
  approved_queue: { color: 'cyan', label: '投递中' },
  pending: { color: 'gold', label: '待确认' },
  failed: { color: 'red', label: '失败' },
  sent: { color: 'green', label: '已投递' },
  skipped: { color: 'default', label: '已跳过' },
  rejected: { color: 'orange', label: '不推荐' },
  ignored: { color: 'default', label: '已忽略' },
  running: { color: 'blue', label: '执行中' },
  success: { color: 'green', label: '成功' },
  waiting_review: { color: 'orange', label: '待复核' },
  queued: { color: 'cyan', label: '排队中' },
};

const FILTERS: { label: string; value: 'all' | PendingStatus }[] = [
  { label: '全部', value: 'all' },
  { label: '待确认', value: 'pending' },
  { label: '待投递', value: 'approved' },
  { label: '投递中', value: 'approved_queue' },
  { label: '已投递', value: 'sent' },
  { label: '失败', value: 'failed' },
  { label: '已忽略', value: 'ignored' },
];

/**
 * 缺口拆分：技能名 + 匹配说明（弹窗展示用）。
 * 兼容四种写法：
 *  - AI 新格式「技能名：匹配说明」（说明由 AI 按岗位场景/简历现状/补强建议生成）；
 *  - 「表达缺口：技能名」（简历做过相关工作但未写清，说明由展示端补充）；
 *  - 本地兜底格式「岗位要求「X」画像未体现」；
 *  - 历史纯技能名（说明统一兜底，不编造具体内容，但给可执行建议）。
 */
function splitGapWithNote(gap: string): { name: string; note: string } {
  const expr = gap.match(/^表达缺口[：:]\s*(.+)$/);
  if (expr) return { name: expr[1].trim(), note: '简历做过相关工作但未写清：建议在简历「技能/项目」中补充该能力的真实落地场景，属可快速补强。' };
  const local = gap.match(/^岗位要求「(.+?)」画像未体现$/);
  if (local) return { name: local[1].trim(), note: '岗位明确要求该技能，简历与职业画像均未体现相关经历。建议通过课程或实操项目补齐，并在简历中如实补充。' };
  const colon = gap.match(/^(.{1,24}?)[：:]\s*(.+)$/);
  if (colon && colon[1].trim()) return { name: colon[1].trim(), note: colon[2].trim() };
  return { name: gap, note: '岗位明确要求该技能，简历/画像未体现相关经历。建议通过实操项目补齐，或在求职信中如实说明学习意愿与进度。' };
}

/** 匹配决策枚举本地化与徽标视觉渲染 */
function renderDecisionBadge(decision?: string) {
  if (!decision) return null;
  const d = String(decision).trim().toLowerCase();
  if (d === 'recommend' || d === '推荐') {
    return (
      <span className="task-decision-badge task-decision-badge--recommend">
        <span className="task-decision-dot" /> 建议投递
      </span>
    );
  }
  if (d === 'cautious' || d === '谨慎') {
    return (
      <span className="task-decision-badge task-decision-badge--cautious">
        <span className="task-decision-dot" /> 谨慎考虑
      </span>
    );
  }
  if (d === 'reject' || d === '不推荐') {
    return (
      <span className="task-decision-badge task-decision-badge--reject">
        <span className="task-decision-dot" /> 不推荐
      </span>
    );
  }
  return <span className="task-decision-badge">{decision}</span>;
}

/** 岗位适配档位标签（四层整体裁决的产物）；存量数据缺 fitLevel 时优雅降级为不渲染 */
function renderFitLevelTag(level?: FitLevel) {
  if (!level) return null;
  const cls =
    level === 'strong' ? 'task-fit-strong' : level === 'match' ? 'task-fit-match' : level === 'cautious' ? 'task-fit-cautious' : 'task-fit-unfit';
  return <span className={`task-fit-tag ${cls}`}>{fitLevelLabel(level)}</span>;
}

export default function Tasks() {
  const pending = useDataStore((s) => s.pending);
  const taskRuns = useDataStore((s) => s.taskRuns);
  const profile = useDataStore((s) => s.profile);
  const updatePending = useDataStore((s) => s.updatePending);
  const setPending = useDataStore((s) => s.setPending);
  const softRemovePendingMany = useDataStore((s) => s.softRemovePendingMany);
  const restoreRecentlyDeleted = useDataStore((s) => s.restoreRecentlyDeleted);
  const updateTaskRun = useDataStore((s) => s.updateTaskRun);
  const removeTaskRun = useDataStore((s) => s.removeTaskRun);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const recomputeStats = useDataStore((s) => s.recomputeStats);
  const setRoute = useAppStore((s) => s.setRoute);
  const setAutoAssist = useAppStore((s) => s.setAutoAssist);
  // 平台配置（含优先级）订阅：平台顺序变化时任务列表随设置实时重排
  const config = useSettingsStore((s) => s.config);
  const [filter, setFilter] = useState<'all' | PendingStatus>('all');
  const [showIgnored, setShowIgnored] = useState(false);
  // 城市过滤 / 只看重点关注（2026-12-12）：岗位上千条时靠 6 个状态 Tab 翻不动。
  // 城市取 location 的第一段（"武汉 洪山区" → "武汉"）；重点关注复用工作台已有的 starred，不新增字段语义。
  const [cityFilter, setCityFilter] = useState<string>('all');
  const [onlyStarred, setOnlyStarred] = useState(false);
  const cityOptions = useMemo(() => {
    const set = new Set<string>();
    for (const p of pending) {
      const city = String(p.job?.location || '').trim().split(/\s+/)[0];
      if (city) set.add(city);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [pending]);
  // 匹配点 / 缺口「查看全部」弹窗（展示完整内容 + 缺口匹配说明）
  const [detailModal, setDetailModal] = useState<{ kind: 'match' | 'gap'; item: PendingItem } | null>(null);

  // ===== 面试日程（2026-12-12）：时间/方式/地点/备注 + 近 7 天「即将面试」分组 =====
  // 提醒本身在 App 里每分钟跑一次（前一天 20:00 / 提前 1 小时），这里只负责录入与展示。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const upcoming = useMemo(() => upcomingInterviews(pending, nowTick, 7), [pending, nowTick]);
  const [ivTarget, setIvTarget] = useState<PendingItem | null>(null);
  const [ivAt, setIvAt] = useState<Dayjs | null>(null);
  const [ivMode, setIvMode] = useState<InterviewMode>('video');
  const [ivPlace, setIvPlace] = useState('');
  const [ivNote, setIvNote] = useState('');

  const openInterview = (p: PendingItem) => {
    const cur = p.interview;
    setIvTarget(p);
    setIvAt(cur?.at ? dayjs(cur.at) : null);
    setIvMode(cur?.mode || 'video');
    setIvPlace(cur?.place || '');
    setIvNote(cur?.note || '');
  };
  const saveInterview = () => {
    if (!ivTarget) return;
    if (!ivAt) { message.warning('请选择面试时间'); return; }
    const prev = ivTarget.interview;
    const plan: InterviewPlan = {
      at: ivAt.valueOf(),
      mode: ivMode,
      place: ivPlace.trim() || undefined,
      note: ivNote.trim() || undefined,
      createdAt: prev?.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    // 改约：时间变了就把两个提醒标记清掉，按新时间重新计时；只改地点/备注则保留
    if (prev && prev.at !== plan.at) {
      plan.remindedDayAt = undefined;
      plan.remindedHourAt = undefined;
    } else if (prev) {
      plan.remindedDayAt = prev.remindedDayAt;
      plan.remindedHourAt = prev.remindedHourAt;
    }
    updatePending(ivTarget.id, { interview: plan });
    message.success(prev && prev.at !== plan.at ? '已改约，提醒按新时间重新计时' : '已保存面试日程');
    setIvTarget(null);
  };
  const clearInterview = () => {
    if (!ivTarget) return;
    updatePending(ivTarget.id, { interview: undefined });
    message.success('已清除面试日程');
    setIvTarget(null);
  };

  const isHiddenStatus = (status: PendingStatus) => status === 'ignored' || status === 'skipped';

  const list = useMemo(
    () =>
      rerankPending(pending, config).filter((p) => {
        if (cityFilter !== 'all' && !String(p.job?.location || '').includes(cityFilter)) return false;
        if (onlyStarred && !p.starred) return false;
        if (filter !== 'all') return p.status === filter;
        // 「全部」只展示尚未投递的岗位（与工作台同口径）：sent 是终态，混进总览会让列表越用越长。
        // 已投递记录完整保留，可通过「已投递」筛选单独查看、逐条删除或一次清理。
        if (p.status === 'sent') return false;
        return showIgnored || !isHiddenStatus(p.status);
      }),
    [pending, config, filter, showIgnored, cityFilter, onlyStarred]
  );

  const counts = useMemo(() => {
    const active = pending.filter((p) => p.status !== 'sent');
    return {
      all: showIgnored ? active.length : active.filter((p) => !isHiddenStatus(p.status)).length,
      pending: pending.filter((p) => p.status === 'pending').length,
      approved: pending.filter((p) => p.status === 'approved').length,
      approved_queue: pending.filter((p) => p.status === 'approved_queue').length,
      sent: pending.filter((p) => p.status === 'sent').length,
      failed: pending.filter((p) => p.status === 'failed').length,
      ignored: pending.filter((p) => ['skipped', 'ignored'].includes(p.status)).length,
    };
  }, [pending, showIgnored]);

  // 终态守卫：已投递(sent) / 投递中(approved_queue) 不允许被打回「待确认」或标记忽略 / 跳过，
  // 否则会造成状态机倒流、污染投递漏斗与统计口径（Workbench 侧已对 sent 做同类防御，此处对齐）。
  const isTerminalForActions = (status: string) => status === 'sent' || status === 'approved_queue';

  // 「忽略 / 跳过」是同一语义（把岗位从流程里收口）的两个出口，同一行只保留一个，避免并排造成选择困难：
  // - 待确认 / 待投递 → 忽略（与工作台同口径；跳过留给投递失败的岗位）
  // - 失败 / 已打开未沟通 / AI 已拒 → 跳过（失败已说明没投成，再给忽略是同义重复）
  // - 已跳过 / 已忽略 → 两个都不给（已收口，需要恢复请用「重试」）
  const canIgnoreStatus = (status: PendingStatus) => status === 'pending' || status === 'approved' || status === 'approved_queue';
  const canSkipStatus = (status: PendingStatus) => status === 'failed' || status === 'opened' || status === 'rejected';

  const onRetry = (id: string) => {
    const cur = pending.find((p) => p.id === id);
    if (cur && isTerminalForActions(cur.status)) {
      message.warning('该岗位已投递或正在投递，不能重置为「待确认」');
      return;
    }
    updatePending(id, { status: 'pending', retryCount: (cur?.retryCount || 0) + 1, error: '' });
    addLog('info', '已重置岗位，可重新分析/投递');
    recomputeStats();
  };
  const onIgnore = (id: string) => {
    const cur = pending.find((p) => p.id === id);
    if (cur && isTerminalForActions(cur.status)) { message.warning('该岗位已投递或正在投递，不能忽略'); return; }
    updatePending(id, { status: 'ignored' }); recomputeStats();
  };
  const onSkip = (id: string) => {
    const cur = pending.find((p) => p.id === id);
    if (cur && isTerminalForActions(cur.status)) { message.warning('该岗位已投递或正在投递，不能跳过'); return; }
    updatePending(id, { status: 'skipped' }); recomputeStats();
  };
  const onApprove = (id: string) => {
    const next = rerankPending(pending.map((p) => p.id === id ? { ...p, status: 'approved' as const, approvedAt: p.approvedAt || Date.now() } : p), useSettingsStore.getState().config);
    setPending(next); message.success('已确认岗位，等待「一键投递」'); recomputeStats();
  };
  const onRevert = (id: string) => {
    const next = rerankPending(pending.map((p) => p.id === id ? { ...p, status: 'pending' as const } : p), useSettingsStore.getState().config);
    setPending(next);
    message.info('已撤回岗位，退回「待确认」');
    recomputeStats();
  };

  // 「投递中」的撤回出口：此前 approved_queue 被当成终态（重试/忽略/跳过全 disabled），
  // 一旦前置校验没过（缺画像 / 方向未确认 / 引擎未就绪 / 今日已达上限），岗位就永久卡在
  // 「正在投递队列中」，唯一出路是删除 —— 用户既不知道原因，也丢掉了这个岗位。
  // 现在给「撤回」：退回待确认，用户可补画像/开引擎后再确认；不影响平台上已发生的投递。
  const onRevertQueued = (p: PendingItem) => {
    Modal.confirm({
      title: '撤回该岗位，退回「待确认」？',
      content: '撤回只把它移出本地投递队列，不会取消平台上已经发生的投递；若这一单正在发送，仍可能完成。',
      okText: '撤回',
      cancelText: '取消',
      onOk: () => {
        updatePending(p.id, { status: 'pending', error: '' });
        addLog('info', `已从投递队列撤回：${cleanTitle(p.job?.title, p.job?.salary)}`);
        message.success('已撤回，退回「待确认」');
        recomputeStats();
      },
    });
  };

  // ===== 可删岗位删除 =====
  // 删除口径：只有「确认过」的岗位（待投递 approved / 投递中 approved_queue，它们的出口是
  // 「撤回」）不可删；其余（待确认/已投递/失败/已跳过/已忽略）随时可单删或批删。
  // 删除仅移除本地记录，不影响已发出的招呼语与平台上的真实投递。
  const DELETABLE_STATUSES = ['pending', 'sent', 'failed', 'skipped', 'ignored'];
  const onDeleteItem = (p: PendingItem) => {
    if (!DELETABLE_STATUSES.includes(p.status)) { message.warning('已确认入队（待投递 / 投递中）的岗位不可删除，可先「撤回」再删'); return; }
    // 用 Modal.confirm 而非 Popconfirm：Popconfirm 走 rc-trigger 弹层定位，系统开启「减少动画」时
    // 确认框停在屏幕外 —— 用户点删除毫无反馈，表现为「岗位删不了」。改为居中模态确认。
    Modal.confirm({
      title: `删除岗位记录「${cleanTitle(p.job?.title, p.job?.salary)}」？`,
      content: `仅删除本地记录（${STATUS_COLOR[p.status]?.label || p.status}），不影响已发出的招呼语与平台上的实际投递；删除后相关计数同步减少，8 秒内可撤销。`,
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        deleteWithUndo([p.id], '已删除岗位记录');
        addLog('warn', `已删除岗位记录（${STATUS_COLOR[p.status]?.label || p.status}）：${cleanTitle(p.job?.title, p.job?.salary)}${p.job?.company ? ` @ ${p.job.company}` : ''}`);
        recomputeStats();
      },
    });
  };

  // 删除走可撤销缓冲（与工作台同口径）：先入 recentlyDeleted 再出队，8 秒内可恢复
  const deleteWithUndo = (ids: string[], label: string) => {
    const n = softRemovePendingMany(ids);
    if (!n) return 0;
    const key = `undo-delete-task-${Date.now()}`;
    message.open({
      key,
      type: 'success',
      duration: 8,
      content: (
        <span>
          {label}（{n} 条）
          <a
            style={{ marginLeft: 8 }}
            onClick={() => {
              const back = restoreRecentlyDeleted();
              message.destroy(key);
              message.success(`已恢复 ${back} 条岗位记录`);
            }}
          >
            撤销
          </a>
        </span>
      ),
    });
    return n;
  };

  const onClearSent = () => {
    const sentItems = pending.filter((p) => p.status === 'sent');
    if (!sentItems.length) { message.info('暂无已投递岗位'); return; }
    Modal.confirm({
      title: `清理全部「已投递」岗位（${sentItems.length} 个）？`,
      content: '仅删除本地岗位记录，不影响已发出的招呼语与平台上的实际投递；删除后「已投递」计数同步减少，且不可恢复。',
      okText: '确认清理',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        deleteWithUndo(sentItems.map((p) => p.id), '已清理已投递记录');
        addLog('warn', `已清理 ${sentItems.length} 个已投递岗位记录`);
        message.success(`已清理 ${sentItems.length} 个已投递岗位`);
        recomputeStats();
      },
    });
  };

  // ===== 执行任务列表：开始/继续 + 删除 =====
  // 采集任务 id 形如 cr_<platform>_<keyword>_<location>_<employmentType>（平台名不含下划线）
  const isCollectRun = (t: TaskRun) => String(t.id || '').startsWith('cr_');
  const runPlatform = (t: TaskRun): JobPlatform => {
    const p = String(t.id || '').split('_')[1] as JobPlatform;
    return (['boss', 'liepin', 'zhaopin', 'job51'] as JobPlatform[]).includes(p) ? p : 'boss';
  };
  /** 是否已跑过：决定按钮文案显示「开始」还是「继续」 */
  const everStarted = (t: TaskRun) =>
    t.status !== 'pending' || Boolean(t.processed || t.discovered || t.attempts);
  const isTaskBusy = (t: TaskRun) => t.status === 'running' || t.status === 'queued';
  const taskLabelOf = (t: TaskRun) =>
    `${t.directionName || (isCollectRun(t) ? '搜索采集' : '投递任务')}${t.keyword ? ` · ${t.keyword}` : ''}`;

  const onStartTask = (t: TaskRun) => {
    if (isTaskBusy(t)) { message.info('该任务正在执行中'); return; }
    if (isCollectRun(t)) {
      // 采集任务：把卡片置回队列并请求常驻工作台定向重跑该搜索组合（不跑整批）
      const platform = runPlatform(t);
      updateTaskRun(t.id, {
        status: 'queued',
        stage: 'queued',
        stageLabel: '已加入采集队列',
        error: '',
        attempts: (t.attempts || 0) + 1,
        updatedAt: Date.now(),
      });
      useScheduleStore.getState().setCollectRequest({ platforms: [platform], runIds: [t.id] });
      addLog('info', `已请求重新采集：${t.keyword || '随机推荐'} · ${t.location || '全国'} · ${t.employmentType || '不限'}`);
      message.success('已开始采集该搜索组合');
      setRoute('workbench');
      return;
    }
    // 投递任务：提升「待投递」岗位进投递队列并启动引擎（与首页「开始投递」同一入口）
    const { next, count } = promoteApprovedToQueue(useDataStore.getState().pending, config);
    if (count) setPending(next);
    updateTaskRun(t.id, {
      status: 'running',
      stageLabel: count ? `投递中（队列 ${count} 个岗位）` : '等待岗位入库',
      error: '',
      attempts: (t.attempts || 0) + 1,
      updatedAt: Date.now(),
    });
    if (!useAppStore.getState().autoAssist) setAutoAssist(true);
    addLog('info', `已启动投递引擎（待投递 ${count} 个岗位）`);
    message.success(count ? `已开始投递（${count} 个岗位）` : '已启动投递引擎，等待岗位入库');
    setRoute('workbench');
  };

  const onDeleteTask = (t: TaskRun) => {
    if (t.status === 'running') {
      message.warning('该任务正在执行中，请先在工作台停止采集后再删除');
      return;
    }
    // 居中 Modal.confirm（Popconfirm 在「减少动画」下弹层会跑到屏幕外，点了没反应）
    Modal.confirm({
      title: `删除任务「${taskLabelOf(t)}」？`,
      content: '仅移除这条任务记录，不影响已采集的岗位与投递进度。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removeTaskRun(t.id);
        addLog('warn', `已删除任务：${taskLabelOf(t)}`);
        message.success('已删除任务');
      },
    });
  };

  // ===== 执行任务列表批量删除：勾选 + 全选 + 批删 =====
  // 任务卡随采集组合累积（cr_*），逐条删确认成本高。执行中/排队中不可勾选（删除需先停止采集）；
  // 批删确认期间任务可能开始执行，onOk 内逐条复检，执行中的自动跳过（与单删同守卫）。
  const [checkedRuns, setCheckedRuns] = useState<Set<string>>(new Set());
  const selectableRuns = useMemo(() => taskRuns.filter((t) => !isTaskBusy(t)), [taskRuns]);
  const allRunsChecked = selectableRuns.length > 0 && selectableRuns.every((t) => checkedRuns.has(t.id));
  const onToggleRunChecked = (id: string, busy: boolean) => {
    if (busy) return;
    setCheckedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const onToggleAllRuns = () => {
    setCheckedRuns((prev) =>
      selectableRuns.length > 0 && selectableRuns.every((t) => prev.has(t.id))
        ? new Set()
        : new Set(selectableRuns.map((t) => t.id)));
  };
  const onDeleteCheckedRuns = () => {
    const items = taskRuns.filter((t) => checkedRuns.has(t.id));
    if (!items.length) { message.info('请先勾选要删除的任务'); return; }
    Modal.confirm({
      title: `删除选中的 ${items.length} 个任务？`,
      content: '仅移除任务记录，不影响已采集的岗位与投递进度。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        // 勾选期间任务可能已开始执行：以 store 现值复检，执行中的跳过不删
        const live = useDataStore.getState().taskRuns;
        const del = items.filter((t) => {
          const cur = live.find((r) => r.id === t.id);
          return cur ? !isTaskBusy(cur) : true;
        });
        const skipped = items.length - del.length;
        if (!del.length) { message.warning('选中的任务都在执行中，未删除（请先停止采集）'); return; }
        del.forEach((t) => removeTaskRun(t.id));
        addLog('warn', `已批量删除 ${del.length} 个任务记录${skipped ? `（另有 ${skipped} 个执行中已跳过）` : ''}`);
        message.success(`已删除 ${del.length} 个任务${skipped ? `，${skipped} 个执行中已跳过` : ''}`);
        setCheckedRuns(new Set());
      },
    });
  };

  // 已停止 / 已跳过：进度区下方 stageLabel 已说明「已停止（未完成）」等原因，
  // 右侧不再重复展示状态标签（原先会外露裸英文 "skipped"）。
  const taskStatusMeta = (t: TaskRun) => {
    if (t.status === 'success') return { label: '已完成', color: 'green' };
    if (t.status === 'failed') return { label: '失败', color: 'red' };
    if (t.status === 'skipped' || t.status === 'ignored') return null;
    return { label: t.stageLabel || '进行中', color: 'blue' };
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <ProfileOutlined className="page-title-icon" />任务进度
          </h1>
          <p className="page-sub">按「投递方向」模板管理任务执行进度；岗位记录支持重试、跳过、忽略与批准投递。</p>
        </div>
        <div className="page-head-extra">
          <Button type="primary" className="btn-uniform" icon={<RocketOutlined />} onClick={() => setRoute('workbench')}>去工作台</Button>
        </div>
      </div>

      {/* 即将面试（7 天内）：面试时间一录进来就有落点，不用自己记日历 */}
      {upcoming.length > 0 && (
        <Card
          size="small"
          style={{ marginBottom: 16 }}
          title={
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <CalendarOutlined style={{ color: 'var(--brand)' }} />
              <span>即将面试（7 天内 {upcoming.length} 场）</span>
            </div>
          }
        >
          {upcoming.map(({ item, plan, inDays }) => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0', flexWrap: 'wrap' }}>
              <Tag color={inDays === 0 ? 'red' : 'gold'} style={{ margin: 0 }}>
                {inDays === 0 ? '今天' : inDays === 1 ? '明天' : `${inDays} 天后`}
              </Tag>
              <span style={{ fontWeight: 600, fontSize: 13 }}>{describeInterview(plan, nowTick)}</span>
              <span style={{ fontSize: 13 }}>
                {cleanTitle(item.job?.title, item.job?.salary)}
                {item.job?.company ? ` @ ${item.job.company}` : ''}
              </span>
              <span style={{ fontSize: 12, opacity: 0.7 }}>还有 {countdownText(plan, nowTick)}</span>
              {plan.place ? <span style={{ fontSize: 12, opacity: 0.7 }}>{plan.place}</span> : null}
              <span style={{ flex: 1 }} />
              <Button size="small" onClick={() => openInterview(item)}>改约</Button>
            </div>
          ))}
        </Card>
      )}

      {/* 任务列表卡片 */}
      <Card
        size="small"
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ProfileOutlined style={{ color: 'var(--brand)' }} />
            <span>执行任务列表</span>
          </div>
        }
        style={{ marginBottom: 16 }}
        extra={
          <Space size={10} wrap>
            <Text type="secondary" style={{ fontSize: 12 }}>采集任务自动生成 · 投递任务基于已确认的投递方向</Text>
            <Checkbox
              checked={allRunsChecked}
              disabled={!selectableRuns.length}
              onChange={onToggleAllRuns}
            >
              全选
            </Checkbox>
            <Button
              size="small"
              danger
              icon={<DeleteOutlined />}
              onClick={onDeleteCheckedRuns}
              disabled={!checkedRuns.size}
            >
              批量删除{checkedRuns.size ? `（${checkedRuns.size}）` : ''}
            </Button>
          </Space>
        }
      >
        {taskRuns.length === 0 ? (
          <EmptyState
            title="尚未创建任务"
            description="到「工作台」点「搜索采集」（自动按每个搜索组合生成采集任务）或「新建任务」（基于已确认的投递方向）"
            action={<Button type="primary" icon={<RocketOutlined />} onClick={() => setRoute('workbench')}>去工作台</Button>}
          />
        ) : (
          <div className="task-list-scrollable">
            {taskRuns.map((t) => {
              const meta = taskStatusMeta(t);
              const isCollectTask = String(t.id || '').startsWith('cr_');
              return (
                <div key={t.id} className="task-row">
                  <Checkbox
                    checked={checkedRuns.has(t.id)}
                    disabled={isTaskBusy(t)}
                    onChange={() => onToggleRunChecked(t.id, isTaskBusy(t))}
                  />
                  <div style={{ minWidth: 220 }}>
                    <Text strong style={{ fontSize: 14 }}>{t.directionName || (isCollectTask ? '搜索采集' : '投递任务')}</Text>
                    <Tag
                      color={isCollectTask ? 'geekblue' : 'default'}
                      style={{ marginLeft: 6, margin: 0, transform: 'translateY(-1px)' }}
                    >
                      {isCollectTask ? '采集任务' : '投递任务'}
                    </Tag>
                    <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                      关键词：{t.keyword}{t.location ? ` · 城市：${t.location}` : ''}
                    </Text>
                    {t.error ? (
                      <Text type="danger" style={{ fontSize: 12, display: 'block' }}>⚠ {t.error}</Text>
                    ) : null}
                  </div>
                  <div style={{ flex: 1, maxWidth: 320 }}>
                    <Progress
                      percent={Math.round(t.progress || 0)}
                      size="small"
                      strokeColor={{ from: '#14b8a6', to: '#0d9488' }}
                    />
                    {t.stageLabel ? (
                      <Text type="secondary" style={{ fontSize: 12 }}>{t.stageLabel}</Text>
                    ) : null}
                  </div>
                  <div className="task-row-actions">
                    {meta ? (
                      <Tag color={meta.color} style={{ margin: 0, padding: '2px 10px', borderRadius: 999 }}>{meta.label}</Tag>
                    ) : null}
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<CaretRightOutlined />}
                      className="btn-uniform"
                      disabled={isTaskBusy(t)}
                      onClick={() => onStartTask(t)}
                    >
                      {everStarted(t) ? '继续' : '开始'}
                    </Button>
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      className="btn-uniform"
                      onClick={() => onDeleteTask(t)}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* 岗位筛选工具栏 */}
      <Card size="small" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <Space size={12}>
            <FilterOutlined style={{ color: 'var(--brand)' }} />
            <Segmented
              value={filter}
              onChange={(v) => setFilter(v as any)}
              options={FILTERS.map((f) => {
                const cnt = f.value === 'all' ? counts.all : counts[f.value as keyof typeof counts] ?? 0;
                return {
                  label: (
                    <span>
                      {f.label} <span style={{ opacity: 0.65, fontSize: 11 }}>({cnt})</span>
                    </span>
                  ),
                  value: f.value,
                };
              })}
            />
          </Space>
          <Space size={14}>
            <Select
              size="small"
              value={cityFilter}
              onChange={(v) => setCityFilter(v)}
              style={{ minWidth: 120 }}
              options={[{ value: 'all', label: '全部城市' }, ...cityOptions.map((c) => ({ value: c, label: c }))]}
            />
            <Checkbox checked={onlyStarred} onChange={(e) => setOnlyStarred(e.target.checked)}>
              只看重点关注
            </Checkbox>
            <Checkbox checked={showIgnored} onChange={(e) => setShowIgnored(e.target.checked)}>
              显示已忽略 / 已跳过
            </Checkbox>
            <Text type="secondary" style={{ fontSize: 12 }}>
              当前显示 <Text strong>{list.length}</Text> 个岗位
            </Text>
          </Space>
        </div>
      </Card>

      {/* 已投递筛选下的批量清理入口：独立一行，避免第 4 个按钮挤压上方筛选工具栏 */}
      {filter === 'sent' && (
        <div className="delivered-cleanup-bar">
          <span className="delivered-cleanup-bar__text">
            共 {counts.sent} 个已投递岗位记录；可逐条删除，也可一次清理全部。
          </span>
          <Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={onClearSent} disabled={!counts.sent}>
            清理已投递
          </Button>
        </div>
      )}

      {/* 岗位记录列表 */}
      {list.length === 0 ? (
        <Card>
          <EmptyState
            title="暂无岗位记录"
            description={
              pending.length === 0
                ? '请到「工作台」采集岗位或手动加入任务'
                : '当前筛选条件下没有匹配记录，可调整筛选或勾选「显示已忽略/已跳过」'
            }
          />
        </Card>
      ) : (
        list.map((p: PendingItem) => {
          const meta = pendingStatusMeta(p.status, p.job?.platform);
          const st = STATUS_COLOR[p.status] || { color: 'default', label: p.status };
          const chip = scoreChip(p.analysis?.score);
          // 评分来源口径（对齐 JobAssistant 的「AI 分 / 本地分」）：AI 计算优先，
          // 仅当分析明确标记 scoreSource='local'（AI 未参与）时才提示「本地确定性计算」。
          const scoreIsLocal = p.analysis?.scoreSource === 'local';
          const sourceNote = scoreIsLocal
            ? '本地确定性计算 · AI 未参与'
            : `AI 计算优先 · 综合 ${p.analysis?.score ?? '-'} 分`;
          // 薪资具体数据：cleanSalary 已还原平台字体混淆（BOSS 直聘 PUA 数字），可直接展示
          const salaryText = cleanSalary(p.job?.salary);
          // 工作制度（双休/大小周/单休/每周 N 天/月休 N 天）
          const schedule = detectWorkSchedule(p.job);
          const scheduleHint = schedule.detected ? ` · 工作制度：${schedule.label}（${schedule.weeklyDays} 天/周）` : '';
          const expectedSalary = String(profile?.hardConstraints?.salary || '').trim() || '不限';
          const pf = String(p.job?.platform || 'boss').toLowerCase();
          return (
            <div key={p.id} className={`job-card job-card--tasks job-card--pf-${pf} ${jobCardStatus(p)}`}>
              {/* 卡片头部：职位、平台、薪资、状态与公司元信息 */}
              <div className="task-job-header">
                <div className="task-job-header-main">
                  <div className="task-job-title-row">
                    <PlatformChip platform={p.job?.platform} />
                    <span className="task-job-title" title={cleanTitle(p.job?.title, p.job?.salary)}>
                      {cleanTitle(p.job?.title, p.job?.salary)}
                    </span>
                    {salaryText && (
                      <span className="task-salary-pill" title={salaryText}>
                        {salaryText}
                      </span>
                    )}
                  </div>
                  <div className="task-company-meta">
                    <span className="task-company-name">{p.job?.company || '未知企业'}</span>
                    {p.job?.location && <span className="task-meta-dot">·</span>}
                    {p.job?.location && <span className="task-location-text">{p.job.location}</span>}
                    {schedule.detected && <span className="task-schedule-tag">{schedule.label}</span>}
                  </div>
                </div>
                <div className="task-job-header-right">
                  <Tag color={st.color} className="task-status-tag">
                    {st.label}
                  </Tag>
                </div>
              </div>

              {/* 核心分析面板 */}
              <div className="task-analysis-panel">
                {/* 评分行：主色调 AI 评分胶囊 / 决策胶囊 / 中性缺口标签 / 右侧紧凑阶段进度 */}
                <div className="task-score-row">
                  <div className="task-score-left">
                    {p.analysis && (
                      <>
                        {chip.text && (
                          <Tooltip title={sourceNote}>
                            <div className="task-score-pill">
                              <span className="task-score-dot" />
                              <span>{scoreIsLocal ? '本地' : 'AI'} {chip.text} 分</span>
                            </div>
                          </Tooltip>
                        )}
                        {renderDecisionBadge(p.analysis.decision)}
                        {renderFitLevelTag(p.analysis.fitLevel)}
                        {/* P3-07 产品口径：recommend(匹配档) 分数低于用户设置的推荐岗位分时，加信息标签说明，
                            不改变 decision/排序/入队语义——「推荐线」口径落在 fitLevel=strong 或 score ≥ minScore。
                            注：任务进度页岗位来自已入队（≥ 最低入队分），低于推荐线仍可自行决定投递。 */}
                        {p.analysis.fitLevel === 'match' && Number(p.analysis.score) < (Number(config.minScore) || 75) ? (
                          <Tooltip title={`岗位分析分 ${p.analysis.score} 低于你设置的推荐岗位分（≥ ${Number(config.minScore) || 75} 分才显示「推荐」）。匹配但未达推荐线，是否投递由你决定（本地兜底场景 AI 分数不可用时尤其如此）。`}>
                            <span className="task-flag-badge task-flag-badge--neutral">未达推荐线（{Number(config.minScore) || 75} 分）</span>
                          </Tooltip>
                        ) : null}
                        {p.analysis.hardBlocks?.length ? (
                          <Tooltip
                            title={
                              <div style={{ maxWidth: 360, fontSize: 12 }}>
                                {p.analysis.hardBlocks.map((b) => (
                                  <div key={b}>{b}</div>
                                ))}
                              </div>
                            }
                          >
                            <span className="task-flag-badge task-flag-badge--neutral">
                              拦截硬条件 {p.analysis.hardBlocks.length} 项
                            </span>
                          </Tooltip>
                        ) : null}
                        {p.analysis.gaps?.length ? (
                          <span className="task-flag-badge task-flag-badge--neutral">
                            存在缺口 {p.analysis.gaps.length} 项
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>
                  <div className="task-progress-wrap">
                    <span className="task-progress-label">{meta.label || '执行进度'}</span>
                    <div className="task-progress-bar">
                      <div className="task-progress-inner" style={{ width: `${meta.progress}%` }} />
                    </div>
                    <span className="task-progress-pct">{meta.progress}%</span>
                  </div>
                </div>

                {/* 维度托盘：AI 语义评估优先、本地确定性兜底；悬浮可见每维依据 */}
                {p.analysis?.dimensions && (
                  <div className="task-dims-tray">
                    {(
                      [
                        ['skill', '技能'],
                        ['direction', '方向'],
                        ['salary', '薪资'],
                        ['education', '学历'],
                        ['experience', '经验'],
                      ] as [keyof MatchDimensionEvidence, string][]
                    )
                      .map(([key, label]) => {
                        const value = p.analysis?.dimensions?.[key];
                        return value == null ? null : { key, label, value };
                      })
                      .filter((x): x is { key: keyof MatchDimensionEvidence; label: string; value: number } => x != null)
                      .map(({ key, label, value }) => {
                        const isAi = p.analysis?.scoreSource === 'ai';
                        const ev = p.analysis?.dimensionEvidence?.[key];
                        const salaryCtx =
                          key === 'salary' && salaryText
                            ? `岗位 ${salaryText}${scheduleHint} · 期望 ${expectedSalary}`
                            : '';
                        return (
                          <Tooltip
                            key={key}
                            title={
                              <div style={{ maxWidth: 380, fontSize: 12 }}>
                                <div>
                                  {label} {value} 分（{isAi ? 'AI 语义评估' : '本地确定性维度'}）
                                </div>
                                {ev ? (
                                  <div style={{ opacity: 0.95 }}>{ev}</div>
                                ) : isAi ? (
                                  <div style={{ opacity: 0.7 }}>该维度 AI 未给出依据，由本地规则兜底</div>
                                ) : null}
                                {salaryCtx ? <div>{salaryCtx}</div> : null}
                                <div style={{ opacity: 0.8 }}>
                                  {isAi
                                    ? '维度分由 AI 按简历与岗位语义逐维评估；AI 缺失的维度由本地规则兜底。最终分数 = 60% AI 整体分 + 40% 维度加权分；档位以四层整体裁决为准，技能维 ≤25（根本性技术栈错位）时档位不高于谨慎。'
                                    : 'AI 未参与评分，维度分由本地关键词确定性计算，仅供可解释性参考。'}
                                </div>
                              </div>
                            }
                          >
                            <div className="dim-item">
                              <div className="dim-item-header">
                                <span className="dim-item-label">{label}</span>
                                <span className="dim-item-value">{value}</span>
                              </div>
                              <div className="dim-item-track">
                                <div className="dim-item-fill" style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
                              </div>
                            </div>
                          </Tooltip>
                        );
                      })}
                  </div>
                )}
              </div>

              {/* 优劣势分析区（优势匹配为浅主色，能力缺口与风险提示并入同一区块，中性/警告灰阶）：
                  原「分析结论 reason 大段」已按条归入优势/缺口/风险展示，不再单独渲染大段落。 */}
              {p.analysis && (p.analysis.matchedEvidence?.length || p.analysis.gaps?.length || p.analysis.risks?.length) && (
                <div className="task-prop-section">
                  {p.analysis.matchedEvidence?.length ? (
                    <div className="task-prop-row">
                      <span className="task-prop-label task-prop-label--match">
                        <CheckOutlined /> 优势匹配
                      </span>
                      <div className="task-prop-chips">
                        {p.analysis.matchedEvidence.slice(0, 3).map((e) => (
                          // 审查 §四表 24：条目文案唯一 → 用文本作 key
                          <Tooltip key={e} title={e}>
                            <span className="task-prop-chip">{e}</span>
                          </Tooltip>
                        ))}
                      </div>
                      <Button
                        type="link"
                        size="small"
                        className="task-prop-more-btn"
                        onClick={() => setDetailModal({ kind: 'match', item: p })}
                      >
                        全部 {p.analysis.matchedEvidence.length} 条 ›
                      </Button>
                    </div>
                  ) : null}

                  {(p.analysis.gaps?.length || p.analysis.risks?.length) ? (
                    <div className="task-prop-row">
                      <span className="task-prop-label task-prop-label--gap">
                        <WarningOutlined /> 缺口与提醒
                      </span>
                      <div className="task-prop-chips">
                        {p.analysis.gaps?.slice(0, 4).map((g) => {
                          const { name, note } = splitGapWithNote(g);
                          return (
                            <Tooltip
                              key={g}
                              title={
                                <div style={{ maxWidth: 320 }}>
                                  <div>{g}</div>
                                  {note && note !== g ? <div style={{ opacity: 0.92, marginTop: 4 }}>{note}</div> : null}
                                </div>
                              }
                            >
                              <span className="task-prop-chip">{name}</span>
                            </Tooltip>
                          );
                        })}
                        {p.analysis.risks?.map((r, i) => (
                          // L-30：纯索引 key 在刷新后会导致节点复用错位；以内容为主键
                          <Tooltip key={`risk-${r}-${i}`} title={r}>
                            <span className="task-prop-chip task-prop-chip--risk">{r}</span>
                          </Tooltip>
                        ))}
                      </div>
                      {p.analysis.gaps?.length || p.analysis.risks?.length ? (
                        <Button
                          type="link"
                          size="small"
                          className="task-prop-more-btn"
                          onClick={() => setDetailModal({ kind: 'gap', item: p })}
                        >
                          全部 {(p.analysis.gaps?.length || 0) + (p.analysis.risks?.length || 0)} 项 ›
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}

              

              {p.error && <div className="job-error">⚠ {p.error}</div>}

              {/* 操作按钮栏 */}
              <div className="job-actions job-actions--tasks">
                <div className="task-actions-left">
                  <Tooltip title={JOB_ACTION_TIPS.openExternal}>
                    <Button size="small" className="task-ghost-btn" icon={<EyeOutlined />} onClick={() => p.job?.url && electronApi.external.open(p.job.url)}>
                      查看详情
                    </Button>
                  </Tooltip>
                  <Tooltip title={p.interview ? `已约：${describeInterview(p.interview, nowTick)}` : '录入面试时间，到点前会提醒两次'}>
                    <Button
                      size="small"
                      className="task-ghost-btn"
                      icon={<CalendarOutlined />}
                      onClick={() => openInterview(p)}
                    >
                      {p.interview ? '改约' : '约面'}
                    </Button>
                  </Tooltip>
                  <Tooltip title={JOB_ACTION_TIPS.retry}>
                    <Button size="small" className="task-ghost-btn" icon={<ReloadOutlined />} onClick={() => onRetry(p.id)} disabled={isTerminalForActions(p.status)}>
                      重试
                    </Button>
                  </Tooltip>
                  {canIgnoreStatus(p.status) && (
                    <Tooltip title={JOB_ACTION_TIPS.ignore}>
                      <Button size="small" className="task-ghost-btn" icon={<StopOutlined />} onClick={() => onIgnore(p.id)} disabled={isTerminalForActions(p.status)}>
                        忽略
                      </Button>
                    </Tooltip>
                  )}
                  {canSkipStatus(p.status) && (
                    <Tooltip title={JOB_ACTION_TIPS.skip}>
                      <Button size="small" className="task-ghost-btn" icon={<ForwardOutlined />} onClick={() => onSkip(p.id)} disabled={isTerminalForActions(p.status)}>
                        跳过
                      </Button>
                    </Tooltip>
                  )}
                  {/* 可删状态（待确认/已投递/失败/已跳过/已忽略）统一删除出口：确认走 onDeleteItem 内的
                      Modal.confirm（不用 Popconfirm——弹层屏外根因见该函数注释）；
                      已确认入队（待投递/投递中）不可删，出口是「撤回」。 */}
                  {DELETABLE_STATUSES.includes(p.status) && (
                    <Button size="small" danger className="task-ghost-btn" icon={<DeleteOutlined />} onClick={() => onDeleteItem(p)}>
                      删除
                    </Button>
                  )}
                </div>
                <div className="task-actions-right">
                  {p.status === 'pending' ? (
                    <Button size="small" type="primary" className="task-approve-btn" icon={<CheckCircleFilled />} onClick={() => onApprove(p.id)}>
                      批准投递
                    </Button>
                  ) : p.status === 'approved' ? (
                    <Space size={8}>
                      <span className="task-status-hint task-status-hint--approved">
                        <span className="task-hint-dot" /> 待投递（工作台可一键发起）
                      </span>
                      <Button size="small" className="task-ghost-btn" icon={<UndoOutlined />} onClick={() => onRevert(p.id)}>
                        撤回
                      </Button>
                    </Space>
                  ) : p.status === 'approved_queue' ? (
                    <Space size={8}>
                      <Tooltip title="长时间停在这里通常是投递前置校验没过（缺职业画像 / 方向未确认 / 引擎未就绪 / 今日已达上限）。撤回后退回「待确认」，补齐条件再确认即可。">
                        <span className="task-status-hint task-status-hint--queued">
                          <span className="task-hint-dot" /> 正在投递队列中
                        </span>
                      </Tooltip>
                      <Button size="small" className="task-ghost-btn" icon={<UndoOutlined />} onClick={() => onRevertQueued(p)}>
                        撤回
                      </Button>
                    </Space>
                  ) : p.status === 'sent' ? (
                    <span className="task-status-hint task-status-hint--sent">
                      ✓ 已投递完成
                    </span>
                  ) : p.status === 'failed' ? (
                    <Button size="small" danger icon={<ReloadOutlined />} onClick={() => onRetry(p.id)}>
                      重试投递
                    </Button>
                  ) : (
                    <Button size="small" type="primary" className="task-approve-btn" icon={<CheckCircleFilled />} onClick={() => onApprove(p.id)}>
                      批准投递
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        })
      )}

      {/* 匹配点 / 缺口「查看全部」小窗：完整内容展示，缺口逐条附匹配说明 */}
      <Modal
        open={!!detailModal}
        onCancel={() => setDetailModal(null)}
        footer={null}
        width={580}
        title={
          detailModal ? (
            <div>
              <span style={{ fontSize: 15 }}>{detailModal.kind === 'match' ? '匹配点（全部）' : '缺口与提醒（全部）'}</span>
              <div style={{ fontSize: 12, fontWeight: 400, color: 'var(--fg-muted)', marginTop: 2 }}>
                {cleanTitle(detailModal.item.job?.title, detailModal.item.job?.salary)}
              </div>
            </div>
          ) : ''
        }
      >
        {detailModal && detailModal.kind === 'match' && (
          <ul className="detail-modal-list">
            {(detailModal.item.analysis?.matchedEvidence || []).map((e, i) => (
              // 审查 §四表 24：条目为唯一文案 → 用文本作 key（`i` 仅用于展示序号）
              <li key={e} className="detail-modal-item detail-modal-item--match">
                <span className="detail-modal-idx">{i + 1}</span>
                <span className="detail-modal-text">{e}</span>
              </li>
            ))}
          </ul>
        )}
        {detailModal && detailModal.kind === 'gap' && (
          <>
            <ul className="detail-modal-list">
              {(detailModal.item.analysis?.gaps || []).map((g, i) => {
                const { name, note } = splitGapWithNote(g);
                return (
                  // 审查 §四表 24：缺口原文（g）在同一条目内唯一 → 用它作 key（`i` 仅用于序号）
                  <li key={g} className="detail-modal-item">
                    <span className="detail-modal-idx">{i + 1}</span>
                    <div className="detail-modal-gap">
                      <span className={'detail-modal-gap-name' + (g.startsWith('表达缺口') ? ' detail-modal-gap-name--expr' : '')}>{name}</span>
                      <span className="detail-modal-gap-note">{note}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
            {detailModal.item.analysis?.risks?.length ? (
              <>
                <div className="detail-modal-subtitle">
                  <WarningOutlined /> 风险提醒
                </div>
                <ul className="detail-modal-list">
                  {(detailModal.item.analysis.risks || []).map((r, i) => (
                    // 审查 §四表 24：风险文案唯一 → 用文本作 key（`i` 仅用于序号）
                    <li key={r} className="detail-modal-item detail-modal-item--risk">
                      <span className="detail-modal-idx">{i + 1}</span>
                      <span className="detail-modal-text">{r}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
      </Modal>

      {/* 面试日程录入 / 改约：改时间会重置两次提醒标记（按新时间重新计时） */}
      <Modal
        title={ivTarget?.interview ? '面试改约' : '录入面试日程'}
        open={Boolean(ivTarget)}
        onCancel={() => setIvTarget(null)}
        width={460}
        footer={[
          <Button
            key="clear"
            danger
            disabled={!ivTarget?.interview}
            onClick={clearInterview}
          >
            清除日程
          </Button>,
          <Button key="cancel" onClick={() => setIvTarget(null)}>取消</Button>,
          <Button key="save" type="primary" onClick={saveInterview}>保存</Button>,
        ]}
      >
        {ivTarget ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, opacity: 0.75 }}>
              {cleanTitle(ivTarget.job?.title, ivTarget.job?.salary)}
              {ivTarget.job?.company ? ` @ ${ivTarget.job.company}` : ''}
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.7, marginBottom: 4 }}>面试时间（本地时间）</div>
              <DatePicker
                showTime={{ format: 'HH:mm' }}
                format="YYYY-MM-DD HH:mm"
                value={ivAt}
                onChange={(v) => setIvAt(v)}
                style={{ width: '100%' }}
                placeholder="选择日期与时间"
                allowClear={false}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.7, marginBottom: 4 }}>面试方式</div>
              <Segmented
                value={ivMode}
                onChange={(v) => setIvMode(v as InterviewMode)}
                options={([
                  ['video', '视频'],
                  ['onsite', '现场'],
                  ['phone', '电话'],
                  ['unknown', '未定'],
                ] as Array<[InterviewMode, string]>).map(([value, label]) => ({ value, label }))}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.7, marginBottom: 4 }}>地点 / 会议链接（可选）</div>
              <Input value={ivPlace} onChange={(e) => setIvPlace(e.target.value)} placeholder="如：3 号楼 2 层会议室 / 腾讯会议链接" />
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.7, marginBottom: 4 }}>备注（可选）</div>
              <Input value={ivNote} onChange={(e) => setIvNote(e.target.value)} placeholder="如：带上作品集 / 先做笔试" />
            </div>
            <div style={{ fontSize: 12, opacity: 0.6 }}>
              会在前一天 20:00 与面试前 1 小时各提醒一次（同一场只提醒一次）；改约后按新时间重新计时。
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
