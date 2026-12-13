// scheduler-main-regression.mjs —— 定时任务判据下沉主进程的回归
//
// 为什么需要它：定时任务从「渲染层 15s 心跳」改成「主进程判据 + 渲染层执行」后，
// 一旦判据写错，后果是**静默多投或静默不投**：窗口算错 → 同一目标时刻触发两次；
// 补触发算错 → 关机一周再开连发 7 次；去重写错 → 重启后重复跑。
// 本脚本守三件事：
//   ①判据（真实 require electron/scheduleTimer.cjs 的纯函数）：容差窗口边界、星期、去重、
//     补触发「只取最近一个 + 最多回看 24h」、非法输入不炸。
//   ②接线：主进程持有心跳并派发事件；渲染层收到事件才执行、并回执 fired。
//   ③降级：没有主进程通道时仍走本地 tick（旧 preload / 单测）。
//
// 时间一律用本地时区构造（new Date(y,m,d,h,mi)），避免 CI 时区差异假红。
//
// 用法：node scripts/scheduler-main-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const T = require(join(root, 'electron', 'scheduleTimer.cjs')).__test;

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const at = (mo, d, h, mi = 0, s = 0) => new Date(2026, mo - 1, d, h, mi, s, 0).getTime();
const entry = (over = {}) => ({ id: 'e1', enabled: true, time: '09:00', daysOfWeek: [], ...over });

/* ---------- ① 判据 ---------- */
eq('parseMinute 09:00', T.parseMinute('09:00'), 540);
eq('parseMinute 带秒截断', T.parseMinute('09:05:30'), 545);
eq('parseMinute 非法返回 -1', T.parseMinute('25:00'), -1);
eq('parseMinute 空返回 -1', T.parseMinute(''), -1);

ok('星期空数组 = 每天', T.weekdayMatches(entry(), new Date(2026, 11, 13)) === true);
ok('星期匹配（周日=0）', T.weekdayMatches(entry({ daysOfWeek: [0] }), new Date(2026, 11, 13)) === true);
ok('星期不匹配', T.weekdayMatches(entry({ daysOfWeek: [1] }), new Date(2026, 11, 13)) === false);

const target900 = at(12, 13, 9, 0);
eq('窗口起点触发', T.dueEntries([entry()], target900, {}).length, 1);
eq('窗口前 1s 不触发', T.dueEntries([entry()], target900 - 1000, {}).length, 0);
eq('窗口 +89s 仍触发', T.dueEntries([entry()], target900 + 89_000, {}).length, 1);
eq('窗口 +90s 边界不触发', T.dueEntries([entry()], target900 + 90_000, {}).length, 0);
eq('停用条目不触发', T.dueEntries([entry({ enabled: false })], target900, {}).length, 0);
eq('已触发过的目标时刻不重复', T.dueEntries([entry()], target900, { [T.firedKey('e1', target900)]: target900 }).length, 0);
eq('非法 time 不触发', T.dueEntries([entry({ time: 'nope' })], target900, {}).length, 0);
ok('返回带 entryId / targetMs / catchUp=false',
  (() => {
    const d = T.dueEntries([entry()], target900, {})[0];
    return d.entryId === 'e1' && d.targetMs === target900 && d.catchUp === false;
  })());

eq('补触发：错过 09:00 → 补一次', T.catchUpEntries([entry()], at(12, 13, 8, 0), at(12, 13, 10, 0), {}).length, 1);
eq('补触发：只补最近一个（昨天 09:00 与今天 09:00 都在范围内 → 今天）',
  T.catchUpEntries([entry()], at(12, 12, 8, 0), at(12, 13, 10, 0), {})[0].targetMs, target900);
eq('补触发：目标时刻早于上次在线 → 不补', T.catchUpEntries([entry()], at(12, 13, 9, 30), at(12, 13, 10, 0), {}).length, 0);
eq('补触发：已触发过 → 不补', T.catchUpEntries([entry()], at(12, 13, 8, 0), at(12, 13, 10, 0), { [T.firedKey('e1', target900)]: target900 }).length, 0);
eq('补触发：超 24h 只回看 24h（昨天 10:00 之后的今天 09:00 仍补）',
  T.catchUpEntries([entry()], at(12, 11, 8, 0), at(12, 13, 10, 0), {}).length, 1);
eq('lastSeenAt=0 时纯函数按 24h 回看（首次运行由调用方拦住）',
  T.catchUpEntries([entry()], 0, at(12, 13, 10, 0), {}).length, 1);
ok('首次运行不补：runTick 只在 lastSeenAt 存在时补',
  /if \(state\.lastSeenAt && state\.lastSeenAt < now - 60_000\)/.test(
    readFileSync(join(root, 'electron', 'scheduleTimer.cjs'), 'utf8')));
eq('补触发：星期不匹配不补',
  T.catchUpEntries([entry({ daysOfWeek: [1] })], at(12, 13, 8, 0), at(12, 13, 10, 0), {}).length, 0); // 12-13 是周日
eq('补触发标记 catchUp=true',
  T.catchUpEntries([entry()], at(12, 13, 8, 0), at(12, 13, 10, 0), {})[0].catchUp, true);

const norm = T.normalizeEntries([
  { id: 'a', enabled: 1, time: '09:00', daysOfWeek: [1, '2'], action: 'deliver', platforms: ['boss'] },
  { enabled: true, time: '10:00' },
  null,
]);
eq('快照只保留有 id 的条目', norm.length, 1);
ok('快照只留判据字段（动作参数不下发）',
  norm[0].id === 'a' && norm[0].enabled === true && Array.isArray(norm[0].daysOfWeek)
  && norm[0].action === undefined && norm[0].platforms === undefined);
eq('非数组输入安全', T.normalizeEntries(null).length, 0);

/* ---------- ② 接线 ---------- */
const mainSrc = readFileSync(join(root, 'electron', 'main.cjs'), 'utf8');
const preloadSrc = readFileSync(join(root, 'electron', 'preload', 'app.cjs'), 'utf8');
const schedSrc = readFileSync(join(root, 'src', 'lib', 'scheduler.ts'), 'utf8');

ok('主进程 require 调度模块', /require\('\.\/scheduleTimer\.cjs'\)/.test(mainSrc));
ok('主进程启动调度（窗口取值函数 + userData 目录）',
  /startScheduleTimer\(\(\) => mainWindow, app\.getPath\('userData'\)\)/.test(mainSrc));
ok('主进程注册快照同步与回执', /ipcMain\.on\('jc:schedule-sync'/.test(mainSrc) && /ipcMain\.on\('jc:schedule-fired'/.test(mainSrc));
ok('主进程派发事件 jc:schedule-fire', /webContents\.send\('jc:schedule-fire'/.test(readFileSync(join(root, 'electron', 'scheduleTimer.cjs'), 'utf8')));
for (const ch of ['jc:schedule-sync', 'jc:schedule-fired', 'jc:schedule-fire']) {
  ok(`白名单包含 ${ch}`, new RegExp(`'${ch}'`).test(preloadSrc));
}
ok('preload 暴露三个方法（同步 / 回执 / 订阅）',
  /scheduleSync: \(entries\)/.test(preloadSrc)
  && /scheduleFired: \(payload\)/.test(preloadSrc)
  && /onScheduleFire: \(callback\)/.test(preloadSrc));

ok('渲染层优先走主进程判据（不再本地开 interval）',
  /if \(api\?\.scheduleSync && api\?\.onScheduleFire\)[\s\S]{0,400}return stopScheduler;/.test(schedSrc)
  && /const api = bridge\(\);/.test(schedSrc));
ok('渲染层降级路径仍保留本地 tick', /tickTimer = setInterval\(tick, TICK_MS\)/.test(schedSrc));
ok('快照只同步判据字段且去重发送', /lastSyncKey/.test(schedSrc) && /daysOfWeek: Array\.isArray\(e\.daysOfWeek\)/.test(schedSrc));
ok('到点执行后回执（fired 决定主进程是否记账）', /scheduleFired\?\.\(\{ entryId: id, targetMs, fired \}\)/.test(schedSrc));
ok('补触发留日志（含已过分钟数）', /补触发：应用上次在线时错过了该目标时刻/.test(schedSrc));
ok('执行中重入时回执 false（让主进程撤销记账）', /if \(pendingRun\.has\(id\)\) \{ ack\(false\); return; \}/.test(schedSrc));
ok('任务已删/停用时按已处理记账（避免反复派发）', /if \(!entry \|\| !entry\.enabled\) \{ ack\(true\); return; \}/.test(schedSrc));

if (fails.length) {
  console.error(`\n❌ scheduler-main-regression：${pass} 通过 / ${fails.length} 失败`);
  for (const f of fails) console.error('  - ' + f);
  process.exitCode = 1;
} else {
  console.log(`✅ scheduler-main-regression：${pass} 项全部通过`);
}
