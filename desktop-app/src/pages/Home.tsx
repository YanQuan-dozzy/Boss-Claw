/**
 * 【主模块：首页】导航 key = 'home'（App.tsx 按 key 渲染本页）
 * 子模块：
 * - 页首入口（使用文档 / 任务进度 / 工作台）
 * - 数据概览指标卡（今日投递 / 成功率 / 待处理岗位 / 剩余次数，MetricCard）
 * - 任务控制中心（开始/暂停/停止、批量确认、失败恢复、目标进度）
 * - 辅助信息区（运行状态 / 配置进度 / 快速入口 / 最近动态）
 */
import PageHeader from '@/components/PageHeader';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Progress, message, Drawer, Spin, Modal, notification, Steps } from 'antd';
import {
  FileTextOutlined,
  AimOutlined,
  ThunderboltOutlined,
  ProfileOutlined,
  ApiOutlined,
  SettingOutlined,
  BarChartOutlined,
  RocketOutlined,
  RobotOutlined,
  MessageOutlined,
  CheckCircleFilled,
  RightOutlined,
  HomeOutlined,
  PlayCircleOutlined,
  PauseCircleOutlined,
  StopOutlined,
  PlusOutlined,
  CheckOutlined,
  CloseOutlined,
  ReloadOutlined,
  GlobalOutlined,
  BookOutlined,
} from '@ant-design/icons';
import { useAppStore } from '@/store/useAppStore';
import type { RouteKey, SettingsTabKey } from '@/store/useAppStore';
import { useDataStore } from '@/store/useDataStore';
import { isExternalPending } from '@/lib/bossclaw/extensionCapture';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { profileHasCore } from '@/lib/bossclaw/profile';
import { rerankPending, promoteApprovedToQueue } from '@/lib/bossclaw/priority';
import { createTasks } from '@/lib/bossclaw/tasks';
import { MetricCard } from '@/components/MetricCard';
import { electronApi } from '@/lib/electronApi';
import { effectiveDailyCap, enabledSentCount } from '@/lib/bossclaw/safety';
import { deliverySuccessRate } from '@/lib/bossclaw/statsAggregate';
import { PLATFORM_IDS, platformLabel, type JobPlatform } from '@/lib/bossclaw/platforms';
import type { PendingItem } from '@/lib/bossclaw/types';
import MarkdownView from '@/components/MarkdownView';

/** 首页配置进度步骤。带 tab 的步骤点击直达设置页对应分区（key='settings' + tab='llm'） */
interface HomeStep {
  key: RouteKey;
  /** 设置页分区（仅「配置 AI 模型」使用） */
  tab?: SettingsTabKey;
  icon: ReactNode;
  label: string;
}

const STEPS: HomeStep[] = [
  { key: 'settings', tab: 'llm', icon: <ApiOutlined />, label: '配置 AI 模型' },
  { key: 'resume', icon: <FileTextOutlined />, label: '导入简历' },
  { key: 'resume', icon: <ProfileOutlined />, label: '生成职业画像' },
  { key: 'directions', icon: <AimOutlined />, label: '选择投递方向' },
  { key: 'workbench', icon: <ThunderboltOutlined />, label: '工作台投递' },
];

/** 「使用前必读」抽屉顶部的静态上手流程引导（Issue #35）：
 * 不回读首页完成状态，避免重复维护进度判定逻辑；点击任一步关闭抽屉并跳到对应页面。 */
const DOC_FLOW_STEPS: Array<{ key: RouteKey; tab?: SettingsTabKey; title: string; badge?: string; description: string }> = [
  { key: 'settings', tab: 'llm', title: '配置 AI 模型', badge: '（必做）', description: 'API Key / 模型名' },
  { key: 'resume', title: '导入简历', description: '解析并核对原文' },
  { key: 'resume', title: '核对职业画像', description: '删改不准确项' },
  { key: 'directions', title: '确认投递方向', description: '勾选并点确认' },
  { key: 'workbench', title: '开始投递', description: '先单条验收再放量' },
];

// 「未配置大模型」的顶部一次性通知：固定 key + 只弹一次（与设置页的同类提醒同一套写法：
// placement:'top' + duration 9s + 进度条 + 点击直达）。说明类文案不常驻页面，是项目既有口径。
const LLM_NOTICE_KEY = 'llm-not-configured-notice';
const LLM_NOTICE_DURATION = 9;
/** 本次会话是否已提示过（模块级：跨页面切换不重复弹；重启应用后重新评估） */
let llmNoticeShown = false;

const QUICK_ENTRIES = [
  { key: 'assistant', icon: <RobotOutlined />, title: '定制简历' },
  { key: 'autochat', icon: <MessageOutlined />, title: '自动沟通' },
  { key: 'settings', icon: <SettingOutlined />, title: '设置' },
] as const;

/** 第 5 步「工作台投递」的进度事实：唯一判定入口。
 *
 * 语义 = **至少成功投出第一份**（`sent`），而不是「队列里有动作」。
 * 历史 bug：原判定为 `status === 'approved_queue' || status === 'sent'`，把「投递中」也算完成，
 * 且完全不认 `failed`，于是「批准后没启动」（停在 approved）与「投递失败」（变 failed）两种
 * 现实路径都会让进度永久停在 80%，而界面不给任何解释。
 * 这里把事实与「下一步该做什么」一起算出来，供进度、步骤条、诊断行三处共用（单一真相）。
 *
 * `engineRunning` 必须由调用方传入（即订阅的 `autoAssist`）：曾在函数内读 store 快照，
 * 结果引擎启停而 `pending` 未变时诊断文案不刷新，提示与实际状态脱节。 */
function evalDeliveryStep(pending: PendingItem[], engineRunning: boolean) {
  const count = (st: PendingItem['status']) => pending.filter((p) => p.status === st && !isExternalPending(p)).length;
  const counts = {
    approved: count('approved'),
    approvedQueue: count('approved_queue'),
    sent: count('sent'),
    failed: count('failed'),
    pending: count('pending'),
  };
  // 已成功投递过（含历史：只要存在 sent 条目即算走完，不因后续条目失败而回退）
  const delivered = counts.sent > 0;

  /** 未完成时的归因提示（区分「该做什么」与「为什么没成」），已完成时返回 null */
  let diagnosis: string | null = null;
  if (!delivered) {
    if (counts.failed > 0) {
      // 失败优先于「待处理」：失败是用户最需要知道、也最容易忽略的终态
      diagnosis = `${counts.failed} 个岗位投递失败，请到工作台查看原因并重试`;
    } else if (counts.approvedQueue > 0) {
      diagnosis = engineRunning
        ? `${counts.approvedQueue} 个岗位投递中，可在工作台查看进度`
        : `投递已停止，点击「开始投递」继续处理队列中的 ${counts.approvedQueue} 个岗位`;
    } else if (counts.approved > 0) {
      diagnosis = `${counts.approved} 个岗位已确认，点击「开始投递」即可投递`;
    } else if (counts.pending > 0) {
      diagnosis = `工作台有 ${counts.pending} 个岗位待确认`;
    } else {
      diagnosis = '请先在工作台采集岗位或加入任务';
    }
  }
  return { delivered, counts, diagnosis };
}

export default function Home() {
  const profile = useDataStore((s) => s.profile);
  const resumeText = useDataStore((s) => s.resumeText); // 订阅 resumeText，避免外部改动后进度/步骤过期
  const directionPlan = useDataStore((s) => s.directionPlan);
  const pending = useDataStore((s) => s.pending);
  const stats = useDataStore((s) => s.stats);
  const logs = useRuntimeLogsStore((s) => s.logs);
  const setPending = useDataStore((s) => s.setPending);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const recomputeStats = useDataStore((s) => s.recomputeStats);
  const setTaskRuns = useDataStore((s) => s.setTaskRuns);
  const setRoute = useAppStore((s) => s.setRoute);
  const autoAssist = useAppStore((s) => s.autoAssist);
  const setAutoAssist = useAppStore((s) => s.setAutoAssist);
  const bossLoggedIn = useAppStore((s) => s.bossLoggedIn);
  const bossRisk = useAppStore((s) => s.bossRisk);
  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const isLLMConfigured = useSettingsStore((s) => s.isLLMConfigured);
  const config = useSettingsStore((s) => s.config);
  const openSettings = useAppStore((s) => s.openSettings);
  // 大模型是否已配置（Base URL / API Key / 模型名三者齐备）——配置进度的第 1 步判定依据
  const llmReady = isLLMConfigured();
  // 今日目标 = 各「已启用」平台每日目标合计（每平台上限于平台侧/防封号收窄；仅 BOSS 时即原 120）
  const dailyGoal = effectiveDailyCap(config);
  // 「今日投递」必须按 sentAt 过滤当天，**且与每日上限（dailyGoal = effectiveDailyCap）同源**：
  // 每日上限只累加「已启用」平台的额度，故分子也必须只统计「已启用」平台的今日投递，
  // 否则用户关闭某平台后，该平台的历史投递仍计入分子、却不贡献分母 → 进度条显示
  // 「今日 150 / 目标 120」这类越界值。（与批次 13 守卫口径对称，同一条规则）
  // 注意：store 的 stats.sent 是**累计**已投递总数（无日期过滤），直接拿来当「今日」会把
  // 昨天乃至更早投递的岗位也算进来（表现为「昨天投的显示成今日投递」）。
  const sentToday = enabledSentCount(config, pending);
  // 投递成功率 = 成功 / (成功 + 失败)，累计口径，恒 ≤100%（口径见 statsAggregate.deliverySuccessRate）。
  // 旧实现写作「今日投递 ÷ 队列总数」：分子是一天内的事件、分母是整条队列，量纲不一致，
  // 任意数据下都能算出 >100%，与用户理解的「成功率」也不是一回事。
  const deliverSuccessRatePct = deliverySuccessRate(stats.sent, stats.failed);
  // 使用前必读文档抽屉
  const [docOpen, setDocOpen] = useState(false);
  const [docText, setDocText] = useState('');
  const [docLoading, setDocLoading] = useState(false);
  // 首次启动引导：把「使用前必读」读完，只看一次
  const docIntroSeen = useAppStore((s) => s.docIntroSeen);
  const markDocIntroSeen = useAppStore((s) => s.markDocIntroSeen);
  // 首次渲染就确定是否显示引导，避免同一帧叠加模型通知。
  const [introOpen, setIntroOpen] = useState(
    () => !docIntroSeen && !resumeText && !profile && pending.length === 0
  );

  const handleOpenDoc = async () => {
    setDocOpen(true);
    if (docText || docLoading) return; // 已加载 / 加载中
    setDocLoading(true);
    // M-36：IPC 拒绝/异常时必须复位 loading，否则按钮永久转圈（原实现无 try/catch）
    try {
      const r = await electronApi.readDoc();
      if (r.ok && r.text) {
        setDocText(r.text);
      } else {
        message.warning(r.error || '使用文档读取失败');
      }
    } catch (e: any) {
      message.warning(`使用文档读取失败：${e?.message || '未知错误'}`);
    } finally {
      setDocLoading(false);
    }
  };

  /**
   * 首次引导弹窗收口。两个按钮都要落「已看过」标记：
   * 否则用户点了「稍后阅读」却没读，下次启动还会再弹一次，变成骚扰。
   */
  const closeIntro = (goRead: boolean) => {
    markDocIntroSeen();
    setIntroOpen(false);
    if (goRead) void handleOpenDoc();
  };

  // 第 5 步（投递）的事实 + 归因：进度条、步骤条、诊断行三处共用同一个结果（单一真相）。
  // 依赖 autoAssist：引擎启停会改变「队列中但已停止」这类归因文案，必须触发重算。
  const delivery = evalDeliveryStep(pending, autoAssist);

  const statusCells = [
    { icon: <ThunderboltOutlined />, label: '投递引擎', value: autoAssist ? '运行中' : '已停止', on: autoAssist },
    {
      icon: <GlobalOutlined />,
      label: 'BOSS 登录',
      // 风控与「未登录」是两件事：前者要处理环境（代理/VPN/冷却），后者要重扫码。
      value: bossRisk ? `风控 ${bossRisk.code}` : bossLoggedIn === true ? '已登录' : bossLoggedIn === false ? '未登录' : '检测中',
      on: bossLoggedIn === true && !bossRisk,
    },
    { icon: <ApiOutlined />, label: '本地桥接', value: bridgeStatus === 'connected' ? '已连接' : '未连接', on: bridgeStatus === 'connected' },
    { icon: <RocketOutlined />, label: 'AI 模型', value: llmReady ? '已配置' : '未配置', on: llmReady },
    { icon: <AimOutlined />, label: '投递方向', value: directionPlan?.confirmed ? '已确认' : '未确认', on: Boolean(directionPlan?.confirmed) },
  ];

  const stepStates = [
    llmReady ? 'done' : 'todo',
    resumeText ? 'done' : 'todo',
    profileHasCore(profile) ? 'done' : 'todo',
    directionPlan?.confirmed ? 'done' : 'todo',
    delivery.delivered ? 'done' : 'todo',
  ];
  const progress = Math.round(stepStates.filter((s) => s === 'done').length / STEPS.length * 100);
  const currentStep = stepStates.findIndex((s) => s !== 'done');

  /** 真正启动投递引擎（通过前置校验之后） */
  const startAssistNow = () => {
    setRoute('workbench');
    const { next, count } = promoteApprovedToQueue(pending, useSettingsStore.getState().config);
    if (count) setPending(next);
    if (!useAppStore.getState().autoAssist) setAutoAssist(true);
  };

  const handleStartAssist = () => {
    // 登录门禁按「待投递岗位所在平台」判定（与工作台口径一致，platformLogins 为 cookie 权威探测）：
    // 只检查队列里真实要投递的平台，不再拿 BOSS 登录态去拦截智联/猎聘/51job 的投递。
    const pendingData = useDataStore.getState().pending;
    const platforms = new Set<JobPlatform>();
    for (const p of pendingData) {
      if (p.status === 'approved' || p.status === 'approved_queue') {
        platforms.add(String(p.job?.platform || 'boss') as JobPlatform);
      }
    }
    const logins = useAppStore.getState().platformLogins;
    for (const pf of PLATFORM_IDS) {
      if (!platforms.has(pf)) continue;
      const st = logins[pf];
      if (st === false) {
        message.warning(`请先在「工作台」右侧浏览器登录 ${platformLabel(pf)}，未登录不能启动`);
        setRoute('workbench');
        return;
      }
      if (st == null) {
        message.warning(`正在检测 ${platformLabel(pf)} 登录状态，请稍候再试`);
        return;
      }
    }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); setRoute('resume'); return; }
    if (!directionPlan?.confirmed) { message.warning('请先到「投递方向」确认方向'); setRoute('directions'); return; }
    // 未配置大模型：**不硬拦**（本地规则仍能评分并生成招呼语，功能可用），但必须让用户知情后再继续。
    // 此前无任何提示，用户会在不知道「AI 没参与」的情况下拿本地分数投递，事后才从日志里找原因。
    if (!llmReady) {
      Modal.confirm({
        title: '未配置大模型 API Key，AI 分析当前不可用',
        content:
          '岗位评分与打招呼语将改用本地规则生成，可用但与 AI 相比偏粗；采集与投递流程不受影响。建议先配置 API Key。',
        okText: '去配置',
        cancelText: '继续（本地规则）',
        onOk: () => openSettings('llm'),
        onCancel: () => startAssistNow(),
      });
      return;
    }
    startAssistNow();
  };

  const handlePauseAssist = () => setAutoAssist(false);
  const handleStopAssist = () => setAutoAssist(false);

  const handleCreateTasks = () => {
    if (!profile) { message.warning('请先生成职业画像'); setRoute('resume'); return; }
    if (!directionPlan?.confirmed) { message.warning('请先确认投递方向'); setRoute('directions'); return; }
    const runs = createTasks(profile, config, directionPlan);
    // 「新建任务」只重建「投递任务」；采集任务（cr_ 前缀，由工作台「搜索采集」自动生成）必须保留，
    // 否则一次新建任务会把任务进度页的采集卡片全部清空（两模块共用 taskRuns 数据源）。
    const keptCollectRuns = useDataStore.getState().taskRuns.filter((r) => String(r.id || '').startsWith('cr_'));
    setTaskRuns([...runs, ...keptCollectRuns]);
    addLog('success', `已基于 ${runs.length} 个「方向×关键词×城市」组合新建任务`);
    message.success(`已新建 ${runs.length} 个任务`);
    setRoute('workbench');
  };

  const handleApproveAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending' && !isExternalPending(p));
    if (waiting.length === 0) { message.info('没有待确认的岗位'); return; }
    const next = rerankPending(
      pending.map((p) => (p.status === 'pending' && !isExternalPending(p) ? { ...p, status: 'approved' as const, approvedAt: p.approvedAt || Date.now() } : p)),
      useSettingsStore.getState().config
    );
    setPending(next);
    addLog('success', `已确认 ${waiting.length} 个岗位，等待「开始投递」`);
    message.success(`已批准 ${waiting.length} 个岗位（待投递）`);
    setRoute('workbench');
  };

  const handleRejectAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending' && !isExternalPending(p));
    if (waiting.length === 0) { message.info('没有待忽略的岗位'); return; }
    setPending(pending.map((p) => (p.status === 'pending' && !isExternalPending(p) ? { ...p, status: 'ignored' as const } : p)));
    addLog('info', `已忽略 ${waiting.length} 个岗位`);
    message.success(`已忽略 ${waiting.length} 个岗位`);
    recomputeStats();
  };

  useEffect(() => { recomputeStats(); }, [recomputeStats]);

  // 「状态事实」提醒：首页挂载时若大模型未配置 → 写一条 WARN + 弹一次顶部通知（各只一次）。
  // 与 llm.ts 里「AI 真回落本地时」的那条（行为事实）分工不同：这条在用户还没用任何 AI 功能时
  // 就能看到归因，不至于等到采集/投递跑完才去日志里猜「为什么没有 AI 结果」。
  useEffect(() => {
    // 首次引导弹窗开着时先不弹：两个浮层同时出现会互相抢注意力，
    // 等引导关掉后依赖变化会重跑这里，届时再提示。
    if (llmReady || llmNoticeShown || introOpen || docOpen) return;
    llmNoticeShown = true;
    addLog('warn', '未配置 API Key，岗位评分与内容生成将使用本地规则。');
    notification.warning({
      key: LLM_NOTICE_KEY,
      placement: 'top',
      duration: LLM_NOTICE_DURATION,
      showProgress: true,
      message: '未配置 API Key，当前使用本地规则',
      description: '点击前往设置，启用 AI 分析与生成。',
      onClick: () => openSettings('llm'),
    });
  }, [llmReady, addLog, openSettings, introOpen, docOpen]);

  return (
    <div className="page home-page">
      <PageHeader icon={<HomeOutlined />} title="首页">
        <Button icon={<BookOutlined />} onClick={handleOpenDoc}>阅读使用文档</Button>
        <Button icon={<ProfileOutlined />} onClick={() => setRoute('tasks')}>任务进度</Button>
        <Button type="primary" icon={<ThunderboltOutlined />} onClick={() => setRoute('workbench')}>
          打开工作台
        </Button>
      </PageHeader>

      <div className="short-grid cols-4">
        <MetricCard title="今日投递" value={sentToday} suffix="次" icon={<CheckCircleFilled />} />
        <MetricCard title="今日剩余" value={Math.max(0, dailyGoal - sentToday)} suffix="次"
          type="remaining" icon={<RocketOutlined />} />
        <MetricCard title="待处理岗位" value={stats.pending} suffix="个" type="pending" icon={<ProfileOutlined />} />
        <MetricCard
          title="投递成功率"
          value={deliverSuccessRatePct}
          type="success-rate"
          detail={`累计成功 ${stats.sent} / 失败 ${stats.failed}（跳过与外部网申不计）`}
          icon={<BarChartOutlined />}
        />
      </div>

      <section className="soft-block home-panel">
        <div className="home-panel__head">
          <h2>任务控制</h2>
          <div className="home-progress" title="各已启用平台合计">
            今日目标
            <Progress percent={Math.min(100, Math.round(sentToday / Math.max(1, dailyGoal) * 100))}
              showInfo={false} strokeColor="var(--brand)" />
            <strong>{sentToday} / {dailyGoal}</strong>
          </div>
        </div>
        <div className="ctrl-toolbar">
          {autoAssist ? (
            <Button icon={<PauseCircleOutlined />} onClick={handlePauseAssist}>暂停投递</Button>
          ) : (
            <Button type="primary" icon={<PlayCircleOutlined />} onClick={handleStartAssist}>开始投递</Button>
          )}
          <Button danger icon={<StopOutlined />} onClick={handleStopAssist} disabled={!autoAssist}>停止投递</Button>
          <Button icon={<PlusOutlined />} onClick={handleCreateTasks}>新建任务</Button>
          <Button icon={<CheckOutlined />} onClick={handleApproveAll}>批量确认</Button>
          <Button icon={<CloseOutlined />} onClick={handleRejectAll}>全部忽略</Button>
          <Button icon={<AimOutlined />} onClick={() => setRoute('directions')}>管理方向</Button>
          <Button icon={<ReloadOutlined />} onClick={() => setRoute('tasks')}>失败恢复</Button>
        </div>
      </section>

      <section className="soft-block home-panel">
        <div className="home-panel__head">
          <h2>配置进度</h2>
          <div className="home-progress">
            <Progress percent={progress} showInfo={false} strokeColor="var(--brand)" />
            <strong>{progress}%</strong>
          </div>
        </div>
        <div className="short-grid cols-5">
          {STEPS.map((s, i) => {
            const state = i === currentStep ? 'current' : stepStates[i];
            return (
              <button
                key={s.label}
                type="button"
                className={'step-item is-' + state}
                aria-current={state === 'current' ? 'step' : undefined}
                aria-label={state === 'done' ? s.label + '，已完成' : s.label}
                onClick={() => s.tab ? openSettings(s.tab) : setRoute(s.key)}
              >
                <span className="step-dot">{state === 'done' ? <CheckCircleFilled /> : s.icon}</span>
                <span className="step-label">{s.label}</span>
              </button>
            );
          })}
        </div>
        {delivery.diagnosis && (currentStep === STEPS.length - 1 || delivery.counts.failed > 0) && (
          <div className="config-progress-hint">{delivery.diagnosis}</div>
        )}
      </section>

      <section className="soft-block home-panel">
        <h2>运行状态</h2>
        <div className="short-grid cols-5">
          {statusCells.map((c) => (
            <div className="status-cell" key={c.label}>
              <span className="cell-icon" style={{ color: c.on ? 'var(--brand)' : 'var(--fg-muted)' }}>{c.icon}</span>
              <div>
                <div className="cell-label">{c.label}</div>
                <div className="cell-value">{c.value}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <div className="home-bottom">
        <section className="soft-block home-panel">
          <h2>最近动态</h2>
          {logs.length === 0 ? (
            <div className="home-log-empty">暂无动态</div>
          ) : (
            logs.slice(-5).reverse().map((l, i) => (
              <div className="timeline-item" key={l.id ?? `${l.time}-${i}`}>
                <span className={'tl-dot ' + l.level} />
                <time className="tl-time">{new Date(l.time).toLocaleTimeString()}</time>
                <span className="tl-msg" title={l.msg}>{l.msg}</span>
              </div>
            ))
          )}
        </section>
        <section className="soft-block home-panel">
          <h2>快速入口</h2>
          {QUICK_ENTRIES.map((q) => (
            <button type="button" key={q.key} className="quick-entry" onClick={() => setRoute(q.key)}>
              <span className="qe-icon">{q.icon}</span>
              <span className="qe-title">{q.title}</span>
              <RightOutlined className="qe-arrow" />
            </button>
          ))}
        </section>
      </div>

      {/* 使用前必读文档抽屉 */}
      <Drawer
        title={
          <span>
            <BookOutlined style={{ color: 'var(--brand)', marginRight: 8 }} />使用前必读
          </span>
        }
        placement="right"
        width={760}
        open={docOpen}
        closable={false}
        onClose={() => setDocOpen(false)}
        styles={{ body: { padding: '16px 24px', overflow: 'auto' } }}
      >
        <div
          style={{
            marginBottom: 16,
            padding: '12px 14px 10px',
            borderRadius: 8,
            border: '1px solid var(--border)',
            background: 'var(--bg)',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 10 }}>
            上手流程
          </div>
          <Steps
            size="small"
            labelPlacement="vertical"
            current={-1}
            onChange={(stepIdx) => {
              const target = DOC_FLOW_STEPS[stepIdx];
              if (!target) return;
              setDocOpen(false);
              if (target.tab) openSettings(target.tab);
              else setRoute(target.key);
            }}
            items={DOC_FLOW_STEPS.map((s) => ({
              title: (
                <span style={{ fontSize: 12, lineHeight: '17px', color: 'var(--fg)', fontWeight: 500, whiteSpace: 'nowrap' }}>
                  {s.title}
                  {s.badge && (
                    <>
                      <br />
                      <span style={{ fontSize: 11, color: 'var(--brand)', fontWeight: 600 }}>{s.badge}</span>
                    </>
                  )}
                </span>
              ),
              description: <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{s.description}</span>,
              status: 'wait' as const,
            }))}
          />
        </div>
        {docLoading ? (
          <div style={{ textAlign: 'center', padding: 48 }}>
            <Spin tip="文档加载中..." />
          </div>
        ) : docText ? (
          <MarkdownView text={docText} />
        ) : (
          <div style={{ textAlign: 'center', padding: 48, color: 'var(--fg-muted)' }}>文档加载失败，请稍后重试</div>
        )}
      </Drawer>

      {/* 首次启动引导：先把使用说明读完再动手（只出现一次） */}
      <Modal
        open={introOpen}
        onCancel={() => closeIntro(false)}
        centered
        width={580}
        title="首次使用 BossClaw"
        okText="阅读使用文档"
        cancelText="稍后阅读"
        onOk={() => closeIntro(true)}
      >
        <ol style={{ paddingLeft: 18, lineHeight: 2, color: 'var(--fg-muted)' }}>
          <li>在设置中填写 API Key 启用 AI，未配置时使用本地规则。</li>
          <li>导入简历，生成职业画像并确认投递方向。</li>
          <li>首次投递成功后会自动暂停，请核对沟通对象和内容。</li>
        </ol>
      </Modal>
    </div>
  );
}
