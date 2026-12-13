// interview-schedule-regression.mjs —— 面试日程与提醒回归
//
// 为什么需要它：面试时间一旦提醒错（早提醒、重复提醒、过期还提醒），用户会直接关掉通知，
// 后续风控 / 验收这类真正重要的提醒就一起被关掉了。本脚本守三件事：
//   ①判定窗口（真实打包 interviewSchedule.ts）：前一天 20:00 与提前 1 小时两个时点，
//     边界前后各测一次；同一场只提醒一次；过期不提醒；后天不误提醒。
//   ②展示文案：今天 / 明天 / 后天 / 具体日期 / 已过期；倒计时。
//   ③接线：App 每分钟检查并把「已提醒」写回记录；任务页有录入与「即将面试」分组。
//
// 全部用本地时区构造时间戳（new Date(y,m,d,h,min)），避免 CI 时区不同导致假红。
//
// 用法：node scripts/interview-schedule-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-interview-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const at = (mo, d, h, mi = 0) => new Date(2026, mo - 1, d, h, mi, 0, 0).getTime();

try {
  const outfile = join(temporary, 'interviewSchedule.cjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'bossclaw', 'interviewSchedule.ts')],
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const iv = require(outfile);

  /* ---------- ① 判定窗口 ---------- */
  const tomorrow14 = at(12, 15, 14);
  eq('前一天 19:59 不提醒（还没到 20:00）',
    iv.dueInterviewReminder({ at: tomorrow14, mode: 'video' }, at(12, 14, 19, 59)), null);
  eq('前一天 20:00 提醒 day',
    iv.dueInterviewReminder({ at: tomorrow14, mode: 'video' }, at(12, 14, 20, 0)), 'day');
  eq('day 已提醒过 → 不再提醒（同场一次）',
    iv.dueInterviewReminder({ at: tomorrow14, mode: 'video', remindedDayAt: at(12, 14, 20, 1) }, at(12, 14, 22)), null);
  eq('提前 30 分钟 → hour（优先于 day）',
    iv.dueInterviewReminder({ at: at(12, 15, 10, 30), mode: 'onsite' }, at(12, 15, 10, 0)), 'hour');
  eq('提前 61 分钟 → 不提醒',
    iv.dueInterviewReminder({ at: at(12, 15, 11, 1), mode: 'onsite' }, at(12, 15, 10, 0)), null);
  eq('hour 已提醒过 → 不再提醒',
    iv.dueInterviewReminder({ at: at(12, 15, 10, 30), mode: 'onsite', remindedHourAt: at(12, 15, 10, 5) }, at(12, 15, 10, 10)), null);
  eq('已过期不提醒', iv.dueInterviewReminder({ at: tomorrow14, mode: 'video' }, tomorrow14 + 60000), null);
  eq('后天不误提醒', iv.dueInterviewReminder({ at: at(12, 16, 14), mode: 'video' }, at(12, 14, 21)), null);
  eq('无日程返回 null', iv.dueInterviewReminder(undefined, at(12, 14, 20)), null);
  eq('无效时间戳返回 null', iv.dueInterviewReminder({ at: 0, mode: 'video' }, at(12, 14, 20)), null);

  const p1 = iv.markInterviewReminded({ at: tomorrow14, mode: 'video', createdAt: 1 }, 'day', at(12, 14, 20, 1));
  eq('day 提醒写回 remindedDayAt', p1.remindedDayAt, at(12, 14, 20, 1));
  eq('day 提醒不碰 remindedHourAt', p1.remindedHourAt, undefined);
  const p2 = iv.markInterviewReminded({ at: tomorrow14, mode: 'video', createdAt: 1 }, 'hour', at(12, 15, 13));
  eq('hour 提醒写回 remindedHourAt', p2.remindedHourAt, at(12, 15, 13));

  /* ---------- ② 展示文案 ---------- */
  ok('今天描述含「今天」', /^今天 14:00 视频面试$/.test(iv.describeInterview({ at: at(12, 15, 14), mode: 'video' }, at(12, 15, 9))),
    iv.describeInterview({ at: at(12, 15, 14), mode: 'video' }, at(12, 15, 9)));
  ok('明天描述含「明天」', /^明天 14:00 现场面试$/.test(iv.describeInterview({ at: tomorrow14, mode: 'onsite' }, at(12, 14, 9))),
    iv.describeInterview({ at: tomorrow14, mode: 'onsite' }, at(12, 14, 9)));
  ok('后天描述含「后天」', /^后天 09:30 电话面试$/.test(iv.describeInterview({ at: at(12, 17, 9, 30), mode: 'phone' }, at(12, 15, 9))));
  ok('更远的日期用 M-D', /^12-25 10:00/.test(iv.describeInterview({ at: at(12, 25, 10), mode: 'unknown' }, at(12, 15, 9))));
  ok('已过期给出「N 天前」', /天前/.test(iv.describeInterview({ at: at(12, 10, 10), mode: 'video' }, at(12, 15, 9))));
  eq('无日程描述为空', iv.describeInterview(null, Date.now()), '');
  eq('倒计时：2 小时 30 分', iv.countdownText({ at: at(12, 15, 12, 30), mode: 'video' }, at(12, 15, 10)), '2 小时 30 分钟');
  eq('倒计时：12 分钟', iv.countdownText({ at: at(12, 15, 10, 12), mode: 'video' }, at(12, 15, 10)), '12 分钟');
  eq('倒计时：已开始为空', iv.countdownText({ at: at(12, 15, 9), mode: 'video' }, at(12, 15, 10)), '');

  const text = iv.interviewReminderText({ at: tomorrow14, mode: 'video', place: '腾讯会议 123' }, 'hour', '前端工程师', '示例科技');
  ok('提前 1 小时文案说明时点', /1 小时后/.test(text.title));
  ok('提醒正文带岗位、公司、地点', /前端工程师/.test(text.body) && /示例科技/.test(text.body) && /腾讯会议 123/.test(text.body));

  /* ---------- ③ 即将面试分组 ---------- */
  const mk = (id, status, plan) => ({ id, status, interview: plan, job: { title: id, company: 'c' }, createdAt: 1, retryCount: 0, deliveryGreeting: '' });
  const items = [
    mk('soon', 'sent', { at: at(12, 15, 14), mode: 'video' }),
    mk('later', 'opened', { at: at(12, 18, 10), mode: 'onsite' }),
    mk('past', 'sent', { at: at(12, 10, 10), mode: 'video' }),
    mk('far', 'sent', { at: at(12, 30, 10), mode: 'video' }),
    mk('gone', 'ignored', { at: at(12, 16, 10), mode: 'video' }),
    mk('none', 'pending', undefined),
  ];
  const up = iv.upcomingInterviews(items, at(12, 14, 12), 7);
  eq('即将面试只含 7 天内未过期未收口的', up.map((x) => x.item.id).join(','), 'soon,later');
  eq('按时间升序', up[0].plan.at < up[1].plan.at, true);
  eq('inDays：明天=1', up[0].inDays, 1);
  eq('空输入安全', iv.upcomingInterviews(null, Date.now()).length, 0);

  /* ---------- ④ 接线 ---------- */
  const appSrc = readFileSync(join(root, 'src', 'App.tsx'), 'utf8');
  ok('App 每分钟检查并写回「已提醒」',
    /dueInterviewReminder\(plan, now\)/.test(appSrc)
    && /updatePending\(p\.id, \{ interview: markInterviewReminded/.test(appSrc)
    && /setInterval\(tick, 60_000\)/.test(appSrc));
  ok('提前 1 小时的通知穿透免打扰（urgent）', /urgent: kind === 'hour'/.test(appSrc));
  const tasksSrc = readFileSync(join(root, 'src', 'pages', 'Tasks.tsx'), 'utf8');
  ok('任务卡有「约面 / 改约」入口', /openInterview\(p\)/.test(tasksSrc) && /约面/.test(tasksSrc));
  ok('改约按新时间重新计时（清掉提醒标记）',
    /prev && prev\.at !== plan\.at[\s\S]{0,200}remindedDayAt = undefined/.test(tasksSrc));
  ok('页面有「即将面试（7 天内 N 场）」分组', /即将面试（7 天内/.test(tasksSrc));

  if (fails.length) {
    console.error(`\n❌ interview-schedule-regression：${pass} 通过 / ${fails.length} 失败`);
    for (const f of fails) console.error('  - ' + f);
    process.exitCode = 1;
  } else {
    console.log(`✅ interview-schedule-regression：${pass} 项全部通过`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
