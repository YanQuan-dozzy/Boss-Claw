// notify-quiet-regression.mjs —— 免打扰时段 + 情商规则的判定断言
//
// 两件都在「静默出错」这一侧：
//   · 免打扰写错 → 要么半夜照弹（用户以为开了）、要么白天全静音（用户以为坏了）；
//   · 情商规则写错 → AI 回出争辩/重复自我介绍，且没有任何报错，只能靠人发现。
// 所以这里锁纯函数边界 + 提示词/自检的接线。
//
// 用法：node scripts/notify-quiet-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-quiet-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { parseHm, quietWindow } from './src/lib/quietHours.ts';",
        "export { checkReplyEtiquette, REPLY_ARGUE_PATTERN, REPLY_SELF_INTRO_PATTERN } from './src/lib/bossclaw/greetings.ts';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const M = require(outfile);

  /* ---------- ① 时间解析 ---------- */
  eq("'22:00' → 1320", M.parseHm('22:00'), 1320);
  eq("'08:00' → 480", M.parseHm('08:00'), 480);
  eq("'8:05' 允许单位数小时", M.parseHm('8:05'), 485);
  eq('非法输入返回 null', M.parseHm('25:00'), null);
  eq('缺分钟返回 null', M.parseHm('22'), null);
  eq('空值返回 null', M.parseHm(''), null);

  /* ---------- ② 免打扰窗口 ---------- */
  const at = (h, m) => new Date(2026, 11, 10, h, m, 0, 0).getTime();
  const cfg = (enabled, start, end) => ({ quietHours: { enabled, start, end } });

  ok('默认关闭 → 不静默', M.quietWindow(cfg(false, '22:00', '08:00'), at(23, 0)).active === false);
  ok('未配置 → 不静默', M.quietWindow({}, at(23, 0)).active === false);
  ok('start === end 视为未配置（不做 24 小时静音）', M.quietWindow(cfg(true, '22:00', '22:00'), at(23, 0)).active === false);

  // 跨零点 22:00–08:00
  ok('22:00 整点进入静默', M.quietWindow(cfg(true, '22:00', '08:00'), at(22, 0)).active === true);
  ok('23:30 静默中', M.quietWindow(cfg(true, '22:00', '08:00'), at(23, 30)).active === true);
  ok('00:00 静默中（跨零点）', M.quietWindow(cfg(true, '22:00', '08:00'), at(0, 0)).active === true);
  ok('07:59 仍在静默', M.quietWindow(cfg(true, '22:00', '08:00'), at(7, 59)).active === true);
  ok('08:00 解除静默（边界右开）', M.quietWindow(cfg(true, '22:00', '08:00'), at(8, 0)).active === false);
  ok('21:59 未进入静默', M.quietWindow(cfg(true, '22:00', '08:00'), at(21, 59)).active === false);
  ok('中午不静默', M.quietWindow(cfg(true, '22:00', '08:00'), at(12, 0)).active === false);

  // 同日窗口 12:00–14:00
  ok('12:00 进入静默', M.quietWindow(cfg(true, '12:00', '14:00'), at(12, 0)).active === true);
  ok('14:00 解除', M.quietWindow(cfg(true, '12:00', '14:00'), at(14, 0)).active === false);
  ok('11:59 未进入', M.quietWindow(cfg(true, '12:00', '14:00'), at(11, 59)).active === false);

  // endAt 语义：跨零点时必须指向「明天早上」，不是「今天晚上」
  const q1 = M.quietWindow(cfg(true, '22:00', '08:00'), at(23, 0));
  const end1 = new Date(q1.endAt);
  ok('跨零点 endAt = 次日 08:00', q1.endAt > at(23, 0) && end1.getHours() === 8 && end1.getDate() === 11);
  const q2 = M.quietWindow(cfg(true, '22:00', '08:00'), at(2, 0));
  ok('凌晨 endAt = 当天 08:00', new Date(q2.endAt).getHours() === 8 && new Date(q2.endAt).getDate() === 10);
  const q3 = M.quietWindow(cfg(true, '12:00', '14:00'), at(13, 0));
  ok('同日窗口 endAt = 当天 14:00', new Date(q3.endAt).getHours() === 14);
  ok('未静默时 endAt 为 null', M.quietWindow(cfg(true, '22:00', '08:00'), at(12, 0)).endAt === null);

  /* ---------- ③ 情商自检 ---------- */
  const okReply = M.checkReplyEtiquette('好的，我这周把作品集整理一份发您');
  ok('正常回复放行', okReply.ok === true, JSON.stringify(okReply));
  ok('争辩口吻被拦', M.checkReplyEtiquette('您可能误解了，我的经验其实更匹配').ok === false);
  ok('直接反驳被拦', M.checkReplyEtiquette('并不是这样，我们团队主要做的是 ToB').ok === false);
  ok('被拒后表达遗憾可以放行', M.checkReplyEtiquette('理解，感谢您的时间，方便留个联系方式吗').ok === true);
  const hist = [{ fromHr: false, text: '我是张三，后端三年经验' }, { fromHr: true, text: '有 Go 经验吗' }];
  ok('重复自我介绍被拦', M.checkReplyEtiquette('我是张三，有 Go 经验', { history: hist }).ok === false);
  ok('没说过自我介绍时不拦', M.checkReplyEtiquette('我叫张三，有 Go 经验', { history: [{ fromHr: true, text: '你好' }] }).ok === true);
  ok('只说事实不介绍自己 → 放行', M.checkReplyEtiquette('有，主要写服务端和调度', { history: hist }).ok === true);
  ok('空文本直接放行（由上层判空）', M.checkReplyEtiquette('').ok === true);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- ④ 接线 ---------- */
const notify = readFileSync(join(root, 'src/lib/notify.ts'), 'utf8');
ok('通知走免打扰判定', /quietWindow\(useSettingsStore\.getState\(\)\.config\)/.test(notify));
ok('urgent 通知穿透静默期', /if \(!opts\.urgent\)/.test(notify));
ok('风控与首次验收标记 urgent', (notify.match(/urgent: true/g) || []).length >= 2);
ok('静默期累积后合并推送（不是逐条补弹）', /flushQuietNotifications/.test(notify) && /免打扰期间有/.test(notify));

const greetings = readFileSync(join(root, 'src/lib/bossclaw/greetings.ts'), 'utf8');
ok('提示词含情商规则', /情商规则/.test(greetings));
ok('提示词要求「先接情绪」', /先接情绪/.test(greetings));
ok('提示词要求落在真实名称或数字', /真实存在的名称或数字/.test(greetings));
ok('生成后接自检（不是只写在提示词里）', /checkReplyEtiquette\(decision\.reply/.test(greetings));

const settings = readFileSync(join(root, 'src/pages/Settings.tsx'), 'utf8');
ok('设置页有免打扰开关与起止时间', /免打扰时段/.test(settings) && /quietHours/.test(settings));

const defaults = readFileSync(join(root, 'src/lib/bossclaw/defaults.ts'), 'utf8');
ok('默认关闭免打扰（不替用户决定作息）', /quietHours: \{ enabled: false/.test(defaults));

if (fails.length) {
  console.error(`\n✗ notify-quiet: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ notify-quiet: ${pass}/${pass} 项通过`);
