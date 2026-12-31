/**
 * 【主模块：工作台】导航 key = 'workbench'（App.tsx 常驻宿主单独挂载，切换页面仍后台运行）
 * 布局：左（侧栏 Sidebar）｜中（投递任务控制台）｜右（内置浏览器 <BrowserView>）
 * 中栏子模块：
 * - 岗位进度卡（wb-progress-card：搜索中/待确认/待投递/投递中/已完成/失败 统计 + 搜索采集/隐身采集/加入任务 + 可视化采集进度 + 当前投递任务详情）
 * - 岗位筛选区（wb-filter-section：Segmented 过滤器 + 显示已忽略/跳过）
 * - 岗位卡片列表（wb-jobs：待确认岗位卡，批准/跳过/修正优先级等操作）
 * 右栏子模块：内置浏览器（BrowserView 多平台标签 webview，含 BOSS 等平台登录态与岗位详情页）
 */
import { useEffect, useRef, useState, useMemo, useCallback, memo } from 'react';
import { Button, Card, Empty, Progress, Tag, Typography, message, Segmented, Tooltip, Space, Select, Alert, Modal, Input, Checkbox } from 'antd';
import {
  CheckOutlined, ReloadOutlined, EyeOutlined, SearchOutlined,
  StopOutlined, UndoOutlined, ThunderboltOutlined,
  PauseOutlined, CaretRightOutlined, InfoCircleOutlined, DeleteOutlined,
  RobotOutlined, ExclamationCircleOutlined, StarFilled, StarOutlined,
} from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore, type LogLevel } from '@/store/useRuntimeLogsStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useAppStore } from '@/store/useAppStore';
import { useScheduleStore } from '@/store/useScheduleStore';
import { notifyRiskPaused, notifyValidationPaused } from '@/lib/notify';
import BrowserView, { WebviewApi } from '@/components/BrowserView';
import GreetingEditor from '@/components/GreetingEditor';
import PlatformChip from '@/components/PlatformChip';
import CompanyBizPanel from '@/components/CompanyBizPanel';
import CompanyDueDiligencePanel from '@/components/CompanyDueDiligencePanel';
import ProgressStageSelect from '@/components/ProgressStageSelect';
import FollowupPanel from '@/components/FollowupPanel';
import { ChevronDown } from '@/components/ChevronDown';
import { LogConsole } from '@/components/LogConsole';
import { rerankPending, promoteApprovedToQueue } from '@/lib/bossclaw/priority';
import { summarizeSkipped, skippedTotal } from '@/lib/bossclaw/skipSummary';
import { analyzeJob, resolveQueueMinScore } from '@/lib/bossclaw/matching';
import { degreeRequirementReminder } from '@/lib/bossclaw/jobMatch';
import { fitLevelLabel } from '@/lib/bossclaw/fitLevel';
import { isLocationExcluded } from '@/lib/bossclaw/locationFilter';
import { isCompanyExcluded } from '@/lib/bossclaw/companyFilter';
import { MATCH_SCORE_COLOR, formatDateTime } from '@/lib/bossclaw/statsAggregate';
import { isJdKeywordExcluded } from '@/lib/bossclaw/jdKeywordFilter';
import { checkJobExpiry, isExpiryFilterEnabled, PLATFORM_EXPIRY_DEFAULT } from '@/lib/bossclaw/jobExpiry';
// 岗位探活：出队前置（零成本）+ 投递页就绪后真实页面探测，判死转 skipped 不消耗配额/Token
import { judgeStoredLiveness, judgeLiveness, closedSkipPatch, isClosedJob, type LivenessVerdict } from '@/lib/bossclaw/liveness';
import { makePendingItem, jobUrlKey, sameJobSoft } from '@/store/useDataStore';
// 长列表窗口化：首屏只渲染前 N 张卡，滚到底自动增量
import { useListWindow } from '@/lib/hooks';
import { sliceWindow, windowLabel } from '@/lib/listWindow';
import { checkBossLoginDetail } from '@/lib/bossLogin';
// OpenClaw 桥接事件上报（可选模块；桥未启动时静默失败）——求职日报的数据来源
import { bridgeEvent } from '@/lib/bridgeClient';
import { stageToPhase, taskStageMetaFor } from '@/lib/bossclaw/taskState';
import { jobCardStatus, scoreChip, JOB_ACTION_TIPS } from '@/lib/bossclaw/statusMeta';
import { formatMetaLine, cleanTitle, decodeSalaryDigits } from '@/lib/bossclaw/jobDisplay';
// 「待核实」原因分类：写库时归类、卡片上按类给不同处置建议（见 reviewReason.ts 头注释）
import { classifyReviewReason, REVIEW_REASON_META } from '@/lib/bossclaw/reviewReason';
// 失败诊断流水：把 apply-stage 的「卡在哪一步 / 每步多久」落成可复制的摘要
import { buildDiagnostics, diagnosticsSummary, formatDiagnosticReport } from '@/lib/bossclaw/diagnostics';
// 企业工商摘要（A 层）：卡片上只显示一行状态/注册资本，详细字段在展开区的 CompanyBizPanel
import { bizProfileTag } from '@/lib/bossclaw/companyProfile';
// 企业背调摘要（B/C 层）：只有中/高风险才在卡片上出提示标签，且明示「非权威、不拦截」
import { dueDiligenceTag } from '@/lib/bossclaw/companyDueDiligence';
import { meetsHrActivityFilter, HR_ACTIVITY_FILTER_LABEL } from '@/lib/bossclaw/hrActivity';
import { detectInterviewMode } from '@/lib/bossclaw/interviewMode';
// 岗位性质确定性过滤：外包 / 驻场 + 工作制度，fail-open（未说明一律放行）
import { checkJobNature } from '@/lib/bossclaw/jobNatureFilter';
import { detectWorkSchedule } from '@/lib/bossclaw/workSchedule';
import { buildSearchQueue, type SearchQueueItem } from '@/lib/bossclaw/searchUrl';
// 工作台搜索 / 组合筛选 / 排序（纯函数层，回归见 workbench-filter-regression.mjs）
import { filterJobs, sortJobs, cityOptions, WB_SORT_OPTIONS, type WbSortKey, type WbFilter } from '@/lib/bossclaw/workbenchFilter';
// 本地向量语义搜索 / 找相似（可选包；未装包或运行时不可用时静默回落关键词）
import {
  vectorReady,
  jobVectorText,
  profileVectorText,
  buildSemanticFitLevels,
  SEMANTIC_FIT_LABELS,
  type VectorStatus,
  type SemanticFitLevel,
} from '@/lib/bossclaw/localVector';
import { ensureJobsVectors } from '@/lib/bossclaw/semanticSearch';
import { today as trackingDay } from '@/lib/bossclaw/defaults';
import { ExternalTracking } from '@/components/ExternalTracking';
import { isExternalPending } from '@/lib/bossclaw/extensionCapture';
import { electronApi } from '@/lib/electronApi';
import { buildPlatformSearchQueue, bossCriteriaFromQueueItem, describePlatformCriteria, type PlatformSearchQueueItem } from '@/lib/bossclaw/platformUrls';
import { collectFaultScope, platformEnabled, platformLabel, sortedEnabledPlatforms, PLATFORM_IDS, type JobPlatform } from '@/lib/bossclaw/platforms';
import {
  effectiveDailyCapFor, dailySentCountFor, isLockedOut,
  cooldownRemaining, classifyRiskCode, humanDelayMs, SAFETY_LIMITS, resolveCooldownMs, nextCooldownUntil,
} from '@/lib/bossclaw/safety';
import { sharedPacer, markDelivered, resetDeliveredSinceRest } from '@/lib/bossclaw/deliveryThrottle';
import { shouldPreferStealthChannel } from '@/lib/bossclaw/engineRouting';
// 活跃时段 / 批次休息（**唯一权威**，详见模块头注释）：
// 操作时间戳是**服务端可见的账号级长期统计**，指纹补丁掩盖不了「24 小时无睡眠」「连续上百次不中断」
import { isWithinActiveWindow, nextActiveStartMs, formatActiveWindow, batchRestDelayMs } from '@/lib/bossclaw/activityWindow';
import { resolveCityCode, loadBossCityCodes } from '@/lib/bossclaw/searchUrl';
import { camoufoxSearch, camoufoxSend, camoufoxStatus, camoufoxView, isCamoufoxStopCode, isCamoufoxEnvCode, type CamoufoxJob } from '@/lib/bossclaw/camoufox';
import { claimDelivery, isDeliveryClaimed, releaseDelivery } from '@/lib/bossclaw/deliveryLock';
import type { JobMeta, PendingItem, TaskRun, TaskStage } from '@/lib/bossclaw/types';
import { useAutoChatStore } from '@/store/useAutoChatStore';
import { createAnalysisQueue, type AnalysisQueueStats } from '@/lib/bossclaw/analysisQueue';

const { Text } = Typography;

// 与任务状态机对应的可跟踪阶段（webview DOM 兜底投递会回传这些阶段）
const TRACKED_STAGES: TaskStage[] = [
  'queued', 'open_job', 'open_chat', 'verify_chat_target',
  'fill_message', 'send_message', 'verify_message', 'send_resume', 'verify_result',
];

// 「沟通」阶段包含的跟踪阶段：进入这些阶段后若超过阈值无进展，则跳过当前岗位转投下一个
const COMM_PHASE_STAGES: TaskStage[] = ['open_job', 'open_chat', 'verify_chat_target'];

const STATUS_TAG: Record<string, { color: string; label: string }> = {
  pending: { color: 'default', label: '待确认' },
  approved_queue: { color: 'cyan', label: '投递中' },
  approved: { color: 'blue', label: '待投递' },
  failed: { color: 'red', label: '失败' },
  sent: { color: 'green', label: '已投递' },
  skipped: { color: 'default', label: '已跳过' },
  ignored: { color: 'default', label: '已忽略' },
};

// 投递页「是否还在招」探针的超时。超时 = 没拿到证据 = 放行（fail-open），
// 不能把探针失败当关闭，否则网络抖动会静默吃掉在招岗位。
const LIVENESS_PROBE_TIMEOUT_MS = 4000;

const isJobListUrl = (url: string): boolean => {
  try {
    const p = new URL(url).pathname;
    return /^\/web\/geek\/jobs?\/?$/i.test(p) && !/\/job_detail\//i.test(p);
  } catch {
    return false;
  }
};

// 详情页判定：URL 命中岗位详情格式（job_detail 等）一律视为单个岗位，放行「加入任务」，
// 即便 webview 返回的 listCardCount>1（详情页「相关推荐」区块的卡片会被误统计）也不拦截。
const isJobDetailUrl = (url: string): boolean => /job_detail|jobdetail|\/job\/\d+/i.test(String(url || ''));

// 归一化岗位链接：详情页 URL 去掉 query（如 ?securityId=...）与 hash，统一为 …/job_detail/xxx.html 形式，
// 供「加入任务」守卫与入库使用（避免带 securityId 的完整链接干扰判定与投递）。
const normalizeJobUrl = (url: string): string => {
  const s = String(url || '');
  return isJobDetailUrl(s) ? s.split(/[?#]/)[0] : s;
};

// ===== 采集 → 任务进度 联动 =====
// 采集按「搜索组合（方向 × 关键词 × 城市 × 求职类型）」逐条执行，每条对应「任务进度」页一张任务卡片。
// 任务 id 由「平台 + 组合内容」稳定派生：同一组合重复采集只更新同一条任务，不会无限堆卡片；
// 前缀 cr_ 用于把「采集任务」与「基于投递方向新建的任务」区分开（两者共用 taskRuns 数据源）。
const COLLECT_RUN_PREFIX = 'cr_';
const collectRunId = (platform: JobPlatform, item: { keyword?: string; location?: string; employmentType?: string }): string =>
  `${COLLECT_RUN_PREFIX}${platform}_${[item.keyword, item.location, item.employmentType]
    .map((v) => String(v || '').trim().toLowerCase())
    .join('_')}`;
const isCollectRunId = (id: string): boolean => String(id || '').startsWith(COLLECT_RUN_PREFIX);

/**
 * 定向采集过滤（「任务进度」页点「开始/继续」重跑单个搜索组合时使用）：
 * runIds 为空/缺省 = 原样返回（整批采集）；否则只保留 runId 命中项。
 */
const filterQueueByRunIds = <T extends { keyword?: string; location?: string; employmentType?: string }>(
  platform: JobPlatform,
  queue: T[],
  runIds?: string[]
): T[] => {
  if (!runIds?.length) return queue;
  const wanted = new Set(runIds);
  return queue.filter((item) => wanted.has(collectRunId(platform, item)));
};

/** 从定向 runId 反推目标平台（runId 形如 cr_<platform>_…，平台名不含下划线，parts[1] 即平台）。 */
const platformsFromRunIds = (runIds: string[]): JobPlatform[] => {
  const found = new Set<JobPlatform>();
  for (const id of runIds) {
    const p = String(id).split('_')[1] as JobPlatform;
    if (PLATFORM_IDS.includes(p)) found.add(p);
  }
  return [...found];
};

// ===== 无关键字采集（随机岗位推荐）展示与提醒口径 =====
// 该模式由「设置 → 搜索采集范围控制 → 无关键字采集」开启：采集 URL 只去掉 query（关键词），
// 城市 / 求职类型 / 经验 / 学历 / 薪资 / 公司规模仍按用户设置保留，岗位由平台按账号内的求职意向推荐。
const RANDOM_KEYWORD_LABEL = '随机推荐';
/** 日志 / 提示中统一的关键词口径：空关键词不显示为空引号，而显示「随机推荐」 */
const keywordLabel = (keyword?: string): string => String(keyword || '').trim() || RANDOM_KEYWORD_LABEL;
/** 无关键字采集前置提醒（该模式下每次启动采集都会记一条日志，并在岗位进度卡内常驻显示） */
const NO_KEYWORD_SETUP_REMINDER =
  '无关键字采集：岗位由平台按你账号内的求职意向推荐，请先在 BOSS 直聘（网页 / App）内完善在线简历与求职意向，否则可能采到不相关岗位或空结果';
/** BOSS 在线简历 / 求职意向页（提醒条上的直达入口） */
const BOSS_RESUME_URL = 'https://www.zhipin.com/web/geek/resume';

const LogStream = memo(function LogStream() {
  const logs = useRuntimeLogsStore((s) => s.logs);
  const formattedLogs = useMemo(() => {
    // key 必须用**稳定 id**（store 在写入时生成）。原实现用 `${l.time}-${i}`，
    // 而 i 是 slice(-80) 窗口内的下标 —— 每来一条新日志整个窗口位移、所有 key 变化，
    // 使已 memo 的 LogItem 全量重挂载（大列表下可见的滚动卡顿 + 丢失 DOM 复用）。
    // 历史持久化数据可能缺 id（旧版本写入），此时才回落 `时间-窗口下标`。
    return logs.slice(-80).map((l, i) => ({
      id: l.id || `${l.time}-${i}`,
      time: typeof l.time === 'number' ? new Date(l.time).toLocaleTimeString() : String(l.time),
      level: l.level || 'info',
      msg: l.msg,
    }));
  }, [logs]);

  return (
    <LogConsole
      logs={formattedLogs}
      title="消息与日志"
      maxHeight={220}
      className="wb-log-console"
    />
  );
});

// ===== 福利标签正则常量 =====
// computeWelfareTag 渲染期逐卡执行，原 51 条正则字面量内联在函数体内（每卡多次编译）；
// 提到模块级一次编译，行为完全不变。
const WF_WORK_GOOD: Array<readonly [string, RegExp]> = [
  ['双休', /双休|周末双休|做五休二|朝九晚五|周末休息|8小时工作制|五天制/],
];
const WF_WORK_MID: Array<readonly [string, RegExp]> = [
  ['大小周', /大小周|双单休/],
  ['轮休', /轮休/],
];
const WF_WORK_BAD: Array<readonly [string, RegExp]> = [
  ['单休', /单休|做六休一|六天制/],
];
const WF_INSURE: Array<readonly [string, RegExp]> = [
  ['六险二金', /六险二金|九险二金/],
  ['六险一金', /六险一金/],
  ['五险一金', /五险一金/],
  ['三险一金', /三险一金/],
  ['住房公积金', /住房公积金/],
  ['公积金', /公积金/],
  ['补充医疗', /补充医疗|补充商业保险/],
  ['补充养老', /补充养老|企业年金/],
  ['五险', /[五5]险/],
];
const WF_FULL_INS = /六险二金|六险一金|五险一金|三险一金/;
const WF_FUND = /住房公积金|公积金/;
const WF_BENEFIT: Array<readonly [string, RegExp]> = [
  ['多薪', /(?:13|14|15|16)薪|年底双薪|十三薪/],
  ['年终奖', /年终奖/],
];
const WF_TRAP: Array<readonly [string, RegExp]> = [
  ['弹性工作', /弹性工作|弹性工时|弹性上下班|不定时工作制|不固定工时/],
  ['高提成', /高提成|上不封顶/],
  ['底薪加提成', /底薪\s*[加和]?\s*提成|底薪提成/],
  ['有责底薪', /有责底薪/],
  ['无责底薪', /无责底薪/],
  ['期权', /期权|股权激励/],
  ['分红', /项目分红|事业合伙人|分红/],
  ['收费/押金', /押金|培训费|岗前培训|服装费|保证金|实训|先交|先付费/],
  ['试岗', /无薪试岗|试岗/],
  ['管培生', /管培生/],
  ['储备干部', /储备干部/],
  ['保录/直签', /保录|直签/],
  ['抗压/吃苦', /抗压能力强|能吃苦耐劳/],
  ['无偿加班', /无偿加班|加班文化|强制加班|经常加班|加班较多|加班严重|加班多/],
  ['狼性/末位淘汰', /狼性文化|末位淘汰|末尾淘汰/],
  ['试用期不缴社保', /试用期不缴|试用期无社保|不缴社保|转正才缴/],
  ['长期试用期', /试用期\s*(?:[6-9]\d*|1[0-9]|一年|1年|半年)\s*个?月?/],
  ['长期出差/驻场', /长期出差|频繁出差|出差频繁|驻场/],
  ['无薪实习', /无薪实习|无工资实习|不给实习工资/],
  ['就业歧视', /限男性|限女性|限35岁|已婚已育优先|未婚未育优先/],
];

// 从简历中心招呼语中挑一条与岗位最匹配的
function pickGreetingForJob(job: JobMeta | undefined | null, greetings: string[]): { greeting: string; index: number; score: number } {
  if (!Array.isArray(greetings) || !greetings.length) return { greeting: '', index: -1, score: 0 };
  const title = String(job?.title || '').toLowerCase();
  const skills = Array.isArray(job?.skills) ? job.skills.join(' ').toLowerCase() : '';
  const haystack = `${title} ${skills}`;
  let bestIndex = 0;
  let bestScore = -1;
  for (let i = 0; i < greetings.length; i += 1) {
    const g = String(greetings[i] || '').trim();
    if (!g) continue;
    const keywords = g.match(/[\u4e00-\u9fa5]{2,6}/g) || [];
    let score = 0;
    for (const kw of keywords) if (haystack.includes(kw)) score += 1;
    if (score > bestScore) { bestScore = score; bestIndex = i; }
  }
  return { greeting: String(greetings[bestIndex] || '').trim(), index: bestIndex, score: bestScore };
}

export default function Workbench() {
  const profile = useDataStore((s) => s.profile);
  const resumeText = useDataStore((s) => s.resumeText);
  const pending = useDataStore((s) => s.pending);
  const addPendingItem = useDataStore((s) => s.addPendingItem);
  const updatePending = useDataStore((s) => s.updatePending);
  const setPending = useDataStore((s) => s.setPending);
  const softRemovePendingMany = useDataStore((s) => s.softRemovePendingMany);
  const restoreRecentlyDeleted = useDataStore((s) => s.restoreRecentlyDeleted);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const recomputeStats = useDataStore((s) => s.recomputeStats);
  // 采集任务联动：与「任务进度」页共用 taskRuns（采集时写入，任务进度页实时出现卡片）
  const taskRuns = useDataStore((s) => s.taskRuns);
  const upsertTaskRun = useDataStore((s) => s.upsertTaskRun);
  const updateTaskRun = useDataStore((s) => s.updateTaskRun);
  const config = useSettingsStore((s) => s.config);
  const activateProfile = useSettingsStore((s) => s.activateProfile);
  // 「管理模型」直达设置页的 AI 分区（模型列表在那里增删改）
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  /** 当前激活的模型条目（模型下拉的 value；命中失败时回落到第一条，与设置页同口径） */
  const activeModelProfile =
    config.modelProfiles.find((p) => p.id === config.activeProfileId) || config.modelProfiles[0] || null;
  const autoAssist = useAppStore((s) => s.autoAssist);
  const setAutoAssist = useAppStore((s) => s.setAutoAssist);
  const browserLoginRequest = useAppStore((s) => s.browserLoginRequest);
  const clearBrowserLogin = useAppStore((s) => s.clearBrowserLogin);
  const setRoute = useAppStore((s) => s.setRoute);
  const directionPlan = useDataStore((s) => s.directionPlan);
  // 定时任务「采集」请求（调度器置位，常驻本组件消费后清除；携带目标平台）
  const collectRequest = useScheduleStore((s) => s.collectRequest);
  const [running, setRunning] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [applyStage, setApplyStage] = useState<TaskStage | null>(null);
  const [filter, setFilter] = useState('all');
  const [showIgnored, setShowIgnored] = useState(false);
  // 「被过滤岗位」汇总（跳过原因只写日志时用户只会觉得「岗位变少了」）：
  // 汇总面板可看每类跳过数与依据，并可把某一条放行回「待确认」。
  const [skipSummaryOpen, setSkipSummaryOpen] = useState(false);
  // 本轮采集开始时的跳过数基线：采集结束时用差值提示「本次过滤了多少」
  const skipBaselineRef = useRef(0);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [jobsExpanded, setJobsExpanded] = useState(false);
  // ===== 搜索 / 组合筛选 / 排序 / 多选 =====
  // 全部只做前端内存过滤（不查全库、不支持正则），所以条件变化必须能「一键还原」，
  // 否则用户筛完忘了，会以为岗位被清空了（筛选区右侧常驻「已筛选 N 条 · 清除」提示）。
  const [wbQuery, setWbQuery] = useState('');
  const [wbPlatform, setWbPlatform] = useState<NonNullable<WbFilter['platform']>>('all');
  const [calendarDay, setCalendarDay] = useState(trackingDay);
  useEffect(() => {
    const timer = window.setInterval(() => setCalendarDay(trackingDay()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  const [wbCity, setWbCity] = useState('');
  const [wbMinScore, setWbMinScore] = useState(0);
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [sortKey, setSortKey] = useState<WbSortKey>('smart');
  // ===== 本地向量：语义搜索开关 / 找相似弹窗 =====
  const [vectorStatus, setVectorStatus] = useState<VectorStatus | null>(null);
  const [semanticOn, setSemanticOn] = useState(false);
  const [semanticBusy, setSemanticBusy] = useState(false);
  const [semanticNotice, setSemanticNotice] = useState('');
  const [semanticResult, setSemanticResult] = useState<{ query: string; ids: string[]; scores: Record<string, number> } | null>(null);
  // 岗位大致匹配度（本地向量：简历/画像 ↔ 岗位 JD，三档不打分；profileText 作为签名防止切换画像后显示旧档位）
  const [semanticFit, setSemanticFit] = useState<{ sig: string; levels: Record<string, SemanticFitLevel> } | null>(null);
  const [similarTargetId, setSimilarTargetId] = useState<string | null>(null);
  const [similarState, setSimilarState] = useState<{ loading: boolean; ids: string[]; error: string }>({ loading: false, ids: [], error: '' });
  const vectorInstalled = vectorReady(vectorStatus);
  const loadVectorStatus = useCallback(async () => {
    try {
      const st = await electronApi.vector.status();
      setVectorStatus(st);
    } catch { /* 忽略：状态未知时按钮按未安装处理 */ }
  }, []);
  useEffect(() => {
    void loadVectorStatus();
    const onFocus = () => { void loadVectorStatus(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadVectorStatus]);
  // 多选：切 Tab / 换筛选时清空（跨 Tab 保留选择会让「确认」误伤看不见的岗位）
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // 备注输入的就地草稿：受控输入 + 失焦才落盘，避免每次按键都写一遍队列（上千条时会卡）
  const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});
  const webviewApi = useRef<WebviewApi | null>(null);
  // 岗位解析请求的去重占位。extractLock 拒绝并发点击；seq token 让超时兜底不会串到新请求。
  const pendingExtract = useRef<{ resolve: (job: JobMeta) => void; seq: number } | null>(null);
  const extractSeq = useRef(0);
  const extractTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const extractLock = useRef(false);
  const searchTriggered = useRef(false);
  const runNextRef = useRef<() => void>(() => {});
  const activeTabRef = useRef<string | null>(null);
  const commStuckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // BOSS DOM 投递结果等待槽：runNext 打开岗位下发 start-apply 后挂起，等 handleApplyStage 回写终态
  // （verify_result→success / risk / failed / external→skip），避免 fire-and-forget 造成 runNext 反复重入与日志重复。
  const domWaitRef = useRef<((mode: 'success' | 'risk' | 'failed' | 'skip' | 'timeout' | 'continue_chat' | 'aborted', payload: any, tabId?: string) => void) | null>(null);
  /** 手动暂停信号：置真后，仍在等「岗位间隔 / 页面就绪」的通道必须在沟通动作下发前退出。
   *  每次 runNext 选中新岗位时复位（见 runNext）；不复位会让暂停后的下一次启动也被拦下。 */
  const deliveryAbortRef = useRef(false);
  /** 是否有投递通道正在执行（页面已打开、等终态回传）。
   *  暂停时**不能**清 activeId：handleApplyStage 以 activeId 为事件路由键，清空会丢弃页内回传，
   *  该岗位只能等兜底超时 → 被误判「投递失败」（用户实测现象）。收口由通道自身负责。 */
  const deliveryInFlightRef = useRef(false);
  // 最近一次记录的投递阶段（用于进度日志去重：同一阶段反复回传时只记一条，避免刷屏）
  const lastApplyStageRef = useRef<TaskStage | ''>('');
  // runNext 互斥守卫。只允许一个投递循环在途；执行中再有触发则排队，结束后续跑。
  // 解决多入口（running effect / handleDelivered / 失败分支 / 采集）并发进入 runNext，
  // 造成 activeId/applyStage 相互覆盖、看门狗绑错、waitForSlot 并发等待者超发动作预算的问题。
  const runNextLock = useRef(false);
  const runNextQueued = useRef(false);

  // ===== 可视化采集状态（对齐 job-claw-main：逐卡片平滑滚动 + 高亮 + 点击展开详情）=====
  const [visualCollecting, setVisualCollecting] = useState(false);
  const [visualPaused, setVisualPaused] = useState(false);
  const [visualItem, setVisualItem] = useState<{ index: number; total: number; title: string; company: string; status: string; phase: string }>({
    index: 0, total: 0, title: '', company: '', status: '', phase: '',
  });
  const visualActiveRef = useRef(false);
  const visualTabRef = useRef('');
  const visualDirectionIdRef = useRef('');
  const collectDoneResolve = useRef<(() => void) | null>(null);
  // collect-progress 高频回传 → rAF 节流 setVisualItem，避免逐条进度整页重渲染
  const visualItemBufRef = useRef<{ index: number; total: number; title: string; company: string; status: string; phase: string }>({ index: 0, total: 0, title: '', company: '', status: '', phase: '' });
  const visualsRafRef = useRef<number | null>(null);
  // 每批采集是否已打过「列表就绪」日志（webview 对每个搜索组合/重试都会发 list-ready，只取首个，避免刷屏）
  const collectListReadyLoggedRef = useRef(false);
  // 本次会话已处理过的岗位 URL（无论入库还是被跳过），避免同一卡片被采集循环重复 analyze/打重复日志
  const ingestedSeenRef = useRef<Set<string>>(new Set());
  // 可视化采集：该平台未登录 / 登录态已失效（由页内 loginWallDetected() 回传 login-required）。
  // 属「平台级」故障 —— 只收口本平台本批剩余搜索组合，其余平台照常采集（与 collectFaultScope 口径一致）。
  const visualLoginBlockedRef = useRef('');
  // 采集岗位福利后台补全（对齐「加入任务」同源 card.json welfareList），异步执行不阻塞采集循环
  const enrichWelfareRef = useRef<(id: string, job: JobMeta) => void>(() => {});
  // 采集 AI 分析有界并发队列：可视化采集对每张卡片 fire-and-forget 调 ingestJob，而单次
  // analyzeJob（LLM 评分）常需 10-45s，远慢于采集滚动节奏（默认 1.5s/卡），且 LLM 缓存只对
  // 「完全相同 key」去重、不同岗位不可合并 → 不控并发会无界堆积 LLM 请求（易触发上游限流）。
  // 这里把突发放进受控队列（默认并发 3，config.analysisConcurrency 可调，1-8），
  // 并订阅计数供 UI 展示「分析中 / 排队中」；手动「加入任务」路径有单解析锁，不经过此队列。
  const analysisQueueRef = useRef<ReturnType<typeof createAnalysisQueue> | null>(null);
  const [analysisStats, setAnalysisStats] = useState<AnalysisQueueStats>({ running: 0, queued: 0 });
  useEffect(() => {
    const cfg = useSettingsStore.getState().config;
    const q = createAnalysisQueue(Number(cfg.analysisConcurrency) || 3);
    analysisQueueRef.current = q;
    const off = q.onChange(setAnalysisStats);
    return () => {
      off();
      q.dispose();
      analysisQueueRef.current = null;
    };
  }, []);
  // 跳过日志合并：连续同因跳过只打一条，切换原因时再补「同类跳过 ×N」，避免刷屏
  const lastSkipLogRef = useRef<{ msg: string; count: number } | null>(null);
  // 包 useCallback：它被 addSkipLogOnce 与 ingestJob 两个 useCallback 引用，
  // 普通函数每渲染换引用会让这两者的依赖恒变（等于没缓存）。
  const flushLastSkipLog = useCallback(() => {
    const cur = lastSkipLogRef.current;
    if (!cur) return;
    if (cur.count > 1) addLog('info', `${cur.msg}（同因跳过 ×${cur.count}）`);
    lastSkipLogRef.current = null;
  }, [addLog]);
  const addSkipLogOnce = useCallback((level: LogLevel, msg: string) => {
    const cur = lastSkipLogRef.current;
    if (cur && cur.msg === msg) { cur.count += 1; return; }
    flushLastSkipLog();
    lastSkipLogRef.current = { msg, count: 1 };
    addLog(level, msg);
  }, [addLog, flushLastSkipLog]);

  // ===== Camoufox 隐身采集（可选增强）=====
  const [cfxCollecting, setCfxCollecting] = useState(false);
  const cfxActiveRef = useRef(false);

  // ===== 多平台适配：当前搜索/采集平台（多选；至少保留一个；仅显示已启用平台，按平台优先级排序）=====
  const enabledPlatforms = useMemo<JobPlatform[]>(() => sortedEnabledPlatforms(config), [config]);
  const [searchPlatforms, setSearchPlatforms] = useState<JobPlatform[]>(() => {
    const enabled = sortedEnabledPlatforms(config);
    return enabled.length ? [enabled[0]] : ['boss'];
  });
  // 用户全部取消/所选平台全部被禁用时，自动回填第一个已启用平台，保证至少有一个
  const handleSearchPlatformsChange = useCallback((vals: JobPlatform[]) => {
    if (!vals.length) {
      const first = sortedEnabledPlatforms(config)[0];
      if (first) {
        message.info(`至少选择一个平台，已自动回填到「${platformLabel(first)}」`);
        setSearchPlatforms([first]);
      } else {
        setSearchPlatforms([]);
      }
      return;
    }
    setSearchPlatforms(vals);
  }, [config]);
  useEffect(() => {
    // 设置页关闭了某些平台 → 从已选项里剔除失效项
    const filtered = searchPlatforms.filter((p) => platformEnabled(config, p));
    if (filtered.length !== searchPlatforms.length) {
      if (filtered.length === 0) {
        const first = sortedEnabledPlatforms(config)[0];
        setSearchPlatforms(first ? [first] : []);
      } else {
        setSearchPlatforms(filtered);
      }
    }
  }, [config, searchPlatforms]);

  // ===== 防封号：限速器 + 投递节奏 =====
  // 限速器（pacer）与「连续投递计数」**不在本组件持有一份**：二者都是账号级保护，必须与
  // 「自动沟通」引擎共享同一实例，否则并行运行时速率上限翻倍、批次休息间隔翻倍。
  const lastDeliveryAt = useRef(0);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  useEffect(() => { recomputeStats(); }, [pending, recomputeStats]);

  // 卸载时取消未执行的 rAF，避免卸载后 setState
  useEffect(() => () => {
    if (visualsRafRef.current != null) cancelAnimationFrame(visualsRafRef.current);
  }, []);

  const ensureBossLogin = async (): Promise<boolean> => {
    // CloakBrowser 使用独立浏览器 profile，persist:bossclaw 里的 cookie 探测对它无效；
    // 是否登录只认**页面自身事实**（page-status 的 loginWall + 岗位卡数），不能拿 Electron
    // 会话的 cookie 判定 —— 否则会出现「Cloak 页面已登录、却因会话没 cookie 被拦下」的假未登录。
    if (useSettingsStore.getState().config.engineMode === 'cloak') {
      // 只有「页面明确命中登录墙」（loginWall 且有 0 张岗位卡）才拦 —— 这是页面给出的确定结论。
      // 探测不到（未开标签 / preload 未就绪 / 超时）不拦，交给后续 waitTabReady 的 reason='login'
      // 收口（那里带页面事实与 URL，归因更准）。
      // 原实现无条件 return true：登录失效时用户只看到「采不到结果」，没有任何「你可能没登录」的
      // 归因，会把问题误当成分页或风控。
      const api = webviewApi.current;
      const tabId = api?.findTabByPlatform?.('boss') || api?.getFirstTabId?.() || '';
      let st: any = null;
      if (tabId) {
        try { st = await api?.pageStatus?.(tabId); } catch { st = null; }
      }
      if (st && st.loginWall && !(Number(st.cards) > 0)) {
        addLog('warn', `隐身浏览器命中登录墙（${st.url ? String(st.url).slice(0, 120) : 'BOSS 页面'}，卡片 ${Number(st.cards) || 0}）→ 判定为未登录`);
        message.warning('隐身浏览器未登录 BOSS 直聘：请在右侧「隐身浏览器」窗口完成登录后重试');
        return false;
      }
      return true;
    }
    let v = useAppStore.getState().bossLoggedIn;
    if (v !== true) {
      // 权威复核：缓存态可能因「DOM 误报 / 启动时序」停留在 false，现场重读 cookie + 服务端只读探针再定。
      // 缺陷 D2/D3：此前只看 cookie 存在与否，「账号被风控」被显示成「已登录」，投递却全部失败；
      // 现在按主进程三态（logged_in / login_expired / risk_control）分别提示，风控态不再误导用户重扫。
      try {
        const d = await checkBossLoginDetail();
        v = d.loggedIn;
        const app = useAppStore.getState();
        app.setBossLoggedIn(v);
        app.setBossRisk(
          d.state === 'risk_control'
            ? { code: d.riskCode ?? '37', message: d.riskMessage || '您的环境存在异常', at: d.at || Date.now() }
            : null,
        );
        if (d.state === 'risk_control') {
          message.error(`BOSS 环境异常（风控 ${d.riskCode ?? '37'}）：${d.riskMessage || '您的环境存在异常'} 请先在右侧浏览器人工处理验证码；若开着 VPN/代理，先关掉再试（重扫码解决不了 IP 异常）`);
          return false;
        }
        if (d.state === 'login_expired') {
          message.warning('BOSS 登录已过期（cookie 在但服务端已不认），请在右侧浏览器重新登录后重试');
          return false;
        }
      } catch { v = false; }
    }
    if (v) return true;
    message.warning(v === false ? '请先在右侧浏览器登录 BOSS 直聘，未登录不能启动' : '正在检测 BOSS 登录状态，请稍候再试');
    return false;
  };

  // ===== 投递前登录门禁（多平台适配）=====
  // 只检查「队列里真实要投递」的平台登录态（cookie 权威探测，App.tsx 每 10s 心跳刷新 platformLogins），
  // 不再拿 BOSS 登录态去拦截智联/猎聘/51job 的投递（此前投递智联也会提示「请先在右侧浏览器登录 BOSS 直聘」）。
  // 仅提示不阻断：实际投递以各平台页面自身的登录墙探测为准（deliverNonBoss / waitTabReady 的 reason='login'）。
  const warnPendingPlatformLogins = useCallback(() => {
    const data = useDataStore.getState();
    const platforms = new Set<JobPlatform>();
    for (const p of data.pending) {
      if (p.status === 'approved' || p.status === 'approved_queue') {
        platforms.add(String(p.job?.platform || 'boss') as JobPlatform);
      }
    }
    if (!platforms.size) return;
    const logins = useAppStore.getState().platformLogins;
    // 按平台优先级顺序提示（PLATFORM_IDS 即优先级序），先拦最靠前的未登录平台
    for (const pf of PLATFORM_IDS) {
      if (!platforms.has(pf)) continue;
      const st = logins[pf];
      if (st === false) {
        message.warning(`请先在右侧浏览器登录 ${platformLabel(pf)}，未登录不能启动`);
      } else if (st == null) {
        message.warning(`正在检测 ${platformLabel(pf)} 登录状态，请稍候再试`);
      }
    }
  }, []);

  // ===== 监听全局 autoAssist，自动启停 =====
  useEffect(() => {
    if (autoAssist) {
      const cfg = useSettingsStore.getState().config;
      if (isLockedOut(cfg)) {
        message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟），暂不能启动投递`);
      }
      warnPendingPlatformLogins();
      if (!profile) message.warning('请先在简历中心生成职业画像');
      if (!directionPlan?.confirmed) message.warning('请先到「投递方向」确认方向');
      if (!running) {
        searchTriggered.current = false;
        setRunning(true);
        addLog('info', '投递已启动');
      }
    } else {
      if (running) {
        visualActiveRef.current = false;
        setVisualCollecting(false);
        setVisualPaused(false);
        cfxActiveRef.current = false;
        setCfxCollecting(false);
        setRunning(false);
        // 暂停一律置位中止信号：正在等节流/页面就绪的通道会在沟通动作下发前退出
        deliveryAbortRef.current = true;
        // 在途投递不清 activeId：页面可能仍在回传终态（清空会让回传被丢弃、误判失败）
        if (!deliveryInFlightRef.current) {
          setActiveId(null);
          setApplyStage(null);
        }
        addLog('warn', '已停止投递');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAssist, profile, directionPlan]);

  const handleJobExtracted = useCallback((job: JobMeta) => {
    const cur = pendingExtract.current;
    if (cur) {
      if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
      pendingExtract.current = null;
      cur.resolve(job);
    }
  }, []);

  // 页面级登录态实时回传（配合 App.tsx 的 wt2 cookie 权威检测，登录后立即感知）。
  // 注意：页内 DOM 选择器检测在列表页/加载中/安全验证等场景会误报 false，而权威检测是主进程读 wt2 cookie（每 10s 心跳）。
  // 因此这里**只允许升级到「已登录」**，绝不因页内误报把权威已确认的 true 降回 false（降回由 App/现场复核负责）。
  const handleLoginState = useCallback((data: any) => {
    if (data && data.loggedIn === true) {
      if (useAppStore.getState().bossLoggedIn !== true) useAppStore.getState().setBossLoggedIn(true);
    }
  }, []);

  const onJoinTask = async (info: { url: string; title: string }) => {
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return; }
    const cleanUrl = normalizeJobUrl(info.url);
    if (isJobListUrl(cleanUrl)) {
      message.warning('当前是岗位列表页（含多个岗位）。请点击具体岗位进入详情页后，再点「加入任务」加入单个岗位');
      return;
    }
    // 同链接查重：记录已入队的同岗位（供解析后原地刷新或跳过重复，不直接早退，
    // 以便「已入队但信息错误」的旧卡能用本次权威解析数据自愈）
    const dupId = cleanUrl ? useDataStore.getState().pending.find((p) => jobUrlKey(p.job) === cleanUrl.toLowerCase())?.id : undefined;
    // 拒绝并发点击（一次只允许一个岗位解析在途），并清理上一次兜底定时器
    if (extractLock.current) {
      message.warning('正在解析上一个岗位，请稍候再点「加入任务」');
      return;
    }
    if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
    extractLock.current = true;
    const seq = ++extractSeq.current;
    addLog('info', `请求解析岗位：${cleanUrl}`);
    let job: JobMeta;
    try {
      job = await new Promise<JobMeta>((resolve) => {
        pendingExtract.current = { resolve, seq };
        // 必须发给「当前激活标签」（与 info.url 所在标签一致）：send() 默认只发主/采集标签，
        // 若用户在多标签里于 detail 标签打开岗位，主标签会停留在其它页面，导致抓到错误岗位（如把本页抓成别的岗位）。
        const api = webviewApi.current;
        const tabId = api?.getActiveTabId?.() || api?.getMainTabId?.() || '';
        if (api?.sendInTab && tabId) api.sendInTab(tabId, 'extract-job');
        else api?.send('extract-job');
        extractTimer.current = setTimeout(() => {
          if (pendingExtract.current && pendingExtract.current.seq === seq) {
            pendingExtract.current.resolve({ url: cleanUrl, title: info.title || '手动添加岗位', description: '' });
            pendingExtract.current = null;
            extractTimer.current = null;
          }
        }, 10000);
      });
    } finally {
      // 兜底：解析已结束（无论成功/超时），清掉可能残留的占位与定时器，并释放并发锁
      if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
      if (pendingExtract.current && pendingExtract.current.seq === seq) pendingExtract.current = null;
      extractLock.current = false;
    }

    if (!isJobDetailUrl(cleanUrl) && ((job as any).isListPage || (job as any).listCardCount > 1)) {
      message.warning('当前是岗位列表页（含多个岗位）。请点击具体岗位进入详情页后，再点「加入任务」加入单个岗位');
      return;
    }
    // 归一后再入库：job.url 也可能带 securityId 等 query，统一精简为 …/job_detail/xxx.html
    job = { ...job, url: normalizeJobUrl(job.url || cleanUrl) };
    const runId = `task_${Date.now().toString(36)}`;
    // 同链接查重：已入队的同岗位对象（供「快路径跳过 + 自愈/刷新」共用，避免重复查找）。
    // 链接不同但命中软匹配（弱身份哈希兜底 vs 真实链接的同一岗位）时也按已存在处理，
    // 让弱身份旧卡能借本次权威解析自愈补齐（与 store sameJobSoft 口径一致）。
    const pendingNow = useDataStore.getState().pending;
    const dup = dupId
      ? pendingNow.find((p) => p.id === dupId && jobUrlKey(p.job) === cleanUrl.toLowerCase())
      : pendingNow.find((p) => sameJobSoft(job, p.job));

    const cfg = useSettingsStore.getState().config;
    const hrFilter = cfg.hrActivityFilter || 'any';
    if (hrFilter !== 'any' && !meetsHrActivityFilter(job.hrActive, hrFilter)) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `HR 活跃度「${String(job.hrActive || '未识别').trim()}」不满足设定阈值「${HR_ACTIVITY_FILTER_LABEL[hrFilter]}」，已跳过` });
      addLog('info', `已跳过：${job.title || job.url}（HR 活跃度不满足阈值）`);
      recomputeStats();
      return;
    }
    if (cfg.excludeHeadhunters && job.isHeadhunter) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: '该岗位为猎头发布，已按「排除猎头」跳过' });
      addLog('info', `已跳过：${job.title || job.url}（猎头岗位）`);
      recomputeStats();
      return;
    }
    if (isLocationExcluded(job.location, cfg)) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `岗位所在地「${String(job.location || '未知').trim()}」命中「城市反选」排除规则，已跳过` });
      addLog('info', `已跳过：${job.title || job.url}（城市反选排除）`);
      recomputeStats();
      return;
    }
    const bl = isCompanyExcluded(job, cfg);
    if (bl.excluded) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: bl.reason });
      addLog('info', `已跳过：${job.title || job.url}（${bl.reason}）`);
      recomputeStats();
      return;
    }
    // JD 截止日期已过（确定性过滤）：与 ingestJob 同口径（jobExpiry.ts 唯一权威），
    // 让「加入任务」这条不经 ingestJob 的入口也被拦截，避免过期岗位绕过设置进队列。
    if (isExpiryFilterEnabled(cfg, job.platform, PLATFORM_EXPIRY_DEFAULT[String(job.platform || '')] ?? false)) {
      const exp = checkJobExpiry(job);
      if (exp.expired) {
        addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: exp.reason });
        addLog('info', `已跳过：${job.title || job.url}（${exp.reason}）`);
        recomputeStats();
        return;
      }
    }
    const imFilterM = cfg.interviewModeFilter || 'any';
    if (imFilterM !== 'any') {
      const modeM = detectInterviewMode(job);
      if (modeM !== 'unknown' && modeM !== imFilterM) {
        const requiredM = modeM === 'offline' ? '线下' : '线上';
        const wantedM = imFilterM === 'online' ? '线上' : '线下';
        addPendingItem({ id: runId, runId, job: { ...job, interviewMode: modeM }, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `岗位要求${requiredM}面试，与设定的「仅${wantedM}」冲突，已跳过` });
        addLog('info', `已跳过：${job.title || job.url}（要求${requiredM}面试）`);
        recomputeStats();
        return;
      }
    }

    // 岗位性质过滤：外包 / 驻场、工作制度 —— 确定性规则、零 Token、只跳过不拦截后续流程
    const natureM = checkJobNature(job, cfg);
    if (natureM.excluded) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: natureM.reason });
      addLog('info', `已跳过：${job.title || job.url}（${natureM.reason}；依据：${natureM.evidence}）`);
      recomputeStats();
      return;
    }

    // 快路径：该岗位已入队，且旧卡完整、本次解析也完整且字段一致 → 立即提示已存在，
    // 跳过冗余的 AI 分析（避免重复消耗 LLM 调用与等待，也让「已存在」提醒即时可见）。
    if (dup) {
      const oldF = dup.job || {};
      if (
        oldF.title && oldF.company && oldF.location && oldF.salary
        && job.title && job.company && job.location && job.salary
        && oldF.title === job.title && oldF.company === job.company && oldF.salary === job.salary && oldF.location === job.location
      ) {
        message.info('该岗位已在队列中');
        addLog('info', '该岗位已在队列中，信息一致，跳过重复加入');
        recomputeStats();
        return;
      }
    }

    // 新岗位解析无任何有效元信息（公司/地点/薪资全缺，即「待补全」态）：不入队、明确提示。
    // 避免直接生成无法投递的「信息补全」卡（解析失败多为页面未加载完成/未登录/被风控拦截，页面正常后重试即可）。
    if (!dup && !job.company && !job.location && !job.salary) {
      const diag = (job as any).parseDiag || (job as any).error || '';
      message.warning('岗位信息解析不全（页面可能未加载完成或需先登录）。请确认已打开岗位详情页、页面加载完成后重新点「加入任务」');
      addLog('warn', `解析信息不全，未加入队列：${job.title || job.url}${diag ? `（${String(diag).slice(0, 220)}）` : ''}`);
      recomputeStats();
      return;
    }

    try {
      addLog('info', `AI 正在分析岗位：${job.title || job.url}`);
      const customGreetingPrompt = useDataStore.getState().greetingPrompt;
      const analysis = await analyzeJob(job, profile, useDataStore.getState().resumeText, config, config.model, customGreetingPrompt || undefined);
      const item = makePendingItem(job, analysis, analysis.greeting, runId);
      // 同链接查重+自愈：若该岗位已入队，绝不叠卡，且一律提醒「已在队列」。
      // 信息处置三原则：
      //  1) 本次解析不全（提取失败/10s 超时兜底/风控码）且旧卡完整 → 保留旧卡完整信息，绝不降级成「补全」；
      //  2) 旧卡「信息不全」（公司/地点/薪资任一缺失，即待补全态）且本次解析完整 → 用本次权威解析原地自愈补齐；
      //  3) 新旧都完整但字段不一致 → 以本次详情页权威解析刷新（避免旧卡信息不对却永不自愈）。
      if (dup) {
        const old = dup.job || {};
        const oldIncomplete = !old.title || !old.company || !old.location || !old.salary;
        const newIncomplete = !job.title || !job.company || !job.location || !job.salary;
        const fieldsSame = old.title === job.title && old.company === job.company && old.salary === job.salary && old.location === job.location;
        if (newIncomplete && !oldIncomplete) {
          // 新解析不全 + 旧卡完整：保留旧卡，仅提醒已存在（禁止把完整信息降级为补全）
          message.info('该岗位已在队列中');
          addLog('info', `该岗位已在队列中，保留原完整信息（本次解析信息不全，不覆盖）：${old.title || old.company || '岗位'}`);
          recomputeStats();
          return;
        }
        if (newIncomplete) {
          // 新旧都信息不全：不覆盖，仅提醒已存在（补全仍需重新「加入任务」等解析成功）
          message.info('该岗位已在队列中');
          addLog('info', '该岗位已在队列中（新旧解析均信息不全），跳过重复加入');
          recomputeStats();
          return;
        }
        if (oldIncomplete) {
          // 旧卡不全 + 本次解析完整：原地自愈补齐
          setPending(useDataStore.getState().pending.map((p) => (p.id === dup.id ? { ...p, job, analysis, deliveryGreeting: String(analysis.greeting || p.deliveryGreeting || '').trim() } : p)));
          message.success('该岗位已在队列中，已补齐公司/地点/薪资信息');
          addLog('info', `已补齐同链接旧卡信息：${job.title || ''}（原：${old.title || old.company || '未知'}）`);
          recomputeStats();
          return;
        }
        if (!fieldsSame) {
          // 新旧都完整但字段不一致：以本次详情页权威解析刷新
          setPending(useDataStore.getState().pending.map((p) => (p.id === dup.id ? { ...p, job, analysis, deliveryGreeting: String(analysis.greeting || p.deliveryGreeting || '').trim() } : p)));
          message.info('该岗位已在队列中，已刷新为最新信息');
          addLog('info', `已刷新同链接旧卡为网页权威信息：${job.title || ''}（原：${old.title || old.company || '未知'}）`);
          recomputeStats();
          return;
        }
        message.info('该岗位已在队列中');
        addLog('info', '该岗位已在队列中，信息一致，跳过重复加入');
        recomputeStats();
        return;
      }
      addPendingItem(item);
      const scoreSrc = analysis.scoreSource === 'local' ? '本地' : 'AI';
      addLog(analysis.decision === 'reject' ? 'warn' : 'success', `分析完成：${job.title || ''} ${scoreSrc}评分 ${analysis.score}（${analysis.decision === 'recommend' ? '推荐' : analysis.decision === 'cautious' ? '谨慎' : '不推荐'}）`);
    } catch (err: any) {
      // 分析失败但解析仍无有效元信息 → 不入队（与上面的「解析信息不全」拦截口径一致）
      if (!job.company && !job.location && !job.salary) {
        message.warning('岗位信息解析不全（页面可能未加载完成或需先登录）。请确认已打开岗位详情页后重新点「加入任务」');
        addLog('warn', `解析信息不全，未加入队列：${job.title || job.url}（${String((err as Error)?.message || err).slice(0, 160)}）`);
      } else {
        addPendingItem({ id: runId, runId, job, status: 'pending', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '' });
        addLog('error', `岗位分析失败，已加入待处理：${err?.message || err}`);
      }
    }
    recomputeStats();
  };

  // 投递阶段流水（失败诊断摘要的数据源）：只记 stage + 时间，最多 20 步，跑完即随失败写库
  const applyTraceRef = useRef<{ stage: string; at: number }[]>([]);
  const traceStep = (stage: string) => {
    const list = applyTraceRef.current;
    list.push({ stage, at: Date.now() });
    if (list.length > 20) list.splice(0, list.length - 20);
  };

  // 隐身引擎能力边界（明示，不假装成功）：
  // CloakBrowser 通道目前只接了采集，投递动作（start-apply / domApply）还没搬进去。
  // 不拦的话用户点了「开始投递」只会看到岗位卡停在「投递中」，很容易被误当成平台风控。
  const cloakBlocksDelivery = (): boolean => {
    if (useSettingsStore.getState().config.engineMode !== 'cloak') return false;
    message.warning('当前是 CloakBrowser 隐身引擎：只支持采集。自动投递请切到「WebView（默认）」或「Camoufox」引擎（设置 → 引擎）');
    addLog('warn', 'CloakBrowser 引擎的投递链路尚未接入，本次启动已被拦截（采集不受影响）');
    return true;
  };

  const startDelivery = () => { if (cloakBlocksDelivery()) return; if (!running) setAutoAssist(true); };

  // 批准即入队（approved_queue = 「投递中」）：点「批准」直接进投递队列，不再经过
  // 「待投递」中间态、也不必再点一次「一键投递」。招呼语非空校验保持不变（无招呼语仍拒绝批准）。
  // 引擎启动策略：仅当投递引擎已在运行时新岗位自动排队；引擎停着时不擅自启动
  // （避免「随手批准一下」就把投递打开）。首次启动仍由用户点「开始投递」。
  const onApprove = (id: string, greeting?: string) => {
    const latestPending = useDataStore.getState().pending;
    const target = latestPending.find((p) => p.id === id);
    // 外部采集岗位（浏览器扩展 A1）：可匹配/定制简历/面试，但永不进入站内投递或自动沟通队列
    if (isExternalPending(target)) {
      message.warning('外部采集岗位不支持站内投递，请点击「去原网站申请」到原网站手动投递');
      return;
    }
    let finalGreeting = String(greeting ?? target?.deliveryGreeting ?? target?.analysis?.greeting ?? '').trim();
    if (!finalGreeting) {
      const fallback = pickGreetingForJob(target?.job, useDataStore.getState().greetings || []);
      if (fallback.greeting) {
        finalGreeting = fallback.greeting;
        if (target) updatePending(target.id, { deliveryGreeting: finalGreeting });
        addLog('info', `已从简历中心招呼语自动选用（匹配度 ${fallback.score}）`);
      }
    }
    if (!finalGreeting) { message.warning('请先填写求职招呼语，再确认沟通'); return; }
    const next = rerankPending(pending.map((p) => (p.id === id ? { ...p, deliveryGreeting: finalGreeting, status: 'approved_queue' as const, approvedAt: p.approvedAt || Date.now() } : p)), useSettingsStore.getState().config);
    setPending(next);
    addLog('info', '已批准并加入「投递中」队列，将按匹配分与平台优先级投递');
    // 只在引擎已运行时续跑；同时刻可能有多个岗位被批准，runNext 内部有重入锁（runNextLock/runNextQueued）
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  const onApproveAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending' && !isExternalPending(p));
    if (!waiting.length) { message.info('没有待确认的站内岗位（外部采集岗位不参与投递）'); return; }
    // M-39：高危批量动作前置二次确认（展示将处理的数量），避免误点一次性入队
    Modal.confirm({
      title: '批量确认全部「待确认」岗位？',
      content: `将把 ${waiting.length} 个岗位一次性加入「投递中」队列；其中缺少求职招呼语的岗位不会入队（仍留在「待确认」）。`,
      okText: '确认入队',
      cancelText: '取消',
      onOk: () => approveAllNow(waiting),
    });
  };

  const approveAllNow = (waiting: PendingItem[]) => {
    // 批量确认走同一口径：直接入队。逐个校验招呼语——无招呼语者**不入队**（保持待确认），
    // 与单个「批准」的「无招呼语则拒绝批准」一致，不做静默兜底。
    const noGreeting: string[] = [];
    const approvedIds = new Set(
      waiting
        .filter((p) => {
          if (isExternalPending(p)) return false;
          const g = String(p.deliveryGreeting || p.analysis?.greeting || '').trim();
          if (!g) { noGreeting.push(p.job?.title || p.id); return false; }
          return true;
        })
        .map((p) => p.id)
    );
    if (!approvedIds.size) {
      message.warning('待确认岗位均无求职招呼语，请先补充后再批量确认');
      addLog('warn', `批量确认未执行：${noGreeting.length} 个岗位缺少招呼语`);
      return;
    }
    const next = rerankPending(
      pending.map((p) => (approvedIds.has(p.id) ? { ...p, status: 'approved_queue' as const, approvedAt: Date.now() } : p)),
      useSettingsStore.getState().config,
    );
    setPending(next);
    addLog('success', `已批量确认 ${approvedIds.size} 个岗位，进入「投递中」队列`);
    if (noGreeting.length) {
      message.warning(`${noGreeting.length} 个岗位因缺少招呼语未入队，仍留在「待确认」`);
      addLog('warn', `以下岗位缺少招呼语，未入队：${noGreeting.slice(0, 5).join('、')}${noGreeting.length > 5 ? ` 等 ${noGreeting.length} 个` : ''}`);
    }
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  const onRejectAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending' && !p.externalAppliedAt);
    if (!waiting.length) { message.info('没有待确认的岗位'); return; }
    // M-39：批量忽略不可逆（岗位离开待确认），前置二次确认并展示数量
    Modal.confirm({
      title: '忽略全部「待确认」岗位？',
      content: `将把 ${waiting.length} 个岗位标记为「已忽略」。`,
      okText: '确认忽略',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        const ids = new Set(waiting.map(p => p.id));
        setPending(useDataStore.getState().pending.map((p) => (ids.has(p.id) && p.status === 'pending' && !p.externalAppliedAt ? { ...p, status: 'ignored' as const } : p)));
        addLog('info', `已忽略 ${waiting.length} 个岗位`);
        recomputeStats();
      },
    });
  };

  const onRetry = (id: string) => {
    const item = pending.find((p) => p.id === id);
    if (item?.riskBlocked) { message.warning('该岗位曾触发平台风控拦截（验证/封禁），禁止重试，请人工核对'); return; }
    // 重置时一并清掉「探活判死」标记：用户既然主动重试，就应该重新走一遍判定，
    // 而不是顶着 closedDetectedAt 直接被下次出队再判死一次。
    updatePending(id, {
      status: 'pending', retryCount: (item?.retryCount || 0) + 1, error: '',
      riskBlocked: false, needsReview: false, reviewReason: undefined, closedDetectedAt: undefined, closedReason: undefined,
    });
    addLog('info', '已重置该岗位，可重新分析/投递');
  };

  const onIgnore = (id: string) => updatePending(id, { status: 'ignored' });
  const onSkip = (id: string) => updatePending(id, { status: 'skipped' });

  // 复制诊断摘要（失败卡用）：只含状态、错误、阶段耗时与引擎信息，不含简历 / 招呼语 / 密钥
  const copyDiagnostics = async (p: PendingItem) => {
    const text = formatDiagnosticReport(p, {
      engine: useSettingsStore.getState().config.engineMode,
      at: Date.now(),
    });
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板');
      await navigator.clipboard.writeText(text);
      message.success('诊断摘要已复制（不含简历与密钥）');
    } catch (e: any) {
      message.warning(`复制失败：${e?.message || '请手动选择文本'}`);
    }
  };

  // 「待核实」的两条人工出口（证据不足时由用户核对后决定，**全程不自动重发**）：
  //   ① 已人工确认已发送 → 计为已投递（sentAt 记到当下，纳入今日统计）；
  //   ② 确认未发送 → 重新入队（approved_queue），引擎启动后才会重试，不会后台偷偷发。
  const onReviewMarkSent = (id: string) => {
    const item = pending.find((p) => p.id === id);
    updatePending(id, {
      status: 'sent', sentAt: Date.now(), needsReview: false, reviewReason: undefined,
      error: '', retryable: false,
    });
    addLog('info', `人工确认已发送：${cleanTitle(item?.job?.title, item?.job?.salary)}（未重发）`);
    message.success('已标记为「已投递」');
    recomputeStats();
  };
  const onReviewRequeue = (id: string) => {
    const item = pending.find((p) => p.id === id);
    updatePending(id, {
      status: 'approved_queue', needsReview: false, reviewReason: undefined, error: '',
      retryable: true, retryCount: (item?.retryCount || 0) + 1,
      approvedAt: item?.approvedAt || Date.now(),
    });
    addLog('warn', `人工确认未发送，已重新入队：${cleanTitle(item?.job?.title, item?.job?.salary)}`);
    message.success('已重新入队：下次启动投递引擎时会重试该岗位');
    recomputeStats();
  };

  const onRevert = (id: string) => {
    // 「撤回」只对队列中的岗位开放（approved_queue / approved）。终态（sent）已在下方拦截；
    // 其它状态（failed/skipped/ignored）不渲染该按钮，此处再兜一层防御性判断。
    const cur = useDataStore.getState().pending.find((p) => p.id === id);
    if (!cur) return;
    if (cur.status === 'sent') { message.warning('已投递的岗位无法撤回'); return; }
    if (cur.status !== 'approved_queue' && cur.status !== 'approved') {
      message.warning('仅「投递中 / 待投递」的岗位可以撤回');
      return;
    }
    // 撤回后引擎当前 activeId 可能正指向该岗位——一并释放 activeId/applyStage 并关闭本次
    // 投递标签，避免引擎继续对一个已退回「待确认」的岗位投递（状态与动作脱节）。
    const next = rerankPending(pending.map((p) => (p.id === id ? { ...p, status: 'pending' as const } : p)), useSettingsStore.getState().config);
    setPending(next);
    if (id === activeId) {
      setActiveId(null);
      setApplyStage(null);
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
    }
    addLog('info', '已撤回岗位，退回「待确认」');
    recomputeStats();
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  // ===== 可删岗位删除（待确认也纳入）=====
  // 删除口径：只有「确认过」的岗位（approved / approved_queue，出口是「撤回」）不可删；
  // 其余（待确认 pending / 已投递 sent / 失败 failed / 已跳过 skipped / 已忽略 ignored）随时可删。
  // 删除仅移除本地岗位记录：不影响已发出的消息，也不影响平台上的真实投递；
  // 相关计数随 pending 一起重算（数据源只有 pending 一处）。
  const DELETABLE_STATUSES = ['pending', 'sent', 'failed', 'skipped', 'ignored'];
  // 删除一律走「可撤销」：先把条目放进 recentlyDeleted 再出队，并给 8 秒撤销入口。
  // 清理已投递这类动作的历史反馈是「删错了只能重新采集」，这里是最便宜的兜底。
  const deleteWithUndo = (ids: string[], label: string) => {
    const n = softRemovePendingMany(ids);
    if (!n) return 0;
    const key = `undo-delete-${Date.now()}`;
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

  const onDeleteTerminal = (id: string) => {
    const item = useDataStore.getState().pending.find((p) => p.id === id);
    if (!item) return;
    if (!DELETABLE_STATUSES.includes(item.status)) { message.warning('已确认入队（待投递 / 投递中）的岗位不可删除，可先「撤回」再删'); return; }
    // 用 Modal.confirm 而非 Popconfirm：Popconfirm 走 rc-trigger 弹层定位，系统开启「减少动画」时
    // 确认框停在屏幕外 —— 用户点删除毫无反馈，表现为「岗位删不了」。
    Modal.confirm({
      title: `删除岗位记录「${cleanTitle(item.job?.title, item.job?.salary)}」？`,
      content: `仅删除本地记录（${STATUS_TAG[item.status]?.label || item.status}），不影响已发出的消息与平台上的实际投递；删除后相关计数同步减少，8 秒内可撤销。`,
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        deleteWithUndo([id], '已删除岗位记录');
        // 防御：极端情况下引擎仍指向该卡（如刚投递完成即被删除），一并释放，避免残留 activeId 指向已删数据
        if (id === activeId) {
          setActiveId(null);
          setApplyStage(null);
        }
        addLog('warn', `已删除岗位记录（${STATUS_TAG[item.status]?.label || item.status}）：${cleanTitle(item.job?.title, item.job?.salary)}`);
        recomputeStats();
      },
    });
  };

  const onClearDelivered = () => {
    const sentItems = useDataStore.getState().pending.filter((p) => p.status === 'sent');
    if (!sentItems.length) { message.info('暂无已投递岗位'); return; }
    // 批量删除不可恢复，前置二次确认（与「批量忽略」同一口径）
    Modal.confirm({
      title: `清理全部「已投递」岗位（${sentItems.length} 个）？`,
      content: '仅删除本地岗位记录，不影响已发出的招呼语与平台上的实际投递；删除后「已投递」计数同步减少，且不可恢复。',
      okText: '确认清理',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        deleteWithUndo(sentItems.map((p) => p.id), '已清理已投递记录');
        if (activeId && sentItems.some((p) => p.id === activeId)) {
          setActiveId(null);
          setApplyStage(null);
        }
        addLog('warn', `已清理 ${sentItems.length} 个已投递岗位记录`);
        message.success(`已清理 ${sentItems.length} 个已投递岗位`);
        recomputeStats();
      },
    });
  };

  // 兼容入口：现在「批准」已直接入队，正常情况下不会有 approved 残留。
  // 保留它用于两种情况：1) 老版本数据里遗留的 approved 岗位（升级后一次性清掉）；
  // 2) 未来若重新引入「先攒一批再统一投放」的两步用法。
  // 「一键投递」与「开始投递」口径统一（09-16）：
  // 批准即入队后，队列里的岗位本身就是 approved_queue，本按钮的职责是「把队列里的岗位立刻开投」。
  // 历史 bug：启用条件只看 approved —— 已确认入队的岗位全在「投递中」下，按钮恒为灰，
  // 用户以为坏了，只能去右侧浏览器工具栏找「开始投递」（另一个按钮、另一套条件）。
  // 现在两者语义对齐：本按钮 = 入队 + 启动引擎（引擎已在跑则无操作可做，故禁用）。
  const onOneClickDeliver = () => {
    if (cloakBlocksDelivery()) return;
    const { next, count } = promoteApprovedToQueue(pending, useSettingsStore.getState().config);
    const queued = pending.filter((p) => p.status === 'approved_queue' && !isExternalPending(p)).length;
    if (!count && !queued) { message.info('队列里没有待投递的岗位'); return; }
    // M-39：一键投递会真实开启投递引擎（不可逆的外部副作用），前置二次确认并展示将处理的数量
    Modal.confirm({
      title: '开始「一键投递」？',
      content: count
        ? `将把 ${count} 个「待投递」岗位并入「投递中」队列，并开启投递引擎开始投递${queued ? `（队列中另有 ${queued} 个已入队岗位）` : ''}。`
        : `队列中已有 ${queued} 个「投递中」岗位，将开启投递引擎开始投递。`,
      okText: '开始投递',
      cancelText: '取消',
      onOk: () => {
        if (count) setPending(next);
        if (!running) setAutoAssist(true);
        addLog('success', count
          ? `已将 ${count} 个「待投递」岗位并入「投递中」队列，开始投递`
          : `队列中已有 ${queued} 个岗位，开始投递`);
      },
    });
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onRetryAllFailed = () => {
    // needsReview（发送结果证据不足）不参与批量重试：可能其实已经发出，重试会造成重复消息。
    const retryable = pending.filter((p) => p.status === 'failed' && !p.riskBlocked && !p.needsReview);
    if (!retryable.length) { message.info('没有可重试的失败任务（需人工核对的岗位请单独确认后再重试）'); return; }
    setPending(pending.map((p) => (p.status === 'failed' && !p.riskBlocked && !p.needsReview ? { ...p, status: 'approved_queue' as const, retryCount: (p.retryCount || 0) + 1, error: '', riskBlocked: false, needsReview: false, reviewReason: undefined, approvedAt: Date.now() } : p)));
    addLog('info', `已重新投递 ${retryable.length} 个失败任务`);
    recomputeStats();
    startDelivery();
  };

  // 包 useCallback：pauseAssist 被 handleRisk / handleDelivered 等多个 useCallback 引用，
  // 普通函数每渲染换引用会让那些回调的依赖恒变（React 每次都重建，缓存失效）。
  // 内部只用到 setState / store action / ref，没有随渲染变化的值，[] + addLog 即可。
  const pauseAssist = useCallback((reason: string) => {
    visualActiveRef.current = false;
    setVisualCollecting(false);
    setVisualPaused(false);
    setAutoAssist(false);
    // 在途投递（页面已打开、等 apply-stage 终态）绝不能在这里清 activeId/applyStage：
    // 清空后 handleApplyStage 会丢弃页内回传 → 只能等兜底超时 → 岗位被误判失败。
    // 这种情形由通道函数自己收口（见 deliveryInFlightRef / domResult.mode==='aborted'）。
    if (!deliveryInFlightRef.current) {
      setActiveId(null);
      setApplyStage(null);
    }
    addLog('warn', reason);
  }, [addLog, setAutoAssist]);

  // ===== 投递节流：拆成「预检」+「间隔等待」两段 =====
  // 拆分动机（09-17 实测）：岗位间隔节流（betweenJobsSeconds，默认 20s）原本发生在**打开标签页之前**，
  // 而 BOSS 岗位详情页实际只需 ~0.7s 加载（diag：ATTACH → DOM-READY）。结果是每次投递前有 13~27s
  // 完全空转、界面毫无反应，用户感知为「打开新岗位很慢」。
  // 现在把间隔等待与「打开页面 + 等页面就绪」并行：页面立刻开始加载并显示，
  // **投递动作（点击立即沟通 / 发送招呼语）之间的时间间隔完全不变**，风控特征不变 —— 只是用原本空转的
  // 等待时间把加载盖掉。预检（冷却/每日上限）仍必须在打开页面之前，避免白开一个页面。

  /** 预检：冷却期 / 每日上限 / 限速器预算校准。纯检查，不做长等待。返回 false 表示已暂停（内部已 pauseAssist）。 */
  const precheckDelivery = (): boolean => {
    const cfg = useSettingsStore.getState().config;
    if (isLockedOut(cfg)) {
      pauseAssist(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟），已暂停投递，请勿重复启动以免升级封禁`);
      return false;
    }
    // 活跃时段检查（模拟真人作息）。放在统一预检里 → 三条投递通道（BOSS DOM / 非 BOSS DOM / Camoufox）
    // 全部受它约束，无需各写一遍。
    // 为什么不「等」：非活跃时段可能要等数小时，阻塞界面不可接受 —— 只能中止本轮并明确告知何时恢复。
    if (!isWithinActiveWindow(cfg.activeHours)) {
      const nextAt = nextActiveStartMs(cfg.activeHours);
      pauseAssist(
        `当前不在活跃时段（今日投递窗口 ${formatActiveWindow(cfg.activeHours)}）。` +
        `按真人作息在非活跃时段停止投递，可显著降低「账号活动时间异常」的风控风险；` +
        `预计 ${new Date(nextAt).toLocaleString('zh-CN')} 自动恢复（可在设置中调整或关闭该限制）`,
      );
      return false;
    }
    // 工作台「一键投递」只处理 BOSS 岗位 → 上限按 BOSS 平台独立适配
    // （effectiveDailyCapFor：min(该平台每日目标, 平台侧上限, MAX_SAFE_DAILY=150)）
    const cap = effectiveDailyCapFor(cfg, 'boss');
    const sentToday = dailySentCountFor(useDataStore.getState().pending, 'boss');
    if (sentToday >= cap) {
      pauseAssist(`今日 BOSS 已投递 ${sentToday} 条，达到该平台上限 ${cap} 条，投递已暂停（避免账号受限）`);
      return false;
    }
    // 预算同步到共享 pacer（其内部夹到 SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE 硬上限/#73）
    sharedPacer(cfg.maxActionsPerMinute);
    return true;
  };

  /**
   * 等待「限速器预算 + 岗位间隔」。
   * ⚠️ **三条投递路径都必须调用本函数**（BOSS DOM / 非 BOSS DOM / Camoufox）——它是唯一的
   * 岗位间隔落点，漏掉任何一条就等于该路径失去节流保护。BOSS DOM 路径把它与页面加载并行
   * （见 runNext 的 Promise.all），其余两条路径按串行等待。
   * ⚠️ 安全语义不变：等的仍是两次投递动作之间的间隔，`lastDeliveryAt` 仍在**即将执行投递动作时**刷新，
   * 因此点击/发送的时序与串行版本一致。**禁止**把它改成「不等」或缩短间隔。
   */
  const awaitDeliveryGap = async (): Promise<void> => {
    const cfg = useSettingsStore.getState().config;
    // 可中断等待：暂停后 1s 内返回，避免「已暂停却仍白等批次休息/岗位间隔」
    const sleepAbortable = async (ms: number): Promise<void> => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (deliveryAbortRef.current) return;
        await sleep(Math.min(1000, Math.max(1, end - Date.now())));
      }
    };
    // ===== 批次休息（真人不会连续上百次投递而不中断）=====
    // 与「岗位间隔」是两个量级：岗位间隔是秒级抖动，批次休息是分钟级中断，后者才是打断
    // 「连续高强度作业」曲线的关键 —— 只做秒级抖动的账号，其 24h 活动曲线上仍是一条直线。
    const sinceRest = markDelivered();
    const restMs = batchRestDelayMs(cfg.batchRest, sinceRest);
    if (restMs > 0) {
      const restMin = Math.round(restMs / 60000);
      addLog('info', `已连续投递 ${sinceRest} 个岗位，按防封号策略休息约 ${restMin} 分钟（模拟真人作业中断，降低风控风险）`);
      await sleepAbortable(restMs);
      if (deliveryAbortRef.current) return; // 暂停：不刷新 lastDeliveryAt（本岗位动作并未下发）
      resetDeliveredSinceRest();
      addLog('info', '批次休息结束，继续投递');
    }
    await sharedPacer(cfg.maxActionsPerMinute).waitForSlot();
    if (deliveryAbortRef.current) return;
    const baseSec = Math.max(Number(cfg.betweenJobsSeconds) || SAFETY_LIMITS.MIN_BETWEEN_JOBS_MS / 1000, SAFETY_LIMITS.MIN_BETWEEN_JOBS_MS / 1000);
    const gapMs = humanDelayMs(baseSec * 1000, 0.35);
    const elapsed = Date.now() - lastDeliveryAt.current;
    const wait = Math.max(0, gapMs - elapsed);
    if (wait > 0) {
      // 必须显式告知「在等什么、等多久」：岗位页现在是立刻打开的，若不说明，界面看起来就是「停住了」，
      // 用户容易以为卡死而手动重复点投递 —— 那才是真正会触发风控的高频操作。
      const waitSec = Math.ceil(wait / 1000);
      addLog('info', `为降低风控风险，本岗位将等待 ${waitSec} 秒后投递（岗位间隔约 ${Math.round(gapMs / 1000)}s，距上次投递已过 ${Math.round(elapsed / 1000)}s）。页面已在后台加载完成，期间请勿手动重复投递`);
      await sleepAbortable(wait);
      if (deliveryAbortRef.current) {
        addLog('warn', '已暂停投递：本次等待中断，本岗位动作未下发');
        return;
      }
      addLog('info', `等待结束（${waitSec}s），继续投递本岗位`);
    }
    lastDeliveryAt.current = Date.now();
  };

  // ===== 岗位入库（去重 -> 活跃度/猎头/城市过滤 -> AI 分析 -> 入队）=====
  const ingestJob = useCallback(async (job: any): Promise<boolean> => {
    const url = String(job?.url || '').trim();
    const jobId = String(job?.jobId || url.match(/job_detail\/([^/.?#]+)/)?.[1] || '').trim();
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const profile = data.profile;
    if (!profile) return false;
    // 同岗位判定键：归一化 URL（去 query/hash、小写）与 jobId（平台稳定标识）任一命中即视为同一岗位。
    // 与 store addPendingItem 的去重口径统一，避免同一岗位因 url 带参数/大小写差异而重复入队或重复分析。
    const normUrl = jobUrlKey({ url });
    if (
      data.pending.some(
        (p) =>
          (normUrl && jobUrlKey(p.job) === normUrl) ||
          (jobId && String(p.job?.jobId || '').trim().toLowerCase() === jobId.toLowerCase()) ||
          // 弱身份软匹配兜底：同一岗位一次采到真实链接、一次落到哈希兜底身份时，精确键不同，
          // 必须按「平台+标题+薪资+公司不冲突」再比一次，否则跨形态重复入队（见 store sameJobSoft）。
          sameJobSoft(job, p.job)
      )
    )
      return false;
    // 本次会话去重：同一岗位无论入库还是被过滤跳过，都不重复 analyze/打日志（采集滚动常重复扫到同一卡片）
    const seenKey = normUrl || jobId.toLowerCase();
    if (seenKey && ingestedSeenRef.current.has(seenKey)) return false;
    if (seenKey) ingestedSeenRef.current.add(seenKey);
    const hrFilter = cfg.hrActivityFilter || 'any';
    if (hrFilter !== 'any' && !meetsHrActivityFilter(job?.hrActive, hrFilter)) return false;
    if (cfg.excludeHeadhunters && job?.isHeadhunter) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（猎头岗位）`);
      return false;
    }
    if (isLocationExcluded(job?.location, cfg)) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（所在地命中城市反选排除规则）`);
      return false;
    }
    const bl = isCompanyExcluded(job, cfg);
    if (bl.excluded) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${bl.reason}）`);
      return false;
    }
    const jd = isJdKeywordExcluded(job, cfg);
    if (jd.excluded) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${jd.reason}）`);
      return false;
    }
    // JD 截止日期已过（确定性过滤）：猎聘 JD 末尾常带「截止日期：YYYY年MM月DD日」，
    // 过期岗位无投递价值。此处前置拦截，省掉后续 AI 分析（jobMatch 里还有同一条硬约束兜底，
    // 保证「加入任务」等不经 ingestJob 的入口同样被拦）。判定口径唯一权威见 jobExpiry.ts。
    if (isExpiryFilterEnabled(cfg, job?.platform, PLATFORM_EXPIRY_DEFAULT[String(job?.platform || '')] ?? false)) {
      const exp = checkJobExpiry(job);
      if (exp.expired) {
        addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${exp.reason}）`);
        return false;
      }
    }
    const imFilterC = cfg.interviewModeFilter || 'any';
    if (imFilterC !== 'any') {
      const modeC = detectInterviewMode(job);
      if (modeC !== 'unknown' && modeC !== imFilterC) {
        addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（面试方式与设定冲突）`);
        return false;
      }
    }
    // 岗位性质过滤：与「加入任务」同口径（checkJobNature 唯一权威）
    const natureC = checkJobNature(job, cfg);
    if (natureC.excluded) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${natureC.reason}；依据：${natureC.evidence}）`);
      return false;
    }
    const meta: JobMeta = { ...job, url, jobId, interviewMode: detectInterviewMode(job) };
    try {
      const customGreetingPrompt = useDataStore.getState().greetingPrompt;
      const analysis = await analyzeJob(meta, profile, data.resumeText, cfg, cfg.model, customGreetingPrompt || undefined);
      // 入库门槛：reject（硬伤 / 明确冲突）一律跳过；其余档位统一按「最低入队分」放行，
      // 门槛由设置页「硬性智能过滤 → 最低入队分」配置（config.minQueueScore，默认 60，0 = 不限）；
      // 不再写死 60 分底线——推荐岗位分（minScore）只决定「是否推荐」，入队资格由最低入队分决定。
      const queueMin = resolveQueueMinScore(cfg);
      if (analysis.decision === 'reject' || analysis.score < queueMin) {
        // 诊断增强：跳过时带出评分来源与拦截明细（reason / hardBlocks），
        // 让「很多正常岗位都是 35 分」这类误拒可立即定位到具体规则 / AI 判断，而非只有一个孤立数字。
        const hb = Array.isArray(analysis.hardBlocks) ? analysis.hardBlocks.filter(Boolean) : [];
        const why = hb.length
          ? `硬拦截：${hb.slice(0, 2).join('；')}`
          : String(analysis.reason || '').replace(/\s+/g, ' ').slice(0, 160);
        const diag = why ? `·原因：${why}` : '';
        addSkipLogOnce(
          'info',
          `跳过「${meta.title}」（${analysis.scoreSource === 'local' ? '本地' : 'AI'} ${analysis.score} 分，${analysis.decision === 'reject' ? '不推荐' : '未达入队门槛'}${diag}）`
        );
        return false;
      }
      flushLastSkipLog();
      const runId = `task_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
      const newItem = makePendingItem(meta, analysis, analysis.greeting, runId);
      addPendingItem(newItem);
      // 采集福利对齐「加入任务」：DOM 标签/正文常拿不到五险一金（只在 meta/_jobInfo/API 中），
      // 后台用 card.json（与「加入任务」同源）补全 welfare，工作台绿标即可显示，不阻塞采集循环。
      enrichWelfareRef.current(newItem.id, meta);
      addLog('success', `已加入「${meta.title}」（${analysis.scoreSource === 'local' ? '本地' : 'AI'} ${analysis.score} 分）`);
      return true;
    } catch (err: any) {
      flushLastSkipLog();
      addLog('error', `分析失败「${meta.title}」：${err?.message || err}`);
      return false;
    }
  }, [addPendingItem, addLog, addSkipLogOnce, flushLastSkipLog]);

  // ===== 岗位「打开」入口跟随引擎设定 =====
  // 多处调用点（活动任务「打开岗位」/ 待确认 / 已入队 / 终态卡「打开」）统一走此出口：
  // stealth（camoufox.enabled 且 prefer 或 engineMode=camoufox）→ 隐身浏览器查看（带登录态，免重复登录）；
  // 否则内置 webview 新标签（默认引擎，不弹系统浏览器）。查看失败回落 webview（可用性优先）。
  const openJobByEngine = useCallback((job?: JobMeta) => {
    const url = String(job?.url || '').trim();
    if (!url) return;
    const cfg = useSettingsStore.getState().config;
    if (shouldPreferStealthChannel(cfg)) {
      void camoufoxView(url, String(job?.platform || 'boss'), cfg.camoufox?.os)
        .then((r) => {
          if (!r.ok) {
            message.warning(`隐身查看失败（${r.error || '未知原因'}），改用内置浏览器打开`);
            webviewApi.current?.openInNewTab(url, job?.title);
          }
        });
      return;
    }
    webviewApi.current?.openInNewTab(url, job?.title);
  }, []);

  // 提取纯 encryptJobId（对齐旧 webview.cjs 口径）
  const extractEncryptJobId = useCallback((job: JobMeta): string => {
    let jid = String(job.jobId || '').trim();
    const kv = jid.match(/(?:encryptJobId|jobId|securityId|lid)=([^&?#]+)/i);
    if (kv) jid = kv[1];
    jid = jid.replace(/\.html$/i, '').trim();
    if (jid && !/^https?:/i.test(jid)) return jid;
    const m = String(job.url || '').match(/job_detail\/([^/?#.]+)/i);
    return m ? m[1].replace(/\.html$/i, '') : '';
  }, []);

  // 采集岗位福利后台补全：仅当福利缺社保信号（五险/六险/三险/公积金）时，异步调 card.json（与「加入任务」同源）
  // 合并 welfareList（五险一金/年终奖等），让工作台绿标可显示；API 风控/网络失败静默降级为已提取内容。
  const enrichCollectedWelfare = useCallback(async (id: string, job: JobMeta) => {
    try {
      // 平台门禁：该补全走 BOSS 官方 card.json（boss-api 通道），非 BOSS 标签页**未注册该通道**
      // （webview.cjs 里 boss-api 仅在 PLATFORM==='boss' 时注册）→ 调用会空等到超时且拿不到数据。
      // 多平台采集放开后每个非 BOSS 岗位都会走到这里，必须在此短路。
      if ((job.platform || 'boss') !== 'boss') return;
      // 已有社保信号（五险/六险/三险/公积金）则无需补全（webview 采集兜底可能已合并）
      const cur0 = useDataStore.getState().pending.find((p) => p.id === id);
      if (!cur0) return;
      if ((cur0.job?.welfare || []).some((w) => /五险|六险|三险|公积金/.test(String(w)))) return;
      const jid = extractEncryptJobId(job);
      if (!jid) return;
      // 优先「当前激活标签」：采集福利补全紧跟采集循环，此刻激活标签即为采集该岗位的标签，
      // card.json 在该标签上下文中返回该岗位真实福利；兜底主标签（仅未激活任何标签时使用）。
      const tabId = webviewApi.current?.getActiveTabId?.() || webviewApi.current?.getFirstTabId?.();
      if (!tabId) return;
      const res = await webviewApi.current?.bossApi('jobCard', { encryptJobId: jid }, tabId);
      if (res && res.code === 0 && res.data?.zpData) {
        const wl = Array.isArray(res.data.zpData.welfareList) ? res.data.zpData.welfareList.map(String) : [];
        if (!wl.length) return;
        const target = useDataStore.getState().pending.find((p) => p.id === id);
        if (!target) return;
        const merged = [...new Set([...(target.job?.welfare || []), ...wl])].slice(0, 16);
        updatePending(id, { job: { ...target.job, welfare: merged } });
      }
    } catch { /* 风控/网络失败静默，保持采集已提取内容 */ }
  }, [extractEncryptJobId, updatePending]);
  enrichWelfareRef.current = enrichCollectedWelfare;

  // ===== 统一风控处理（API 投递码 / DOM 兜底 risk 事件共用）=====
  const handleRisk = useCallback((code: number | null | undefined, rawMessage: string) => {
    const signal = classifyRiskCode(code);
    const msg = String(rawMessage || signal?.message || '检测到平台风控信号');
    const severity = signal?.severity || 'challenge';
    // 唯一权威解析：按「设置页的风控冷却（autoCooldownMinutes）」× 风险级别比例，
    // 并受该级别绝对下限约束（详见 safety.ts::resolveCooldownMs）。
    const cooldownMs = resolveCooldownMs(useSettingsStore.getState().config, signal);
    if (activeId) {
      updatePending(activeId, { status: 'failed', error: msg, retryable: signal?.retryable === true, riskBlocked: severity === 'banned' });
    }
    addLog(severity === 'banned' || severity === 'challenge' ? 'error' : 'warn', `风控拦截：${msg}`);
    setApplyStage(null);
    recomputeStats();
    if (severity === 'banned') {
      useSettingsStore.getState().setConfig({ pausedUntil: nextCooldownUntil(useSettingsStore.getState().config, signal) });
      pauseAssist(`${msg}。已强制暂停并进入冷却 ${Math.ceil(cooldownMs / 60000)} 分钟，请人工处理，切勿重复重试以免升级封禁。`);
    } else if (severity === 'rate_limited') {
      useSettingsStore.getState().setConfig({ pausedUntil: nextCooldownUntil(useSettingsStore.getState().config, signal) });
      pauseAssist(`${msg}。已暂停并进入退避冷却 ${Math.ceil(cooldownMs / 60000)} 分钟，之后可重新投递。`);
    } else {
      pauseAssist(`${msg}。已暂停投递：若右侧浏览器出现安全验证，请人工完成后再点"重新投递"。`);
    }
    // 窗口可能在托盘里：风控暂停必须让人看见（不是程序坏了，是被平台拦了，需要人工处理）
    notifyRiskPaused(code ?? '-', msg);
  }, [activeId, updatePending, addLog, recomputeStats, pauseAssist]);

  // ===== 投递成功处理（API / DOM 兜底共用）=====
  const handleDelivered = useCallback((candidateId: string, tabId?: string) => {
    updatePending(candidateId, { status: 'sent', error: '', sentAt: Date.now() });
    const c = useDataStore.getState().pending.find((p) => p.id === candidateId);
    addLog('success', `投递成功：${c?.job?.title || ''}（${c?.job?.company || ''}）`);
    void bridgeEvent('投递成功', { job: { title: c?.job?.title, company: c?.job?.company, platform: c?.job?.platform } });
    setApplyStage(null);
    recomputeStats();
    // 标签页收尾必须在「首次验收暂停」分支之前完成：本条投递已终态成功，用于本次投递的标签页
    // 已无用途，留着只会占用标签配额并让 activeTabRef 悬挂指向已关闭/待回收的页。
    // 注意 tabId 与 activeTabRef 可能不是同一个页（API 路径用 res.tabId；DOM 路径 domTab 已写入
    // activeTabRef 且与 domResult.tabId 相同），故两者都关、并防御性判重避免重复关同一个。
    if (tabId) webviewApi.current?.closeTab(tabId);
    const owned = activeTabRef.current;
    if (owned && owned !== tabId) webviewApi.current?.closeTab(owned);
    activeTabRef.current = null;
    const cfg = useSettingsStore.getState().config;
    if (cfg.requireSingleJobValidation && !cfg.singleJobValidationCompletedAt) {
      useSettingsStore.getState().setConfig({ singleJobValidationCompletedAt: Date.now() });
      // 安全不变量：首次投递成功后必须暂停验收（核对沟通对象/文字气泡/附件）。
      // pauseAssist 会 setAutoAssist(false) + setActiveId(null) + setApplyStage(null)，
      // 引擎自身不再续跑；但用户点「开始投递」重新启动时，useEffect([running]) 的
      // requestRunNext() 必须能继续——它依赖 activeTabRef 已被清空（否则会误关新标签页）。
      // 历史 bug：此处曾直接 return，跳过上面的标签收尾，导致 activeId/activeTabRef 悬挂、
      // 引擎停在已 sent 的岗位上无法推进（表现为「投递一个就要重新确认」）。
      pauseAssist('首次投递成功，已暂停投递：请核对右侧沟通对象、文字气泡与附件，确认无误后再启动');
      // 首次验收是唯一「必须人来拍板」的节点：窗口可能已收进托盘，用系统通知把人叫回来
      notifyValidationPaused(c?.job?.title);
      return;
    }
    if (useAppStore.getState().autoAssist) requestRunNext();
    // requestRunNext 是函数声明（`function requestRunNext()`），只读写 ref 与 getState，语义上等价稳定引用；
    // 写成依赖会让本回调每次渲染都重建（函数声明每渲染都是新引用），等于没缓存。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatePending, addLog, recomputeStats, pauseAssist]);

  // ===== 可视化采集（对齐 job-claw-main：逐卡片滚动 + 高亮 + 点击展开详情）=====
  // 采集进度回传（collect-progress）：更新实时状态面板；phase=done 时入库
  const handleCollectProgress = useCallback((data: any) => {
    // 写入缓冲，rAF 节流一次 setVisualItem（合并同一动画帧内的多条进度）
    visualItemBufRef.current = {
      index: Number(data?.index ?? 0),
      total: Number(data?.total ?? 0),
      title: String(data?.title || ''),
      company: String(data?.company || ''),
      status: String(data?.status || ''),
      phase: String(data?.phase || ''),
    };
    if (visualsRafRef.current == null) {
      visualsRafRef.current = requestAnimationFrame(() => {
        visualsRafRef.current = null;
        setVisualItem({ ...visualItemBufRef.current });
      });
    }
    if (data?.phase === 'done' && data?.job) {
      // 采集逐卡产出不等分析：投进有界并发队列，杜绝无界并发 LLM 调用。
      // ingestJob 内部已 try/catch 兜底不会 reject，此处 catch 仅防队列自身异常产生 unhandledrejection。
      const jobWithDir = visualDirectionIdRef.current && !data.job.directionId
        ? { ...data.job, directionId: visualDirectionIdRef.current }
        : data.job;
      const q = analysisQueueRef.current;
      if (q) void q.enqueue(() => ingestJob(jobWithDir)).catch(() => {});
      else void ingestJob(jobWithDir);
    }
    // 关键诊断落日志（低频，不刷屏）：列表就绪 / 页面已加载完但选择器没命中 / 全选择器 0 命中
    if (data?.phase === 'list-ready') {
      // 每批只打一次：webview 对每个搜索组合 / 重试都会发 list-ready，同秒多条只记录第一条
      if (!collectListReadyLoggedRef.current) {
        collectListReadyLoggedRef.current = true;
        addLog('info', `列表就绪：${data?.total ?? 0} 个岗位卡片`);
      }
    } else if (data?.phase === 'list-selector-warn') {
      addLog('warn', `页面已加载完但未命中岗位卡片（列表选择器可能失效）：${String(data?.status || '').slice(0, 300)}`);
    } else if (data?.phase === 'no-cards-diag') {
      addLog('warn', `当前页未找到岗位卡片，DOM 诊断：${String(data?.status || '').slice(0, 300)}`);
    } else if (data?.phase === 'login-required') {
      // 平台未登录：记入 ref，采集主循环立即收口（不再对同一平台空跑剩余搜索组合）
      visualLoginBlockedRef.current = String(data?.status || '平台未登录或登录态已失效');
      addLog('warn', `可视化采集收口：${String(data?.status || '').slice(0, 200)}`);
    } else if (data?.phase === 'platform-mismatch') {
      // 仅诊断：preload 以页面 hostname 为权威，不一致说明标签选错了（不会静默采错平台）
      addLog('warn', `采集平台自检：${String(data?.status || '').slice(0, 200)}`);
    } else if (data?.phase === 'jd-enrich-warn') {
      // 详情 JD 补齐提前停止（连续失败 / 达上限）：岗位仍按列表卡片文本入库，但需让用户知道
      // 「这批岗位缺 JD 是接口侧问题」，否则会误认为是采集选择器坏了。
      addLog('warn', String(data?.status || '详情 JD 补齐已停止'));
    } else if (data?.phase === 'jd-enrich-summary') {
      addLog('info', String(data?.status || '详情 JD 补齐完成'));
    }
  }, [ingestJob, addLog]);

  // 采集完成回传（collect-done）：累计处理数并唤醒本轮导航循环，进入下一个搜索组合
  const handleCollectDone = useCallback(() => {
    // 不采用 webview 回传的 processed（卡片 key 去重不稳定，会虚高如"5181"）；
    // 「已处理」以 batch 内实际入库/入眼的唯一岗位数（ingestedSeenRef.size）为准，见 runVisualCollect。
    const finish = collectDoneResolve.current;
    if (finish) { collectDoneResolve.current = null; finish(); }
  }, []);

  // 单标签内启动可视化采集，返回由 collect-done 回传 resolve 的 Promise（带超时兜底）
  const visualCollectInTab = useCallback((tabId: string, opts: any): Promise<void> => {
    return new Promise((resolve) => {
      let done = false;
      let timer: any;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (collectDoneResolve.current === finish) collectDoneResolve.current = null;
        resolve();
      };
      collectDoneResolve.current = finish;
      webviewApi.current?.sendInTab(tabId, 'visual-collect', opts);
      const settleMs = Math.max(400, Number(opts.settleMs) || 1200);
      const listWaitMs = Math.max(5000, Number(opts.listTimeoutMs) || 30000);
      // 客户端兜底超时必须晚于页内「列表首屏等待 + 逐卡片采集」的自然结束点：
      // 旧公式只按 settleMs 线性估算，列表页更长时会在页内仍在采集时切走标签（跨组合串台）；
      // 现在把列表首屏等待与逐卡片节奏一并计入，并放宽到 15min 上限（仅作最后兜底）。
      const timeoutMs = Math.min(900000, listWaitMs + 120000 + 240 * settleMs);
      timer = setTimeout(() => { if (visualActiveRef.current) finish(); }, timeoutMs);
    });
  }, []);

  // 运行时控制：暂停 / 继续 / 停止 / 调速
  const controlCollect = useCallback((action: 'pause' | 'resume' | 'stop' | 'speed', settleMs?: number) => {
    const tabId = visualTabRef.current;
    if (tabId && webviewApi.current?.hasTab(tabId)) {
      webviewApi.current?.sendInTab(tabId, 'collect-control', action === 'speed' ? { action, settleMs } : { action });
    }
    if (action === 'pause') setVisualPaused(true);
    else if (action === 'resume') setVisualPaused(false);
    else if (action === 'stop') {
      visualActiveRef.current = false;
      setVisualCollecting(false);
      setVisualPaused(false);
    }
  }, []);

  // 可视化采集的可中断等待（每 300ms 检查一次，停止后尽快退出）
  const visualWait = async (ms: number) => {
    const step = 300;
    let waited = 0;
    while (waited < ms && visualActiveRef.current) {
      await sleep(step);
      waited += step;
    }
  };

  // 采集任务卡片写入（与「任务进度」页共用 taskRuns）：同 id 覆盖更新，createdAt 保留首次时间
  const markCollectRun = useCallback((runId: string, base: Partial<TaskRun>, patch: Partial<TaskRun>) => {
    const existing = useDataStore.getState().taskRuns.find((r) => r.id === runId);
    upsertTaskRun({
      id: runId,
      createdAt: existing?.createdAt || Date.now(),
      status: 'running',
      stage: 'queued',
      stageLabel: '等待开始',
      progress: 0,
      processed: 0,
      discovered: 0,
      analyzed: 0,
      failed: 0,
      attempts: 0,
      error: '',
      ...base,
      ...patch,
      updatedAt: Date.now(),
    } as unknown as TaskRun);
  }, [upsertTaskRun]);

  // 本轮采集结束后，把仍未收尾的采集任务标记为「已跳过」（用户停止时避免卡片停在“采集中”）
  const settleCollectRuns = useCallback((runIds: string[], label: string) => {
    for (const rid of runIds) {
      const cur = useDataStore.getState().taskRuns.find((r) => r.id === rid);
      if (cur && (cur.status === 'running' || cur.status === 'queued')) {
        updateTaskRun(rid, { status: 'skipped', stageLabel: label, updatedAt: Date.now() });
      }
    }
  }, [updateTaskRun]);

  /**
   * 可视化采集（内置浏览器 webview 链路，**已多平台化**）：
   *   BOSS    ：逐卡片滚动 + 高亮 + 点击展开内联详情 + 提取完整信息（原链路不变）
   *   其余平台：列表级采集（滚动 + 高亮，**不点击卡片**）—— 猎聘/智联/前程无忧的搜索页没有
   *             可直接复用的内联详情面板，点卡片会导航走；因此只采卡片字段，详情 JD 按平台
   *             能力补齐（智联：webview.cjs::enrichZhaopinJobDetail 调平台职位详情接口；
   *             猎聘/前程无忧：暂无，只有列表字段。见 webview.cjs::visualCollectListOnly 头注释）。
   * runIds 非空 = 「任务进度」页定向重新采集（仍按平台各自队列过滤）。
   */
  const runVisualCollect = async (platform: JobPlatform = 'boss', runIds?: string[]): Promise<CollectOutcome> => {
    if (visualActiveRef.current) return 'skip';
    ingestedSeenRef.current = new Set(); // 新一采集批重置去重，允许重新扫描
    collectListReadyLoggedRef.current = false; // 新一批重新记录首个「列表就绪」
    visualLoginBlockedRef.current = '';
    // BOSS 登录态：内置 WebView 用 persist:bossclaw 的 wt2 cookie；CloakBrowser 使用独立 profile，
    // 其登录态由页内 page-status / loginWallDetected() 判定（见 ensureBossLogin 的 cloak 短路）；
    // Camoufox 走 runCamoufoxCollect 的引擎自检，不进入本函数。
    // 其余平台的登录态在各自标签页内，由页内 loginWallDetected() 判定后回传 login-required
    // —— 不能拿 BOSS cookie 口径去判断猎聘/智联/前程无忧（会误判成未登录而拒绝采集）。
    if (platform === 'boss' && !(await ensureBossLogin())) return 'skip';
    const cfg0 = useSettingsStore.getState().config;
    if (isLockedOut(cfg0)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg0) / 60000)} 分钟），暂不能采集`);
      return 'skip';
    }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return 'skip'; }
    // 无关键字采集不依赖「投递方向」（方向仅提供关键词），故该模式下不强制先确认方向
    if (!cfg0.collectWithoutKeyword && !directionPlan?.confirmed) { message.warning('请先到「投递方向」确认方向'); return 'skip'; }
    if (cfg0.collectWithoutKeyword) addLog('warn', NO_KEYWORD_SETUP_REMINDER);
    // 搜索队列按平台分源，两条通道口径统一：
    //   BOSS   → searchUrl.ts（官方筛选码 + 城市码表）
    //   其余平台 → platformUrls.ts（城市/薪资/关键词进 URL；猎聘与智联把「基础求职条件」+ HR 活跃度
    //              一并拼进 URL，前程无忧仍只带城市/薪资/关键词）—— 与隐身采集同一构建器
    if (platform === 'boss') await loadBossCityCodes();
    const queue = platform === 'boss'
      ? filterQueueByRunIds('boss', buildSearchQueue(directionPlan, config), runIds)
      : filterQueueByRunIds(platform, buildPlatformSearchQueue(platform, directionPlan, config), runIds);
    if (!queue.length) {
      if (runIds?.length) {
        // 定向重跑：该组合已不在当前搜索条件中（方向/关键词/城市/求职类型被改过）→ 收口卡片并说明原因
        for (const rid of runIds) {
          updateTaskRun(rid, {
            status: 'failed',
            stage: 'failed',
            stageLabel: '该组合已不在当前搜索条件中',
            error: '搜索方向 / 关键词 / 城市 / 求职类型已变更，请到「工作台 → 搜索采集」重新采集',
            updatedAt: Date.now(),
          });
        }
        addLog('warn', '定向重新采集失败：该搜索组合已不在当前搜索条件中');
        message.warning('该搜索组合已不在当前搜索条件中（方向/城市/求职类型可能已变更）');
      } else {
        message.warning('没有可搜索的方向/条件，请先确认投递方向并设置城市/求职类型');
      }
      return 'skip';
    }

    // BOSS 城市码校验（非 BOSS 平台的城市码由 platformUrls.ts 各自解析并直接进 URL，此处不适用）
    if (platform === 'boss') {
      const unresolvedCities = [...new Set(queue.map((q) => q.location).filter(Boolean))] as string[];
      const badCities = unresolvedCities.filter((loc) => !resolveCityCode(loc));
      if (badCities.length) {
        // 只在日志里写 → 用户数日才发现「怎么只有武汉」；必须可见。
        message.warning(`以下目标城市无法识别，将按 BOSS 当前定位城市搜索（请在「设置-求职条件」核对城市名）：${badCities.join('、')}`, 9);
        addLog('warn', `以下目标城市无法识别，将按 BOSS 当前定位城市搜索（请在「设置-求职条件」核对城市名）：${badCities.join('、')}`);
      }
    }

    // 记录跳过数基线：采集结束时提示「本次过滤了多少」（过滤器默认关闭，用户开了才会变）
    skipBaselineRef.current = skippedTotal(summarizeSkipped(useDataStore.getState().pending));
    visualActiveRef.current = true;
    setVisualCollecting(true);
    setVisualPaused(false);
    setVisualItem({ index: 0, total: 0, title: '', company: '', status: '准备中', phase: '' });

    // 采集标签选择（滚动/点击全程可见，不随用户切换标签而漂移）：
    //   BOSS   → 沿用「第一个主标签」（存量行为，不动）；
    //   其余平台 → 优先复用已有同平台标签，否则为该平台新建一个 main 标签。
    //   不能在 BOSS 标签页里导航到猎聘/智联：既污染 BOSS 标签，又把用户视线带走。
    let collectTabId = '';
    if (platform === 'boss') {
      collectTabId = webviewApi.current?.getFirstTabId?.() || webviewApi.current?.getActiveTabId?.() || '';
    } else {
      collectTabId = webviewApi.current?.findTabByPlatform?.(platform) || '';
      if (!collectTabId) {
        collectTabId = webviewApi.current?.openInNewTab?.(queue[0].url, `${platformLabel(platform)} · 采集`, 'main') || '';
        // 等新标签的 webview 挂载；后续 loadURLInTab + waitTabReady 仍会兜底
        if (collectTabId) await sleep(900);
      }
    }
    visualTabRef.current = collectTabId || '';
    if (!collectTabId) {
      visualActiveRef.current = false;
      setVisualCollecting(false);
      message.warning('没有可用标签页，无法启动可视化采集');
      return 'skip';
    }

    const collectSpeedMs = Math.max(400, Number(config.collectSpeedMs) || 1200);
    // 搜索页加载等待上限：可配置（设置 → 搜索采集范围控制），默认 30s。
    const pageTimeoutMs = Math.max(5000, Number(config.collectPageTimeoutMs) || 30000);
    // ===== 页面就绪判定（以「页面自身事实」为权威）=====
    // 旧口径只看宿主的加载遮罩状态机（导航事件 + 定时器）：事件序列一异常（重定向 / 子框架 /
    // 定时器被新导航顶掉）就会一直判定「加载中」，而页面其实早已可用（日志刷「加载中」但页面正常）。
    // 现改为：向页内发 page-status 探测，读 document.readyState / 岗位卡片命中数 / 正文长度；
    //   ① 探测能回（说明 preload 已就绪，IPC 不丢）且页面已可用 → 就绪；
    //   ② 遮罩状态只作参考，宽限 2s 后即使遮罩未收敛也按页面事实放行（并记一条诊断日志）。
    const probePage = async (tabId: string): Promise<any | null> => {
      try {
        const st = await webviewApi.current?.pageStatus?.(tabId);
        return st && !st.error ? st : null;
      } catch {
        return null;
      }
    };
    const pageUsable = (st: any): boolean =>
      Boolean(st && (
        Number(st.cards) > 0 ||
        String(st.readyState) === 'complete' ||
        String(st.readyState) === 'interactive' ||
        Number(st.bodyLen) > 1500
      ));
    const describePage = (st: any): string => st
      ? `readyState=${st.readyState}，卡片 ${st.cards}，正文 ${st.bodyLen} 字`
      : '页面探测无响应';

    // ===== 页面就绪等待：返回「是否就绪」+「未就绪的原因」=====
    // 未登录（命中登录墙）与加载超时是两种完全不同的故障：前者应立即收口本平台并提示用户去登录，
    // 只有后者才该重载重试。旧实现只回 boolean，两者都被归成「搜索页加载超时」，
    // 用户拿到的建议是「把等待上限调大」——而真正的原因是没登录，越调越白等。
    type PageReadyResult = {
      ready: boolean;
      reason: 'ok' | 'login' | 'timeout' | 'stopped';
      /** 最近一次**有响应**的页面事实；全程无响应时为 null ⇒ preload 未注入 / 页面未加载 */
      st: any | null;
      probes: number;
      okProbes: number;
    };
    // 登录墙判定：命中登录特征 **且** 一张岗位卡都没有。
    // 双条件是必须的守卫——正常搜索页的顶部登录按钮 / 弹窗残留也会让 loginWall 为 true，
    // 但那种页面一定有岗位卡片，不能据此把平台判成未登录而中断采集。
    const loginWallHit = (st: any): boolean =>
      Boolean(st && st.loginWall && !(Number(st.cards) > 0));
    const describeProbe = (r: PageReadyResult): string => {
      const base = `页面探测 ${r.okProbes}/${r.probes} 次有响应`;
      if (!r.st) return `${base}，末次仍无响应（preload 未注入或页面未加载）`;
      return `${base}，末次 ${describePage(r.st)}${r.st.url ? `，URL=${String(r.st.url).slice(0, 120)}` : ''}${loginWallHit(r.st) ? '，命中登录特征' : ''}`;
    };

    const waitTabReady = async (tabId: string, timeoutMs: number, keyword: string): Promise<PageReadyResult> => {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let lastNotice = 0;
      let st: any | null = null;
      let probes = 0;
      let okProbes = 0;
      while (Date.now() < deadline) {
        if (!visualActiveRef.current) return { ready: false, reason: 'stopped', st, probes, okProbes };
        const preloadFlag = Boolean(webviewApi.current?.isPreloadReady?.(tabId));
        const overlay = Boolean(webviewApi.current?.isLoading?.(tabId));
        probes += 1;
        const probed = await probePage(tabId);
        if (probed) okProbes += 1;
        st = probed || st;
        // 登录墙即时收口：页面自身已明确是登录页 → 不再等满两轮超时（省掉 60s 白等，并给出真实原因）
        if (probed && loginWallHit(probed)) {
          addLog('warn', `「${keyword}」页面命中登录墙（${describePage(probed)}）→ 判定为未登录，本平台立即收口`);
          return { ready: false, reason: 'login', st: probed, probes, okProbes };
        }
        // 探测有响应 ⇒ preload 已就绪（比宿主的标记更可靠）
        const preloadOk = preloadFlag || Boolean(st);
        if (preloadOk && pageUsable(st)) {
          if (!overlay) {
            addLog('info', `「${keyword}」页面就绪（${describePage(st)}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s）`);
            return { ready: true, reason: 'ok', st, probes, okProbes };
          }
          // 页面已可用但遮罩状态未收敛：宽限 2s 后以页面事实为准放行
          if (Date.now() - startedAt > 2000) {
            addLog('info', `「${keyword}」页面就绪（${describePage(st)}）——加载遮罩状态未收敛，已按页面状态放行，不影响采集`);
            return { ready: true, reason: 'ok', st, probes, okProbes };
          }
        }
        if (Date.now() - lastNotice > 5000) {
          lastNotice = Date.now();
          const waited = Math.round((Date.now() - startedAt) / 1000);
          addLog('info', `「${keyword}」等待页面加载…（已 ${waited}s / 上限 ${Math.round(timeoutMs / 1000)}s；preload ${preloadOk ? '就绪' : '等待中'}，加载遮罩 ${overlay ? '显示中' : '已隐藏'}，${describePage(st)}）`);
        }
        await sleep(300);
      }
      return { ready: false, reason: 'timeout', st, probes, okProbes };
    };

    addLog('info', `开始可视化采集（${platformLabel(platform)}）：共 ${queue.length} 个搜索组合，${platform === 'boss' ? '逐岗位平滑滚动 + 高亮 + 点击展开详情' : '列表级滚动 + 高亮（不点开详情，详情 JD 按平台详情接口补齐）'}${cfg0.collectWithoutKeyword ? '（无关键字模式：链接不带 query，仅保留城市 / 求职类型等筛选）' : ''}`);
    // 本批采集任务的 runId（用于结束时把未收尾的卡片统一收口）
    const batchRunIds: string[] = [];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const item = queue[qi];
      if (!visualActiveRef.current) break;
      // 该平台未登录：后续搜索组合必然同样失败 → 立即收口（登录墙判定在页内完成，不靠猜）
      if (visualLoginBlockedRef.current) break;
      addLog('info', `可视化采集「${item.keyword}」· ${item.location || '全国'} · ${item.employmentType || '不限'}（${qi + 1}/${queue.length}）`);
      let tabId = collectTabId;
      if (!webviewApi.current?.hasTab(tabId)) {
        // 采集标签在采集过程中被关掉（标签数上限回收 / 用户手动关闭）时的重选**必须按平台**：
        // 旧实现在这里直接退到「第一个标签」，非 BOSS 平台会因此把**别的平台标签**（通常是 BOSS）
        // 导航到自己的搜索页 —— 采到的字段用的是错误平台的页面，用户那个标签也被顶掉
        // （issue #30 观察到的「多平台采集字段错乱 / 链接缺失」）。
        // 只有 BOSS 可以沿用「第一个主标签」的存量行为。
        let retryTab = '';
        if (platform === 'boss') {
          retryTab = webviewApi.current?.getFirstTabId?.() || webviewApi.current?.getActiveTabId?.() || '';
        } else {
          retryTab = webviewApi.current?.findTabByPlatform?.(platform) || '';
          if (!retryTab) {
            retryTab = webviewApi.current?.openInNewTab?.(item.url, `${platformLabel(platform)} · 采集`, 'main') || '';
            if (retryTab) await sleep(900);
          }
        }
        if (!retryTab) {
          addLog('warn', `「${keywordLabel(item.keyword)}」采集标签已关闭且无法重建（${platformLabel(platform)}），本平台剩余组合收口`);
          break;
        }
        tabId = retryTab;
        visualTabRef.current = tabId;
      }

      // 采集任务卡片（写入 taskRuns → 「任务进度」页实时出现/更新对应卡片）
      const runId = collectRunId(platform, item);
      batchRunIds.push(runId);
      const baseRun: Partial<TaskRun> = {
        directionId: item.directionId,
        directionName: item.directionName || '采集',
        directionPriority: item.directionPriority ?? 0,
        directionScore: item.directionScore ?? 0,
        keyword: item.keyword,
        location: item.location,
        employmentType: item.employmentType,
      };
      visualDirectionIdRef.current = item.directionId || '';
      const comboProgress = Math.round((qi / queue.length) * 100);
      markCollectRun(runId, baseRun, {
        status: 'running',
        stage: 'queued',
        stageLabel: `搜索页加载中（${qi + 1}/${queue.length}）`,
        progress: comboProgress,
      });

      // 先跳转到搜索页链接，等 preload 就绪 + 加载遮罩消失（页面真正可注入）
      webviewApi.current?.loadURLInTab(tabId, item.url);
      const kwLabel = keywordLabel(item.keyword);
      let waitRes = await waitTabReady(tabId, pageTimeoutMs, kwLabel);
      // 未登录 / 登录态失效属「平台级」故障：**不重试**（重试只会再白等一整轮），
      // 记录原因后由主循环收口本平台剩余搜索组合（与 collectFaultScope 的平台级口径一致）。
      if (!waitRes.ready && waitRes.reason === 'login') {
        visualLoginBlockedRef.current = `${kwLabel} 未登录或登录态已失效（页面命中登录墙）`;
        markCollectRun(runId, baseRun, {
          status: 'failed',
          stage: 'failed',
          stageLabel: '未登录，无法采集',
          error: '未登录或登录态已失效：请先在内置浏览器登录该平台后再采集',
          progress: Math.round(((qi + 1) / queue.length) * 100),
        });
        continue;
      }
      if (!waitRes.ready && waitRes.reason === 'timeout' && visualActiveRef.current) {
        // 首次等待超时：重载一次再等一轮（BOSS 偶发首屏挂起 / 重定向吞掉导航事件导致标记不翻转）
        addLog('warn', `「${kwLabel}」页面首次加载超时（${Math.round(pageTimeoutMs / 1000)}s；${describeProbe(waitRes)}），自动重载重试一次…`);
        webviewApi.current?.loadURLInTab(tabId, item.url);
        waitRes = await waitTabReady(tabId, pageTimeoutMs, kwLabel);
      }
      if (!waitRes.ready) {
        if (!visualActiveRef.current) break;
        // 超时诊断随日志一起给出：区分「页面根本没加载出来」与「preload 未注入」（后者探测 0 次响应）
        const probeDiag = describeProbe(waitRes);
        // 归因顺序对齐真实故障分布：本地实测中「页面加载慢」远少于「手动打开就打不开（网络/代理/平台慢）」
        // 与「登录态失效被重定向」。旧文案只教「调大等待上限」，会把用户引向无效方向（越调越白等）——
        // 只有确认页面本身慢时，调大上限才有意义，故降为末选并注明前提。
        addLog(
          'warn',
          `「${kwLabel}」搜索页加载超时（已重载重试 1 次；单次等待上限 ${Math.round(pageTimeoutMs / 1000)}s），跳过该组合。诊断：${probeDiag}。` +
            `请先排查：① 在右侧浏览器手动打开该搜索页，能否看到岗位列表（打不开 → 多为网络 / 代理 / 平台响应慢）；` +
            `② BOSS 登录是否仍有效（必要时重新登录）；③ 页面是否被验证 / 中转页挡住。` +
            `确认只是页面本身加载慢，再到「设置 → 搜索采集范围控制 → 搜索页加载等待上限」调大——前三种情况调大上限无效。`
        );
        markCollectRun(runId, baseRun, {
          status: 'failed',
          stage: 'failed',
          stageLabel: '搜索页加载超时',
          error: `搜索页加载超时（${Math.round(pageTimeoutMs / 1000)}s × 2 次）；${probeDiag}`,
          progress: Math.round(((qi + 1) / queue.length) * 100),
        });
        continue;
      }
      await visualWait(2500);
      if (!visualActiveRef.current) break;

      const before = ingestedSeenRef.current.size;
      markCollectRun(runId, baseRun, {
        status: 'running',
        stage: 'queued',
        stageLabel: `采集中（${qi + 1}/${queue.length}）`,
        progress: comboProgress,
      });
      // 列表首屏等待上限同步跟随「搜索页加载等待上限」，避免页面已就绪但列表仍在渲染时被提前判空
      // 接入设置约束：listAutoScroll（是否自动下拉加载更多，false=只采首屏可见卡）、
      //   listScrollRounds（每批下拉轮数上限，0=滚到物理底部/连续空轮停止）、
      //   maxJobsPerRun（单次采集兜底上限，0 或缺失沿用 webview 内置 1000 防失控）。
      await visualCollectInTab(tabId, {
        settleMs: collectSpeedMs,
        listTimeoutMs: pageTimeoutMs,
        autoScroll: config.listAutoScroll !== false,
        scrollRounds: Number(config.listScrollRounds) > 0 ? Number(config.listScrollRounds) : 0,
        maxJobs: Math.max(1, Number(config.maxJobsPerRun) || 1000),
        // 平台自检用：preload 以页面 hostname 为权威，不一致时回传 platform-mismatch 诊断
        platform,
      });
      const got = Math.max(0, ingestedSeenRef.current.size - before);
      if (!visualActiveRef.current) break;
      markCollectRun(runId, baseRun, {
        status: 'success',
        stage: 'success',
        stageLabel: got > 0 ? `已完成，采集 ${got} 个岗位` : '已完成（无新增岗位）',
        processed: got,
        discovered: got,
        progress: Math.round(((qi + 1) / queue.length) * 100),
      });
      await visualWait(800);
    }
    const wasStopped = !visualActiveRef.current;
    // 用户停止：本批仍在「采集中」的采集任务收口为「已跳过」，避免任务进度页停留在进行中
    if (wasStopped) settleCollectRuns(batchRunIds, '已停止（未完成）');
    const processed = ingestedSeenRef.current.size;
    const loginBlocked = visualLoginBlockedRef.current;
    visualActiveRef.current = false;
    visualTabRef.current = '';
    visualDirectionIdRef.current = '';
    setVisualCollecting(false);
    setVisualPaused(false);
    setVisualItem((v) => ({ ...v, status: '', phase: '' }));
    // 被过滤岗位要有说法：不给数字，用户只会觉得「岗位变少了」
    const skippedNow = skippedTotal(summarizeSkipped(useDataStore.getState().pending));
    const skippedDelta = Math.max(0, skippedNow - skipBaselineRef.current);
    if (skippedDelta > 0) {
      message.info(`本次采集有 ${skippedDelta} 个岗位被过滤：点筛选区「跳过汇总」可看每类原因，并把需要的岗位放行回「待确认」`, 9);
    }
    recomputeStats();
    addLog(
      wasStopped ? 'warn' : 'success',
      loginBlocked
        ? `可视化采集（${platformLabel(platform)}）未执行：${loginBlocked}`
        : `可视化采集${wasStopped ? '已停止' : '完成'}：共处理 ${processed} 个岗位（已按条件过滤入库）`
    );
    if (useAppStore.getState().autoAssist) requestRunNext();
    // OpenClaw 日报的「采集完成」事件源（可选桥，未启动时静默失败）
    if (!wasStopped && !loginBlocked) {
      void bridgeEvent('采集完成', { platform, processed, keyword: queue[0]?.keyword || '' });
    }
    // 未登录属「平台级」故障：只跳过本平台，剩余平台继续（与 collectFaultScope 的平台级口径一致）
    return loginBlocked ? 'skip' : 'done';
  };

  // ===== Camoufox 隐身采集（可选增强，保留）——多平台：按 platform 参数走对应平台模块 =====
  /**
   * 采集单平台的续行信号（对齐 BossHunter `collection/orchestrator.py` 的平台级故障隔离）：
   *   'done'  正常跑完（含「无岗位」）→ 继续下一平台；
   *   'skip'  平台级不可用（未启用/未登录/冷却期/无可用组合）→ 跳过本平台，后续平台继续；
   *   'abort' 需要人工确认的阻断（风控 35/36、平台受限 32、环境异常 37/38）→ 整批队列中止。
   * 判定唯一入口 = platforms.ts 的 collectFaultScope()，勿在此硬编码码值。
   */
  type CollectOutcome = 'done' | 'skip' | 'abort';

  const runCamoufoxCollect = async (platform: JobPlatform = 'boss', runIds?: string[]): Promise<CollectOutcome> => {
    if (cfxActiveRef.current) return 'skip';
    ingestedSeenRef.current = new Set(); // 新一采集批重置去重，允许重新扫描
    const cfg0 = useSettingsStore.getState().config;
    const cfx0 = cfg0.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false };
    if (!cfx0.enabled) { message.warning('请在「设置 → Camoufox 隐身引擎」启用后再使用'); return 'skip'; }
    if (isLockedOut(cfg0)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg0) / 60000)} 分钟），暂不能隐身采集`);
      return 'skip';
    }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return 'skip'; }
    // 无关键字采集不依赖「投递方向」（方向仅提供关键词），故该模式下不强制先确认方向
    if (!cfg0.collectWithoutKeyword && !directionPlan?.confirmed) { message.warning('请先到「投递方向」确认方向'); return 'skip'; }
    if (cfg0.collectWithoutKeyword) addLog('warn', NO_KEYWORD_SETUP_REMINDER);
    const st = await camoufoxStatus(platform);
    if (!st.ready) { message.warning('Camoufox 引擎未就绪：' + (st.message || '请到设置页检测并安装 camoufox')); return 'skip'; }
    if (!st.engine?.loggedIn) {
      message.warning(`平台「${platformLabel(platform)}」未登录 Camoufox，请先到「设置 → 招聘平台」扫码登录后再采集`);
      // 登录墙属「当前平台」本地故障：其它平台登录态各自独立，不受影响（BossHunter orchestrator 口径）
      return 'skip';
    }
    if (platform === 'boss') await loadBossCityCodes();
    const queue = platform === 'boss'
      ? filterQueueByRunIds('boss', buildSearchQueue(directionPlan, config), runIds)
      : filterQueueByRunIds(platform, buildPlatformSearchQueue(platform, directionPlan, config), runIds);
    if (!queue.length) {
      if (runIds?.length) {
        for (const rid of runIds) {
          updateTaskRun(rid, {
            status: 'failed',
            stage: 'failed',
            stageLabel: '该组合已不在当前搜索条件中',
            error: '搜索方向 / 关键词 / 城市 / 求职类型已变更，请到「工作台 → 搜索采集」重新采集',
            updatedAt: Date.now(),
          });
        }
        addLog('warn', `定向重新采集失败（${platformLabel(platform)}）：该搜索组合已不在当前搜索条件中`);
        message.warning('该搜索组合已不在当前搜索条件中（方向/城市/求职类型可能已变更）');
      } else {
        message.warning('没有可搜索的方向/条件，请先确认投递方向并设置城市/求职类型');
      }
      return 'skip';
    }
    const pfLabel = platformLabel(platform);

    cfxActiveRef.current = true;
    setCfxCollecting(true);
    let collectedCount = 0;
    let lastCode: number | null = null;
    // 队列级阻断标记：一旦命中风控/环境异常，本平台收尾后整批队列必须中止（不再跑后续平台）
    let queueAborted = false;
    // 定向重新采集（runIds 非空）语义 = 用户明确要求重跑该组合 → 忽略断点续采强制重采
    const forceRecheck = Boolean(runIds?.length);
    addLog('info', `开始 Camoufox 隐身采集（${pfLabel}）：共 ${queue.length} 个搜索组合（指纹伪装：${cfx0.os}，页数：${cfx0.pages}）${cfg0.collectWithoutKeyword ? '（无关键字模式：链接不带关键词，仅保留城市等筛选）' : ''}`);
    const cfxRunIds: string[] = [];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const item = queue[qi];
      if (!cfxActiveRef.current) break;
      const cityCode = platform === 'boss' ? (resolveCityCode(item.location) || '100010000') : String(item.location || '全国');
      // 基础求职条件：
      //  - 非 BOSS：队列项自带 criteria（platformUrls.ts 构造，城市/薪资/关键词已在 URL 里，
      //    其余筛选随 criteria 下发，由 Python 侧 platform filters 翻译成本平台参数）。
      //  - BOSS：内置浏览器通道把这些筛选拼进 URL（searchUrl.ts），隐身通道此前**完全丢弃**
      //    （issue #7 第五节）→ 这里用队列项里同一批字段拼出 criteria，让两通道筛出同一批岗位。
      //    薪资不参与：内置浏览器通道的 BOSS 队列也不带 salary（薪资是期望值，硬筛会误杀），保持一致。
      const itemCriteria = platform === 'boss'
        ? bossCriteriaFromQueueItem(item as SearchQueueItem)
        : (item as PlatformSearchQueueItem).criteria;
      const criteriaNote = describePlatformCriteria(itemCriteria);
      addLog('info', `隐身搜索（${pfLabel}）「${item.keyword}」· ${item.location || '全国'} · ${item.employmentType || '不限'}（${qi + 1}/${queue.length}）${criteriaNote ? ` · 基础求职条件：${criteriaNote}` : ''}`);
      // 采集任务卡片（与「任务进度」页共用 taskRuns）
      const runId = collectRunId(platform, item);
      cfxRunIds.push(runId);
      const baseRun: Partial<TaskRun> = {
        directionId: item.directionId,
        directionName: item.directionName || '采集',
        directionPriority: item.directionPriority ?? 0,
        directionScore: item.directionScore ?? 0,
        keyword: item.keyword,
        location: item.location,
        employmentType: item.employmentType,
      };
      const comboProgress = Math.round((qi / queue.length) * 100);
      markCollectRun(runId, baseRun, {
        status: 'running',
        stage: 'queued',
        stageLabel: `隐身采集中（${qi + 1}/${queue.length}）`,
        progress: comboProgress,
      });
      lastCode = null; // 每组重置：故障范围判定与 catch 兜底只看本组结果，避免沿用上一组残留码
      try {
        // M-11：透传断点续采 TTL 配置（仅 platforms 非敏感子集；严禁整份 config，含 API Key）
        const result = await camoufoxSearch(item.keyword, cityCode, cfx0.pages || 1, cfx0.os, platform, itemCriteria, forceRecheck, { platforms: config.platforms });
        if (result.skipped) {
          // 断点续采命中：既非失败、也非「无岗位」，单独记账便于用户理解「为什么没采」
          addLog('info', `「${keywordLabel(item.keyword)}」跳过本次采集：${result.message || '近期已采过（断点续采）'}`);
          markCollectRun(runId, baseRun, {
            status: 'success',
            stage: 'success',
            stageLabel: '断点续采跳过（近期已采过）',
            progress: Math.round(((qi + 1) / queue.length) * 100),
          });
        } else if (result.ok && result.jobs?.length) {
          let added = 0;
          for (const j of result.jobs) {
            if (!cfxActiveRef.current) break;
            const ingested = await ingestJob(camoufoxJobToMeta(j, platform, item.directionId));
            if (ingested) added += 1;
            await sleep(600 + Math.random() * 900);
          }
          collectedCount += added;
          addLog('success', `「${keywordLabel(item.keyword)}」隐身搜索到 ${result.jobs.length} 个岗位，入库 ${added} 个`);
          markCollectRun(runId, baseRun, {
            status: 'success',
            stage: 'success',
            stageLabel: `已完成，入库 ${added} 个岗位`,
            processed: added,
            discovered: added,
            progress: Math.round(((qi + 1) / queue.length) * 100),
          });
        } else {
          lastCode = result.code ?? null;
          const errMsg = result.message || result.error || '无岗位';
          // 故障影响范围：队列级（风控/受限/环境异常）→ 本平台收尾后整批中止；
          // 平台级（未登录/单次动作失败）→ 只收尾本平台，后续平台继续。
          if (collectFaultScope(lastCode) === 'queue') queueAborted = true;
          if (isCamoufoxStopCode(lastCode)) {
            addLog('error', `隐身采集命中风控码 ${lastCode}：${result.message || ''}。立即停止并进入冷却，请人工处理。`);
            useSettingsStore.getState().setConfig({ pausedUntil: nextCooldownUntil(useSettingsStore.getState().config, classifyRiskCode(lastCode)) });
            markCollectRun(runId, baseRun, {
              status: 'failed', stage: 'failed', stageLabel: `风控码 ${lastCode}`, error: errMsg,
              progress: Math.round(((qi + 1) / queue.length) * 100),
            });
            break;
          }
          if (isCamoufoxEnvCode(lastCode)) {
            addLog('error', `隐身采集命中环境异常码 ${lastCode}：${result.message || ''}。请先到「设置 → Camoufox 隐身引擎」扫码登录后再试。`);
            markCollectRun(runId, baseRun, {
              status: 'failed', stage: 'failed', stageLabel: `环境异常码 ${lastCode}`, error: errMsg,
              progress: Math.round(((qi + 1) / queue.length) * 100),
            });
            break;
          }
          addLog('warn', `隐身搜索「${keywordLabel(item.keyword)}」返回空：${errMsg}`);
          markCollectRun(runId, baseRun, {
            status: 'success', stage: 'success', stageLabel: `已完成（无岗位：${errMsg.slice(0, 20)}）`,
            progress: Math.round(((qi + 1) / queue.length) * 100),
          });
        }
      } catch (e: any) {
        addLog('error', `隐身搜索「${keywordLabel(item.keyword)}」失败：${e?.message || e}`);
        markCollectRun(runId, baseRun, {
          status: 'failed', stage: 'failed', stageLabel: '隐身搜索失败', error: String(e?.message || e),
          progress: Math.round(((qi + 1) / queue.length) * 100),
        });
        if (isCamoufoxStopCode(lastCode)) { queueAborted = true; break; }
      }
      if (cfxActiveRef.current) await sleep(1500 + Math.random() * 1000);
    }
    // 用户停止 / 风控中断：未收尾的采集任务统一收口为「已跳过」
    settleCollectRuns(cfxRunIds, '已停止（未完成）');
    cfxActiveRef.current = false;
    setCfxCollecting(false);
    recomputeStats();
    addLog(collectedCount > 0 ? 'success' : 'info', `Camoufox 隐身采集结束（${pfLabel}）：共入库 ${collectedCount} 个岗位`);
    if (useAppStore.getState().autoAssist) requestRunNext();
    // 队列级阻断 → 上报 'abort'，由整批采集循环决定是否继续剩余平台
    return queueAborted ? 'abort' : 'done';
  };

  const camoufoxJobToMeta = (j: CamoufoxJob, platform: JobPlatform = 'boss', directionId?: string): JobMeta => ({
    platform,
    ...(directionId ? { directionId } : {}),
    title: j.title,
    company: j.company,
    salary: decodeSalaryDigits(j.salary),
    location: j.location,
    description: j.description,
    url: j.url,
    jobId: j.jobId,
    skills: Array.isArray(j.skills) ? j.skills : [],
    labels: Array.isArray(j.labels) ? j.labels : [],
    welfare: Array.isArray(j.welfare) ? j.welfare : [],
    recruiterName: j.recruiterName || '',
    publishTime: j.publishTime || '',
    hrActive: j.hrActive || '',
  });

  /** 按指定平台执行一次采集（等待完成），返回本平台对整批队列的续行信号。
   *
   * 引擎选择（**全平台统一语义**）：
   *   camoufox.enabled → Camoufox 隐身引擎通道（词级断点续采；BOSS 逐岗取详情，
   *                      非 BOSS 平台骨架 `camoufox/platforms/base.py` 目前只有列表级）
   *   否则             → 内置浏览器 webview 可视化采集（BOSS 详情级 / 其余平台列表级，
   *                      智联的列表卡 JD 由 webview 侧按平台详情接口补齐）
   * 历史行为是「非 BOSS 只能走 Camoufox」（当时 webview 链路只有 BOSS 选择器）；
   * webview 多平台化后放开闸门 —— 未安装 Camoufox 内核也能采集非 BOSS 平台（列表级）。
   * runIds 非空时只重跑这些搜索组合（「任务进度」页「开始/继续」的定向采集，忽略断点续采）。 */
  const runCollectFor = async (platform: JobPlatform, runIds?: string[]): Promise<CollectOutcome> => {
    if (config.camoufox?.enabled) return runCamoufoxCollect(platform, runIds);
    return runVisualCollect(platform, runIds);
  };

  /** 手动「搜索采集」入口：按当前所选平台串行采集（不等待，引擎常驻执行） */
  const startCollect = () => {
    // 至少一个平台：UI 已兜底回填，此处再做一次防御性检查
    const targets = searchPlatforms.length
      ? searchPlatforms
      : (sortedEnabledPlatforms(config)[0] ? [sortedEnabledPlatforms(config)[0]] : []);
    if (!targets.length) { message.warning('请先在「设置 → 招聘平台」启用至少一个招聘平台'); return; }
    if (targets.length > 1) {
      addLog('info', `手动串行采集（${targets.map((p) => platformLabel(p)).join(' → ')}）`);
    }
    void (async () => {
      for (const pf of targets) {
        // 中途有手动采集介入则不再启动剩余平台（各引擎入口自带 busy 防御）
        if (visualActiveRef.current || cfxActiveRef.current) break;
        let outcome: CollectOutcome = 'done';
        try {
          outcome = await runCollectFor(pf);
        } catch (e) {
          addLog('error', `采集平台「${platformLabel(pf)}」执行失败：${String((e as Error)?.message || e)}`);
        }
        // 队列级阻断（风控/受限/环境异常）：不再继续剩余平台，交人工确认后再采（BossHunter orchestrator 口径）
        if (outcome === 'abort') {
          addLog('warn', `采集批次已中止：平台「${platformLabel(pf)}」触发需人工确认的阻断，剩余平台不再继续`);
          break;
        }
      }
    })();
  };

  const stopAllCollect = () => {
    controlCollect('stop');
    cfxActiveRef.current = false;
    setCfxCollecting(false);
    addLog('warn', '已停止采集');
  };

  // 定时任务「采集」触发：消费 collectRequest 调用本组件采集入口（跨页可触发，因本组件常驻挂载）。
  // 目标平台：任务圈定（req.platforms）→ 逐一采集；未圈定 → 当前全部已启用平台。
  // 采集请求消费：来源两类 —— ①定时任务（platforms，整批采集）；②「任务进度」页「开始/继续」（runIds，定向重跑单组合）。
  useEffect(() => {
    if (!collectRequest) return;
    const runIdsAll = collectRequest.runIds?.length ? collectRequest.runIds : undefined;
    // 防御：已有采集在进行中则不叠加，仅清除请求（下个周期到点会再次触发）
    if (visualActiveRef.current || cfxActiveRef.current) {
      if (runIdsAll) {
        // 定向请求被拒：收口卡片，避免长期停在「已加入采集队列」
        for (const rid of runIdsAll) {
          updateTaskRun(rid, { status: 'skipped', stageLabel: '采集执行中，请稍后重试', updatedAt: Date.now() });
        }
        message.warning('已有采集正在执行，请稍后再试');
      }
      useScheduleStore.getState().setCollectRequest(null);
      return;
    }
    useScheduleStore.getState().setCollectRequest(null);
    // 定向请求：目标平台由 runId 前缀反推（避免误跑到其它平台的完整队列）
    const targets = runIdsAll
      ? platformsFromRunIds(runIdsAll)
      : collectRequest.platforms?.length
        ? collectRequest.platforms
        : sortedEnabledPlatforms(config);
    if (!targets.length) return;
    addLog(
      'info',
      runIdsAll
        ? `按任务定向重新采集（平台：${targets.map((p) => platformLabel(p)).join('/')}，组合 ${runIdsAll.length} 个）`
        : `定时任务触发搜索采集（平台：${targets.map((p) => platformLabel(p)).join('/')}）`
    );
    void (async () => {
      for (const pf of targets) {
        // 中途有手动采集介入则不再启动剩余平台（各引擎入口自带 busy 防御）
        if (visualActiveRef.current || cfxActiveRef.current) break;
        // 只把属于该平台的 runId 传下去（空数组会被视为「整批」，故此处必须过滤）
        const ids = runIdsAll?.filter((id) => String(id).split('_')[1] === pf);
        let outcome: CollectOutcome = 'done';
        try {
          outcome = await runCollectFor(pf, ids);
        } catch (e) {
          addLog('error', `采集平台「${platformLabel(pf)}」执行失败：${String((e as Error)?.message || e)}`);
        }
        // 队列级阻断：定时采集同样整批中止，避免在风控/受限状态下继续打其它平台
        if (outcome === 'abort') {
          addLog('warn', `定时采集已中止：平台「${platformLabel(pf)}」触发需人工确认的阻断，剩余平台不再继续`);
          break;
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectRequest, config.camoufox?.enabled]);

  /** P01：经互斥守卫调度 runNext，所有入口统一走此函数避免并发重叠投递 */
  function requestRunNext() {
    if (runNextLock.current) { runNextQueued.current = true; return; }
    runNextLock.current = true;
    runNextQueued.current = false;
    void (async () => {
      try {
        await runNextRef.current();
      } finally {
        runNextLock.current = false;
        // 暂停态收口：本轮通道（含在途暂停）结束后统一清掉活动岗位，避免界面停留在「投递中」卡片
        if (!useAppStore.getState().autoAssist) {
          setActiveId(null);
          setApplyStage(null);
        }
        if (runNextQueued.current) {
          runNextQueued.current = false;
          requestRunNext();
        }
      }
    })();
  }

  // ---- 投递通道拆分：runNext 只保留「选岗位 + 预检 + 分派」。
  // 三条互异通道（非 BOSS DOM / Camoufox 隐身 / BOSS DOM）各自成函数，锁的 claim/release
  // 收进各自的 try/finally，把原先单函数 340 行 / 31 个 return 分散到函数边界（H8）。----

  /** 通道 A：非 BOSS 平台 DOM 投递（猎聘/智联/51Job；新建对应平台标签页） */
  /* ===== 岗位探活（P0-1）：判死收口与真实页面探针 ===== */

  /**
   * 判死收口：转 `skipped`（**不是 failed**）+ 记 `closedDetectedAt`，
   * 关掉本次标签后继续队列 —— 已关闭的岗位不该占失败数、不该重试、不该消耗配额。
   */
  const skipClosedJob = (candidate: PendingItem, verdict: LivenessVerdict, tabId?: string) => {
    updatePending(candidate.id, closedSkipPatch(verdict));
    addLog('warn', `岗位已关闭，跳过：${candidate.job?.title || '岗位'}（${verdict.reason}）`);
    if (tabId) webviewApi.current?.closeTab(tabId);
    if (activeTabRef.current && (!tabId || activeTabRef.current === tabId)) activeTabRef.current = null;    setApplyStage(null);
    recomputeStats();
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  /**
   * 真实页面探活：投递页已就绪后读一次正文（复用 page-read 通道，**不额外发请求**）。
   *
   * ⚠️ fail-open 是硬约束：通道异常 / 超时 / 结构不认识一律按「没证据」放行。
   * 只有页面自己说「该职位已关闭」或「详情页被跳回列表页」才判死。
   */
  const probeTabLiveness = async (tabId: string, candidate: PendingItem): Promise<LivenessVerdict> => {
    const alive: LivenessVerdict = { dead: false, reason: '', signal: null, evidence: '' };
    try {
      const info = await Promise.race([
        Promise.resolve(webviewApi.current?.readPage?.(tabId)),
        new Promise((resolve) => setTimeout(() => resolve(null), LIVENESS_PROBE_TIMEOUT_MS)),
      ]) as any;
      if (!info || info.error) return alive;
      const text = [info.title, info.bodyText].filter(Boolean).join('\n');
      return judgeLiveness({
        text,
        url: candidate.job?.url,
        finalUrl: info.url,
        platform: candidate.job?.platform,
      });
    } catch {
      return alive;
    }
  };

  const deliverNonBoss = async (candidate: PendingItem, url: string): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    // 猎聘 chat 口径：必须把该岗位**最新**招呼语传入聊天发送流程（发送成功以「新增本人文字气泡」为准）。
    // 队列中同一岗位的招呼语可能已被后续编辑覆盖，故一律从 store 读 live 值，不用闭包里的旧 candidate。
    // 招呼语过短时先暂停自动沟通，避免用空文案走完「打开会话 → 点发送」却什么都发不出去。
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    const greeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (pf === 'liepin' && greeting.length < 8) {
      pauseAssist('猎聘招呼语为空或过短，请先补充招呼语再投递');
      return;
    }
    if (!claimDelivery(candidate.id, pf)) {
      addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
      // 不降级状态：该岗位是 approved_queue（「投递中」），只是本轮投递权被后台占用。
      // 历史 bug：此处曾写 status:'approved' 把它打回「待投递」，造成状态机倒流
      // （approved_queue → approved）——用户看到的就是「按钮从已批准状态撤回」。
      // 正确做法：保持队列态，本轮让给后台；后台跑完（sent/failed）后状态自有其归属，
      // 若仍未投递则后续 runNext 会重新参与竞争，无需在此改写状态。
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    setApplyStage('open_job');
    addLog('info', `通过「${platformLabel(pf)}」新标签页投递：${candidate.job?.title || '岗位'}`);
    // 猎聘必须把本岗位实际招呼语传入聊天发送流程（发送+确认在 platform-apply 内完成）；
    // 智联「继续沟通」的招呼语发送仍移交「自动沟通」引擎处理，不在工作台路径携带 greeting。
    let r: any;
    deliveryInFlightRef.current = true;
    try {
      // 非 BOSS 路径的 platformApply 内部自行「打开标签页 + 下发投递」，无法把加载与节流拆开并行，
      // 因此与串行版本保持一致：先等满岗位间隔再执行（安全语义优先于观感）。
      await awaitDeliveryGap();
      // 暂停发生在投递动作下发之前：直接收口，岗位保持「投递中」队列态（不算失败，也不开标签页）
      if (deliveryAbortRef.current) {
        addLog('warn', `已暂停：${candidate.job?.title || '岗位'}（投递动作未下发，岗位仍在投递队列中）`);
        return;
      }
      r = await webviewApi.current?.platformApply(url, pf, candidate.job, greeting);
    } catch (e) {
      r = { ok: false, stage: 'failed', error: String((e as Error)?.message || e) };
    } finally {
      deliveryInFlightRef.current = false;
      releaseDelivery(candidate.id, pf); // 锁绝不泄漏
    }
    const res = r || {};
    const nTitle = candidate.job?.title || '岗位';
    if (res.ok && res.stage === 'success') {
      handleDelivered(candidate.id, res.tabId);
      return;
    }
    if (res.external) {
      updatePending(candidate.id, { status: 'skipped', error: res.message || '外部网申岗位，跳过' });
      addLog('warn', `已跳过外部网申岗位：${nTitle}`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'stop') {
      updatePending(candidate.id, { status: 'skipped', error: res.message || '该平台今日投递已达上限' });
      addLog('warn', `跳过：${nTitle}（${res.message || '该平台今日投递已达上限'}）`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'skip') {
      // 「已投递/已沟通」不是失败：按跳过收口（与 external 同口径），避免重复打扰同一 HR 也避免误报失败
      updatePending(candidate.id, { status: 'skipped', error: res.message || '该岗位此前已投递/已沟通，跳过' });
      addLog('warn', `跳过：${nTitle}（${res.message || '该岗位此前已投递/已沟通'}）`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'continue_chat') {
      // 「继续沟通」入口：已建立会话（此前已投递/已沟通过）。招呼语发送移交「自动沟通」队列
      // （status=opened，AutoChat 接管），并从工作台投递队列移除（防重复打扰同一 HR）。
      updatePending(candidate.id, { status: 'opened', error: '' });
      addLog('warn', `${nTitle}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'login') {
      // 该平台未登录：后续岗位必然同样失败 → 立即收口并暂停引擎（与采集侧 login-required 同口径，不逐个白试）
      updatePending(candidate.id, { status: 'skipped', error: res.message || '平台未登录，已跳过该岗位' });
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      pauseAssist(`${res.message || '平台未登录'}。已暂停投递引擎：请在对应平台标签页完成登录后重新启动投递。`);
      return;
    }
    if (res.stage === 'risk') {
      handleRisk(res.code, res.message || ''); // 保留标签供人工核对
      return;
    }
    const errMsg = res.error || res.message || '投递失败';
    // 非 BOSS 通道此前只把 needsReview 用来暂停引擎、**没写进岗位记录** ——
    // 用户回头看到的只是一条普通「失败」，连「可能需要人工核对」都不知道。
    updatePending(candidate.id, {
      status: 'failed', error: errMsg,
      diagnostics: buildDiagnostics(applyTraceRef.current, { endAt: Date.now() }),
      ...(res.needsReview ? { needsReview: true, retryable: false, reviewReason: classifyReviewReason(errMsg) } : {}),
    });
    addLog('error', `投递失败：${nTitle}（${errMsg}）`);
    void bridgeEvent('投递失败', { job: { title: candidate.job?.title, company: candidate.job?.company, platform: candidate.job?.platform }, error: String(errMsg).slice(0, 120) });
    if (res.needsReview) {
      // 猎聘 chat 口径：没能确认到「新增本人文字气泡」时证据不足 —— 保留会话标签供人工核对，
      // 既不自动重试也不继续下一条（避免重复给同一 HR 发消息）。
      setApplyStage(null); recomputeStats();
      pauseAssist(errMsg);
      return;
    }
    if (res.tabId) webviewApi.current?.closeTab(res.tabId);
    setApplyStage(null); recomputeStats();
    if (useAppStore.getState().autoAssist) {
      addLog('warn', '继续投递下一个岗位');
      requestRunNext();
    } else {
      addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
    }
  };

  /** 通道 B：Camoufox 隐身投递（判据见 engineRouting.shouldPreferStealthChannel） */
  const deliverCamoufox = async (candidate: PendingItem): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    const cfgC = useSettingsStore.getState().config;
    const cfx0 = cfgC.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false };
    // 守卫与 runNext 分派必须同判据：不一致会出现「分派进来、守卫静默返回」，
    // 岗位停在「投递中」既不投递也不报错。
    if (!shouldPreferStealthChannel(cfgC)) return;
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    const greeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (!greeting) { pauseAssist('招呼语为空，无法通过 Camoufox 投递，请补充后再试'); return; }
    // BOSS 只需 encryptJobId；非 BOSS 走 Python platform deliver，必须带岗位 url（无 url 服务端拒绝投递）
    const jobId = pf === 'boss' ? extractEncryptJobId(candidate.job) : String(candidate.job?.jobId || '').trim();
    if (!jobId) { pauseAssist('岗位缺少 jobId，无法通过 Camoufox 投递'); return; }
    const jobUrl = pf === 'boss' ? '' : String(candidate.job?.url || '').trim();
    if (pf !== 'boss' && !jobUrl) { pauseAssist('岗位缺少详情链接，无法通过 Camoufox 投递'); return; }
    try {
      deliveryInFlightRef.current = true;
      setApplyStage('open_job');
      addLog('info', `通过 Camoufox 隐身通道投递：${candidate.job?.title || '岗位'}`);
      const st = await camoufoxStatus(pf);
      if (!st.ready) { pauseAssist('Camoufox 引擎未就绪：' + (st.message || '请到设置页检测')); return; }
      setApplyStage('send_message');
      // 共享占位锁：若该岗位正被后台「自动沟通」投递，则工作台跳过（交给认领方）
      if (!claimDelivery(candidate.id, pf)) {
        addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
        setApplyStage(null);
        recomputeStats();
        if (useAppStore.getState().autoAssist) requestRunNext();
        return;
      }
      let cfxResult: any;
      try {
        // Camoufox 路径没有可并行的页面加载（发送在独立进程内完成），
        // 因此与串行版本一致：先等满岗位间隔再发送。
        await awaitDeliveryGap();
        if (deliveryAbortRef.current) {
          addLog('warn', `已暂停：${candidate.job?.title || '岗位'}（Camoufox 发送未下发，岗位仍在投递队列中）`);
          return;
        }
        cfxResult = await camoufoxSend(jobId, greeting, cfx0.os, {
          platform: pf,
          url: jobUrl,
          company: String(candidate.job?.company || ''),
          recruiterName: String(candidate.job?.recruiterName || ''),
          jobTitle: String(candidate.job?.title || ''),
        });
      } finally {
        releaseDelivery(candidate.id, pf);
      }
      const result = cfxResult;
      if (result.ok && result.sent) {
        handleDelivered(candidate.id);
        return;
      }
      const code = result.code ?? null;
      const msg = result.message || result.error || '投递失败';
      // 「已建立会话」= 该岗位已与 HR 沟通过（继续沟通入口）：不再按新投递判失败，
      // 移入「自动沟通」队列（status=opened，AutoChat 接管），不占用今日投递名额。
      if (/已建立会话|已沟通|继续沟通/.test(msg)) {
        updatePending(candidate.id, { status: 'opened', error: '已建立会话，移入自动沟通队列' });
        addLog('warn', `检测到「继续沟通」（已建立会话），已移入自动沟通队列：${candidate.job?.title || '岗位'}`);
        setApplyStage(null);
        recomputeStats();
        if (useAppStore.getState().autoAssist) requestRunNext();
        return;
      }
      if (isCamoufoxStopCode(code)) {
        updatePending(candidate.id, { status: 'failed', error: msg, retryable: false, riskBlocked: true, diagnostics: buildDiagnostics(applyTraceRef.current, { endAt: Date.now() }) });
        addLog('error', `Camoufox 投递命中风控码 ${code}：${msg}。立即暂停并进入冷却，请人工处理，切勿重复重试。`);
        useSettingsStore.getState().setConfig({ pausedUntil: nextCooldownUntil(useSettingsStore.getState().config, classifyRiskCode(code)) });
        setApplyStage(null);
        recomputeStats();
        pauseAssist(`${msg}。已强制暂停并进入冷却，请人工核对处理。`);
        return;
      }
      updatePending(candidate.id, { status: 'failed', error: msg });
      addLog('error', `Camoufox 投递失败：${candidate.job?.title || ''}（${msg}）`);
      setApplyStage(null);
      recomputeStats();
      pauseAssist('投递已暂停：Camoufox 投递失败，请人工核对后重试');
      return;
    } catch (e: any) {
      updatePending(candidate.id, { status: 'failed', error: String(e?.message || e) });
      addLog('error', `Camoufox 投递异常：${e?.message || e}`);
      setApplyStage(null);
      recomputeStats();
      pauseAssist('投递已暂停：Camoufox 投递异常，请人工核对后重试');
      return;
    } finally {
      deliveryInFlightRef.current = false;
    }
  };

  /** 通道 C：BOSS 内置浏览器真实 DOM 沟通投递（对齐 job-claw-main） */
  const deliverBossDom = async (candidate: PendingItem, url: string): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    // 不先调 /friend/add.json 官方接口——该接口常因缺少必要参数返回 code 1；DOM 沟通投递自带
    // 文字气泡确认 / 外部网申跳过 / 风控即停，安全性与人工操作口径都更贴合。
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    let finalGreeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (!finalGreeting) {
      const fallbackGreetings = useDataStore.getState().greetings || [];
      finalGreeting = String(fallbackGreetings[0] || '').trim();
      if (finalGreeting && liveCandidate) updatePending(liveCandidate.id, { deliveryGreeting: finalGreeting });
    }
    if (!finalGreeting) { pauseAssist('招呼语为空，无法投递，请补充后再试'); return; }

    // 共享占位锁：与后台「自动沟通」互斥，避免对同一岗位重复投递
    if (!claimDelivery(candidate.id, pf)) {
      addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
      // 同前一处：不把它降级回 approved（approved_queue → approved 是状态机倒流，
      // 界面上表现为「已批准被撤回」）。保持队列态，本轮让给后台即可。
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }

    const domTab = webviewApi.current?.openInNewTab(url, candidate.job?.title || '岗位', 'detail');
    if (!domTab) {
      releaseDelivery(candidate.id, pf);
      updatePending(candidate.id, { status: 'failed', error: '无法打开新标签页做 DOM 投递', retryable: true });
      addLog('error', `投递失败：${candidate.job?.title || ''}（无法打开新标签页做 DOM 投递）`);
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      else addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      return;
    }
    activeTabRef.current = domTab;
    setApplyStage('open_job');
    addLog('info', `已在新标签页打开岗位，开始真实沟通投递：${candidate.job?.title || '岗位'}`);

    // 单线性等待 DOM 投递终态：runNext 在此挂起，终态由 handleApplyStage 回写 domWaitRef，
    // 避免 fire-and-forget 造成 runNext 反复重入、打开多个标签页并重复刷日志。
    const domTitle = candidate.job?.title || '岗位';
    let domResult: { mode: 'success' | 'risk' | 'failed' | 'skip' | 'timeout' | 'continue_chat' | 'aborted' | 'closed'; payload: any; tabId?: string } = { mode: 'failed', payload: { error: 'DOM 沟通投递未返回终态' } };
    deliveryInFlightRef.current = true;
    try {
      domResult = await new Promise<typeof domResult>((resolve) => {
        let timerRef: ReturnType<typeof setTimeout> | null = null;
        let settled = false;
        const settle = (mode: any, payload: any, tabId?: string) => {
          if (settled) return;
          settled = true;
          if (timerRef) clearTimeout(timerRef);
          resolve({ mode, payload, tabId });
        };
        // 兜底超时：先于看门狗（commStuckTimeoutSec，默认 60s）收敛，避免与超时看门狗双重处理
        const stuckSec = Math.max(30, Number(useSettingsStore.getState().config.commStuckTimeoutSec) || 60);
        timerRef = setTimeout(() => settle('timeout', { error: `DOM 沟通投递超时（${stuckSec - 5}s），已跳过该岗位` }), (stuckSec - 5) * 1000);
        domWaitRef.current = settle;
        // 页面加载（waitDomReady）与投递节奏（awaitDeliveryGap）并行，随后才下发 start-apply（domApply）。
        const payload = { job: candidate.job, greeting: finalGreeting };
        const sendOnce = () => webviewApi.current?.sendInTab?.(domTab, 'start-apply', payload);
        const isChatUrl = (u: string) => /app\.zhipin\.com/i.test(u) || /(\/web\/geek\/chat|\/chat(?:\/|\?|$))/i.test(u);
        void (async () => {
          // 页面就绪探测：与「岗位间隔节流」并行执行（见下方 Promise.all）。
          // 「可用」以 IPC 探针（pageStatus 往返成功）为权威：BOSS 岗位页常因长轮询/慢子资源让
          // isLoading 长期为 true（did-stop-loading 迟迟不到），若仅等 isPreloadReady && !isLoading
          // 会把「点击立即沟通」拖死满 25s（日志表现为打开岗位 → 打开沟通窗口间隔一条看门狗）。
          const waitDomReady = async (): Promise<void> => {
            const domDeadline = Date.now() + 25000;
            let lastProbeAt = 0;
            while (Date.now() < domDeadline) {
              // 暂停即退出探测：否则 Promise.all 还要白等满 25s 才轮到中止判定
              if (deliveryAbortRef.current) return;
              // 快速路径（原逻辑）：preload 就绪且不再 loading 直接视为可用
              if (webviewApi.current?.isPreloadReady?.(domTab) && !webviewApi.current?.isLoading?.(domTab)) return;
              // 兜底路径：preload 就绪标记 / loading 标志被卡住时，用 pageStatus 探针实测页面可用性。
              // 探针节拍 1500ms → 600ms（09-17）：实测「页面已 DOM-READY（~0.7s）」到「下发 start-apply」
              // 之间会白等 3~5s（探针要等满一个节拍才问一次），压缩节拍后这段时间基本消失。
              if (Date.now() - lastProbeAt >= 600) {
                lastProbeAt = Date.now();
                try {
                  const st = await webviewApi.current?.pageStatus?.(domTab);
                  if (st && !st.error) return;
                } catch {}
              }
              await sleep(250);
            }
          };
          // 并行：页面加载（通常 <1s） + 岗位间隔节流（13~27s）。
          // 串行版本是「先等节流 → 再开页面」，用户要盯着空转的十几秒；并行后页面几乎立刻打开，
          // 而 start-apply（点击立即沟通）仍要等节流结束才下发 —— 投递动作的时序完全不变。
          await Promise.all([awaitDeliveryGap(), waitDomReady()]);
          // 暂停发生在沟通动作下发之前：直接以 aborted 终态收口（岗位保持队列态，不判失败）
          if (deliveryAbortRef.current) {
            settle('aborted', { error: '用户已暂停投递，本岗位沟通动作未下发' });
            return;
          }
          if (!webviewApi.current) return;
          // 探活（第二档，真实页面）：页面已就绪、节流也已等满，读一次正文确认岗位还在。
          // 放在「点击」之前 —— 时序不变，也不额外开页面（复用当前标签）；探针失败一律放行。
          const pageLive = await probeTabLiveness(domTab, candidate);
          if (pageLive.dead) {
            settle('closed', { reason: pageLive.reason, liveness: pageLive }, domTab);
            return;
          }
          sendOnce();
          // 「继续沟通/立即沟通」的沟通入口常整页跳转到聊天页（app.zhipin.com / /web/geek/chat），导航会使 preload 重注入、
          // 原 domApply 被中断 → 只发了 BOSS 系统招呼而 AI 招呼没写进去。检测到已跳到聊天页且新 preload 就绪后，
          // 重发一次 start-apply 补写 AI 招呼语（变通）。仅当 URL 命中聊天页才重发；job_detail 就地开窗不重发，避免重复发送。
          // 检测窗口放宽到与投递看门狗一致（最长约 3 分钟），覆盖聊天窗口渲染慢的情形。
          const detectDeadline = Date.now() + Math.max(60000, (stuckSec - 10) * 1000);
          let reSent = false;
          while (Date.now() < detectDeadline && !reSent) {
            let u = '';
            try { u = String((await webviewApi.current?.pageStatus?.(domTab))?.url || ''); } catch { u = ''; }
            if (isChatUrl(u)) {
              const d2 = Date.now() + 6000;
              while (Date.now() < d2) {
                if (webviewApi.current?.isPreloadReady?.(domTab) && !webviewApi.current?.isLoading?.(domTab)) break;
                await sleep(300);
              }
              sendOnce();
              reSent = true;
              break;
            }
            await sleep(1200);
          }
        })();
      });
    } finally {
      domWaitRef.current = null;
      deliveryInFlightRef.current = false;
      releaseDelivery(candidate.id, pf);
    }

    if (domResult.mode === 'success') {
      handleDelivered(candidate.id, domResult.tabId);
      return;
    }
    if (domResult.mode === 'risk') {
      // 保留标签供人工完成安全验证
      handleRisk(domResult.payload?.code, domResult.payload?.message || '');
      return;
    }
    if (domResult.mode === 'aborted') {
      // 手动暂停发生在沟通动作下发之前：岗位保持「投递中」队列态（不判失败、不占用今日投递名额）
      addLog('warn', `已暂停：${domTitle}（沟通动作未下发，岗位仍在投递队列中）`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      setActiveId(null);
      recomputeStats();
      // 暂停期间用户可能已重新启动：此时按队列继续；否则就此收口
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (domResult.mode === 'skip') {
      const msg = String(domResult.payload?.error || '外部网申岗位，跳过');
      updatePending(candidate.id, { status: 'skipped', error: msg });
      addLog('warn', `已跳过外部网申岗位：${domTitle}（${msg}）`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (domResult.mode === 'closed') {
      // 页面明确说岗位已关闭（或详情页被跳回列表页）→ 记 closedDetectedAt、转 skipped，
      // 不计失败、不重试、不消耗配额。evidence 写进日志便于用户复核平台是否误判。
      const liveness: LivenessVerdict = domResult.payload?.liveness || {
        dead: true,
        reason: String(domResult.payload?.reason || '岗位已关闭'),
        signal: 'text',
        evidence: '',
      };
      skipClosedJob(candidate, liveness, domResult.tabId);
      return;
    }
    if (domResult.mode === 'continue_chat') {
      // 「继续沟通」入口：该岗位已与 HR 建立过会话（此前已沟通过/已投递过），
      // 不再按新投递发招呼语并计成功——移入「自动沟通」队列（status=opened，AutoChat 接管），
      // 并从工作台投递队列移除（防重复投递同一 HR、不占用今日投递名额）。
      updatePending(candidate.id, { status: 'opened', error: '' });
      addLog('warn', `${domTitle}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    // failed / timeout
    const errMsg = String(domResult.payload?.error || 'DOM 沟通投递失败');
    // needsReview：已点击但没确认到「本次新增的己方气泡」——证据不足，既不能算成功，
    // 也不能当作可安全重试的失败（可能其实已发出）。保留标签与页面交人工核对，暂停引擎。
    const needsReview = domResult.payload?.needsReview === true;
    updatePending(candidate.id, {
      status: 'failed', error: errMsg, retryable: !needsReview,
      diagnostics: buildDiagnostics(applyTraceRef.current, { endAt: Date.now() }),
      ...(needsReview ? { needsReview: true, reviewReason: classifyReviewReason(errMsg) } : {}),
    });
    addLog('error', `投递失败：${domTitle}（${errMsg}）`);
    void bridgeEvent('投递失败', { job: { title: candidate.job?.title, company: candidate.job?.company, platform: candidate.job?.platform }, error: String(errMsg).slice(0, 120) });
    if (needsReview) {
      setApplyStage(null);
      recomputeStats();
      pauseAssist(errMsg);
      return;
    }
    if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
    setApplyStage(null);
    recomputeStats();
    if (useAppStore.getState().autoAssist) {
      addLog('warn', '继续投递下一个岗位');
      requestRunNext();
    } else {
      addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
    }
  };

  const runNext = async () => {
    // 暂停守卫：暂停态下不允许再开新岗位（暂停瞬间 running 仍为 true 的路径仍可能触发本轮，
    // 若不加守卫会再开一个岗位页并真的投递出去）
    if (!useAppStore.getState().autoAssist) return;
    // 引擎边界守卫：CloakBrowser 只接了采集，进到这里说明是定时任务/外部触发绕过按钮进来的，
    // 同样要收口（否则会卡在「投递中」且没有任何归因）
    if (useSettingsStore.getState().config.engineMode === 'cloak') {
      pauseAssist('CloakBrowser 引擎不支持自动投递，请切换引擎后重试');
      return;
    }
    // 多平台适配：投递覆盖全部平台——BOSS 走 webview 官方接口；猎聘/智联/51Job
    // 分别新建对应平台标签页做 DOM 投递（见下方平台分派分支）。
    // 投递顺序完全由 rerankPending 决定（状态组 → 平台优先级 → priorityScore → AI 分 → 入队时间），
    // 不再记忆「最近点击批准的那个」：原 preferIdRef 是单值 ref，连点多个批准只会记最后一个，
    // 反而让先批准的被无理由后置，属于伪优先级，已移除。
    const ranked = rerankPending(useDataStore.getState().pending, useSettingsStore.getState().config);
    const candidate = ranked.find((p) => p.status === 'approved_queue' && !isExternalPending(p) && !isDeliveryClaimed(p.id, p.job?.platform));
    if (!candidate) {
      if (visualActiveRef.current || cfxActiveRef.current) return;
      if (useSettingsStore.getState().config.executionMode === 'auto' && !searchTriggered.current) {
        searchTriggered.current = true;
        addLog('info', '没有待投递的岗位，先自动采集一批岗位');
        startCollect();
        return;
      }
      addLog('info', '队列已空，投递结束');
      setRunning(false);
      setAutoAssist(false);
      return;
    }
    setActiveId(candidate.id);
    // 复位暂停信号：上一轮暂停/停止留下的中止标记不能拦住本次重新启动
    deliveryAbortRef.current = false;
    // 新岗位 = 新流水（诊断摘要只反映这一单）
    applyTraceRef.current = [];
    lastApplyStageRef.current = '';
    setApplyStage('queued');
    addLog('info', `按匹配优先级投递：${candidate.job?.title || '岗位'}（AI ${candidate.analysis?.score || 0} 分）`);
    const url = String(candidate.job?.url || '').trim();
    if (!url) { pauseAssist('岗位缺少详情链接，无法投递'); return; }

    // 探活（第一档，零成本）：只用已入库的标题 / 卡片文本判一次。
    // 命中明确关闭证据就不开页面 —— 不消耗配额、不消耗 Token，也不计入失败。
    // 注意 judgeStoredLiveness 刻意不读 JD 正文（散文会误杀），见 liveness.ts 口径 2。
    const storedLive = judgeStoredLiveness(candidate.job);
    if (storedLive.dead) { skipClosedJob(candidate, storedLive); return; }

    // 预检（冷却/每日上限）：不通过就别白开页面。
    // 岗位间隔节流不在这里等 —— 已挪到打开标签页之后，与页面加载并行（见各通道函数内）。
    if (!precheckDelivery()) return;

    // 通道分派：非 BOSS → DOM 投递；BOSS 且优先隐身 → Camoufox；其余 → BOSS DOM。
    // 各通道内部自行 claim/release 投递锁（try/finally 保证配对），runNext 不再持有锁语义。
    const sendCfg = useSettingsStore.getState().config;
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    if (pf && pf !== 'boss') { await deliverNonBoss(candidate, url); return; }
    // 判据收口（engineRouting）：engineMode 切到 camoufox 也算「显式要求隐身」，
    // 不再只看设置卡里的 prefer 小开关，否则切引擎后投递仍回落 webview。
    if (shouldPreferStealthChannel(sendCfg)) { await deliverCamoufox(candidate); return; }
    await deliverBossDom(candidate, url);
  };

  useEffect(() => { runNextRef.current = runNext; });

  useEffect(() => { loadBossCityCodes().catch(() => {}); }, []);

  // 响应设置页「扫码登录」请求：在工作台 webview 新建标签页打开对应平台登录页
  useEffect(() => {
    if (!browserLoginRequest || !webviewApi.current) return;
    const { platform, loginUrl } = browserLoginRequest;
    const label = platformLabel(platform);
    try {
      const tabId = webviewApi.current.openInNewTab(loginUrl, `${label}登录`, 'main');
      if (tabId) addLog('info', `已打开 ${label} 登录页，请在内置浏览器中完成登录`);
    } finally {
      clearBrowserLogin();
    }
  }, [browserLoginRequest, clearBrowserLogin, addLog]);

  useEffect(() => {
    if (running) requestRunNext();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  // ===== 沟通阶段卡住看门狗 =====
  useEffect(() => {
    if (commStuckTimerRef.current) { clearTimeout(commStuckTimerRef.current); commStuckTimerRef.current = null; }
    if (!running || !autoAssist || !activeId) return;
    if (!applyStage || !COMM_PHASE_STAGES.includes(applyStage)) return;
    const stuckId = activeId;
    const item = useDataStore.getState().pending.find((p) => p.id === stuckId);
    const title = item?.job?.title || '岗位';
    const sec = Math.max(10, Number(useSettingsStore.getState().config.commStuckTimeoutSec) || 60);
    addLog('info', `已进入沟通阶段「${taskStageMetaFor(item?.job?.platform, applyStage).label}」，看门狗启动：若 ${sec} 秒内无进展将跳过该岗位转投下一个`);
    commStuckTimerRef.current = setTimeout(() => {
      const cur = useDataStore.getState().pending.find((p) => p.id === stuckId);
      if (!cur || cur.status !== 'approved_queue') return;
      updatePending(stuckId, { status: 'failed', error: `沟通阶段卡住超过 ${sec} 秒（未进入投递），已跳过该岗位转投下一个`, retryable: true });
      addLog('warn', `沟通卡住超时（>${sec}s），跳过该岗位并继续下一个：${title}`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) requestRunNext();
    }, sec * 1000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyStage, running, autoAssist, activeId]);

  // ===== webview 回传的投递阶段（apply-stage，DOM 兜底投递用）=====
  const handleApplyStage = (stage: string, data: any = {}, tabId?: string) => {
    // 诊断日志（stage:'log'）不驱动状态机，放行且不受跨标签守卫影响，便于排查外来标签的串台。
    if (stage === 'log') { addLog('info', String(data?.message || '')); return; }
    const current = useDataStore.getState();
    const active = activeId ? current.pending.find((p) => p.id === activeId) : undefined;
    // 跨标签防串台：只有「本次投递所用标签页」回传的阶段才驱动当前岗位的状态机。
    // 历史现象：上一个岗位超时/失败后其标签页虽有 closeTab，但关闭是异步的，在途回传仍会到达；
    // 这些外来事件会被当成当前岗位的进度（日志里冒出上一个岗位的标题，甚至把阶段写错）。
    // 同一次投递内整页跳转（job_detail → 聊天页）tabId 不变，故正常流程不受影响。
    if (tabId && activeTabRef.current && tabId !== activeTabRef.current) return;
    // 记一步阶段流水（诊断摘要用）：log / 诊断类事件不算阶段
    traceStep(stage);
    // 暂停时会保留在途投递的 activeId；但若 activeId 已被清空而 DOM 等待槽仍在途，
    // 终态仍必须回写 —— 否则页面照常把招呼语发出去，工作台只能等兜底超时 → 误判「投递失败」。
    if (!active && !domWaitRef.current) return;

    // openedAt 的写入方（首次写入即定）：fill_message = 沟通窗口已打开、编辑器已就绪；
    // 说明这一单确实进入了「打开沟通窗口」这一步。此前该字段只有类型声明没有赋值点，
    // 统计页的「打开率」与趋势因此恒为空（类型在、数据永远不来）。
    if ((stage === 'fill_message' || stage === 'send_message') && active && !active.openedAt) {
      updatePending(active.id, { openedAt: Date.now() });
    }

    if (stage === 'risk') {
      if (domWaitRef.current) { domWaitRef.current('risk', { code: data?.code, message: data?.message || '' }, tabId); return; }
      if (!activeId) return;
      handleRisk(data?.code, data?.message || '');
      return;
    }
    if (stage === 'continue_chat') {
      // 「继续沟通」入口：该岗位已与 HR 建立过会话（此前已沟通过/已投递过），
      // 不再按新投递发招呼语并计成功——移入「自动沟通」队列（status=opened，AutoChat 接管），
      // 并从工作台投递队列移除（防重复投递同一 HR、不占用今日投递名额）。
      if (domWaitRef.current) { domWaitRef.current('continue_chat', {}, tabId); return; }
      if (!activeId) return;
      updatePending(activeId, { status: 'opened', error: '' });
      addLog('warn', `${active?.job?.title || '岗位'}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) {
        addLog('warn', '继续投递下一个岗位');
        requestRunNext();
      } else {
        addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      }
      return;
    }
    if (stage === 'failed') {
      const error = String(data.error || '投递失败');
      if (data.external === true) {
        if (domWaitRef.current) { domWaitRef.current('skip', { error }, tabId); return; }
        if (!activeId) return;
        updatePending(activeId, { status: 'skipped', error });
        addLog('warn', `已跳过：${active?.job?.title || ''}（${error}）`);
        setApplyStage(null);
        recomputeStats();
        if (running) requestRunNext();
        return;
      }
      // 有 DOM 等待槽在途（工作台 BOSS 直投）→ 只回写终态，状态/日志由 runNext 统一处理（去重）
      if (domWaitRef.current) { domWaitRef.current('failed', { error, needsReview: data.needsReview === true }, tabId); return; }
      if (!activeId) return;
      updatePending(activeId, { status: 'failed', error });
      addLog('error', `投递失败：${active?.job?.title || ''}（${error}）`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) {
        addLog('warn', '继续投递下一个岗位');
        requestRunNext();
      } else {
        addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      }
      return;
    }
    if (stage === 'verify_result') {
      if (domWaitRef.current) { domWaitRef.current('success', {}, tabId); return; }
      if (!activeId) return;
      handleDelivered(activeId, tabId);
      return;
    }
    if (TRACKED_STAGES.includes(stage as TaskStage)) {
      setApplyStage(stage as TaskStage);
      // 进度日志去重：同一阶段反复回传（如聊天窗口渲染慢/重绘导致的重复 open_chat/fill）只记一条
      if (lastApplyStageRef.current !== stage) {
        lastApplyStageRef.current = stage as TaskStage;
        const meta = taskStageMetaFor(active?.job?.platform, stage as TaskStage);
        addLog('info', `${active?.job?.title || '岗位'}：${meta.label}`);
      }
      return;
    }
  };

  const activeItem = pending.find((p) => p.id === activeId) || null;
  const currentPhase = applyStage ? stageToPhase(applyStage) : null;

  // ===== 侧边栏底部「当前动作」状态（与 StatusBar 的 OpenClaw 连接状态区分开）=====
  // chatRunning 作为重跑触发器：自动沟通停止后，若工作台仍在运行则恢复工作台文本
  const chatRunning = useAutoChatStore((s) => s.chatRunning);
  useEffect(() => {
    let action: string | null = null;
    if (cfxCollecting) action = '正在隐身搜集岗位信息';
    else if (visualCollecting) action = '正在搜集岗位信息';
    else if (running && applyStage) {
      const label = taskStageMetaFor(activeItem?.job?.platform, applyStage).label;
      if (COMM_PHASE_STAGES.includes(applyStage)) action = `正在自动沟通：${label}`;
      else action = `正在投递：${label}`;
    } else if (running) action = '投递引擎运行中';
    else action = null;

    const store = useAppStore.getState();
    if (action) store.setCurrentAction('workbench', action);
    else store.clearCurrentAction('workbench');
  }, [cfxCollecting, visualCollecting, running, applyStage, activeItem, chatRunning]);

  const deliveryTasks = useMemo(() => {
    const list: { p: PendingItem; stage: TaskStage; label: string; progress: number }[] = [];
    for (const p of pending) {
      const pf = p.job?.platform;
      if (p.status === 'approved_queue') {
        const stage: TaskStage = p.id === activeId && applyStage ? applyStage : 'queued';
        const meta = taskStageMetaFor(pf, stage);
        list.push({ p, stage, label: meta.label, progress: meta.progress });
      } else if (p.status === 'pending') {
        const meta = taskStageMetaFor(pf, 'waiting_review');
        list.push({ p, stage: 'waiting_review', label: meta.label, progress: meta.progress });
      } else if (p.status === 'sent') {
        const meta = taskStageMetaFor(pf, 'success');
        list.push({ p, stage: 'success', label: meta.label, progress: meta.progress });
      } else if (p.status === 'failed') {
        const meta = taskStageMetaFor(pf, 'failed');
        list.push({ p, stage: 'failed', label: meta.label, progress: meta.progress });
      }
    }
    const rank = (t: { p: PendingItem; stage: TaskStage }) => {
      if (t.p.id === activeId) return 0;
      if (t.p.status === 'pending') return 1;
      if (t.p.status === 'approved_queue') return 2;
      if (t.p.status === 'sent') return 3;
      return 4;
    };
    list.sort((a, b) => rank(a) - rank(b) || Number(b.p.approvedAt || b.p.createdAt || 0) - Number(a.p.approvedAt || a.p.createdAt || 0));
    return list;
  }, [pending, activeId, applyStage]);

  const deliveryQueuedCount = deliveryTasks.filter((t) => t.p.status === 'approved_queue' && t.p.id !== activeId).length;
  const deliveryPendingCount = deliveryTasks.filter((t) => t.p.status === 'pending' && !t.p.externalAppliedAt).length;
  const deliverySentCount = deliveryTasks.filter((t) => t.p.status === 'sent').length;
  const deliveryFailedCount = deliveryTasks.filter((t) => t.p.status === 'failed').length;
  const deliveryApprovedCount = pending.filter((p) => p.status === 'approved').length;
  // 「一键投递」可点条件 = 队列里还有可投递的岗位（「待投递」或已入队的「投递中」）。
  // 与右侧「开始投递」口径统一，避免批准即入队后本按钮长期置灰（详见 onOneClickDeliver 注释）。
  const deliverableCount = pending.filter((p) => (p.status === 'approved' || p.status === 'approved_queue') && !isExternalPending(p)).length;
  const collecting = visualCollecting || cfxCollecting;

  // 采集任务概览（与「任务进度」页共用 taskRuns，用于卡片内联动展示）
  const collectRuns = useMemo(() => taskRuns.filter((t) => isCollectRunId(t.id)), [taskRuns]);
  const collectRunActive = collectRuns.filter((t) => t.status === 'running').length;
  const collectRunDone = collectRuns.filter((t) => t.status === 'success').length;
  const collectRunFailed = collectRuns.filter((t) => t.status === 'failed').length;

  // 分区统计（去重口径，互不重叠，合计=下方岗位列表总数）：
  //   搜索中 = 正在采集；待确认 = 待人工确认岗位；待投递 = 已确认等待投递；投递中 = 投递流程进行中；已完成 = 投递成功；失败 = 投递失败
  const statSearching = collecting ? 1 : 0;
  const statToConfirm = deliveryPendingCount;
  const statToDeliver = deliveryApprovedCount;
  const statDelivering = deliveryQueuedCount + (activeItem && applyStage ? 1 : 0);
  const statDone = deliverySentCount;
  const statFailed = deliveryFailedCount;

  const isHiddenStatus = (status: string) => status === 'ignored' || status === 'skipped';
  const rankedAll = useMemo(() => rerankPending(pending, config), [pending, config]);
  // 「全部」只展示**尚未投递**的岗位：已投递（sent）不混入总览，避免队列越用越长。
  // 已投递数据完整保留在 pending 中，仍可通过「已投递」标签单独查看（见下方 ranked 分支）。
  const activeAll = useMemo(() => rankedAll.filter((p) => p.status !== 'sent'), [rankedAll]);
  // 「全部」走 activeAll（排除 sent）；选具体标签时走全量 rankedAll，保证「已投递」标签能正常筛出内容。
  const ranked = useMemo(() => {
    const base = filter === 'all' ? activeAll : rankedAll.filter((p) => p.status === filter && !(filter === 'pending' && p.externalAppliedAt));
    return showIgnored ? base : base.filter((p) => !isHiddenStatus(p.status));
  }, [activeAll, rankedAll, filter, showIgnored]);

  // ===== 搜索 / 组合筛选 / 排序 =====
  // 纯逻辑在 lib/bossclaw/workbenchFilter.ts（回归脚本逐条断言），这里只做接线。
  // 顺序固定「先筛后排」：排序是稳定的，所以在筛选后的子集上排不会打乱智能顺序。
  const wbFilterState = { query: wbQuery, platform: wbPlatform, city: wbCity, onlyStarred, minScore: wbMinScore, calendarDay };
  const wbFilterActive = Boolean(wbQuery.trim() || wbPlatform !== 'all' || wbCity || onlyStarred || wbMinScore > 0);
  const cityOpts = useMemo(() => cityOptions(rankedAll), [rankedAll]);
  // 语义搜索：只替换「关键词命中」这一段——平台/城市/星标/最低分等确定性筛选照常生效（取交集）。
  const semanticActive = semanticOn && Boolean(wbQuery.trim()) && vectorInstalled;
  const baseFiltered = useMemo(
    () => filterJobs(ranked, { query: '', platform: wbPlatform, city: wbCity, onlyStarred, minScore: wbMinScore, calendarDay }),
    [ranked, wbPlatform, wbCity, onlyStarred, wbMinScore, calendarDay],
  );

  useEffect(() => {
    const q = wbQuery.trim();
    if (!semanticActive || !q) {
      setSemanticResult(null);
      setSemanticBusy(false);
      setSemanticNotice('');
      return;
    }
    let cancelled = false;
    setSemanticBusy(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          // 增量同步岗位索引（只嵌入新增/文本变化的岗位；未装包/运行时异常返回 ok:false）
          const synced = await ensureJobsVectors(rankedAll);
          if (cancelled) return;
          if (!synced.ok) {
            setSemanticResult(null);
            setSemanticNotice(synced.error || '向量索引不可用，已回落关键词搜索');
            return;
          }
          const candIds = baseFiltered.map((p) => p.id);
          if (!candIds.length) {
            setSemanticResult({ query: q, ids: [], scores: {} });
            setSemanticNotice('');
            return;
          }
          const r = await electronApi.vector.search({
            collection: 'jobs',
            query: q,
            candidateIds: candIds,
            topK: Math.min(50, candIds.length),
          });
          if (cancelled) return;
          if (!r.ok) {
            setSemanticResult(null);
            setSemanticNotice(r.error || '语义检索失败，已回落关键词搜索');
            return;
          }
          const scores: Record<string, number> = {};
          for (const h of r.hits) scores[h.id] = h.score;
          setSemanticResult({ query: q, ids: r.hits.map((h) => h.id), scores });
          setSemanticNotice('');
        } catch {
          if (!cancelled) {
            setSemanticResult(null);
            setSemanticNotice('语义检索失败，已回落关键词搜索');
          }
        } finally {
          if (!cancelled) setSemanticBusy(false);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [semanticActive, wbQuery, wbPlatform, wbCity, onlyStarred, wbMinScore, calendarDay, rankedAll, baseFiltered]);

  // ===== 岗位「大致匹配度」（本地向量：简历/画像 ↔ 岗位 JD；只分较高/中等/较低，不打分）=====
  // 与 AI 匹配分析/本地规则分完全独立：不写 analysis、不改变档位、排序权重与投递判定，只作参考角标。
  const profileVText = useMemo(() => profileVectorText(profile, resumeText), [profile, resumeText]);
  useEffect(() => {
    if (!vectorInstalled || !profileVText || !rankedAll.length) {
      setSemanticFit(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          // 确保岗位向量索引是最新的（增量；未装包/运行时异常时直接放弃，不改任何界面状态）
          const synced = await ensureJobsVectors(rankedAll);
          if (cancelled || !synced.ok) return;
          const r = await electronApi.vector.rank({
            collection: 'jobs',
            text: profileVText,
            candidateIds: rankedAll.map((p) => p.id),
          });
          if (cancelled || !r.ok) return;
          const built = buildSemanticFitLevels(r.hits);
          setSemanticFit({ sig: profileVText, levels: built.levels });
        } catch { /* 静默降级：没有大致匹配度角标，不影响其他功能 */ }
      })();
    }, 700);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [vectorInstalled, profileVText, rankedAll]);

  const rankedFiltered = useMemo(
    () => {
      if (semanticActive && semanticResult && semanticResult.query === wbQuery.trim()) {
        const byId = new Map(ranked.map((p) => [p.id, p] as const));
        return semanticResult.ids
          .map((id) => byId.get(id))
          .filter((p): p is PendingItem => Boolean(p));
      }
      return sortJobs(filterJobs(ranked, wbFilterState), sortKey);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ranked, wbQuery, wbPlatform, wbCity, onlyStarred, wbMinScore, sortKey, calendarDay, semanticActive, semanticResult],
  );

  // 「找相似」：用当前岗位自身的向量在全部岗位里取 top-10（只读展示，不影响任何匹配结论）
  const similarTarget = similarTargetId ? rankedAll.find((p) => p.id === similarTargetId) || null : null;
  useEffect(() => {
    if (!similarTargetId) return;
    const target = rankedAll.find((p) => p.id === similarTargetId);
    if (!target) {
      setSimilarState({ loading: false, ids: [], error: '该岗位已不在列表中' });
      return;
    }
    let cancelled = false;
    setSimilarState({ loading: true, ids: [], error: '' });
    void (async () => {
      try {
        const synced = await ensureJobsVectors(rankedAll);
        if (cancelled) return;
        if (!synced.ok) {
          setSimilarState({ loading: false, ids: [], error: synced.error || '向量索引不可用' });
          return;
        }
        const r = await electronApi.vector.search({
          collection: 'jobs',
          text: jobVectorText(target),
          excludeId: target.id,
          candidateIds: rankedAll.map((p) => p.id),
          topK: 10,
        });
        if (cancelled) return;
        if (!r.ok) {
          setSimilarState({ loading: false, ids: [], error: r.error || '语义检索失败' });
          return;
        }
        setSimilarState({ loading: false, ids: r.hits.map((h) => h.id), error: '' });
      } catch {
        if (!cancelled) setSimilarState({ loading: false, ids: [], error: '语义检索失败' });
      }
    })();
    return () => { cancelled = true; };
  }, [similarTargetId, rankedAll]);
  // 多选只对「当前可见列表」生效：换筛选后把已不存在的 id 丢掉，避免批量操作误伤
  const selectedVisible = useMemo(
    () => rankedFiltered.filter((p) => selectedIds.has(p.id)),
    [rankedFiltered, selectedIds],
  );

  // ===== 被过滤岗位汇总 + 单条放行 =====
  // 分类口径唯一权威：skipSummary.ts（只读 error 文案里的固定短语，文案改了落「其它」不误分类）
  const skipBuckets = useMemo(() => summarizeSkipped(pending), [pending]);
  const skipCount = useMemo(() => skippedTotal(skipBuckets), [skipBuckets]);
  // 放行：把一条被跳过的记录退回「待确认」。只改状态、不新增记录（原本就在队列里），
  // 因此不会重复入库；放行后用户仍需走正常的「确认沟通」才会进投递队列。
  const onReleaseSkipped = (p: PendingItem) => {
    if (p.status !== 'skipped') return;
    updatePending(p.id, { status: 'pending', error: '', retryable: undefined });
    addLog('info', `已放行被跳过岗位：${cleanTitle(p.job?.title, p.job?.salary)}${p.job?.company ? ` @ ${p.job.company}` : ''}`);
    message.success('已退回「待确认」');
    recomputeStats();
  };

  // ===== 多选批量操作 =====
  // 与「批量确认（全部待确认）/ 全部忽略」并存：那两个是全量动作，这里只作用于勾选项，
  // 且**逐个沿用单条操作的校验**（招呼语为空不入队、投递中的不许删），不做静默兜底。
  const resetWbFilter = () => {
    setWbQuery('');
    setWbPlatform('all');
    setWbCity('');
    setWbMinScore(0);
    setOnlyStarred(false);
    setSortKey('smart');
    setSelectedIds(new Set());
  };
  const toggleSelect = (id: string) => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allVisibleSelected = rankedFiltered.length > 0 && selectedVisible.length === rankedFiltered.length;
  const toggleSelectAllVisible = () => {
    setSelectedIds(allVisibleSelected ? new Set() : new Set(rankedFiltered.map((p) => p.id)));
  };
  const onBatchApprove = () => {
    const targets = selectedVisible.filter((p) => p.status === 'pending' && !isExternalPending(p));
    if (!targets.length) { message.info('所选岗位里没有可确认的站内岗位（外部采集岗位不参与投递）'); return; }
    Modal.confirm({
      title: `确认所选 ${targets.length} 个岗位？`,
      content: '缺少求职招呼语的岗位不会入队（仍留在「待确认」）。',
      okText: '确认入队',
      cancelText: '取消',
      onOk: () => { approveAllNow(targets); setSelectedIds(new Set()); },
    });
  };
  const onBatchIgnore = () => {
    const targets = selectedVisible.filter((p) => !p.externalAppliedAt && (p.status === 'pending' || p.status === 'approved'));
    if (!targets.length) { message.info('所选岗位里没有可忽略的（投递中/已投递不支持批量忽略）'); return; }
    Modal.confirm({
      title: `忽略所选 ${targets.length} 个岗位？`,
      content: '标记为「已忽略」后可用「显示已忽略/跳过」查看并逐条恢复。',
      okText: '确认忽略',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        const ids = new Set(targets.map((p) => p.id));
        setPending(useDataStore.getState().pending.map((p) => (ids.has(p.id) && !p.externalAppliedAt && (p.status === 'pending' || p.status === 'approved') ? { ...p, status: 'ignored' as const } : p)));
        addLog('info', `已批量忽略 ${ids.size} 个岗位`);
        recomputeStats();
        setSelectedIds(new Set());
      },
    });
  };
  const onBatchStar = () => {
    const ids = new Set(selectedVisible.map((p) => p.id));
    if (!ids.size) return;
    setPending(pending.map((p) => (ids.has(p.id) ? { ...p, starred: true } : p)));
    message.success(`已为 ${ids.size} 个岗位加星标`);
    setSelectedIds(new Set());
  };
  const onBatchDelete = () => {
    // 正在投递的岗位不给批量删：删除会让在途回传找不到落点（单条删除走终态口，口径一致）
    const targets = selectedVisible.filter((p) => p.status !== 'approved_queue' && p.id !== activeId);
    const blocked = selectedVisible.length - targets.length;
    if (!targets.length) { message.warning('所选岗位都处于投递中，请先暂停/撤回后再删除'); return; }
    Modal.confirm({
      title: `删除所选 ${targets.length} 个岗位记录？`,
      content: '仅删除本地记录，不影响平台上已发生的投递与聊天；删除后计数同步减少' + (blocked ? `。另有 ${blocked} 个投递中岗位已被跳过。` : '。'),
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        deleteWithUndo(targets.map((p) => p.id), '已批量删除岗位记录');
        addLog('warn', `已批量删除 ${targets.length} 个岗位记录`);
        setSelectedIds(new Set());
      },
    });
  };

  // 语义开关 / 找相似统一入口：未安装向量包时直接引导去设置页「本地能力」，不静默无反应。
  const onToggleSemantic = async () => {
    let st = vectorStatus;
    if (!vectorReady(st)) {
      st = await electronApi.vector.status();
      setVectorStatus(st);
    }
    if (!vectorReady(st)) {
      message.info('尚未安装中文向量包（约 23 MB，纯本地计算），已打开「设置 → 本地能力」');
      useAppStore.getState().openSettings('local');
      return;
    }
    setSemanticOn((v) => !v);
  };
  const openSimilar = async (p: PendingItem) => {
    let st = vectorStatus;
    if (!vectorReady(st)) {
      st = await electronApi.vector.status();
      setVectorStatus(st);
    }
    if (!vectorReady(st)) {
      message.info('尚未安装中文向量包（约 23 MB，纯本地计算），已打开「设置 → 本地能力」');
      useAppStore.getState().openSettings('local');
      return;
    }
    setSimilarTargetId(p.id);
  };

  // 长列表窗口化：`ranked` 可达上千条，全量 `.map` 直出会让首屏与筛选切换都卡。
  // 取舍见 `lib/listWindow.ts` 头注释：不用虚拟滚动库（卡片高度可变，固定行高必然跳动），
  // 改为「首屏 20 张 + 滚到底自动增量」，用户不滚就只有 20 张 DOM。
  const listSource = useMemo(() => (jobsExpanded ? rankedFiltered : rankedFiltered.slice(0, 5)), [rankedFiltered, jobsExpanded]);
  const listWindow = useListWindow(listSource.length, `${filter}|${showIgnored}|${jobsExpanded}|${wbQuery}|${wbPlatform}|${wbCity}|${onlyStarred}|${wbMinScore}|${sortKey}`);
  const visibleJobs = useMemo(() => sliceWindow(listSource, listWindow.shown), [listSource, listWindow.shown]);

  // 标签数字与各自列表同源：全部 = 未投递总数；其余 = 对应状态总数（含已投递）
  const visibleAllCount = showIgnored ? activeAll.length : activeAll.filter((p) => !isHiddenStatus(p.status)).length;
  // 「已投递」总数：标签计数与「清理已投递」入口共用同一口径
  const sentTotal = pending.filter((p) => p.status === 'sent').length;
  const WB_FILTERS = [
    { key: 'all', label: '全部', count: visibleAllCount },
    { key: 'pending', label: '待确认', count: statToConfirm },
    { key: 'approved', label: '待投递', count: statToDeliver },
    { key: 'approved_queue', label: '投递中', count: pending.filter((p) => p.status === 'approved_queue').length },
    { key: 'sent', label: '已投递', count: sentTotal },
    { key: 'failed', label: '失败', count: statFailed },
  ];
  const listHint = filter === 'sent'
    ? `已投递 ${sentTotal} 个岗位`
    : rankedFiltered.length > 0 && rankedFiltered.every(isExternalPending)
      ? '外部岗位需前往原网站申请，可在岗位卡片中更新进度。'
      : rankedFiltered.some((p) => p.status === 'pending' && !isExternalPending(p))
        ? '确认前请核对招呼语，内容不能为空。'
        : null;

  // ===== 岗位福利标签（welfareTag）=====
  // 原实现是渲染期逐卡执行的纯函数（含 51 条正则），Workbench 任何 state 变化
  // （采集期 visualItem rAF 节流 / 投递期 applyStage 高频变化）都会重跑全部可见卡片 × 全部正则。
  // 拆分：computeWelfareTag = 纯逻辑；welfareTag = 按「岗位 id + 输入语料指纹」的结果缓存。
  // 缓存键必须含语料指纹（welfare/cardText/description/title 长度），否则采集期
  // enrichCollectedWelfare 补全福利后标签不会刷新。
  const computeWelfareTag = (p: PendingItem) => {
    // 候选文本 = 已存的福利标签 + JD 描述 + 卡片文本 + 标题。
    // 即使 welfare 因旧数据/采集缺失为空，也能据持久化的 description 现场推导蓝绿黄标签。
    const corpus = [
      ...(Array.isArray(p.job?.welfare) ? p.job.welfare : []),
      p.job?.description,
      p.job?.cardText,
      p.job?.title,
      p.job?.hrActive,
    ]
      .filter(Boolean)
      .join(' ');
    if (!corpus.trim()) return null;
    const hit = (pairs: Array<readonly [string, RegExp]>) =>
      Array.from(new Set(pairs.filter(([, re]) => re.test(corpus)).map(([label]) => label)));
    // 工作时间按性质分色：双休=绿（好）、大小周/轮休=蓝（中性）、单休=黄（警示）。
    const workGood = hit(WF_WORK_GOOD);
    const workMid = hit(WF_WORK_MID);
    const workBad = hit(WF_WORK_BAD);
    // 双休等工作制度再叠加 detectWorkSchedule 权威识别（词表覆盖 做五休二/大小休/单双休/每周N天 等
    // 更广措辞），保证只要有工作制度信号就展示、绝不因去重/截断被删掉（与「任务进度」页同口径）。
    const wSchedule = detectWorkSchedule(p.job);
    if (wSchedule.detected) {
      if (/^双休$/.test(wSchedule.label)) { if (!workGood.includes('双休')) workGood.push('双休'); }
      else if (/^大小周$/.test(wSchedule.label)) { if (!workMid.includes('大小周')) workMid.push('大小周'); }
      else if (/^单休$/.test(wSchedule.label)) { if (!workBad.includes('单休')) workBad.push('单休'); }
    }
    // 社保保障与薪酬：细致区分「五险一金」与「五险」——五险一金 = 社保 + 公积金（绿标、强保障）；
    // 仅有「五险」（无公积金）保障弱一档，单独用警示色展示并注明，绝不与五险一金混淆。
    // 同时避免「五险一金」因 /[五5]险/ 被误标成两个标签（五险一金 已含五险，不并列展示）。
    const insRaw = hit(WF_INSURE);
    const hasFullIns = insRaw.some((l) => WF_FULL_INS.test(l));
    const hasFullFund = insRaw.includes('住房公积金');
    const hasAnyFund = insRaw.some((l) => WF_FUND.test(l));
    const benefit = [
      // 五险单独走 insuranceOnly 警示；「公积金」仅在出现完整「住房公积金」时不再并列
      ...insRaw.filter((l) => l !== '五险').filter((l) => !(hasFullFund && l === '公积金')),
      ...hit(WF_BENEFIT),
    ].slice(0, 3);
    // 仅有「五险」（未含一金/公积金项）→ 独立警示：与五险一金作细致区分
    const insuranceOnly = !hasFullIns && !hasAnyFund && insRaw.includes('五险') ? ['五险'] : [];
    // 警示项（潜在陷阱关键字，黄标）：弹性工作/工时、高提成、有责无责底薪、期权画饼、收费、岗位包装、
    // 以及加班文化 / 末位淘汰 / 试用期不缴社保 / 长期出差驻场 / 无薪实习 / 就业歧视等（发散覆盖常见用工风险）。
    const trap = hit(WF_TRAP);
    if (!workGood.length && !workMid.length && !workBad.length && !benefit.length && !trap.length && !insuranceOnly.length) return null;
    return (
      <>
        {workGood.length > 0 && (
          <Tooltip title={`工作时间（双休/标准工时）`}>
            <span className="job-info-chip job-info-chip--green">{workGood.join('、')}</span>
          </Tooltip>
        )}
        {workMid.length > 0 && (
          <Tooltip title={`工作时间（大小周/轮休，较累）`}>
            <span className="job-info-chip job-info-chip--blue">{workMid.join('、')}</span>
          </Tooltip>
        )}
        {workBad.length > 0 && (
          <Tooltip title={`⚠ 单休/做六休一，需综合薪资评估`}>
            <span className="job-info-chip job-info-chip--amber">{workBad.join('、')}</span>
          </Tooltip>
        )}
        {benefit.length > 0 && (
          <Tooltip title={`好信号：${benefit.join('、')}——正规社保/薪酬保障，可作为优先沟通的参考`}>
            <span className="job-info-chip job-info-chip--green">{benefit.join('、')}</span>
          </Tooltip>
        )}
        {insuranceOnly.length > 0 && (
          <Tooltip title={`「五险」未含「一金」（缺住房公积金）：保障弱于「五险一金」，沟通时建议确认公积金缴纳情况`}>
            <span className="job-info-chip job-info-chip--amber">{insuranceOnly.join('、')}（无公积金）</span>
          </Tooltip>
        )}
        {trap.length > 0 && (
          <Tooltip title={`⚠ 命中求职陷阱关键字：${trap.join('、')}。多为弹性打卡、低底薪高提成、画饼期权、收费培训、无偿加班或试用期不缴社保等，需仔细核实薪资结构、用工方式与合同条款`}>
            <span className="job-info-chip job-info-chip--amber">{trap.join('、')}</span>
          </Tooltip>
        )}
      </>
    );
  };

  // 结果级缓存——语料指纹一致则直接复用上次的 ReactNode（返回 null 也缓存）
  const welfareCacheRef = useRef(new Map<string, React.ReactNode>());
  const welfareTag = useCallback((p: PendingItem) => {
    const corpusKey =
      (Array.isArray(p.job?.welfare) ? p.job.welfare.join(',') : '') + '|' +
      String(p.job?.description || '').length + '|' +
      String(p.job?.cardText || '').length + '|' +
      String(p.job?.title || '').length;
    const key = p.id + '|' + corpusKey;
    const cached = welfareCacheRef.current.get(key);
    if (cached !== undefined) return cached;
    const node = computeWelfareTag(p);
    welfareCacheRef.current.set(key, node);
    return node;
  }, []);

  // 学历提醒（不拦截）：JD 明确要求高于画像学历时出标签，是否投递由用户决定。
  // 口径唯一权威：jobMatch.ts::degreeRequirementReminder。
  const degreeReminderTag = (p: PendingItem) => {
    if (!p.job) return null;
    const reminder = degreeRequirementReminder(p.job, profile);
    if (!reminder) return null;
    return (
      <Tooltip title={reminder.detail}>
        <span className="job-info-chip job-info-chip--purple">{reminder.label}</span>
      </Tooltip>
    );
  };

  const interviewModeTag = (p: PendingItem) => {
    const mode = p.job?.interviewMode;
    if (mode !== 'online' && mode !== 'offline') return null;
    const isOnline = mode === 'online';
    return (
      <Tooltip title={`面试方式（页面识别）：${isOnline ? '线上' : '线下'}`}>
        <span className={`job-info-chip ${isOnline ? 'job-info-chip--blue' : 'job-info-chip--purple'}`}>
          {isOnline ? '线上面试' : '线下面试'}
        </span>
      </Tooltip>
    );
  };

  // 正在进行的采集任务文案（岗位信息行展示 + 超长时 tooltip 全文）
  const visualInfoText = `${
    visualItem.index || visualItem.total ? `${visualItem.index}/${visualItem.total}` : '准备中…'
  }${visualItem.title ? ` ${visualItem.title}` : ''}${visualItem.company ? ` · ${visualItem.company}` : ''}`;

  return (
    <div className="workbench">
      <div className="workbench-center">
        <Card size="small" className="wb-progress-card" title="岗位进度"
          extra={
            <Space size={6} wrap={false} style={{ flexShrink: 0 }}>
              <Select
                size="small"
                mode="multiple"
                style={{ minWidth: 140, maxWidth: 200 }}
                maxTagCount="responsive"
                value={searchPlatforms}
                onChange={handleSearchPlatformsChange}
                options={enabledPlatforms.map((p) => ({ value: p, label: platformLabel(p) }))}
                placeholder="选择采集平台"
              />
              {visualCollecting || cfxCollecting ? (
                <Button size="small" danger icon={<StopOutlined />} onClick={stopAllCollect}>停止</Button>
              ) : (
                <Button size="small" type="primary" icon={<SearchOutlined />} onClick={() => { startCollect(); }}>
                  {searchPlatforms.length > 1
                    ? `采集 ${searchPlatforms.length} 平台`
                    : (searchPlatforms[0] === 'boss' && config.camoufox?.enabled ? '隐身采集' : '搜索采集')}
                </Button>
              )}
            </Space>
          }
          styles={{ body: { padding: 12 } }}>
          <div className="wb-progress-stats">
            <div className={'wb-stat' + (statSearching ? ' is-on' : '')}>
              <span className="wb-stat-num">{collecting ? '●' : '0'}</span>
              <span className="wb-stat-label">搜索中</span>
            </div>
            <div className={'wb-stat' + (statToConfirm ? ' is-on' : '')}>
              <span className="wb-stat-num">{statToConfirm}</span>
              <span className="wb-stat-label">待确认</span>
            </div>
            <div className={'wb-stat' + (statToDeliver ? ' is-on' : '')}>
              <span className="wb-stat-num">{statToDeliver}</span>
              <span className="wb-stat-label">待投递</span>
            </div>
            <div className={'wb-stat' + (statDelivering ? ' is-on' : '')}>
              <span className="wb-stat-num">{statDelivering}</span>
              <span className="wb-stat-label">投递中</span>
            </div>
            <div className={'wb-stat' + (statDone ? ' is-on' : '')}>
              <span className="wb-stat-num">{statDone}</span>
              <span className="wb-stat-label">已完成</span>
            </div>
            <div className={'wb-stat' + (statFailed ? ' is-on' : '')}>
              <span className="wb-stat-num">{statFailed}</span>
              <span className="wb-stat-label">失败</span>
            </div>
          </div>

          {/* 当前 AI 模型：岗位评分 / 打招呼语 / 职业画像都按它生成。
              放在进度统计正下方 —— 采集途中某个模型限流或额度用完时，就地换一个继续，
              不必跳去设置页。与设置页共用同一份 config.modelProfiles，切换即写 store、全应用立即生效。 */}
          <div className="wb-model-row">
            <span className="wb-model-row__label">
              <RobotOutlined /> AI 模型
            </span>
            <Select
              size="small"
              className="wb-model-row__select"
              popupMatchSelectWidth={false}
              value={activeModelProfile?.id}
              placeholder="请选择模型"
              onChange={(id) => {
                if (!activateProfile(String(id))) return;
                const p = config.modelProfiles.find((x) => x.id === id);
                message.success(`已切换为「${p?.name || id}」，之后的 AI 调用立即生效`);
              }}
              options={config.modelProfiles.map((p) => ({ value: p.id, label: p.name }))}
              // 「缺 API Key」只在下拉项里标出来：写进 label 会让选中后的输入框也带着这串后缀，
              // 与右侧的橙色标签重复（切换后一行里出现两遍同一句提示）。
              optionRender={(opt) => {
                const p = config.modelProfiles.find((x) => x.id === opt.value);
                const missing = !String(p?.apiKey || '').trim();
                return (
                  <div className="wb-model-opt">
                    <span className="wb-model-opt__name">{opt.label}</span>
                    {missing && (
                      <Tag color="orange" bordered={false} className="wb-model-opt__tag">
                        缺 Key
                      </Tag>
                    )}
                  </div>
                );
              }}
            />
            {activeModelProfile && !String(activeModelProfile.apiKey || '').trim() && (
              // 左栏很窄，橙色 Tag 会把「管理」挤出卡片；这里用带提示的图标，宽度可控
              <Tooltip title="当前模型未填 API Key：AI 评分与打招呼语会回退到本地规则。点右侧「管理」补上即可。">
                <ExclamationCircleOutlined className="wb-model-row__warn" />
              </Tooltip>
            )}
            <Button
              size="small"
              type="link"
              style={{ padding: 0, marginLeft: 'auto' }}
              onClick={() => {
                setSettingsTab('llm');
                setRoute('settings');
              }}
            >
              管理
            </Button>
          </div>

          {/* 无关键字采集（随机岗位推荐）前置提醒：岗位完全由平台按账号内的求职意向推荐，
              资料未完善会采到不相关岗位，故在卡片内常驻提醒并提供直达在线简历入口 */}
          {config.collectWithoutKeyword && (
            <Alert
              type="info"
              showIcon
              style={{ marginTop: 10, padding: '6px 10px' }}
              message={
                <span style={{ fontSize: 12 }}>
                  无关键字采集：岗位按账号内求职意向推荐，请先完善在线简历与求职意向。
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: 0, marginLeft: 4, fontSize: 12 }}
                    onClick={() => webviewApi.current?.openInNewTab(BOSS_RESUME_URL, 'BOSS 在线简历')}
                  >
                    去完善
                  </Button>
                </span>
              }
            />
          )}

          {(analysisStats.running > 0 || analysisStats.queued > 0) && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--fg-muted)' }}>
              AI 分析中 {analysisStats.running} · 排队 {analysisStats.queued}
            </div>
          )}

          {collectRuns.length > 0 && (
            <div
              className="wb-collect-tasks"
              style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <Tag
                color={collectRunActive ? 'processing' : collectRunFailed ? 'error' : 'success'}
                style={{ margin: 0 }}
              >
                采集任务 {collectRunActive ? `进行中 ${collectRunActive}` : collectRunFailed ? `失败 ${collectRunFailed}` : '已完成'}
              </Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>
                共 {collectRuns.length} 个搜索组合 · 已完成 {collectRunDone} · 失败 {collectRunFailed}
              </Text>
              <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setRoute('tasks')}>
                查看任务进度
              </Button>
            </div>
          )}

          {deliveryFailedCount > 0 && (
            <div style={{ marginTop: 8 }}>
              <Button size="small" icon={<ReloadOutlined />} onClick={onRetryAllFailed}>全部重试失败任务</Button>
            </div>
          )}

          {/* 可视化采集进度（逐岗位滚动 + 高亮 + 点击展开，实时展示，可暂停/继续）
              —— 两行展示：第一行岗位信息（超长省略不溢出），第二行进度条 + 操作按钮 */}
          {(visualCollecting || cfxCollecting) && (
            <div className="visual-progress-inline" style={{ marginTop: 10, padding: '8px 12px', background: 'var(--hover-bg)', borderRadius: 8, border: '1px dashed var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <Text
                  title={visualInfoText}
                  style={{
                    flex: '1 1 auto', minWidth: 0, fontSize: 12, lineHeight: '18px',
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  }}
                >
                  {visualInfoText}
                </Text>
                <Tag
                  style={{ margin: 0, flex: '0 0 auto' }}
                  color={
                    visualItem.status === '完成' ? 'green' :
                    visualItem.status === '滚动中' ? 'blue' :
                    visualItem.status === '点击中' ? 'cyan' : 'default'
                  }
                >
                  {cfxCollecting ? '隐身在搜' : (visualItem.status || '准备中')}
                </Tag>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, minWidth: 0 }}>
                <Progress
                  size="small"
                  percent={visualItem.total ? Math.round((visualItem.index / visualItem.total) * 100) : 0}
                  style={{ flex: '1 1 0', minWidth: 0, margin: 0 }}
                  strokeColor={{ from: MATCH_SCORE_COLOR, to: '#078A83' }}
                />
                {visualCollecting && (
                  <Button
                    size="small"
                    style={{ flex: '0 0 auto' }}
                    icon={visualPaused ? <CaretRightOutlined /> : <PauseOutlined />}
                    onClick={() => controlCollect(visualPaused ? 'resume' : 'pause')}
                  >
                    {visualPaused ? '继续' : '暂停'}
                  </Button>
                )}
              </div>
            </div>
          )}

          {activeItem && (
            <div className="delivery-task-list">
              <div key={activeItem.id} className={'delivery-task is-' + activeItem.status + ' is-active'}>
                <div className="delivery-task-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="delivery-task-title">{cleanTitle(activeItem.job?.title, activeItem.job?.salary)}</div>
                    <div className="delivery-task-sub">
                      <PlatformChip platform={activeItem.job?.platform} />
                      {formatMetaLine(activeItem.job?.company, activeItem.job?.location, activeItem.job?.salary) || '岗位信息处理中'}
                    </div>
                  </div>
                  <Tag color="processing" style={{ margin: 0, flex: '0 0 auto' }}>{currentPhase ? currentPhase.label : '投递中'}</Tag>
                </div>
                <Progress percent={currentPhase ? currentPhase.progress : 0} size="small" strokeColor={{ from: MATCH_SCORE_COLOR, to: '#078A83' }} status="active" />
                <div className="delivery-task-meta">
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {currentPhase ? currentPhase.label : '准备中'} · {currentPhase ? currentPhase.progress : 0}%
                    {activeItem.retryCount ? ` · 已重试 ${activeItem.retryCount} 次` : ''}
                  </Text>
                </div>
                {activeItem.error && <div className="job-error">⚠ {activeItem.error}</div>}
                <div className="delivery-task-actions delivery-task-actions--single">
                  <Button size="small" icon={<EyeOutlined />} onClick={() => openJobByEngine(activeItem.job)}>打开岗位</Button>
                  <span className="action-spacer" />
                  <Button
                    size="small"
                    danger
                    icon={<StopOutlined />}
                    onClick={() => {
                      // 先置位中止信号再暂停：在途通道若还在等节流/页面就绪，必须在沟通动作下发前退出
                      deliveryAbortRef.current = true;
                      pauseAssist('用户手动暂停当前投递');
                    }}
                  >
                    暂停投递
                  </Button>
                </div>
              </div>
            </div>
          )}
        </Card>

        {/* 投后跟进（P1-2）：只展示与出草稿，**不发送**（追问必须用户人工确认后自己发）。
            无待跟进岗位时组件内部渲染空态，不额外占位。 */}
        <FollowupPanel />

        {/* 子模块：岗位筛选区（Segmented 过滤器 + 显示已忽略/跳过） */}
        <div className="wb-filter-section">
          <Segmented
            block
            size="small"
            value={filter}
            onChange={(val) => { setFilter(val as string); setSelectedIds(new Set()); }}
            options={WB_FILTERS.map((f) => ({
              value: f.key,
              label: <span className="wb-filter-label">{f.label}<b>{f.count}</b></span>,
            }))}
          />
          {/* 搜索 + 组合筛选 + 排序：只对当前 Tab 的数组做内存过滤，不查全库、不支持正则。
              筛选生效时右侧常驻「N → M / 清除」，避免用户以为岗位被清空了。 */}
          <div className="wb-search-row">
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined />}
              placeholder="搜索岗位"
              aria-label="搜索岗位、公司、HR、城市、薪资、福利、JD 或备注"
              value={wbQuery}
              onChange={(e) => { setWbQuery(e.target.value); setSelectedIds(new Set()); }}
            />
            <Tooltip title={vectorInstalled ? (semanticOn ? '关闭语义搜索（回到关键词匹配）' : '开启语义搜索：按语义相似度召回岗位（匹配 JD 正文与同义表达），不改变匹配分') : '尚未安装中文向量包（约 23 MB，纯本地计算）。点击前往「设置 → 本地能力」'}>
              <Button
                size="small"
                type={semanticActive ? 'primary' : 'default'}
                loading={semanticBusy && semanticOn}
                onClick={() => void onToggleSemantic()}
                aria-pressed={semanticActive}
              >
                语义
              </Button>
            </Tooltip>
            <Button
              size="small"
              type={onlyStarred ? 'primary' : 'default'}
              icon={onlyStarred ? <StarFilled /> : <StarOutlined />}
              onClick={() => { setOnlyStarred((v) => !v); setSelectedIds(new Set()); }}
              aria-pressed={onlyStarred}
              title="只看我加了星标的岗位"
            >
              只看星标
            </Button>
          </div>
          <div className="wb-filter-fields">
            <Select
              size="small"
              value={wbPlatform}
              aria-label="按平台或扩展来源筛选"
              onChange={(v) => { setWbPlatform(v); if (v.startsWith('extension')) setFilter('all'); setSelectedIds(new Set()); }}
              options={[
                { value: 'all', label: '全部平台' },
                { value: 'extension', label: '扩展采集' },
                { value: 'extension-applied', label: '扩展已投' },
                { value: 'extension-due', label: '扩展到期跟进' },
                ...PLATFORM_IDS.filter((p) => platformEnabled(config, p)).map((p) => ({ value: p, label: platformLabel(p) })),
              ]}
            />
            <Select
              size="small"
              value={wbCity}
              onChange={(v) => { setWbCity(String(v || '')); setSelectedIds(new Set()); }}
              aria-label="城市"
              options={[
                { value: '', label: '全部城市' },
                ...cityOpts.map((c) => ({ value: c.value, label: `${c.label}（${c.count}）` })),
              ]}
            />
            <Select
              size="small"
              value={wbMinScore}
              onChange={(v) => { setWbMinScore(Number(v) || 0); setSelectedIds(new Set()); }}
              aria-label="最低匹配分"
              options={[
                { value: 0, label: '不限分数' },
                { value: 70, label: '≥ 70 分' },
                { value: 80, label: '≥ 80 分' },
                { value: 85, label: '≥ 85 分' },
                { value: 90, label: '≥ 90 分' },
              ]}
            />
            <Select
              size="small"
              value={sortKey}
              onChange={(v) => setSortKey(v as WbSortKey)}
              aria-label="岗位排序"
              options={WB_SORT_OPTIONS}
            />
          </div>
          {wbFilterActive && (
            <Button size="small" type="link" onClick={resetWbFilter}>
              清除筛选（{ranked.length} → {rankedFiltered.length}）
            </Button>
          )}
          {(semanticOn || semanticBusy) && (
            <div style={{ fontSize: 12, color: 'var(--fg-subtle)', margin: '4px 0 0', lineHeight: 1.5 }}>
              {!vectorInstalled
                ? '向量包不可用，已切换为关键词搜索'
                : semanticNotice
                  ? `语义搜索暂不可用：${semanticNotice}（当前按关键词搜索）`
                  : semanticBusy
                    ? '正在计算语义相关性…'
                    : semanticResult
                      ? `语义相关 · 前 ${semanticResult.ids.length} 条（不影响匹配分）`
                      : '输入关键词查找相关岗位'}
            </div>
          )}
          <div className="wb-filter-toolbar">
            <button
              type="button"
              className={`wb-ignored-toggle${showIgnored ? ' is-on' : ''}`}
              aria-pressed={showIgnored}
              onClick={() => setShowIgnored((v) => !v)}
            >
              <span className="wb-ignored-toggle__text">显示已忽略/跳过</span>
              <span className="wb-ignored-toggle__switch" aria-hidden>
                <span className="wb-ignored-toggle__knob" />
              </span>
            </button>
            <Button
              size="small"
              disabled={!skipCount}
              onClick={() => setSkipSummaryOpen(true)}
              title="查看被过滤器跳过的岗位与依据，可把某一条放回「待确认」"
            >
              跳过汇总（{skipCount}）
            </Button>
            <div className="wb-filter-toolbar__right">
              <Button size="small" type="primary" icon={<ThunderboltOutlined />} onClick={onOneClickDeliver} disabled={!deliverableCount || running} title={running ? '投递引擎已在运行' : '把队列里已确认的岗位立刻开始投递（与右侧「开始投递」同一引擎开关）'}>一键投递</Button>
              <Button size="small" icon={<CheckOutlined />} onClick={onApproveAll}>批量确认</Button>
              <Button size="small" onClick={onRejectAll}>全部忽略</Button>
            </div>
          </div>
          {selectedVisible.length > 0 && (
            <div className="wb-batch-bar">
              <Checkbox
                checked={allVisibleSelected}
                indeterminate={selectedVisible.length > 0 && !allVisibleSelected}
                onChange={toggleSelectAllVisible}
              >
                已选 {selectedVisible.length} 个
              </Checkbox>
              <span className="wb-batch-bar__spacer" />
              <Button size="small" type="primary" icon={<CheckOutlined />} onClick={onBatchApprove}>确认</Button>
              <Button size="small" onClick={onBatchIgnore}>忽略</Button>
              <Button size="small" icon={<StarFilled />} onClick={onBatchStar}>星标</Button>
              <Button size="small" danger icon={<DeleteOutlined />} onClick={onBatchDelete}>删除</Button>
              <Button size="small" type="link" onClick={() => setSelectedIds(new Set())}>取消选择</Button>
            </div>
          )}
        </div>
        {listHint && (
          <div className="wb-sort-hint">
            <InfoCircleOutlined className="wb-sort-hint__icon" />
            <Text type="secondary" style={{ fontSize: 12 }}>{listHint}</Text>
            {filter === 'sent' && (
              <Button
                size="small"
                danger
                type="text"
                className="wb-sort-hint__action"
                icon={<DeleteOutlined />}
                onClick={onClearDelivered}
                disabled={!sentTotal}
                title="一次删除全部已投递岗位记录（清空已投递列表）"
              >
                清理已投递
              </Button>
            )}
          </div>
        )}
        <div className="wb-jobs">
          {rankedFiltered.length === 0 ? (
            <div className="soft-block" style={{ padding: 16 }}>
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={wbFilterActive ? '没有符合筛选条件的岗位' : collecting ? '正在采集岗位…'
                  : pending.length ? '暂无相关岗位' : '搜索采集或从详情页加入任务'}
              />
            </div>
          ) : (
            <>
              {visibleJobs.map((p: PendingItem) => {
                const chip = scoreChip(p.analysis?.score);
                const semanticLevel = semanticFit && semanticFit.sig === profileVText ? semanticFit.levels[p.id] : undefined;
                const st = isExternalPending(p) && p.externalAppliedAt
                  ? { color: 'success', label: '外部已投' }
                  : isClosedJob(p)
                  ? { color: 'default', label: '已关闭' }
                  : STATUS_TAG[p.status] || { color: 'default', label: p.status };
                const dd = dueDiligenceTag(p.job?.dueDiligence);
                const isPending = p.status === 'pending';
                const isExpanded = expandedIds.has(p.id);
                // 元信息行只展示真实解析到的「公司 · 地点 · 薪资」；缺字段时整行不渲染，绝不显示占位/裸链接占位，
                // 投递/招呼语依赖这些真实字段（见 overlay 权威解析），缺失即视为旧卡，需重新「加入任务」触发自愈补齐。
                const metaLine = formatMetaLine(p.job?.company, p.job?.location, p.job?.salary);
                // 「面试」入口：把该岗位的 JD 快照带入模拟面试（岗位缓存只留 7 天，必须当场快照）
                const openMockInterview = () => {
                  const st = useAppStore.getState();
                  st.requestMockInterview({
                    jobId: p.job?.jobId ? String(p.job.jobId) : null,
                    jobTitle: String(p.job?.title || ''),
                    company: String(p.job?.company || ''),
                    jdText: String(p.job?.description || p.job?.cardText || ''),
                  });
                  st.setRoute('mockInterview');
                };
                // 可删岗位统一删除入口（待确认 / 已投递 / 失败 / 已忽略 / 已跳过）：
                // 确认走 onDeleteTerminal 内的 Modal.confirm（不用 Popconfirm——弹层屏外根因见该函数注释）。
                const deleteTerminalButton = (statusLabel: string) => (
                  <Tooltip title={`删除该${statusLabel}岗位记录（仅删本地记录，可撤销）`}>
                    <Button size="small" danger icon={<DeleteOutlined />} onClick={() => onDeleteTerminal(p.id)}>删除</Button>
                  </Tooltip>
                );
                return (
                  <div key={p.id} className={'job-card ' + jobCardStatus(p) + (p.id === activeId ? ' is-active' : '')}>
                    <div className="job-header" role="button" tabIndex={0} aria-expanded={isExpanded}
                      onClick={() => toggleExpanded(p.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpanded(p.id); } }}>
                      <span className="job-select" onClick={(e) => e.stopPropagation()}>
                        <Checkbox
                          checked={selectedIds.has(p.id)}
                          onChange={() => toggleSelect(p.id)}
                          aria-label={`选择「${p.job?.company || p.job?.title || '该岗位'}」`}
                        />
                      </span>
                      <div className="job-header-main">
                        <div className="job-title-row">
                          <div className="job-title">
                            {isExternalPending(p) ? (
                              <span
                                className="platform-chip platform-chip--compact"
                                style={{ background: 'rgba(100,116,139,0.16)', color: '#475569' }}
                                title="外部采集岗位（来自浏览器扩展；仅用于匹配 / 定制简历，不参与站内投递）"
                              >
                                外部
                              </span>
                            ) : (
                              <PlatformChip platform={p.job?.platform} compact />
                            )}
                            {cleanTitle(p.job?.title, p.job?.salary)}
                          </div>
                          <div className="job-header-badges">
                            {p.priorityRank != null && <span className="score-rank">#{p.priorityRank}</span>}
                            {chip.cls && <span className={'score-chip ' + chip.cls}>{chip.text}</span>}
                            {filter !== 'ignored' && filter !== 'skipped' && (
                              <Tooltip title={vectorInstalled ? '找相似岗位（按 JD 语义相似度，本地计算，不影响匹配分）' : '需先在 设置 → 本地能力 安装向量包'}>
                                <Button
                                  size="small"
                                  type="text"
                                  style={{ padding: '0 4px', height: 20, fontSize: 11 }}
                                  onClick={(e) => { e.stopPropagation(); void openSimilar(p); }}
                                >
                                  找相似
                                </Button>
                              </Tooltip>
                            )}
                            {/* 星标：纯本地记号（不参与排序权重与 AI 判定），配合「只看星标」筛选使用 */}
                            <button
                              className={'job-star-btn' + (p.starred ? ' is-on' : '')}
                              type="button"
                              title={p.starred ? '取消星标' : '加星标（可用「只看星标」筛出）'}
                              aria-pressed={Boolean(p.starred)}
                              onClick={(e) => { e.stopPropagation(); updatePending(p.id, { starred: !p.starred }); }}
                            >
                              {p.starred ? <StarFilled /> : <StarOutlined />}
                            </button>
                            <button className="job-expand-btn" type="button" title={isExpanded ? '收起' : '展开'} onClick={(e) => { e.stopPropagation(); toggleExpanded(p.id); }}>
                              <ChevronDown rotate={isExpanded ? 0 : -90} size={11} />
                            </button>
                          </div>
                        </div>
                        {metaLine ? (
                          <div className="job-company">{metaLine}</div>
                        ) : (
                          <div className="job-company" style={{ color: '#999', fontSize: 12 }}>
                            ⚠ 信息待补全：重新「加入任务」可补齐公司/地点/薪资
                            {(p.job as any)?.parseDiag && (
                              <span style={{ display: 'block', fontSize: 11, opacity: 0.7 }}>诊断:{(p.job as any).parseDiag}</span>
                            )}
                          </div>
                        )}
                        <div className="job-meta job-meta--wb">
                          {semanticLevel ? (
                            <Tooltip title="本地向量按「简历/职业画像 ↔ 岗位 JD」的语义相近程度大致分档（较高 / 中等 / 较低），不显示分数；仅作参考，不替代 AI 匹配分析，也不改变匹配档位、排序权重与投递判定。">
                              <span className={`semantic-fit-tag semantic-fit-tag--${semanticLevel}`}>
                                大致匹配：{SEMANTIC_FIT_LABELS[semanticLevel]}
                              </span>
                            </Tooltip>
                          ) : null}
                          {semanticActive && semanticResult?.scores[p.id] != null ? (
                            <Tooltip title="本地向量语义召回命中，仅表示与搜索词语义相近；不是匹配分，不改变档位、排序权重与投递。">
                              <span className="task-flag-badge task-flag-badge--neutral">语义相关</span>
                            </Tooltip>
                          ) : null}
                          {isExternalPending(p) && p.externalFollowUp && p.status !== 'ignored' && (
                            <Tag color={p.externalFollowUp <= calendarDay ? 'orange' : 'default'}>
                              {p.externalFollowUp === calendarDay ? '今天跟进' : (p.externalFollowUp < calendarDay ? '逾期 ' : '跟进 ') + p.externalFollowUp}
                            </Tag>
                          )}
                          {/* 首个标签 = AI 四种匹配度（档位：推荐/匹配/谨慎/不推荐，由 AI 四层整体裁决生成）；
                              旧数据缺 fitLevel 时降级为决策徽标（推荐/谨慎/不推荐），避免两枚「推荐」重复展示 */}
                          {p.analysis && (
                            <>
                              {p.analysis.fitLevel ? (
                                <span className="job-fit-tag">{fitLevelLabel(p.analysis.fitLevel)}</span>
                              ) : (
                                <span className={`job-decision job-decision--${
                                  p.analysis.decision === 'recommend' ? 'recommend'
                                    : p.analysis.decision === 'cautious' ? 'cautious' : 'reject'
                                }`}>
                                  {p.analysis.decision === 'recommend' ? '推荐' : p.analysis.decision === 'cautious' ? '谨慎' : '不推荐'}
                                </span>
                              )}
                              {/* P3-07 产品口径：匹配档低于用户设置的推荐岗位分时加信息标签（decision/排序/入队语义不变） */}
                              {p.analysis.fitLevel === 'match' && Number(p.analysis.score) < (Number(config.minScore) || 75) ? (
                                <Tooltip title={`岗位分析分 ${p.analysis.score} 低于你设置的推荐岗位分（≥ ${Number(config.minScore) || 75} 分才显示「推荐」）。匹配但未达推荐线，是否投递由你决定。`}>
                                  <span className="task-flag-badge task-flag-badge--neutral">未达推荐线（{Number(config.minScore) || 75} 分）</span>
                                </Tooltip>
                              ) : null}
                            </>
                          )}
                          {welfareTag(p)}
                          {interviewModeTag(p)}
                          {degreeReminderTag(p)}
                          {/* 工商摘要（只读公司主页字段）：注销/吊销等状态一眼可见，正常态则显示注册资本 */}
                          {p.job?.companyProfile && bizProfileTag(p.job.companyProfile) ? (
                            <Tooltip title="来自招聘平台公司主页的工商信息（只读公开字段），只做提示，不影响是否投递">
                              <span className="task-flag-badge task-flag-badge--neutral">{bizProfileTag(p.job.companyProfile)}</span>
                            </Tooltip>
                          ) : null}
                          {/* 背调摘要（B/C 层）：只在中/高风险时出现；评级非权威，绝不自动跳过岗位 */}
                          {dd ? (
                            <Tooltip title={`AI 背调评级：${dd.label}（非权威，仅提示，不影响是否投递）。${dd.stale ? '负面信号已变化，建议展开重新评估；' : ''}${dd.summary || '展开岗位卡可查看依据与来源。'}`}>
                              <span className="task-flag-badge task-flag-badge--neutral">{dd.text}</span>
                            </Tooltip>
                          ) : null}
                        </div>
                      </div>
                      {p.needsReview && (
                        <Tooltip title="已点击发送，但页面没有出现可确认的「本次新增己方气泡」。可能已发出，请人工核对后再决定是否重试（不会自动重发）。">
                          <Tag color="orange" style={{ margin: 0, flex: '0 0 auto' }}>需人工核对</Tag>
                        </Tooltip>
                      )}
                      {isClosedJob(p) ? (
                        <Tooltip title={`探活判定：${p.closedReason || '岗位已关闭'}（${formatDateTime(p.closedDetectedAt as number)}）。不计失败、不消耗投递配额、不会自动重试；若确认仍在招，可删除该记录后重新「加入任务」。`}>
                          <Tag style={{ margin: 0, flex: '0 0 auto' }}>已关闭</Tag>
                        </Tooltip>
                      ) : (
                        <Tag color={st.color} style={{ margin: 0, flex: '0 0 auto' }}>{st.label}</Tag>
                      )}
                    </div>
                    {isExpanded && (
                      <div className="job-body" onClick={(e) => e.stopPropagation()}>
                        {/* 私人备注：只存本地、可被搜索命中，**不喂给模型**、不进统计（避免隐私外泄与幻觉引用） */}
                        <div className="job-note-editor">
                          <span className="job-note-editor__label">备注</span>
                          <Input.TextArea
                            size="small"
                            autoSize={{ minRows: 1, maxRows: 4 }}
                            maxLength={isExternalPending(p) ? 1000 : 200}
                            showCount
                            value={noteDraft[p.id] ?? p.userNote ?? ''}
                            placeholder="例如「已投过这家」「HR 说下周联系」——只存本地，不会发给模型或 HR"
                            onChange={(e) => setNoteDraft((m) => ({ ...m, [p.id]: e.target.value }))}
                            onBlur={() => {
                              const v = String(noteDraft[p.id] ?? p.userNote ?? '').trim().slice(0, isExternalPending(p) ? 1000 : 200);
                              if (v !== String(p.userNote || '')) updatePending(p.id, { userNote: v });
                              setNoteDraft((m) => { const next = { ...m }; delete next[p.id]; return next; });
                            }}
                          />
                        </div>
                        {isExternalPending(p) && (
                          <ExternalTracking item={p} today={calendarDay} onChange={patch => updatePending(p.id, patch)} />
                        )}
                        {/* 求职进展（P1-6）：与投递状态正交，只做 HR 侧流程跟踪；未投递的岗位不展示 */}
                        {(p.status === 'sent' || p.progressStage) && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0 8px' }}>
                            <span style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>求职进展</span>
                            <ProgressStageSelect item={p} onChange={(patch) => updatePending(p.id, patch)} />
                          </div>
                        )}
                        {p.analysis?.reason && <div className="job-reason">{p.analysis.reason}</div>}
                        {p.analysis?.aiNote && <div className="job-ainote">{p.analysis.aiNote}</div>}
                        {p.deliveryGreeting || p.analysis?.greeting ? (
                          <div className="job-greeting-editor">
                            <div className="job-greeting-label">{isPending ? '将以求职者身份发送，可直接修改' : '已生成的招呼语，可编辑后重新使用'}</div>
                            <GreetingEditor
                              value={p.deliveryGreeting || p.analysis?.greeting || ''}
                              onCommit={(v) => updatePending(p.id, { deliveryGreeting: v })}
                            />
                          </div>
                        ) : (
                          <Text type="secondary" style={{ fontSize: 12, padding: '4px 0' }}>暂无招呼语</Text>
                        )}
                        {/* 企业工商（P1-5 A 层）：只读公司主页自身字段，只做提示，不参与投递判定 */}
                        <CompanyBizPanel
                          company={String(p.job?.company || '')}
                          profile={p.job?.companyProfile}
                          readPage={async () => {
                            const api = webviewApi.current;
                            if (!api) return { error: '内置浏览器未就绪' };
                            if (!api.readPage) return { error: '当前浏览器通道不支持只读读取（请切换到内置浏览器）' };
                            const tabId = api.getActiveTabId?.() || '';
                            return await api.readPage(tabId);
                          }}
                          onSave={(profile) => updatePending(p.id, { job: { ...(p.job || {}), companyProfile: profile } })}
                        />
                        {/* 企业背调 B/C 层：负面信号 + AI 评级。同样只提示，不改岗位状态与投递顺序 */}
                        <CompanyDueDiligencePanel
                          company={String(p.job?.company || '')}
                          biz={p.job?.companyProfile}
                          state={p.job?.dueDiligence}
                          openUrl={(url, title) => webviewApi.current?.openInNewTab(url, title)}
                          readPage={async () => {
                            const api = webviewApi.current;
                            if (!api) return { error: '内置浏览器未就绪' };
                            if (!api.readPage) return { error: '当前浏览器通道不支持只读读取（请切换到内置浏览器）' };
                            const tabId = api.getActiveTabId?.() || '';
                            return await api.readPage(tabId);
                          }}
                          onSave={(dueDiligence) => updatePending(p.id, { job: { ...(p.job || {}), dueDiligence } })}
                        />
                      </div>
                    )}
                    {p.error && <div className="job-error">⚠ {p.error}</div>}
                    {/* 失败诊断摘要：一行说清「卡在哪一步、每步多久」，可整段复制去报 issue */}
                    {p.status === 'failed' && p.diagnostics?.length ? (
                      <div className="job-diag">
                        <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.5 }}>
                          过程：{diagnosticsSummary(p.diagnostics)}
                        </Text>
                        <Button size="small" type="link" onClick={() => copyDiagnostics(p)}>复制诊断摘要</Button>
                      </div>
                    ) : null}
                    {/* 待核实：把「为什么不确定」说清楚，并给出两条人工出口（绝不自动重发） */}
                    {p.needsReview && (() => {
                      const meta = REVIEW_REASON_META[p.reviewReason || 'no_bubble'];
                      return (
                        <div className="job-review">
                          <div className="job-review__head">
                            <Tag color="orange" style={{ margin: 0 }}>待核实 · {meta.label}</Tag>
                            <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.5 }}>{meta.hint}</Text>
                          </div>
                          <Space size={8} wrap>
                            <Button size="small" type="primary" icon={<CheckOutlined />} onClick={() => onReviewMarkSent(p.id)}>
                              我已人工确认已发送
                            </Button>
                            <Button size="small" icon={<ReloadOutlined />} onClick={() => onReviewRequeue(p.id)}>
                              确认未发送，重新入队
                            </Button>
                          </Space>
                        </div>
                      );
                    })()}
                    <div className="job-actions">
                      {isPending || isExternalPending(p) ? (
                        isExternalPending(p) ? (
                          // ===== 外部采集岗位：只能去原网站申请，永不进投递队列 =====
                          <>
                            <div className="job-actions-right">
                              {p.externalAppliedAt || p.status === 'ignored' ? (
                                <Button size="small" onClick={() => updatePending(p.id, { status: 'pending', externalAppliedAt: undefined, externalAppliedBy: undefined })}>恢复未投</Button>
                              ) : (
                                <Button size="small" type="primary" onClick={() => electronApi.external.open(String(p.job?.url || ''))}>去原网站申请</Button>
                              )}
                            </div>
                            <div className="job-actions-left">
                              {p.status === 'pending' && !p.externalAppliedAt ? (
                                <Tooltip title="仅记录申请状态，不会提交简历">
                                  <Button size="small" onClick={() => updatePending(p.id, { externalAppliedAt: Date.now(), externalAppliedBy: undefined })}>标为已投</Button>
                                </Tooltip>
                              ) : (
                                <Button size="small" onClick={() => electronApi.external.open(String(p.job?.url || ''))}>打开原网页</Button>
                              )}
                              <Button size="small" onClick={() => toggleExpanded(p.id)}>{isExpanded ? '收起跟进' : '备注与跟进'}</Button>
                              <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                              {p.status === 'ignored' ? deleteTerminalButton('已忽略') :
                                !p.externalAppliedAt && <Button size="small" onClick={() => onIgnore(p.id)}>忽略</Button>}
                            </div>
                          </>
                        ) : (
                        // ===== 待确认：唯一可「确认沟通」的态（无招呼语会被 onApprove 拒绝）=====
                        <>
                          <div className="job-actions-right">
                            <Button size="small" type="primary" icon={<CheckOutlined />} onClick={() => onApprove(p.id)}>确认沟通</Button>
                          </div>
                          <div className="job-actions-left">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => openJobByEngine(p.job)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.ignore}><Button size="small" onClick={() => onIgnore(p.id)}>忽略</Button></Tooltip>
                          </div>
                        </>
                        )
                      ) : p.status === 'approved_queue' || p.status === 'approved' ? (
                        // ===== 已确认入队（投递中）/ 历史遗留待投递：只能「撤回」退回待确认 =====
                        // 09-16：批准即入队后 approved_queue 是常态。此前该态落入下面的兜底分支，
                        // 显示「批准 / 重试」（语义错位：已确认的岗位还让人再点一次批准，点重试则被打回待确认），
                        // 与 pending 卡的「确认沟通」不构成对称动作 —— 现统一为「撤回」。
                        <>
                          <div className="job-actions-right">
                            <Button size="small" icon={<UndoOutlined />} onClick={() => onRevert(p.id)}>撤回</Button>
                          </div>
                          <div className="job-actions-left">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => openJobByEngine(p.job)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.ignore}><Button size="small" onClick={() => onIgnore(p.id)}>忽略</Button></Tooltip>
                          </div>
                        </>
                      ) : (
                        // ===== 终态：已投递 / 失败 / 已跳过等 =====
                        <>
                          <div className="job-actions-left">
                            {p.status === 'sent' ? (
                              <Button size="small" type="primary" icon={<CheckOutlined />} disabled>已投递</Button>
                            ) : (
                              // 失败等非终态：允许重新投递（回到投递队列）。
                              // 不再叫「批准」——该岗位已确认过，此时只是重跑投递，叫「重试」才不会
                              // 与待确认卡的「确认沟通」混淆（用户反馈：已确认的岗位还显示「批准」很怪）。
                              <Tooltip title={JOB_ACTION_TIPS.retry}><Button size="small" type="primary" icon={<ReloadOutlined />} onClick={() => onRetry(p.id)}>重试</Button></Tooltip>
                            )}
                          </div>
                          <div className="job-actions-right">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => openJobByEngine(p.job)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            {p.status === 'sent' ? (
                              // 已投递是终态：忽略/跳过对它无意义（此前两个按钮恒灰），替换为可用的「删除」
                              deleteTerminalButton('已投递')
                            ) : p.status === 'skipped' || p.status === 'ignored' ? (
                              // 已跳过 / 已忽略本就收口，再给「忽略 / 跳过」是同义重复；要恢复请用左侧「重试」
                              deleteTerminalButton(p.status === 'skipped' ? '已跳过' : '已忽略')
                            ) : (
                              // 失败等未收口终态：保留「跳过」出口，同时允许直接删除不再需要的记录
                              <>
                                <Tooltip title={JOB_ACTION_TIPS.skip}><Button size="small" onClick={() => onSkip(p.id)}>跳过</Button></Tooltip>
                                {deleteTerminalButton('失败')}
                              </>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
              {/* P2-4：窗口化哨兵 —— 进入可视区（含 600px 预加载边距）自动追加 20 张；
                  环境没有 IntersectionObserver 时这行同时是「显示更多」的兜底按钮 */}
              {jobsExpanded && listWindow.hasMore && (
                <div ref={listWindow.sentinelRef} className="job-expand-bar" style={{ padding: '4px 0' }}>
                  <Button size="small" type="link" onClick={listWindow.grow}>
                    {windowLabel(listWindow.shown, listWindow.total)} · 显示更多
                  </Button>
                </div>
              )}
              {rankedFiltered.length > 5 && (
                <div className="job-expand-bar">
                  <Button size="small" type="link" onClick={() => setJobsExpanded((v) => !v)}>
                    {jobsExpanded ? '收起' : `展开其余 ${rankedFiltered.length - 5} 个岗位`}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        <LogStream />
      </div>

      <div className="workbench-right">
        <BrowserView
          onJoinTask={onJoinTask}
          onJobExtracted={handleJobExtracted}
          onApplyStage={handleApplyStage}
          onLoginState={handleLoginState}
          onCollectProgress={handleCollectProgress}
          onCollectDone={handleCollectDone}
          apiRef={webviewApi}
          overlaySuppressed={visualCollecting}
        />
      </div>

      {/* 被过滤岗位汇总：分类计数 + 每条依据 + 单条放行（只改状态，不新增记录） */}
      <Modal
        title={`被过滤岗位汇总（${skipCount}）`}
        open={skipSummaryOpen}
        onCancel={() => setSkipSummaryOpen(false)}
        width={760}
        footer={<Button onClick={() => setSkipSummaryOpen(false)}>关闭</Button>}
      >
        {!skipCount ? (
          <Typography.Text type="secondary">当前没有被过滤器跳过的岗位。</Typography.Text>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
              {skipBuckets.map((b) => (
                <Tag key={b.kind} color="default" style={{ margin: 0 }}>{b.label} {b.count}</Tag>
              ))}
            </div>
            <div style={{ maxHeight: 420, overflow: 'auto', paddingRight: 4 }}>
              {skipBuckets.map((b) => (
                <div key={b.kind} style={{ marginBottom: 16 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>{b.label}（{b.count}）</div>
                  {b.items.map((p) => (
                    <div key={p.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '6px 0' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13 }}>
                          {cleanTitle(p.job?.title, p.job?.salary)}
                          {p.job?.company ? ` @ ${p.job.company}` : ''}
                          {p.job?.location ? ` · ${p.job.location}` : ''}
                        </div>
                        <div style={{ fontSize: 12, opacity: 0.7, marginTop: 2, wordBreak: 'break-all' }}>
                          {p.error || '（无依据记录）'}
                        </div>
                      </div>
                      <Button size="small" onClick={() => onReleaseSkipped(p)}>放行</Button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </>
        )}
      </Modal>

      {/* 找相似：本地向量检索 top-10，只读展示，不写任何分析结论 */}
      <Modal
        open={Boolean(similarTargetId)}
        onCancel={() => {
          setSimilarTargetId(null);
          setSimilarState({ loading: false, ids: [], error: '' });
        }}
        title={similarTarget ? `与「${cleanTitle(similarTarget.job?.title, similarTarget.job?.salary)}」相似的岗位` : '找相似岗位'}
        width={680}
        footer={<Button onClick={() => { setSimilarTargetId(null); setSimilarState({ loading: false, ids: [], error: '' }); }}>关闭</Button>}
      >
        {similarState.loading ? (
          <Text type="secondary">正在本地计算向量并检索相似岗位…（首次会增量建立/更新岗位索引）</Text>
        ) : similarState.error ? (
          <Alert type="warning" showIcon message={similarState.error} />
        ) : (() => {
          const byId = new Map(rankedAll.map((p) => [p.id, p] as const));
          const rows = similarState.ids
            .map((id) => byId.get(id))
            .filter((p): p is PendingItem => Boolean(p));
          if (!rows.length) {
            return <Text type="secondary">没有找到相似岗位（当前列表岗位过少或 JD 内容过短）。</Text>;
          }
          return (
            <div>
              <div style={{ fontSize: 12, opacity: 0.7, marginBottom: 8 }}>
                按岗位标题与 JD 正文的语义相似度排序，仅供发现参考（不是匹配分，不会改变任何匹配结论与投递状态）。
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 420, overflow: 'auto' }}>
                {rows.map((p, idx) => (
                  <div
                    key={p.id}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      padding: '6px 8px',
                      border: '1px solid var(--border-subtle, rgba(148,163,184,0.25))',
                      borderRadius: 8,
                    }}
                  >
                    <span
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 10,
                        background: 'var(--hover-bg, rgba(148,163,184,0.15))',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 12,
                        flex: '0 0 auto',
                      }}
                    >
                      {idx + 1}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>{cleanTitle(p.job?.title, p.job?.salary)}</div>
                      <div style={{ fontSize: 12, opacity: 0.7, marginTop: 2 }}>
                        {formatMetaLine(p.job?.company, p.job?.location, p.job?.salary) || '岗位信息待补全'}
                      </div>
                    </div>
                    <Button size="small" onClick={() => openJobByEngine(p.job)}>打开</Button>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}
