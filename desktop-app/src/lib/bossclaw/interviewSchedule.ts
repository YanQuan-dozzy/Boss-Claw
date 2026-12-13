// interviewSchedule.ts —— 面试日程与提醒的纯函数（唯一权威）
//
// 背景：「进展阶段」只知道走到了「已约面」，但面试**什么时候**、什么形式没有任何落点：
// 用户拿到面试后仍需自己记日历，应用里翻不到；AI 跟聊识别到约面也只提示「请及时确认安排」。
// 这里补最小闭环：面试时间/方式/地点/备注存到岗位记录，界面按时间排「即将面试」，
// 并在「前一天 20:00」与「提前 1 小时」各提醒一次（同一场只提醒一次）。
//
// 口径：
//   · 时间一律用本地时区的毫秒时间戳（用户填的就是本地时间，不做时区换算）；
//   · 已提醒去重靠记录上的 `remindedDayAt` / `remindedHourAt`，纯函数只产出 patch，
//     由调用方写回（和其它状态更新一致：判定与落盘分离）。
//   · 过期（at <= now）不提醒；已过期记录保留，界面标「已过期」供回溯。
import type { PendingItem } from './types';

export type InterviewMode = 'phone' | 'video' | 'onsite' | 'unknown';

export interface InterviewPlan {
  /** 面试开始时间（本地时区毫秒时间戳） */
  at: number;
  mode: InterviewMode;
  /** 面试地点 / 会议链接（可空） */
  place?: string;
  note?: string;
  /** 前一天 20:00 那次提醒的落盘时间（存在即不再重复提醒） */
  remindedDayAt?: number;
  /** 提前 1 小时那次提醒的落盘时间 */
  remindedHourAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

export const INTERVIEW_MODE_LABEL: Record<InterviewMode, string> = {
  phone: '电话面试',
  video: '视频面试',
  onsite: '现场面试',
  unknown: '面试',
};

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** 提前多久给「马上开始」提醒 */
export const INTERVIEW_HOUR_WINDOW_MS = 60 * MINUTE;
/** 前一天提醒的钟点（本地 20:00） */
const DAY_BEFORE_HOUR = 20;

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 人类可读描述：「今天 14:00 视频面试」「明天 09:30 现场面试」「12-15 14:00 电话面试」。 */
export function describeInterview(plan: InterviewPlan | null | undefined, now = Date.now()): string {
  if (!plan || !Number.isFinite(plan.at) || plan.at <= 0) return '';
  const mode = INTERVIEW_MODE_LABEL[plan.mode] || INTERVIEW_MODE_LABEL.unknown;
  const atDay = startOfLocalDay(plan.at);
  const today = startOfLocalDay(now);
  const diffDays = Math.round((atDay - today) / DAY);
  let dayText: string;
  if (plan.at < now) {
    const ago = Math.round((now - plan.at) / DAY);
    dayText = ago <= 0 ? '今天已过' : `${ago} 天前`;
  } else if (diffDays === 0) {
    dayText = '今天';
  } else if (diffDays === 1) {
    dayText = '明天';
  } else if (diffDays === 2) {
    dayText = '后天';
  } else {
    const d = new Date(plan.at);
    dayText = `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return `${dayText} ${hhmm(plan.at)} ${mode}`;
}

/** 距面试还有多久（「3 小时 20 分钟」/「12 分钟」）；已过期为 ''。 */
export function countdownText(plan: InterviewPlan | null | undefined, now = Date.now()): string {
  if (!plan || !Number.isFinite(plan.at)) return '';
  const diff = plan.at - now;
  if (diff <= 0) return '';
  const hours = Math.floor(diff / (60 * MINUTE));
  const minutes = Math.max(0, Math.round((diff % (60 * MINUTE)) / MINUTE));
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `${days} 天 ${hours % 24} 小时`;
  }
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

/**
 * 该不该现在提醒。返回 `'hour'`（提前 1 小时，最高优先）/ `'day'`（前一天 20:00）/ null。
 * 同一场只各提醒一次；已过期不提醒。
 */
export function dueInterviewReminder(
  plan: InterviewPlan | null | undefined,
  now = Date.now(),
): 'hour' | 'day' | null {
  if (!plan || !Number.isFinite(plan.at) || plan.at <= 0) return null;
  const diff = plan.at - now;
  if (diff <= 0) return null;
  if (!plan.remindedHourAt && diff <= INTERVIEW_HOUR_WINDOW_MS) return 'hour';
  if (plan.remindedDayAt) return null;
  const days = Math.round((startOfLocalDay(plan.at) - startOfLocalDay(now)) / DAY);
  if (days !== 1) return null;
  const remindFrom = new Date(now);
  remindFrom.setHours(DAY_BEFORE_HOUR, 0, 0, 0);
  return now >= remindFrom.getTime() ? 'day' : null;
}

/** 生成「已提醒」patch（由调用方写回岗位记录）。 */
export function markInterviewReminded(
  plan: InterviewPlan,
  kind: 'hour' | 'day',
  now = Date.now(),
): InterviewPlan {
  return kind === 'hour'
    ? { ...plan, remindedHourAt: now, updatedAt: now }
    : { ...plan, remindedDayAt: now, updatedAt: now };
}

/** 提醒文案（系统通知用）。 */
export function interviewReminderText(
  plan: InterviewPlan,
  kind: 'hour' | 'day',
  jobTitle?: string,
  company?: string,
): { title: string; body: string } {
  const when = describeInterview(plan);
  const job = String(jobTitle || '').trim();
  const comp = String(company || '').trim();
  const target = job ? `${job}${comp ? ` @ ${comp}` : ''}` : (comp || '岗位');
  const tail = [plan.place, plan.note].map((x) => String(x || '').trim()).filter(Boolean).join(' · ');
  return {
    title: kind === 'hour' ? `面试 1 小时后开始：${when}` : `明天有面试：${when}`,
    body: `${target}${tail ? `\n${tail}` : ''}`,
  };
}

/** 近 N 天内即将开始的面试（按时间升序），用于任务页「即将面试」分组。 */
export function upcomingInterviews(
  items: PendingItem[] | null | undefined,
  now = Date.now(),
  withinDays = 7,
): Array<{ item: PendingItem; plan: InterviewPlan; inDays: number }> {
  const list = Array.isArray(items) ? items : [];
  const limit = now + Math.max(1, withinDays) * DAY;
  const out: Array<{ item: PendingItem; plan: InterviewPlan; inDays: number }> = [];
  for (const item of list) {
    const plan = item?.interview;
    if (!plan || !Number.isFinite(plan.at)) continue;
    if (plan.at < now || plan.at > limit) continue;
    if (item.status === 'ignored' || item.status === 'skipped') continue;
    out.push({ item, plan, inDays: Math.round((startOfLocalDay(plan.at) - startOfLocalDay(now)) / DAY) });
  }
  return out.sort((a, b) => a.plan.at - b.plan.at);
}
