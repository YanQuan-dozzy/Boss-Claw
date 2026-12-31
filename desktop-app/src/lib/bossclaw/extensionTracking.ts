import { isExternalPending, normalizeCapturedUrl } from './extensionCapture';
import type { PendingItem, TrackingClocks, TrackingEntry } from './types';

type Application = 'new' | 'ignored' | 'applied';
interface Tracking {
  starred: boolean;
  note: string;
  status: Application;
  appliedAt: number;
  appliedBy: 'page_signal' | '';
  followUp: string;
  history: TrackingEntry[];
  clocks: TrackingClocks;
}
type Request = { id: string; url: string; revision?: number; data?: Tracking };
type Reply = { id: string; missing?: true; revision?: number; data?: Tracking };
const fields = ['starred', 'note', 'status', 'followUp'] as const;
const HISTORY_LIMIT = 20;

export function externalStatus(item: PendingItem): Application {
  if (item.status === 'ignored') return 'ignored';
  return item.externalAppliedAt ? 'applied' : 'new';
}

function snapshot(p: PendingItem): Tracking {
  const status = externalStatus(p);
  return {
    starred: Boolean(p.starred), note: p.userNote || '', status,
    appliedAt: status === 'applied' ? p.externalAppliedAt || 0 : 0,
    appliedBy: status === 'applied' ? p.externalAppliedBy || '' : '',
    followUp: p.externalFollowUp || '', history: p.externalHistory || [],
    // 旧版没有字段时间。非空值优先于另一端未设置的值。
    clocks: p.trackingClocks || {
      starred: p.starred ? 1 : 0, note: p.userNote ? 1 : 0,
      status: status !== 'new' ? 1 : 0, followUp: p.externalFollowUp ? 1 : 0,
    },
  };
}

export function addTrackingEntry(item: PendingItem, text: string, now = Date.now()): TrackingEntry[] {
  const history = item.externalHistory || [];
  const at = Math.max(now, (history[0]?.at || 0) + 1);
  return [{ at, text: text.trim().slice(0, 200), origin: 'desktop' as const }, ...history].slice(0, HISTORY_LIMIT);
}

// 桌面编辑和批量星标、忽略都从这里打时间戳。接收对端快照时不能再次打戳。
export function stampTracking(old: PendingItem, next: PendingItem, now = Date.now()): PendingItem {
  if (old === next || !isExternalPending(old) || !isExternalPending(next)) return next;
  if (next.status === 'ignored' && next.externalAppliedAt) {
    next = { ...next, externalAppliedAt: undefined, externalAppliedBy: undefined };
  }
  const a = snapshot(old);
  const b = snapshot(next);
  let changed = old.externalHistory !== next.externalHistory;
  const clocks = { ...a.clocks };
  for (const key of fields) {
    if (a[key] === b[key]) continue;
    clocks[key] = Math.max(now, clocks[key] + 1);
    changed = true;
  }
  return changed ? { ...next, trackingClocks: clocks, trackingRevision: Math.max(now, (old.trackingRevision || 0) + 1) } : next;
}

function validDay(value: string) {
  if (!value) return value === '';
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

function validTracking(t: Tracking, now: number) {
  const validTime = (v: number) => Number.isSafeInteger(v) && v >= 0 && v <= now + 60_000;
  return t && typeof t.starred === 'boolean' && typeof t.note === 'string' && t.note.length <= 1000 &&
    ['new', 'ignored', 'applied'].includes(t.status) && validTime(t.appliedAt) &&
    (t.appliedBy === '' || t.appliedBy === 'page_signal') && validDay(t.followUp) &&
    fields.every(key => validTime(t.clocks?.[key])) &&
    Array.isArray(t.history) && t.history.length <= HISTORY_LIMIT && t.history.every(e =>
      e && ['desktop', 'extension'].includes(e.origin) && validTime(e.at) && e.at > 0 &&
      typeof e.text === 'string' && e.text.trim().length && e.text.length <= 200);
}

function merge(p: PendingItem, t: Tracking, now: number): PendingItem {
  const own = snapshot(p);
  const clocks = { ...own.clocks };
  let changed = false;
  // 同一字段按最后编辑时间取值，毫秒相同保留桌面值。投递时间和来源跟随状态一起变更。
  for (const key of fields) {
    if (t.clocks[key] <= clocks[key]) continue;
    if (key === 'status') {
      own.status = t.status;
      own.appliedAt = t.appliedAt || t.clocks.status;
      own.appliedBy = t.appliedBy;
    } else if (key === 'starred') own.starred = t.starred;
    else own[key] = t[key];
    clocks[key] = t.clocks[key];
    changed = true;
  }
  const entries = new Map<string, TrackingEntry>();
  for (const { origin, at, text } of [...own.history, ...t.history]) {
    const key = origin + '-' + at;
    if (!entries.has(key)) entries.set(key, { origin, at, text });
  }
  const history = [...entries.values()].sort((a, b) => b.at - a.at || a.origin.localeCompare(b.origin)).slice(0, HISTORY_LIMIT);
  if (!changed && history.length === own.history.length &&
      history.every((e, i) => e.at === own.history[i].at && e.origin === own.history[i].origin)) return p;
  return {
    ...p, starred: own.starred, userNote: own.note,
    status: own.status === 'ignored' ? 'ignored' : 'pending',
    externalAppliedAt: own.status === 'applied' ? own.appliedAt : undefined,
    externalAppliedBy: own.status === 'applied' && own.appliedBy === 'page_signal' ? 'page_signal' : undefined,
    externalFollowUp: own.followUp, externalHistory: history, trackingClocks: clocks,
    trackingRevision: Math.max(now, (p.trackingRevision || 0) + 1),
  };
}

/** 仅匹配工作台中已存在的外部链接。不存在、重复或属于站内队列时不写入也不回传。 */
export function reconcileTracking(pending: PendingItem[], input: unknown, now = Date.now()) {
  if (!Array.isArray(input) || !input.length || input.length > 50) return null;
  const requests = input as Request[];
  const seen = new Set<string>();
  for (const r of requests) {
    if (!r || typeof r.id !== 'string' || !/^ext-[a-z0-9]{1,64}$/i.test(r.id) || seen.has(r.id) ||
        typeof r.url !== 'string' || !/^https?:\/\//i.test(r.url) || r.url.length > 4096 ||
        (r.data !== undefined && !validTracking(r.data, now))) return null;
    seen.add(r.id);
  }
  const urls = new Map<string, number>();
  const ids = new Map<string, number>();
  pending.forEach((p, i) => {
    if (!isExternalPending(p) || !['pending', 'ignored'].includes(p.status) || !p.job?.url) return;
    const url = normalizeCapturedUrl(p.job.url);
    urls.set(url, urls.has(url) ? -1 : i);
    ids.set(p.id, i);
  });
  let list = pending;
  const items: Reply[] = [];
  for (const { id, url, revision, data } of requests) {
    const index = urls.get(normalizeCapturedUrl(url));
    if (index == null || index < 0 || (ids.has(id) && ids.get(id) !== index)) {
      items.push({ id, missing: true });
      continue;
    }
    const old = list[index];
    const next = data ? merge(old, data, now) : old;
    if (next !== old) {
      if (list === pending) list = pending.slice();
      list[index] = next;
    }
    const rev = next.trackingRevision || 1;
    items.push(data || revision !== rev ? { id, revision: rev, data: snapshot(next) } : { id, revision: rev });
  }
  return { pending: list, items };
}
