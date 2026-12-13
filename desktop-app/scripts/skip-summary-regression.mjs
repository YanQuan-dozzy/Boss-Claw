// skip-summary-regression.mjs —— 「被过滤岗位汇总 + 单条放行」回归
//
// 为什么需要它：过滤器跳过原因此前只写日志（500 条环形、重启即清空），用户开了
// 外包 / 单休 / 城市反选后只看到「岗位变少了」，既不知道少了多少，也不知道能不能捞回来。
// 本脚本守两件事：
//   ①分类口径（真实打包 skipSummary.ts）：各过滤器写死的原因文案必须落到对应类目，
//     未知文案落「其它」而不是瞎猜；只统计 skipped，不误算其它状态。
//   ②接线（源码断言）：面板真的读这个汇总、放行只改状态（不新增记录）。
//
// 用法：node scripts/skip-summary-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-skip-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

try {
  const outfile = join(temporary, 'skipSummary.cjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'bossclaw', 'skipSummary.ts')],
    bundle: true, format: 'cjs', platform: 'node', outfile, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const mod = require(outfile);

  /* ---------- ① 分类口径 ---------- */
  const cases = [
    ['岗位疑似外包 / 驻场（命中「外包」），已按设置跳过', 'jobNature'],
    ['工作制度为单休（周末单休），已按设置跳过', 'jobNature'],
    ['HR 活跃度「本月活跃」不满足设定阈值「今日活跃」，已跳过', 'hrActivity'],
    ['岗位所在地「北京 朝阳区」命中「城市反选」排除规则，已跳过', 'city'],
    ['该岗位为猎头发布，已按「排除猎头」跳过', 'headhunter'],
    ['岗位要求视频面试，与设定的「仅现场」冲突，已跳过', 'interviewMode'],
    ['岗位 JD 标注截止日期 2026-11-30，已过期', 'expired'],
    ['公司「某某科技」命中公司黑名单「某某」，已跳过', 'blacklist'],
    ['岗位详情页已跳回职位列表，该岗位已被平台下线', 'closed'],
    ['页面提示「该职位已关闭」', 'closed'],
    ['AI 8 分，未达入队门槛', 'scoring'],
    ['某种全新原因（未在规则表里）', 'other'],
  ];
  for (const [reason, expected] of cases) {
    eq(`分类：${expected} ← ${reason.slice(0, 18)}`, mod.classifySkipReason(reason), expected);
  }
  eq('空原因归「其它」', mod.classifySkipReason(''), 'other');
  eq('null 原因归「其它」', mod.classifySkipReason(null), 'other');

  const mk = (id, status, error) => ({ id, status, error, job: { title: 't' + id, company: 'c' }, createdAt: 1, retryCount: 0, deliveryGreeting: '' });
  const items = [
    mk('a', 'skipped', '岗位疑似外包 / 驻场（命中「外包」），已按设置跳过'),
    mk('b', 'skipped', '工作制度为单休（周末单休），已按设置跳过'),
    mk('c', 'skipped', '工作制度为大小周（大小周），已按设置跳过'),
    mk('d', 'skipped', '岗位所在地「北京」命中「城市反选」排除规则，已跳过'),
    mk('e', 'skipped', '该岗位为猎头发布，已按「排除猎头」跳过'),
    mk('f', 'pending', ''),
    mk('g', 'sent', ''),
    mk('h', 'skipped', '某种全新原因'),
  ];
  const buckets = mod.summarizeSkipped(items);
  eq('只统计 skipped（pending/sent 不计）', mod.skippedTotal(buckets), 6);
  eq('外包 / 单休 / 大小周同属「外包 / 单休」', buckets.find((b) => b.kind === 'jobNature').count, 3);
  eq('城市桶计数', buckets.find((b) => b.kind === 'city').count, 1);
  eq('猎头桶计数', buckets.find((b) => b.kind === 'headhunter').count, 1);
  eq('未知原因落「其它」且排在最后', buckets[buckets.length - 1].kind, 'other');
  ok('空桶不出现', buckets.every((b) => b.count > 0));
  ok('桶顺序固定：岗位性质 → 活跃度 → 城市 → 猎头',
    buckets.slice(0, 4).map((b) => b.kind).join(',') === 'jobNature,city,headhunter,other');
  eq('空输入返回空数组', mod.summarizeSkipped([]).length, 0);
  eq('null 输入不炸', mod.summarizeSkipped(null).length, 0);
  eq('skippedTotal 空安全', mod.skippedTotal([]), 0);

  /* ---------- ② 接线：面板读汇总、放行只改状态 ---------- */
  const wb = readFileSync(join(root, 'src', 'pages', 'Workbench.tsx'), 'utf8');
  ok('工作台接入了汇总模块（单一权威）',
    /import \{ summarizeSkipped, skippedTotal \} from '@\/lib\/bossclaw\/skipSummary'/.test(wb));
  ok('汇总由 pending 现算（不落库、不加字段）',
    /const skipBuckets = useMemo\(\(\) => summarizeSkipped\(pending\), \[pending\]\)/.test(wb));
  ok('筛选区有「跳过汇总（N）」入口',
    /跳过汇总（\{skipCount\}）/.test(wb));
  ok('面板列出每类计数与每条依据', /被过滤岗位汇总/.test(wb) && /p\.error \|\| '（无依据记录）'/.test(wb));
  ok('放行只把状态退回待确认（不新增记录）',
    /const onReleaseSkipped = \(p: PendingItem\) => \{[\s\S]{0,600}updatePending\(p\.id, \{ status: 'pending', error: ''/.test(wb)
    && !/onReleaseSkipped[\s\S]{0,800}addPendingItem\(/.test(wb));
  ok('采集结束提示「本次过滤 N 个」（差值口径，含基线）',
    /skipBaselineRef\.current = skippedTotal\(summarizeSkipped/.test(wb)
    && /本次采集有 \$\{skippedDelta\} 个岗位被过滤/.test(wb));

  if (fails.length) {
    console.error(`\n❌ skip-summary-regression：${pass} 通过 / ${fails.length} 失败`);
    for (const f of fails) console.error('  - ' + f);
    process.exitCode = 1;
  } else {
    console.log(`✅ skip-summary-regression：${pass} 项全部通过`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
