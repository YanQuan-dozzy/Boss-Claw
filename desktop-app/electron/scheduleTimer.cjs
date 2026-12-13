// scheduleTimer.cjs —— 定时任务的「什么时候该触发」判据（主进程持有）
//
// 为什么下沉到主进程：
//   原实现是渲染层模块级 setInterval（`src/lib/scheduler.ts`），窗口隐藏到托盘、系统休眠或
//   应用退出期间 tick 不再可靠执行，目标时刻就这么过去了 —— 用户设定的「每天 9:00 投递」
//   实质变成「应用开着且那一刻没休眠才成立」，与应用名「定时任务」不符。
//
// 分工（刻意切开，避免判据两份）：
//   · 主进程（本文件）：持有 15s 心跳、窗口判据、星期判据、去重记账、**错过补触发**；
//     到点只发事件 `jc:schedule-fire`，不执行任何业务动作（投递必须在渲染层，需要 webview/引擎）。
//   · 渲染层（src/lib/scheduler.ts）：收到事件后走原有 fireAction（全部安全守卫不变），
//     执行完回执 `jc:schedule-fired`；主进程据此决定是否记账（fired=false 允许窗口内重试）。
//
// 补触发策略（验收口径）：重开应用后，只补「上次在线 ~ 现在」之间**最近一个**已过目标时刻，
// 且最多回看 24 小时 —— 关机一周再开不会连环补 7 次投递（那才是真正的风控灾难）。
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TICK_MS = 15_000;
/** 目标时刻后的容差窗口（应对节流 / 半分钟延迟 / 主进程卡顿） */
const GRACE_MS = 90_000;
/** 补触发最多回看多久 */
const CATCHUP_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** 去重表上限（只留最近 N 个目标时刻，防文件无限增长） */
const FIRED_KEEP = 200;

let entries = [];
let timer = null;
let started = false;
let statePath = '';
/** @type {{ lastSeenAt: number, fired: Record<string, number> }} */
let state = { lastSeenAt: 0, fired: {} };
let catchUpDone = false;
let getWindow = () => null;

/* ============================ 纯判据 ============================ */

function parseMinute(t) {
  const m = String(t || '').match(/^(\d{1,2}):(\d{1,2})/);
  if (!m) return -1;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return -1;
  return h * 60 + min;
}

/** 某日 0 点 epoch + 当日分钟 → 目标时刻绝对毫秒 */
function targetMsForMinute(day, minuteOfDay) {
  const d = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  return d.getTime() + minuteOfDay * 60_000;
}

function weekdayMatches(entry, day) {
  const days = Array.isArray(entry.daysOfWeek) ? entry.daysOfWeek : [];
  if (!days.length) return true; // 空 = 每天
  return days.includes(day.getDay());
}

function firedKey(entryId, targetMs) {
  return entryId + ':' + targetMs;
}

function isFired(fired, entryId, targetMs) {
  return fired[firedKey(entryId, targetMs)] === targetMs;
}

/** 精简快照：只留判据需要的字段（渲染层传过来的整条 entry 里还有 UI 与动作参数） */
function normalizeEntries(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e.id === 'string')
    .map((e) => ({
      id: e.id,
      enabled: Boolean(e.enabled),
      time: String(e.time || ''),
      daysOfWeek: Array.isArray(e.daysOfWeek) ? e.daysOfWeek.filter((d) => Number.isInteger(d)) : [],
    }));
}

/**
 * 当前这一刻该触发的条目（窗口判据，不含补触发）。
 * 判据只看容差窗口、不要求「当前分钟 == 设定分钟」：主线程/主进程卡顿跨分钟时不能丢触发。
 */
function dueEntries(list, nowMs, fired) {
  const now = new Date(nowMs);
  const out = [];
  for (const entry of list) {
    if (!entry.enabled) continue;
    const minute = parseMinute(entry.time);
    if (minute < 0) continue;
    if (!weekdayMatches(entry, now)) continue;
    const targetMs = targetMsForMinute(now, minute);
    if (nowMs < targetMs || nowMs >= targetMs + GRACE_MS) continue;
    if (isFired(fired || {}, entry.id, targetMs)) continue;
    out.push({ entryId: entry.id, targetMs, catchUp: false });
  }
  return out;
}

/**
 * 错过补触发：`lastSeenAt`（上次在线时间）到 `now` 之间，每条任务只取**最近一个**已过目标时刻。
 * 回看上限 24h；已触发过的跳过。
 */
function catchUpEntries(list, lastSeenAt, nowMs, fired) {
  const from = Math.max(Number(lastSeenAt) || 0, nowMs - CATCHUP_LOOKBACK_MS);
  if (!from || from >= nowMs) return [];
  const out = [];
  for (const entry of list) {
    if (!entry.enabled) continue;
    const minute = parseMinute(entry.time);
    if (minute < 0) continue;
    let best = 0;
    // 从今天往回找最近一个「星期匹配且晚于 from」的目标时刻（最多看昨天）
    for (let back = 0; back <= 1; back += 1) {
      const day = new Date(nowMs);
      day.setDate(day.getDate() - back);
      if (!weekdayMatches(entry, day)) continue;
      const targetMs = targetMsForMinute(day, minute);
      if (targetMs <= from || targetMs > nowMs) continue;
      if (targetMs > best) best = targetMs;
    }
    if (!best) continue;
    if (isFired(fired || {}, entry.id, best)) continue;
    out.push({ entryId: entry.id, targetMs: best, catchUp: true });
  }
  return out;
}

/* ============================ 状态持久化 ============================ */

function loadState(dir) {
  try {
    statePath = path.join(dir, 'schedule-timer.json');
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      state = {
        lastSeenAt: Number(parsed.lastSeenAt) || 0,
        fired: parsed.fired && typeof parsed.fired === 'object' ? parsed.fired : {},
      };
    }
  } catch {
    // 首次运行 / 文件损坏：用默认值，不阻断启动
    state = { lastSeenAt: 0, fired: {} };
  }
}

let persistTimer = null;
function persistSoon() {
  if (!statePath || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, 2_000);
}

function persistNow() {
  if (!statePath) return;
  try {
    // 去重表按目标时刻裁剪（保留最近 FIRED_KEEP 条）
    const keys = Object.keys(state.fired);
    if (keys.length > FIRED_KEEP) {
      keys
        .sort((a, b) => (state.fired[a] || 0) - (state.fired[b] || 0))
        .slice(0, keys.length - FIRED_KEEP)
        .forEach((k) => { delete state.fired[k]; });
    }
    const tmp = statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, statePath);
  } catch {
    // 写失败不影响调度（下次 tick 会再试）
  }
}

/* ============================ 派发 ============================ */

function fire(item) {
  const key = firedKey(item.entryId, item.targetMs);
  if (state.fired[key] === item.targetMs) return false;
  const win = getWindow();
  if (!win || win.isDestroyed?.()) return false; // 无窗口：不记账，等下次启动补触发
  try {
    // 先记账再派发（防同窗口内 15s 重复派发）；渲染层回执 fired=false 时撤销记账重试
    state.fired[key] = item.targetMs;
    persistSoon();
    win.webContents.send('jc:schedule-fire', item);
    return true;
  } catch {
    delete state.fired[key];
    return false;
  }
}

function runTick() {
  const now = Date.now();
  try {
    if (!catchUpDone) {
      catchUpDone = true;
      if (state.lastSeenAt && state.lastSeenAt < now - 60_000) {
        const missed = catchUpEntries(entries, state.lastSeenAt, now, state.fired);
        for (const item of missed) fire(item);
      }
    }
    for (const item of dueEntries(entries, now, state.fired)) fire(item);
    state.lastSeenAt = now;
    persistSoon();
  } catch {
    // 判据异常不得让心跳停掉
  }
}

/* ============================ 对外接口 ============================ */

function startScheduleTimer(windowGetter, userDataDir) {
  if (started) return;
  started = true;
  if (typeof windowGetter === 'function') getWindow = windowGetter;
  loadState(String(userDataDir || process.cwd()));
  runTick();
  timer = setInterval(runTick, TICK_MS);
  // 不让心跳阻止进程退出
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function stopScheduleTimer() {
  started = false;
  catchUpDone = false;
  if (timer) { clearInterval(timer); timer = null; }
  persistNow();
}

function syncEntries(list) {
  entries = normalizeEntries(list);
  // 渲染层启动/改配置后会同步：此时才具备判据素材，补触发在下次 tick 执行
  if (started) runTick();
}

/** 渲染层回执：fired=false（被守卫拦下 / 已有批量沟通在跑）时撤销记账，窗口内允许重试 */
function markFired(payload) {
  const p = payload || {};
  const entryId = String(p.entryId || '');
  const targetMs = Number(p.targetMs) || 0;
  if (!entryId || !targetMs) return;
  const key = firedKey(entryId, targetMs);
  if (p.fired === false) delete state.fired[key];
  else state.fired[key] = targetMs;
  persistSoon();
}

module.exports = {
  startScheduleTimer,
  stopScheduleTimer,
  syncEntries,
  markFired,
  /** 仅回归使用：纯判据与常量 */
  __test: {
    TICK_MS, GRACE_MS, CATCHUP_LOOKBACK_MS,
    parseMinute, targetMsForMinute, weekdayMatches, normalizeEntries,
    dueEntries, catchUpEntries, firedKey,
  },
};
