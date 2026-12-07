// 投后跟进节奏（P1-2）—— 「投出去 N 天没回音」这件事必须有动作
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P1-2）：
//   `useAutoChatStore` 常驻巡检**已投递会话**，但只在 HR 先来消息时才动；全仓没有任何
//   「投出去 5 天没回音」的逻辑。而求职里最高 ROI 的动作之一恰恰是这条：
//   没回音不是拒绝，是淹没。
//
// 设计口径（**唯一权威**）：
//   1. **只算工作日**：周五投出、周六周日不该被算成「等了 3 天」。法定节假日没有内置日历
//      （不假装有），需要时由调用方注入 `holidays`（YYYY-MM-DD 集合），回归里已覆盖注入路径。
//   2. **三个节点**（工作日，可配置）：3 = 轻提醒（只提示，不生成任何东西）；
//      7 = 生成一条追问草稿；14 = 标记「疑似沉默」。
//   3. **只出草稿，绝不自动发送**：本模块是纯函数，不引入任何发送通道（浏览器投递接口、
//      隐身引擎、控制桥发送动作都不在此列）。发不发仍由用户在岗位上人工确认 ——
//      这是项目「不替用户决定」的红线，回归里有结构守卫。
//   4. **一旦有进展就出队**：AI 回复成功 / 求职进展到「已回复」及以后 / HR 明确拒绝 /
//      岗位已关闭 / 用户点了「不再跟进」，一律不再提醒。
//   5. **「降权」只在跟进队列内生效**：`sent` 岗位早已不在投递队列里，去动 `priority.ts`
//      的排序权重没有意义，还会破坏既有评分不变量。沉默岗位只在本队列里排到最后并灰显。
//
// 回归：scripts/followup-regression.mjs
import type { PendingItem } from './types';
import { normalizeProgressStage } from './progressStage';
import { STATUS_COLORS } from '../../theme';

/** 跟进节奏（工作日）。3 提醒 / 7 出草稿 / 14 判沉默 —— 产品口径，不是统计阈值 */
export const FOLLOWUP_DEFAULT_DAYS = { nudge: 3, draft: 7, silent: 14 } as const;

export interface FollowupOptions {
  /** 覆盖默认节奏（工作日） */
  days?: { nudge: number; draft: number; silent: number };
  /** 法定节假日（YYYY-MM-DD，本地时区）；不传 = 只跳过周末 */
  holidays?: ReadonlySet<string>;
}

/** 跟进状态：none 不需要 / nudge 轻提醒 / draft 可出草稿 / silent 疑似沉默 */
export type FollowupStage = 'none' | 'nudge' | 'draft' | 'silent';

export interface FollowupVerdict {
  stage: FollowupStage;
  /** 自「投递或上次跟进」起算的工作日数 */
  businessDays: number;
  /** 起算时间（sentAt 与 lastDoneAt 的较大者） */
  anchorAt: number;
  /** 下一个节点的节点天数（已到最后一档则为 null） */
  nextDay: number | null;
  /** 下一个节点的预计到达时间（按工作日推算；无下一档为 null） */
  nextDueAt: number | null;
  /** 是否需要提醒用户（stage !== 'none'） */
  shouldPrompt: boolean;
  /** 出队 / 未到点的原因（日志与 UI tooltip 共用） */
  reason: string;
}

export type FollowupItem = Pick<
  PendingItem,
  | 'status' | 'sentAt' | 'replySentAt' | 'progressStage' | 'hrRejectedAt'
  | 'closedDetectedAt' | 'followup'
>;

function localDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isBusinessDay(d: Date, holidays?: ReadonlySet<string>): boolean {
  const dow = d.getDay();
  if (dow === 0 || dow === 6) return false;
  return !holidays?.has(localDayKey(d.getTime()));
}

/**
 * 两个时间点之间「过了几个工作日」（不含起算当天，含结束当天）。
 * 逐日遍历，上限 400 天防脏数据死循环。
 */
export function businessDaysBetween(from: number, to: number, holidays?: ReadonlySet<string>): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  const cur = new Date(from);
  cur.setHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setHours(0, 0, 0, 0);
  let count = 0;
  for (let guard = 0; guard < 400; guard += 1) {
    cur.setDate(cur.getDate() + 1);
    if (cur.getTime() > end.getTime()) break;
    if (isBusinessDay(cur, holidays)) count += 1;
  }
  return count;
}

/** 从某天起加 N 个工作日，返回那天的 10:00（本地时区）；只用于展示「预计下次提醒」 */
export function addBusinessDays(from: number, n: number, holidays?: ReadonlySet<string>): number {
  const cur = new Date(from);
  cur.setHours(0, 0, 0, 0);
  let left = Math.max(0, Math.floor(n));
  for (let guard = 0; guard < 400; guard += 1) {
    cur.setDate(cur.getDate() + 1);
    if (!isBusinessDay(cur, holidays)) continue;
    left -= 1;
    if (left <= 0) {
      cur.setHours(10, 0, 0, 0);
      return cur.getTime();
    }
  }
  return cur.getTime();
}

/** 该岗位是否已经「有进展」，从而彻底退出跟进队列 */
export function hasProgressSignal(item: FollowupItem | null | undefined): { done: boolean; reason: string } {
  const p = item as PendingItem | null | undefined;
  if (!p) return { done: true, reason: '岗位不存在' };
  if (p.status !== 'sent') return { done: true, reason: '尚未投递成功（或已关闭 / 已跳过）' };
  if (!Number(p.sentAt)) return { done: true, reason: '缺少投递时间' };
  if (Number(p.hrRejectedAt)) return { done: true, reason: 'HR 已明确拒绝' };
  if (Number(p.replySentAt)) return { done: true, reason: '已有 HR 回复（AI 跟聊已回）' };
  if (Number(p.closedDetectedAt)) return { done: true, reason: '岗位已关闭' };
  if (Number(p.followup?.mutedAt)) return { done: true, reason: '已标记「不再跟进」' };
  const stage = normalizeProgressStage(p.progressStage);
  if (stage) return { done: true, reason: `求职进展已到「${stage}」` };
  return { done: false, reason: '' };
}

/**
 * 计算某个岗位当前处在跟进的哪一档。
 * 纯函数：同一输入必得同一输出（`now` 可注入，便于回归与「假装今天是某天」）。
 */
export function evaluateFollowup(
  item: FollowupItem | null | undefined,
  now: number = Date.now(),
  opts: FollowupOptions = {}
): FollowupVerdict {
  const days = opts.days || FOLLOWUP_DEFAULT_DAYS;
  const skip = hasProgressSignal(item);
  const sentAt = Number(item?.sentAt) || 0;
  const lastDoneAt = Number(item?.followup?.lastDoneAt) || 0;
  const anchorAt = Math.max(sentAt, lastDoneAt);
  const empty: FollowupVerdict = {
    stage: 'none',
    businessDays: 0,
    anchorAt,
    nextDay: null,
    nextDueAt: null,
    shouldPrompt: false,
    reason: skip.reason || '刚刚投递，还没到跟进节点',
  };
  if (skip.done) return empty;
  if (!(now > anchorAt)) return empty;

  const businessDays = businessDaysBetween(anchorAt, now, opts.holidays);
  const stage: FollowupStage =
    businessDays >= days.silent ? 'silent'
      : businessDays >= days.draft ? 'draft'
        : businessDays >= days.nudge ? 'nudge'
          : 'none';
  const nextDay = stage === 'none' ? days.nudge
    : stage === 'nudge' ? days.draft
      : stage === 'draft' ? days.silent
        : null;
  return {
    stage,
    businessDays,
    anchorAt,
    nextDay,
    nextDueAt: nextDay === null ? null : addBusinessDays(anchorAt, nextDay, opts.holidays),
    shouldPrompt: stage !== 'none',
    reason: stage === 'none' ? `已投递 ${businessDays} 个工作日，未到 ${days.nudge} 天提醒节点` : '',
  };
}

/**
 * 生成一条追问草稿（**纯本地模板，零 Token**；不调用 AI，也不写入打招呼语字段）。
 * 口径：只问进度 + 表示可补材料，不承诺、不催促、不打听薪资。
 */
export function buildFollowupDraft(input: {
  jobTitle?: string;
  company?: string;
  hrName?: string;
}): string {
  const title = String(input?.jobTitle || '').trim();
  const hr = String(input?.hrName || '').trim();
  const call = hr ? `${hr}您好` : '您好';
  const jobPart = title ? `「${title}」` : '该岗位';
  return `${call}，我是之前投递${jobPart}的候选人。想跟您确认一下这个岗位目前的推进情况，`
    + '如果还需要补充材料或安排沟通，我这边随时可以配合。感谢您的时间！';
}

/** 该岗位是否已有对应节点的草稿（同一节点只生成一次，避免覆盖用户改过的文本） */
export function findDraft(item: FollowupItem | null | undefined, day: number): string | null {
  const drafts = (item as PendingItem | null | undefined)?.followup?.drafts;
  if (!Array.isArray(drafts)) return null;
  const hit = drafts.find((d) => Number(d?.day) === day && String(d?.text || '').trim());
  return hit ? String(hit.text) : null;
}

/** 追加一条草稿记录（上限 3 条：draft / silent 各一条足矣，多留一条给节奏配置变化） */
export function appendDraft(
  item: FollowupItem | null | undefined,
  day: number,
  text: string,
  now: number = Date.now()
): NonNullable<PendingItem['followup']> {
  const prev = (item as PendingItem | null | undefined)?.followup || {};
  const drafts = Array.isArray(prev.drafts) ? prev.drafts.filter((d) => Number(d?.day) !== day) : [];
  drafts.push({ day, text: String(text || '').slice(0, 300), at: now });
  return { ...prev, drafts: drafts.slice(-3) };
}

/** 「已跟进」：把节奏从今天重新起算（真实跟进一次就重置 D+3/7/14） */
export function markFollowupDone(
  item: FollowupItem | null | undefined,
  now: number = Date.now()
): NonNullable<PendingItem['followup']> {
  const prev = (item as PendingItem | null | undefined)?.followup || {};
  return { ...prev, lastDoneAt: now };
}

/** 「不再跟进」：永久出队（用户明确表达过，不再打扰） */
export function muteFollowup(
  item: FollowupItem | null | undefined,
  now: number = Date.now()
): NonNullable<PendingItem['followup']> {
  const prev = (item as PendingItem | null | undefined)?.followup || {};
  return { ...prev, mutedAt: now };
}

export interface FollowupRow {
  id: string;
  jobTitle: string;
  company: string;
  platform: string;
  stage: FollowupStage;
  businessDays: number;
  sentAt: number;
  /** 已有草稿文本（没生成过为 null） */
  draft: string | null;
}

/**
 * 从队列里挑出需要跟进的岗位并排序。
 * 排序：轻提醒 → 可出草稿 → 疑似沉默（**沉默排最后 = 队列内降权**），同档按投递时间升序。
 */
export function collectFollowups(
  items: PendingItem[] | null | undefined,
  now: number = Date.now(),
  opts: FollowupOptions = {}
): FollowupRow[] {
  const list = Array.isArray(items) ? items : [];
  const order: Record<FollowupStage, number> = { nudge: 0, draft: 1, silent: 2, none: 3 };
  const rows: FollowupRow[] = [];
  for (const p of list) {
    const v = evaluateFollowup(p, now, opts);
    if (!v.shouldPrompt) continue;
    rows.push({
      id: String(p.id),
      jobTitle: String(p.job?.title || '岗位'),
      company: String(p.job?.company || ''),
      platform: String(p.job?.platform || 'boss'),
      stage: v.stage,
      businessDays: v.businessDays,
      sentAt: Number(p.sentAt) || 0,
      draft: findDraft(p, v.stage === 'silent' ? FOLLOWUP_DEFAULT_DAYS.silent : FOLLOWUP_DEFAULT_DAYS.draft),
    });
  }
  rows.sort((a, b) => order[a.stage] - order[b.stage] || a.sentAt - b.sentAt);
  return rows;
}

/** 跟进状态的展示口径（UI 与日志共用，避免各写一套文案）。语义色一律取自 theme.ts */
export const FOLLOWUP_STAGE_META: Record<Exclude<FollowupStage, 'none'>, { label: string; color: string; hint: string }> = {
  nudge: { label: '可轻提醒', color: STATUS_COLORS.info, hint: '已过 3 个工作日没回音：可以打个招呼问一句，但不必催' },
  draft: { label: '可发追问', color: STATUS_COLORS.warning, hint: '已过 7 个工作日：可复制草稿人工确认后发送（不会自动发）' },
  silent: { label: '疑似沉默', color: '#94A3B8', hint: '已过 14 个工作日：大概率已淹没，建议降低期待、把精力放到新岗位' },
};

/** 用于「预计下次提醒」的展示：只保留到天 */
export function formatFollowupDue(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 仅测试与设置页用：把时间戳换成「工作日」描述 */
export function describeFollowupDays(ts: number, now: number, opts: FollowupOptions = {}): string {
  return `${businessDaysBetween(ts, now, opts.holidays)} 个工作日`;
}
