// 数据统计聚合层 —— 统计页 / CSV 导出 / PDF 报表 / 控制桥共用的**唯一数据源**。
//
// 为什么单独成层：
//   1) 原实现把聚合写在页面组件里，同一份 pending 在渲染期被反复全量遍历（状态分布 8 次、
//      趋势 7 次、汇总 1 次、卡片 pct 若干次）。岗位上千条时每帧都在扫描全表。
//      这里改为**单遍扫描**建 Map，页面/导出/报表都消费同一快照，口径天然一致。
//   2) 原实现「已投递」趋势用 createdAt（加入日期）冒充投递日期 —— 上周加入、今天投递的
//      岗位会被算进上周的柱子。这里改用 `PendingItem.sentAt`（真实投递成功时间）。
//   3) 原实现「今日目标达成」用累计已投递当分子，与「每日上限」语义倒错。这里改用
//      今日 sentAt 计数，与 `effectiveDailyCap`（每日上限）对齐。
//      口径对称要求（批次 14 补）：`effectiveDailyCap` 只累加**已启用**平台的额度，故今日
//      已投递的分子也**只统计已启用平台**，否则关闭平台后会显示「今日 150 / 目标 120」越界值。
//   4) 原实现的状态分布漏了 `opened`（已打开沟通窗未发送），导致各状态占比合计不足 100%。
//      这里 STATUS_META 覆盖全部 PendingStatus 成员。
//
// 口径约定（页面/CSV/PDF/agent 四处同源，禁止各自再算一遍）：
//   - 岗位维度指标（总数 / 状态 / 决策 / 分数 / 公司 / 城市 / 交叉视图）按**加入时间 createdAt**
//     是否落在所选时间范围内筛选。
//   - 趋势图「新增」按 createdAt 归桶；「已投递」按 sentAt 归桶（两者样本不受对方范围影响，
//     因此趋势柱合计与已投递卡片可能不等 —— 这是时间序列与存量指标的固有差异，UI 已注明）。
//   - 「今日目标」独立于时间范围，按 sentAt 统计今日已投递数；**分子分母均只计已启用平台**（口径对称）。
//   - 平均匹配分只统计有 `analysis.score` 的记录，未分析的不计入分母（图上标注样本数）。

import type {
  AppConfig,
  Decision,
  DirectionPlan,
  JobPlatform,
  PendingItem,
  PendingStatus,
  ProgressStage,
  TaskRun,
} from './types';
import { cleanCompanyName } from './jobDisplay';
import { platformLabel, platformEnabled } from './platforms';
import { effectiveDailyCap } from './safety';
import { selectedDirectionItems } from './directions';
import { fitLevelFromScore, type FitLevel } from './fitLevel';
import { normalizeProgressStage } from './progressStage';
// 结果归因统一走 outcome 时间线（旧数据由 outcomeTimeline 用 progressStage 合成单事件）
import { outcomeSummary } from './outcome';
import { STATUS_COLORS } from '../../theme';

/* ============================ 时间范围 ============================ */

export type StatsRangeKey = '7d' | '30d' | 'all';

export interface StatsRangeMeta {
  key: StatsRangeKey;
  /** Segmented 上显示的短标签 */
  label: string;
  /** 文件名/报表抬头用的短口径（不含空格） */
  slug: string;
  /** null = 不限（以最早记录为起点） */
  days: number | null;
}

export const STATS_RANGES: readonly StatsRangeMeta[] = [
  { key: '7d', label: '近 7 天', slug: '近7天', days: 7 },
  { key: '30d', label: '近 30 天', slug: '近30天', days: 30 },
  { key: 'all', label: '全部', slug: '全部', days: null },
] as const;

export const DEFAULT_STATS_RANGE: StatsRangeKey = '7d';

export function statsRangeMeta(key: StatsRangeKey): StatsRangeMeta {
  return STATS_RANGES.find((r) => r.key === key) || STATS_RANGES[0];
}

/* ============================ 状态 / 决策元数据 ============================ */

/** 岗位状态口径（覆盖全部 PendingStatus 成员；顺序即页面展示顺序） */
export const STATS_STATUS_META: { key: PendingStatus; label: string; color: string; hint: string }[] = [
  { key: 'pending', label: '待确认', color: '#8C93A3', hint: 'AI 已分析、等待你确认是否投递' },
  { key: 'approved', label: '待投递', color: '#3B82F6', hint: '已确认、进入投递队列' },
  { key: 'approved_queue', label: '投递中', color: '#06B6D4', hint: '正在执行投递' },
  { key: 'opened', label: '已打开', color: '#A78BFA', hint: '已打开沟通窗口、尚未发送文字气泡' },
  { key: 'sent', label: '已投递', color: STATUS_COLORS.success, hint: '投递成功' },
  { key: 'failed', label: '失败', color: STATUS_COLORS.danger, hint: '投递失败，可重试或忽略' },
  { key: 'skipped', label: '已跳过', color: '#CBD5E1', hint: '未投递（外部网申 / 命中过滤条件等）' },
  { key: 'rejected', label: '不推荐', color: STATUS_COLORS.warning, hint: 'AI 判定不推荐' },
  { key: 'ignored', label: '已忽略', color: '#E2E8F0', hint: '人工忽略' },
];

/** 归入「待处理」的状态：尚未产生投递结果、仍需要推进的岗位 */
export const WAITING_STATUSES: PendingStatus[] = ['pending', 'approved', 'approved_queue', 'opened'];

export const STATS_DECISION_META: Record<Decision, { label: string; color: string }> = {
  recommend: { label: '推荐投递', color: STATUS_COLORS.success },
  cautious: { label: '谨慎投递', color: STATUS_COLORS.warning },
  reject: { label: '不推荐', color: STATUS_COLORS.danger },
};

/** 「匹配（65-80）」档的中性青绿 —— 与品牌色系同族但不等于 success，故独立常量（审查 #114）。 */
export const MATCH_SCORE_COLOR = '#13B5AC';

/** 提示词四档适配度口径（strong >80 / match 65-80 / cautious 50-64 / unfit <50） */
export const STATS_FIT_LEVEL_META: { key: FitLevel; label: string; scoreRange: string; color: string; hint: string }[] = [
  { key: 'strong', label: '推荐', scoreRange: '81-100', color: STATUS_COLORS.success, hint: 'AI 整体裁决：高度吻合（81-100分）' },
  { key: 'match', label: '匹配', scoreRange: '65-80', color: MATCH_SCORE_COLOR, hint: 'AI 整体裁决：正常达标（65-80分）' },
  { key: 'cautious', label: '谨慎', scoreRange: '50-64', color: STATUS_COLORS.warning, hint: 'AI 整体裁决：存在缺口（50-64分），需人工确认' },
  { key: 'unfit', label: '不推荐', scoreRange: '<50', color: STATUS_COLORS.danger, hint: 'AI 整体裁决：门槛不符或方向错位（0-49分）' },
];

export type MatchDimensionKey = 'skill' | 'direction' | 'experience' | 'education' | 'salary' | 'location';

export const STATS_DIMENSION_META: { key: MatchDimensionKey; label: string; hint: string }[] = [
  { key: 'skill', label: '核心技能', hint: '岗位专业技能与简历掌握程度的契合度' },
  { key: 'direction', label: '发展方向', hint: '岗位业务定位与期望方向的贴合度' },
  { key: 'experience', label: '工作经验', hint: '岗位年限与行业背景要求的匹配度' },
  { key: 'education', label: '学历门槛', hint: '院校层级与学历达标程度' },
  { key: 'salary', label: '薪资契合', hint: '岗位薪资区间与期望薪资的重合度' },
  { key: 'location', label: '工作地点', hint: '岗位工作城市与目标城市的符合度' },
];

/**
 * 任务状态中文口径（TaskRun.status）。
 * 页面与导出统一走这里 —— 原实现直接把英文枚举渲染成 mini-label（裸英文外露）。
 */
export const TASK_STATUS_LABEL: Record<string, string> = {
  running: '进行中',
  success: '已完成',
  failed: '失败',
  skipped: '已跳过',
  ignored: '已忽略',
  waiting_review: '待复核',
  queued: '排队中',
  pending: '待处理',
};

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] || status;
}

/* ============================ 快照结构 ============================ */

export type TrendGranularity = 'day' | 'week' | 'month';

export interface TrendBucket {
  key: string;
  /** 轴标签（M/D 或 M月） */
  label: string;
  /** tooltip / 导出用完整口径 */
  fullLabel: string;
  added: number;
  sent: number;
  /** 该桶内有 AI 分数的记录均分；无样本为 null */
  avgScore: number | null;
  analyzed: number;
}

export interface CrossRow {
  key: string;
  label: string;
  total: number;
  sent: number;
  failed: number;
  waiting: number;
  /** sent / (sent + failed)；分母为 0 时为 null */
  successRate: number | null;
  avgScore: number | null;
}

/**
 * 投递归因行：一条「分组 → 结果」的转化统计。
 *
 * 分子分母口径：
 *  - 分母 `sent` 只统计 `status === 'sent'`（**已投递成功**）的岗位 —— 没投出去的不进归因，
 *    否则「回复率」会被大量待确认岗位稀释成噪音；
 *  - `replied` 含 HR 拒绝（HR 表态了就是回复过），`silent` = sent − replied（真正的沉默）；
 *  - `interview` / `offer` 是 `replied` 的子集，不是互斥分类（同一条岗位可以既回复又约面）。
 */
export interface AttributionRow {
  key: string;
  label: string;
  sent: number;
  replied: number;
  interview: number;
  offer: number;
  rejected: number;
  /** 已投递但没有收到任何回复（且未拒绝） */
  silent: number;
  replyRate: number | null;
  interviewRate: number | null;
}

/** 归因快照：按适配档位 / 按平台两个维度 */
export interface AttributionBlock {
  byFitLevel: AttributionRow[];
  byPlatform: AttributionRow[];
  /** 参与归因的样本总数（已投递岗位数） */
  sampleTotal: number;
  /** 低于该样本量的分组只展示、不据此下结论（UI 标「样本不足」） */
  minSample: number;
}

/**
 * 归因的最小样本量。20 不是统计学术语，而是**产品口径**：低于 20 条的任何比例都只是噪音，
 * 用它去改评分提示词只会过拟合。评分校准也用同一个阈值，别各写一份。
 */
export const ATTRIBUTION_MIN_SAMPLE = 20;

export interface StatsSnapshot {
  range: StatsRangeMeta;
  generatedAt: number;
  /** 时间范围起止（all 时起点取最早记录） */
  windowStart: number;
  windowEnd: number;
  /** 范围内是否有数据（用于决定页面上是否显示空态） */
  hasData: boolean;

  /** 范围内岗位数（按加入时间） */
  total: number;
  counts: Record<PendingStatus, number>;
  sent: number;
  failed: number;
  skippedIgnored: number;
  waiting: number;
  rejected: number;
  opened: number;

  decisions: Record<Decision, number>;
  decisionTotal: number;
  analyzed: number;
  /** 有有效 AI 分数的岗位数（平均分的分母） */
  scored: number;
  analysisCoverage: number;
  avgScore: number | null;
  scoreBands: { high: number; mid: number; low: number; none: number; total: number };
  /** 推荐投递率 recommend / decisionTotal（0-1），分母为 0 时为 null */
  recommendRate: number | null;
  /** 优质高分率 (score >= 70) / scored（0-1），分母为 0 时为 null */
  highScoreRate: number | null;
  /** 四档适配度分布计数（strong / match / cautious / unfit） */
  fitLevels: Record<FitLevel, number>;
  /** 六维契合度均分（0-100），样本无该维度则为 null */
  dimensionAvg: Record<MatchDimensionKey, number | null>;
  /** 高频匹配优势 Top N（[标签, 频次]） */
  topStrengths: [string, number][];
  /** 常见关注风险与差距 Top N（[标签, 频次]） */
  topCautions: [string, number][];

  /** 今日投递成功数（按 sentAt，独立于时间范围） */
  todaySent: number;
  dailyTarget: number;
  goalPct: number;

  /** sent / (sent + failed)，全范围为样本 */
  successRate: number | null;

  /**
   * 投递漏斗（转化看板）：采集 → 投递 → 打开沟通窗 → 收到回复 → 面试。
   * - discovered：范围内岗位数（已入队视角的采集量）
   * - sent / opened / replied：同上的状态与 replySentAt 派生；**replied ⊆ sent**（回复条目 status 仍为 sent）
   * - interviewCount：progressStage 为已约面 / 已面试 / 已获 Offer 的岗位数（起有真实来源）
   * - replyRate：replied / sent（最核心的转化指标，分母 0 时为 null）
   * - openRate：opened / sent
   */
  funnel: {
    discovered: number;
    sent: number;
    opened: number;
    replied: number;
    interviewCount: number;
    replyRate: number | null;
    openRate: number | null;
  };

  /**
   * 求职流程进展分布：与 status 正交，分母为范围内岗位总数；
   * 缺失 / 非法值（含旧数据）统一归入 `unknown`，不报错。
   */
  progressStages: {
    counts: Record<ProgressStage, number>;
    unknown: number;
    total: number;
    /** 已标记（非 unknown）的条数 */
    marked: number;
  };

  /**
   * 投递归因：把「结果」按适配档位 / 平台切开，回答「哪一档真的更容易收到回复」。
   * 分母是已投递岗位；样本 < minSample 的分组不得据此下结论（UI 会显式标注）。
   */
  attribution: AttributionBlock;

  companyTop: [string, number][];
  cityTop: [string, number][];
  directionTop: [string, number][];
  platformCross: CrossRow[];
  directionCross: CrossRow[];
  /** 任务状态分布（已转中文口径，按数量降序） */
  runStatus: { key: string; label: string; value: number }[];
  taskTotal: number;
  /** 范围内出现的平台数（非「已启用平台数」） */
  platformCount: number;
  directionCount: number;

  trend: TrendBucket[];
  trendGranularity: TrendGranularity;

  /** 口径说明（PDF 页脚与页面提示共用） */
  notes: string[];
}

/* ============================ 内部工具 ============================ */

const DAY_MS = 86_400_000;

/** 非法/缺失时间戳安全归零（避免 new Date(undefined) → NaN 悄悄丢数据） */
function safeTs(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 周一为一周起点 */
function mondayOf(ts: number): number {
  const d = new Date(startOfDay(ts));
  const dow = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

function startOfMonth(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function fmtMD(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 按粒度决定趋势桶；「全部」按跨度自适应（短期内按天、中期按周、长期按月） */
function pickGranularity(range: StatsRangeKey, spanDays: number): TrendGranularity {
  if (range === '7d' || range === '30d') return 'day';
  if (spanDays <= 14) return 'day';
  if (spanDays <= 120) return 'week';
  return 'month';
}

interface Bucket { key: string; label: string; fullLabel: string; start: number }

function buildBuckets(gran: TrendGranularity, windowStart: number, windowEnd: number): Bucket[] {
  const out: Bucket[] = [];
  if (gran === 'day') {
    let cur = startOfDay(windowStart);
    const last = startOfDay(windowEnd);
    while (cur <= last) {
      out.push({ key: `d${cur}`, label: fmtMD(cur), fullLabel: fmtDate(cur), start: cur });
      cur += DAY_MS;
    }
    return out;
  }
  if (gran === 'week') {
    let cur = mondayOf(windowStart);
    const last = startOfDay(windowEnd);
    while (cur <= last) {
      const end = cur + 6 * DAY_MS;
      out.push({
        key: `w${cur}`,
        label: fmtMD(cur),
        fullLabel: `${fmtDate(cur)} ~ ${fmtDate(Math.min(end, last))}`,
        start: cur,
      });
      cur += 7 * DAY_MS;
    }
    return out;
  }
  let cur = startOfMonth(windowStart);
  const last = startOfDay(windowEnd);
  while (cur <= last) {
    const d = new Date(cur);
    out.push({
      key: `m${cur}`,
      label: `${d.getMonth() + 1}月`,
      fullLabel: `${d.getFullYear()}年${d.getMonth() + 1}月`,
      start: cur,
    });
    cur = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  }
  return out;
}

/** 时间戳 → 桶下标（桶连续，按粒度做算术定位，无需查找 Map） */
function bucketIndexOf(ts: number, gran: TrendGranularity, buckets: Bucket[]): number {
  if (buckets.length === 0) return -1;
  const base = buckets[0].start;
  let idx: number;
  if (gran === 'day') idx = Math.round((startOfDay(ts) - base) / DAY_MS);
  else if (gran === 'week') idx = Math.round((mondayOf(ts) - base) / (7 * DAY_MS));
  else {
    const a = new Date(base);
    const b = new Date(ts);
    idx = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  }
  return idx >= 0 && idx < buckets.length ? idx : -1;
}

/** 计数 Map → 降序 Top N（同数量按名称稳定排序，避免每次渲染顺序抖动） */
function topN(map: Map<string, number>, n: number): [string, number][] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .slice(0, n);
}

/** 清洗并提取优势/风险的精炼标签文本 */
function cleanInsightTag(raw: unknown, maxLen = 14): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  // 去除 Markdown 粗体/行内代码等符号
  s = s.replace(/[*`_~]/g, '');
  // 去除前置序号如 "1. "、"- "、"· "、"（1）"
  s = s.replace(/^([0-9]+[.\-、]|[•·\-*]|\([0-9]+\))\s*/, '').trim();
  // 若包含破折号或长横线，如「岗位要求 React — 简历具备 React 开发经历」，提取后半句作为亮点
  if (s.includes('—') || s.includes('——')) {
    const parts = s.split(/——|—/).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1 && parts[1].length >= 2) s = parts[1];
  } else if (s.includes('：') || s.includes(':')) {
    const parts = s.split(/[：:]/).map((p) => p.trim()).filter(Boolean);
    // 若冒号前很短（2-10字，如技能名“Docker/K8s”），优先用冒号前的技能名作为标签；否则用后半句
    if (parts[0].length >= 2 && parts[0].length <= 10) s = parts[0];
    else if (parts.length > 1 && parts[1].length >= 2) s = parts[1];
  }
  // 若含有逗号/分号/顿号且整体较长，提取第一个短句核心（如“3天迭代节奏快、需软硬协同...” → “3天迭代节奏快”）
  if (s.length > maxLen && /[，,；;、]/.test(s)) {
    const segments = s.split(/[，,；;、]/).map((p) => p.trim()).filter(Boolean);
    if (segments.length > 0 && segments[0].length >= 2) {
      s = segments[0];
    }
  }
  // 去除末尾常见标点
  s = s.replace(/[。，；;,.!！?？]+$/, '').trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen - 1) + '…';
  }
  return s;
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return numerator / denominator;
}

interface CrossAcc {
  label: string;
  total: number;
  sent: number;
  failed: number;
  waiting: number;
  scoreSum: number;
  analyzed: number;
}

/** 归因累加器（P0-2）：只收已投递样本，字段与 AttributionRow 一一对应 */
interface AttrAcc {
  label: string;
  sent: number;
  replied: number;
  interview: number;
  offer: number;
  rejected: number;
}

/** 适配档位的展示顺序（从高到低），归因表的行序与它一致 */
const FIT_ATTR_ORDER: FitLevel[] = ['strong', 'match', 'cautious', 'unfit'];

/**
 * 归因 Map → 行数组。
 * @param order 指定行序（档位用）；缺省按样本量降序
 */
function toAttrRows(acc: Map<string, AttrAcc>, order?: readonly string[]): AttributionRow[] {
  const rows = [...acc.entries()].map(([key, v]) => ({
    key,
    label: v.label,
    sent: v.sent,
    replied: v.replied,
    interview: v.interview,
    offer: v.offer,
    rejected: v.rejected,
    silent: Math.max(0, v.sent - v.replied),
    replyRate: rate(v.replied, v.sent),
    interviewRate: rate(v.interview, v.sent),
  }));
  if (order) {
    const rank = (k: string) => {
      const i = order.indexOf(k);
      return i < 0 ? order.length : i;
    };
    rows.sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label, 'zh-Hans-CN'));
  } else {
    rows.sort((a, b) => b.sent - a.sent || a.label.localeCompare(b.label, 'zh-Hans-CN'));
  }
  return rows;
}

function toCrossRows(acc: Map<string, CrossAcc>): CrossRow[] {
  return [...acc.entries()]
    .map(([key, v]) => ({
      key,
      label: v.label,
      total: v.total,
      sent: v.sent,
      failed: v.failed,
      waiting: v.waiting,
      successRate: rate(v.sent, v.sent + v.failed),
      avgScore: v.analyzed > 0 ? v.scoreSum / v.analyzed : null,
    }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, 'zh-Hans-CN'));
}

/* ============================ 主入口 ============================ */

export interface BuildStatsInput {
  pending: PendingItem[];
  taskRuns: TaskRun[];
  directionPlan: DirectionPlan | null;
  config: AppConfig | null | undefined;
  range: StatsRangeKey;
  /** 可注入的「现在」（便于测试与报表对齐） */
  now?: number;
}

export function buildStatsSnapshot(input: BuildStatsInput): StatsSnapshot {
  const now = input.now ?? Date.now();
  const range = statsRangeMeta(input.range);
  const pending = Array.isArray(input.pending) ? input.pending : [];
  const taskRuns = Array.isArray(input.taskRuns) ? input.taskRuns : [];
  const todayStart = startOfDay(now);

  /* ---- 时间窗口：all 以最早记录为起点，无记录则退回近 7 天 ---- */
  const createdTimes = pending.map((p) => safeTs(p.createdAt)).filter((v): v is number => v !== null);
  const earliest = createdTimes.length ? Math.min(...createdTimes) : null;
  const windowEnd = now;
  let windowStart: number;
  if (range.days === null) {
    windowStart = earliest !== null ? startOfDay(earliest) : startOfDay(now - 6 * DAY_MS);
  } else {
    windowStart = startOfDay(now - (range.days - 1) * DAY_MS);
  }

  const spanDays = Math.max(1, Math.round((startOfDay(windowEnd) - windowStart) / DAY_MS) + 1);
  const trendGranularity = pickGranularity(range.key, spanDays);
  const buckets = buildBuckets(trendGranularity, windowStart, windowEnd);

  /* ---- 单遍扫描：范围内存量指标 + 趋势桶 ---- */
  const counts = Object.fromEntries(STATS_STATUS_META.map((m) => [m.key, 0])) as Record<PendingStatus, number>;
  const decisions: Record<Decision, number> = { recommend: 0, cautious: 0, reject: 0 };
  const companyMap = new Map<string, number>();
  const cityMap = new Map<string, number>();
  const platformAcc = new Map<string, CrossAcc>();
  const directionAcc = new Map<string, CrossAcc>();
  // 归因累加器：只收已投递（sent）样本，避免待确认岗位把回复率稀释成噪音
  const fitAttrAcc = new Map<string, AttrAcc>();
  const platformAttrAcc = new Map<string, AttrAcc>();
  const trendAdded = new Array<number>(buckets.length).fill(0);
  const trendSent = new Array<number>(buckets.length).fill(0);
  const trendScoreSum = new Array<number>(buckets.length).fill(0);
  const trendAnalyzed = new Array<number>(buckets.length).fill(0);

  let total = 0;
  let analyzed = 0;
  // 漏斗末环「已回复」计数：见下方 PendingItem.replySentAt 判定处。
  let replied = 0;
  // 漏斗「面试」与进展分布：progressStage 是唯一来源，旧数据无该字段归入 unknown。
  let interviews = 0;
  let progressMarked = 0;
  const progressCounts: Record<ProgressStage, number> = {
    replied: 0,
    interview_scheduled: 0,
    interviewed: 0,
    offer: 0,
    rejected_by_hr: 0,
  };
  let scored = 0;
  let scoreSum = 0;
  let scoreNone = 0;
  let scoreHigh = 0;
  let scoreMid = 0;
  let scoreLow = 0;

  const fitLevels: Record<FitLevel, number> = { strong: 0, match: 0, cautious: 0, unfit: 0 };
  const dimKeys: MatchDimensionKey[] = ['skill', 'direction', 'experience', 'education', 'salary', 'location'];
  const dimSums: Record<MatchDimensionKey, number> = { skill: 0, direction: 0, experience: 0, education: 0, salary: 0, location: 0 };
  const dimCounts: Record<MatchDimensionKey, number> = { skill: 0, direction: 0, experience: 0, education: 0, salary: 0, location: 0 };
  const strengthMap = new Map<string, number>();
  const cautionMap = new Map<string, number>();

  // runId → 方向名（pending 只有 runId，方向要回查 taskRuns）
  const runDirection = new Map<string, string>();
  taskRuns.forEach((r) => {
    if (r?.id) runDirection.set(String(r.id), String(r.directionName || '').trim() || '未归属方向');
  });

  for (const p of pending) {
    const created = safeTs(p.createdAt);
    const inScope = created !== null && created >= windowStart;

    // 趋势「新增」：按加入时间归桶（全量，受桶窗口约束）
    if (created !== null) {
      const i = bucketIndexOf(created, trendGranularity, buckets);
      if (i >= 0) trendAdded[i] += 1;
    }
    // 趋势「已投递」：按真实投递成功时间归桶（修复原 createdAt 冒充问题）
    const sentAt = safeTs(p.sentAt);
    if (sentAt !== null) {
      const i = bucketIndexOf(sentAt, trendGranularity, buckets);
      if (i >= 0) trendSent[i] += 1;
    }

    // 分数趋势：分数属于岗位本身，按加入时间归桶
    const score = typeof p.analysis?.score === 'number' && Number.isFinite(p.analysis.score) ? p.analysis.score : null;
    if (score !== null && created !== null) {
      const i = bucketIndexOf(created, trendGranularity, buckets);
      if (i >= 0) {
        trendScoreSum[i] += score;
        trendAnalyzed[i] += 1;
      }
    }

    if (!inScope) continue;

    total += 1;
    const st = (counts[p.status] !== undefined ? p.status : 'pending') as PendingStatus;
    counts[st] += 1;
    // 已回复（漏斗最后一环）：HR 来消息后 AI 跟聊回复成功即有 replySentAt。
    // 该条 status 仍为 'sent'，故 replied ⊆ sent，天然构成漏斗而不重复计数。
    if (p.replySentAt) replied += 1;

    // 求职进展：缺失 / 脏数据不报错，统一按「未标记」处理。
    const stage = normalizeProgressStage(p.progressStage);
    if (stage) {
      progressCounts[stage] += 1;
      progressMarked += 1;
      if (stage === 'interview_scheduled' || stage === 'interviewed' || stage === 'offer') interviews += 1;
    }

    if (p.analysis?.decision && decisions[p.analysis.decision] !== undefined) decisions[p.analysis.decision] += 1;

    if (p.analysis) {
      analyzed += 1;
      const s = typeof p.analysis.score === 'number' && Number.isFinite(p.analysis.score) ? p.analysis.score : -1;
      if (s < 0) scoreNone += 1;
      else {
        scored += 1;
        scoreSum += s;
        if (s >= 70) scoreHigh += 1;
        else if (s >= 40) scoreMid += 1;
        else scoreLow += 1;
      }

      // 适配档位统计（有 fitLevel 优先，缺失时由有效 score 反推）
      const fit = p.analysis.fitLevel || (s >= 0 ? fitLevelFromScore(s) : null);
      if (fit && fitLevels[fit] !== undefined) {
        fitLevels[fit] += 1;
      }

      // 六维分数累加
      const dims = p.analysis.dimensions;
      if (dims) {
        for (const k of dimKeys) {
          const v = dims[k];
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            dimSums[k] += v;
            dimCounts[k] += 1;
          }
        }
      }

      // 高频匹配优势统计
      if (Array.isArray(p.analysis.matchedEvidence)) {
        for (const item of p.analysis.matchedEvidence) {
          const tag = cleanInsightTag(item);
          if (tag && tag.length >= 2) {
            strengthMap.set(tag, (strengthMap.get(tag) || 0) + 1);
          }
        }
      }

      // 关注风险与差距门槛统计
      const cautions = [
        ...(Array.isArray(p.analysis.hardBlocks) ? p.analysis.hardBlocks : []),
        ...(Array.isArray(p.analysis.risks) ? p.analysis.risks : []),
        ...(Array.isArray(p.analysis.gaps) ? p.analysis.gaps : []),
      ];
      for (const item of cautions) {
        const tag = cleanInsightTag(item);
        if (tag && tag.length >= 2) {
          cautionMap.set(tag, (cautionMap.get(tag) || 0) + 1);
        }
      }
    } else {
      scoreNone += 1;
    }

    const company = cleanCompanyName(p.job?.company);
    if (company) companyMap.set(company, (companyMap.get(company) || 0) + 1);
    const city = String(p.job?.location || '').trim();
    if (city) cityMap.set(city, (cityMap.get(city) || 0) + 1);

    const isExt = p.source === 'extension';
    const pf = (p.job?.platform || 'boss') as JobPlatform;
    const pfKey = isExt ? 'external' : String(pf);
    const pfLabel = isExt ? '外部采集' : platformLabel(pf);
    const pfAcc = platformAcc.get(pfKey) || { label: pfLabel, total: 0, sent: 0, failed: 0, waiting: 0, scoreSum: 0, analyzed: 0 };
    pfAcc.total += 1;
    if (p.status === 'sent') pfAcc.sent += 1;
    else if (p.status === 'failed') pfAcc.failed += 1;
    else if (WAITING_STATUSES.includes(p.status)) pfAcc.waiting += 1;
    // L-21：与 dimensionAvg 口径对齐（要求 v>=0）—— 原实现只用 `score !== null`，负分也被计入均分
    if (score !== null && score >= 0) { pfAcc.scoreSum += score; pfAcc.analyzed += 1; }
    platformAcc.set(pfKey, pfAcc);

    const dirKey = p.runId ? runDirection.get(String(p.runId)) || '未归属方向' : '未归属方向';
    const dirAcc = directionAcc.get(dirKey) || { label: dirKey, total: 0, sent: 0, failed: 0, waiting: 0, scoreSum: 0, analyzed: 0 };
    dirAcc.total += 1;
    if (p.status === 'sent') dirAcc.sent += 1;
    else if (p.status === 'failed') dirAcc.failed += 1;
    else if (WAITING_STATUSES.includes(p.status)) dirAcc.waiting += 1;
    // L-21：同上游口径（v>=0）保持一致
    if (score !== null && score >= 0) { dirAcc.scoreSum += score; dirAcc.analyzed += 1; }
    directionAcc.set(dirKey, dirAcc);

    // ---- 投递归因：只统计真正投出去（status=sent）的岗位 ----
    // 结果一律从 outcome 时间线读（旧数据由 outcomeSummary → outcomeTimeline 用 progressStage 兜底），
    // 不在这里另算一套「有没有回复」的判定 —— 那会和统计页其它口径分叉。
    if (p.status === 'sent') {
      const res = outcomeSummary(p);
      const bump = (acc: Map<string, AttrAcc>, key: string, label: string) => {
        const cur = acc.get(key) || { label, sent: 0, replied: 0, interview: 0, offer: 0, rejected: 0 };
        cur.sent += 1;
        if (res.replied) cur.replied += 1;
        if (res.interview) cur.interview += 1;
        if (res.offer) cur.offer += 1;
        if (res.rejected) cur.rejected += 1;
        acc.set(key, cur);
      };
      const fitKey = p.analysis?.fitLevel || (score !== null && score >= 0 ? fitLevelFromScore(score) : null);
      if (fitKey) {
        const meta = STATS_FIT_LEVEL_META.find((m) => m.key === fitKey);
        bump(fitAttrAcc, fitKey, meta?.label || fitKey);
      }
      if (!isExt) bump(platformAttrAcc, pf, platformLabel(pf));
    }
  }

  /* ---- 今日投递（独立于时间范围，按 sentAt） ---- */
  // ⚠️ 口径必须与 `dailyTarget`（= effectiveDailyCap，只累加**已启用**平台的额度）**同源**：
  // 分子若统计全部平台（含已关闭的），则用户关闭某平台后今日进度会显示越界值
  // （如「今日 150 / 目标 120」），PDF 报表的 hbar 也会溢出。
  // 这正是批次 13「额度/用量口径不对称」在**统计与展示路径**的漏网处 —— 与 enforcement
  // 路径（checkDeliveryGuards / controlRuntime.autochatStep）同一条规则。
  // 已启用平台的判定与 `effectiveDailyCap` 共用 `platformEnabled`，确保两侧永远同源。
  const cfgForStats = input.config || ({} as AppConfig);
  let todaySent = 0;
  for (const p of pending) {
    const sentAt = safeTs(p.sentAt);
    if (sentAt === null || sentAt < todayStart) continue;
    if (p.source === 'extension') continue; // 外部采集岗位不计入站内投递配额
    const pf = (p.job?.platform ?? 'boss') as JobPlatform;
    if (platformEnabled(cfgForStats, pf)) todaySent += 1;
  }

  /* ---- 任务维度（现有口径：任务数量与方向 Top 仍按 taskRuns） ---- */
  const runStatusMap = new Map<string, number>();
  const directionMap = new Map<string, number>();
  taskRuns.forEach((r) => {
    const st = String(r?.status || 'pending');
    runStatusMap.set(st, (runStatusMap.get(st) || 0) + 1);
    const name = String(r?.directionName || '').trim();
    if (name) directionMap.set(name, (directionMap.get(name) || 0) + 1);
  });

  // 与上面的 todaySent 同源：分母只累加**已启用**平台，分子亦然（见 todaySent 处注释）。
  const dailyTarget = Math.max(1, effectiveDailyCap(cfgForStats));

  const snapshot: StatsSnapshot = {
    range,
    generatedAt: now,
    windowStart,
    windowEnd,
    hasData: pending.length > 0 || taskRuns.length > 0,

    total,
    counts,
    sent: counts.sent,
    failed: counts.failed,
    skippedIgnored: counts.skipped + counts.ignored,
    waiting: WAITING_STATUSES.reduce((s, k) => s + counts[k], 0),
    rejected: counts.rejected,
    opened: counts.opened,

    decisions,
    decisionTotal: decisions.recommend + decisions.cautious + decisions.reject,
    analyzed,
    scored,
    analysisCoverage: rate(analyzed, total) ?? 0,
    avgScore: scored > 0 ? scoreSum / scored : null,
    scoreBands: { high: scoreHigh, mid: scoreMid, low: scoreLow, none: scoreNone, total: scoreHigh + scoreMid + scoreLow + scoreNone },
    recommendRate: rate(decisions.recommend, decisions.recommend + decisions.cautious + decisions.reject),
    highScoreRate: scored > 0 ? scoreHigh / scored : null,
    fitLevels,
    dimensionAvg: {
      skill: dimCounts.skill > 0 ? Math.round(dimSums.skill / dimCounts.skill) : null,
      direction: dimCounts.direction > 0 ? Math.round(dimSums.direction / dimCounts.direction) : null,
      experience: dimCounts.experience > 0 ? Math.round(dimSums.experience / dimCounts.experience) : null,
      education: dimCounts.education > 0 ? Math.round(dimSums.education / dimCounts.education) : null,
      salary: dimCounts.salary > 0 ? Math.round(dimSums.salary / dimCounts.salary) : null,
      location: dimCounts.location > 0 ? Math.round(dimSums.location / dimCounts.location) : null,
    },
    topStrengths: topN(strengthMap, 5),
    topCautions: topN(cautionMap, 5),

    todaySent,
    dailyTarget,
    goalPct: Math.min(100, Math.round((todaySent / dailyTarget) * 100)),

    successRate: rate(counts.sent, counts.sent + counts.failed),

    funnel: {
      discovered: total,
      sent: counts.sent,
      opened: counts.opened,
      replied,
      // 来自 progressStage（已约面 / 已面试 / 已获 Offer）。旧数据无该字段时为 0，
      // 属「暂无记录」而非「没有面试」—— 页面提示已注明来源。
      interviewCount: interviews,
      replyRate: rate(replied, counts.sent),
      openRate: rate(counts.opened, counts.sent),
    },

    progressStages: {
      counts: progressCounts,
      unknown: Math.max(0, total - progressMarked),
      total,
      marked: progressMarked,
    },

    attribution: {
      byFitLevel: toAttrRows(fitAttrAcc, FIT_ATTR_ORDER),
      byPlatform: toAttrRows(platformAttrAcc),
      // 分母口径：已投递总数（含没有分析结果、无法归档的岗位）
      sampleTotal: counts.sent,
      minSample: ATTRIBUTION_MIN_SAMPLE,
    },

    companyTop: topN(companyMap, 8),
    cityTop: topN(cityMap, 8),
    directionTop: topN(directionMap, 8),
    platformCross: toCrossRows(platformAcc),
    directionCross: toCrossRows(directionAcc),
    runStatus: [...runStatusMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, value]) => ({ key, label: taskStatusLabel(key), value })),
    taskTotal: taskRuns.length,
    platformCount: platformAcc.size,
    directionCount: selectedDirectionItems(input.directionPlan).length,

    trend: buckets.map((b, i) => ({
      key: b.key,
      label: b.label,
      fullLabel: b.fullLabel,
      added: trendAdded[i],
      sent: trendSent[i],
      analyzed: trendAnalyzed[i],
      avgScore: trendAnalyzed[i] > 0 ? trendScoreSum[i] / trendAnalyzed[i] : null,
    })),
    trendGranularity,

    notes: buildNotes(range, trendGranularity),
  };

  return snapshot;
}

function buildNotes(range: StatsRangeMeta, gran: TrendGranularity): string[] {
  const granText = gran === 'day' ? '按天' : gran === 'week' ? '按周' : '按月';
  return [
    `岗位指标按「加入时间」落在「${range.label}」范围内统计。`,
    `趋势${granText}归桶：「新增」按加入日期、「已投递」按投递成功时间，两者归桶依据不同。`,
    '「今日目标」按投递成功时间统计今日已投递数，与每日投递上限同口径，不随时间范围变化。',
    '平均匹配分只统计已有 AI 分数的岗位，未分析岗位不计入分母。',
    '投递漏斗「已回复」按 AI 跟聊回复成功时间（replySentAt）计数，已回复条目仍属「已投递」；',
    '「面试」按求职进展（progressStage）为已约面 / 已面试 / 已获 Offer 的岗位数统计；进展缺失的旧数据归「未标记」。',
    `投递归因只统计「已投递」岗位，回复率 = 收到 HR 任何回复（含拒绝）/ 已投递；样本少于 ${ATTRIBUTION_MIN_SAMPLE} 条的分组仅供参考。`,
  ];
}

/* ============================ 展示辅助（页面/PDF 共用） ============================ */

/**
 * 投递成功率（百分比）：成功 / (成功 + 失败)。
 * - **累计**口径：分子分母都取自同一份累计计数（Stats.sent / Stats.failed），量纲一致，恒 ≤100%。
 * - 分母**不含** skipped：已关闭岗位、外部网申、人工忽略都不是「投递失败」，算进去会把成功率压低。
 * - 一次都没投过（分母 0）→ 0，不返回 NaN。
 * 首页指标卡用它；不要在页面里再写一遍 `sent / pending.length` 那种「一天的事件 ÷ 整条队列」——
 * 那样能算出 >100%，与用户理解的「成功率」也不是一回事。
 */
export function deliverySuccessRate(sent: number, failed: number): number {
  const s = Math.max(0, Number(sent) || 0);
  const f = Math.max(0, Number(failed) || 0);
  return pct(s, s + f);
}

export function pct(value: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((value / denominator) * 100);
}

export function formatRate(r: number | null): string {
  return r === null ? '—' : `${Math.round(r * 100)}%`;
}

export function formatScore(s: number | null): string {
  return s === null ? '—' : s.toFixed(1);
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function rangeText(snapshot: StatsSnapshot): string {
  if (snapshot.range.days === null) {
    const hasAny = snapshot.total > 0 || snapshot.trend.some((b) => b.added > 0 || b.sent > 0);
    return hasAny ? `全部（${fmtDate(snapshot.windowStart)} 起）` : '全部';
  }
  return `${fmtDate(snapshot.windowStart)} ~ ${fmtDate(snapshot.windowEnd)}`;
}
