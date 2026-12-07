// 结果回收时间线（P0-2）—— `progressStage` 的追加式流水
//
// 为什么要有它（docs/对标调研与优化方案-2026-12-01.md P0-2）：
//   `progressStage` 只记「现在到哪一步」，一改就覆盖 —— 于是「HR 什么时候回的」「约面 → 面试
//   隔了几天」「哪一档岗位的回复率高」这些问题一个都答不了，后续的校准 / 跟进全部没有数据前提。
//   这里补一条**只增不改**的时间线，让「结果」变成可归因的事件流。
//
// 设计口径（唯一权威）：
//   1. **不扩 PendingStatus、不扩 ProgressStage**：outcome 只是事件的容器，阶段取值沿用 ProgressStage；
//   2. **只追加、不覆盖**：同一阶段重复命中不重复追加（时间线记「发生了哪几步」，不是心跳）；
//   3. 与 `progressStage` 并存：`progressStage` 是「当前阶段快照」（可被人工改写），
//      `outcome` 是「流水」（不改写）。两者不一致时以人工标注为准，但历史事件保留；
//   4. 旧数据（只有 progressStage、没有 outcome）由 `outcomeTimeline()` 合成**一条**事件兜底，
//      不报错、不丢数据 —— 这也是统计侧唯一允许读 progressStage 的地方。
//
// 回归：scripts/outcome-attribution-regression.mjs
import { nextStageOnInterview, normalizeProgressStage } from './progressStage';
import type { OutcomeEvent, OutcomeState, PendingItem, ProgressStage } from './types';

/**
 * 时间线长度上限。超出后丢弃最早的事件（保留最近 60 步）。
 * 求职单个岗位的流程步数远小于此值；上限只为防止脏数据把持久化体积拖大。
 */
export const MAX_OUTCOME_EVENTS = 60;

const SOURCES = new Set(['auto', 'manual']);

function normalizeEvent(raw: unknown): OutcomeEvent | null {
  const o = raw as Partial<OutcomeEvent> | null | undefined;
  if (!o || typeof o !== 'object') return null;
  const stage = normalizeProgressStage(o.stage);
  if (!stage) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const source = SOURCES.has(String(o.source)) ? (String(o.source) as 'auto' | 'manual') : 'manual';
  const note = typeof o.note === 'string' && o.note.trim() ? o.note.trim().slice(0, 200) : undefined;
  return { stage, at, source, ...(note ? { note } : {}) };
}

/**
 * 归一化：接受对象 / 数组 / 脏数据；非法条目逐条丢弃（不整体失败）。
 * @returns 无有效事件时返回 null（调用方按「无时间线」处理）
 */
export function normalizeOutcomeState(raw: unknown): OutcomeState | null {
  if (!raw) return null;
  const eventsRaw = Array.isArray(raw) ? raw : (raw as Partial<OutcomeState>)?.events;
  if (!Array.isArray(eventsRaw)) return null;
  const cleaned = eventsRaw.map(normalizeEvent).filter((e): e is OutcomeEvent => e !== null);
  if (cleaned.length === 0) return null;
  cleaned.sort((a, b) => a.at - b.at);
  // 相邻同阶段去重（排序后再去重，保证「乱序写入 + 重复」两种脏数据都能收敛）
  const events: OutcomeEvent[] = [];
  for (const ev of cleaned) {
    const last = events[events.length - 1];
    if (last && last.stage === ev.stage) continue;
    events.push(ev);
  }
  const kept = events.slice(-MAX_OUTCOME_EVENTS);
  const updatedAtRaw = Number((raw as Partial<OutcomeState>)?.updatedAt);
  const updatedAt = Number.isFinite(updatedAtRaw) && updatedAtRaw > 0
    ? updatedAtRaw
    : kept[kept.length - 1].at;
  return { events: kept, updatedAt };
}

/**
 * 追加一个事件（**唯一写入入口**）。
 * - 同一阶段重复命中：原样返回（不刷新时间，避免每次跟聊都改动持久化数据）；
 * - 脏输入（阶段非法 / 时间非法）：原样返回。
 */
export function appendOutcome(prev: unknown, ev: Partial<OutcomeEvent> | null | undefined): OutcomeState | null {
  const base = normalizeOutcomeState(prev);
  const next = normalizeEvent({ ...ev, at: ev?.at ?? Date.now() });
  if (!next) return base;
  const last = base?.events[base.events.length - 1];
  if (last && last.stage === next.stage) return base;
  const events = [...(base?.events || []), next].slice(-MAX_OUTCOME_EVENTS);
  return { events, updatedAt: next.at };
}

/**
 * 读取时间线。旧数据（只有 progressStage）在这里合成一条事件，**不写回**存储。
 * @param p 岗位条目（顺带兼容 `replySentAt`，见 outcomeSummary）
 */
export function outcomeTimeline(
  p: Pick<PendingItem, 'outcome' | 'progressStage' | 'progressUpdatedAt' | 'createdAt'> | null | undefined
): OutcomeEvent[] {
  const state = normalizeOutcomeState(p?.outcome);
  if (state) return state.events;
  const stage = normalizeProgressStage(p?.progressStage);
  if (!stage) return [];
  const at = Number(p?.progressUpdatedAt) > 0 ? Number(p?.progressUpdatedAt) : Number(p?.createdAt) || 0;
  if (at <= 0) return [];
  return [{ stage, at, source: 'manual' }];
}

export interface OutcomeSummary {
  /** 当前阶段（时间线末条；无时间线为 null） */
  latest: ProgressStage | null;
  /** 首次「已回复」类事件时间（含更靠后的阶段，因为回复是它们的前置） */
  repliedAt: number | null;
  /** 首次约面时间 */
  interviewAt: number | null;
  /** 首次获 Offer 时间 */
  offerAt: number | null;
  /** 首次 HR 拒绝时间 */
  rejectedAt: number | null;
  /** 是否已回复（含拒绝：HR 表态了就是回复过） */
  replied: boolean;
  /** 是否进入面试（已约面 / 已面试 / 已获 Offer） */
  interview: boolean;
  offer: boolean;
  rejected: boolean;
}

const REPLY_STAGES: ProgressStage[] = ['replied', 'interview_scheduled', 'interviewed', 'offer', 'rejected_by_hr'];
const INTERVIEW_STAGES: ProgressStage[] = ['interview_scheduled', 'interviewed', 'offer'];

/**
 * 结果摘要（统计归因用）。`replySentAt`（AI 跟聊回复成功）也算「已回复」——
 * 它是既有的事实来源，不能因为有了时间线就把它丢掉（旧数据全靠它）。
 */
export function outcomeSummary(
  p: Pick<PendingItem, 'outcome' | 'progressStage' | 'progressUpdatedAt' | 'createdAt' | 'replySentAt'> | null | undefined
): OutcomeSummary {
  const events = outcomeTimeline(p);
  let repliedAt: number | null = null;
  let interviewAt: number | null = null;
  let offerAt: number | null = null;
  let rejectedAt: number | null = null;
  for (const ev of events) {
    if (REPLY_STAGES.includes(ev.stage)) repliedAt = repliedAt === null ? ev.at : Math.min(repliedAt, ev.at);
    if (INTERVIEW_STAGES.includes(ev.stage)) interviewAt = interviewAt === null ? ev.at : Math.min(interviewAt, ev.at);
    if (ev.stage === 'offer') offerAt = offerAt === null ? ev.at : Math.min(offerAt, ev.at);
    if (ev.stage === 'rejected_by_hr') rejectedAt = rejectedAt === null ? ev.at : Math.min(rejectedAt, ev.at);
  }
  const replySentAt = Number(p?.replySentAt) > 0 ? Number(p?.replySentAt) : null;
  if (replySentAt !== null) repliedAt = repliedAt === null ? replySentAt : Math.min(repliedAt, replySentAt);
  return {
    latest: events.length ? events[events.length - 1].stage : null,
    repliedAt,
    interviewAt,
    offerAt,
    rejectedAt,
    replied: repliedAt !== null,
    interview: interviewAt !== null,
    offer: offerAt !== null,
    rejected: rejectedAt !== null,
  };
}

/**
 * 手动标记的统一 patch：写 `progressStage` + 时间 + 追加一条 `manual` 事件。
 * `next = null`（清除）只清快照，**不动时间线** —— 历史发生过的事不该被抹掉。
 */
export function manualOutcomePatch(
  p: Pick<PendingItem, 'outcome'> | null | undefined,
  next: unknown,
  now: number = Date.now()
): Partial<PendingItem> {
  const stage = normalizeProgressStage(next);
  if (!stage) return { progressStage: undefined, progressUpdatedAt: undefined };
  return {
    progressStage: stage,
    progressUpdatedAt: now,
    outcome: appendOutcome(p?.outcome, { stage, at: now, source: 'manual' }) ?? undefined,
  };
}

/**
 * AI 跟聊的自动推进：与 `progressStage` 的「只前进」口径完全一致（规则在 progressStage.ts），
 * 这里只把**真正发生的推进**追加进时间线。
 *
 * ⚠️ 只用于跟聊的两个自动写入口：`interview_scheduled`（识别到约面）与 `rejected_by_hr`（明确拒绝）。
 * 其余阶段模型无法可靠判断（见 progressStage.ts 头注释），传进来也只会被「只前进」规则挡掉。
 */
export function autoOutcomePatch(
  p: Pick<PendingItem, 'progressStage' | 'outcome'> | null | undefined,
  stage: ProgressStage,
  now: number = Date.now(),
  note?: string
): Partial<PendingItem> {
  const cur = normalizeProgressStage(p?.progressStage);
  const next = stage === 'rejected_by_hr' ? stage : nextStageOnInterview(cur);
  if (!next || next === cur) return {};
  return {
    progressStage: next,
    progressUpdatedAt: now,
    outcome: appendOutcome(p?.outcome, { stage: next, at: now, source: 'auto', ...(note ? { note } : {}) }) ?? undefined,
  };
}
