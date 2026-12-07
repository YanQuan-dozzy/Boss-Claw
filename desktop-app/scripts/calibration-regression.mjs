// calibration-regression.mjs —— 评分校准（P1-1）回归断言
//
// 为什么需要它：校准输出的是一句给人看的结论，错了不会报错、只会误导人去改评分提示词。
// 三类必须锁死的行为：
//   1. **样本不足就不说话**（20 条以下任何比例都是噪音）；
//   2. **只判档位序关系**，不倒挂就不许说「要调权重」；
//   3. **永不改分** —— 模块是纯函数，不许碰 store、不许返回「建议分数」。
//
// 用法：node scripts/calibration-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-calibration-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { buildCalibration, CALIBRATION_INVERSION_TOLERANCE, CALIBRATION_LEVEL_LABEL } from './src/lib/bossclaw/calibration.ts';",
        "export { ATTRIBUTION_MIN_SAMPLE } from './src/lib/bossclaw/statsAggregate.ts';",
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
  const MIN = M.ATTRIBUTION_MIN_SAMPLE;

  const row = (key, label, sent, replied, interview = 0) => ({ key, label, sent, replied, interview });

  // ===== A. 空输入 =====
  const empty = M.buildCalibration([], MIN);
  eq('空输入：样本 0', empty.sampleTotal, 0);
  eq('空输入：结论 insufficient', empty.verdict, 'insufficient');
  ok('空输入：给出明确提示（不是空字符串）', empty.headline.length > 0);
  eq('空输入：档位表为空', empty.buckets.length, 0);
  ok('空输入：不崩（null 也接受）', M.buildCalibration(null, MIN).verdict === 'insufficient');

  // ===== B. 样本不足：必须闭嘴 =====
  const few = M.buildCalibration([row('strong', '强匹配', 10, 5), row('match', '匹配', 8, 2)], MIN);
  eq('样本 < 阈值：结论 insufficient', few.verdict, 'insufficient');
  ok('样本 < 阈值：提示里带「少于」与具体条数',
    few.headline.includes('少于') && few.headline.includes('18'));
  eq('样本不足：不给任何调分建议', few.suggestions.length, 0);

  const perBucketFew = M.buildCalibration(
    [row('strong', '强匹配', 10, 5), row('match', '匹配', 10, 4), row('cautious', '谨慎', 10, 3)],
    MIN
  );
  eq('总数够但各档都不足：仍判 insufficient', perBucketFew.verdict, 'insufficient');
  ok('各档都不足：说明「各档样本都不足」', perBucketFew.headline.includes('各档'));
  ok('各档都不足：逐档给出样本数', perBucketFew.findings.some((f) => f.includes('强匹配')));

  // ===== C. 方向一致（高分段回复率更高）=====
  const healthy = M.buildCalibration(
    [row('strong', '强匹配', 30, 9), row('match', '匹配', 30, 6), row('cautious', '谨慎', 30, 3)],
    MIN
  );
  eq('方向一致：结论 ok', healthy.verdict, 'ok');
  eq('整体回复率 = 总回复 / 总样本', healthy.overallReplyRate, 18 / 90);
  const hStrong = healthy.buckets[0];
  eq('强匹配档回复率', hStrong.replyRate, 9 / 30);
  eq('lift = 该档回复率 - 整体回复率', Math.round(hStrong.lift * 1000) / 1000, Math.round(((9 / 30) - (18 / 90)) * 1000) / 1000);
  ok('方向一致：结论文案说「一致」', healthy.headline.includes('一致'));
  ok('方向一致：给出整体回复率', healthy.findings.some((f) => f.includes('整体回复率')));
  ok('方向一致：建议里明确「不改分」', healthy.suggestions.some((s) => s.includes('不会自动改动任何分数')));

  // ===== D. 倒挂（低档明显高于高档）=====
  const inverted = M.buildCalibration(
    [row('strong', '强匹配', 30, 3), row('match', '匹配', 30, 6), row('cautious', '谨慎', 30, 9)],
    MIN
  );
  eq('倒挂：结论 inverted', inverted.verdict, 'inverted');
  ok('倒挂：结论文案说「倒挂」', inverted.headline.includes('倒挂'));
  ok('倒挂：findings 标出倒挂对', inverted.findings.some((f) => f.includes('倒挂')));
  ok('倒挂：建议复核提示词', inverted.suggestions.some((s) => s.includes('复核评分提示词')));
  ok('倒挂：建议里明说「不要按这一次结论直接改分」', inverted.suggestions.some((s) => s.includes('不要')));

  // 容差内不算倒挂（3.3pt < 5pt）——但「最高档优势不够」仍会判 watch，这是两件事
  const nearTie = M.buildCalibration(
    [row('strong', '强匹配', 30, 6), row('match', '匹配', 30, 7)],
    MIN
  );
  ok('相邻差 3 个百分点（容差内）：不判倒挂', nearTie.verdict !== 'inverted');
  ok('相邻差在容差内：最高档优势不够 → watch', nearTie.verdict === 'watch');
  ok('容差是导出的常量（防硬编码）', M.CALIBRATION_INVERSION_TOLERANCE > 0);

  // ===== E. 最高档优势不明显 → watch =====
  const flat = M.buildCalibration(
    [row('strong', '强匹配', 30, 6), row('match', '匹配', 30, 5)],
    MIN
  );
  eq('最高档仅高 1.7 个百分点：结论 watch', flat.verdict, 'watch');
  ok('watch：文案说「没有体现出明显优势」', flat.headline.includes('没有体现出明显优势'));
  ok('watch：建议仍不改分', flat.suggestions.every((s) => !/改成|调整为 \d|直接把分/.test(s)));

  // 只有一个可用档位时不该判 watch（没有档位间比较可言）
  const single = M.buildCalibration([row('strong', '强匹配', 40, 8)], MIN);
  eq('单档位：不判 watch', single.verdict, 'ok');

  // ===== F. 样本阈值边界 =====
  const edge = M.buildCalibration([row('strong', '强匹配', MIN, 1), row('match', '匹配', MIN - 1, 5)], MIN);
  eq('样本恰等于阈值：该档参与判断', edge.buckets[0].enough, true);
  eq('样本差 1 条：该档不参与判断', edge.buckets[1].enough, false);
  ok('未参与判断的档位在 findings 里点名', edge.findings.some((f) => f.includes('样本不足未参与判断')));

  // ===== G. 输入顺序即档位序（本模块不重新排序）=====
  const reversed = M.buildCalibration([row('cautious', '谨慎', 30, 1), row('strong', '强匹配', 30, 9)], MIN);
  eq('保持传入顺序（排序由 statsAggregate 唯一负责）',
    reversed.buckets.map((b) => b.key).join(','), 'cautious,strong');

  // ===== H. 结构守卫：永不改分 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const src = read('src/lib/bossclaw/calibration.ts');
  ok('纯函数：不引用 store / 数据层', !/useDataStore|useSettingsStore|@\/store\//.test(src));
  ok('纯函数：不引用持久化模块', !/persistSafe|electronApi|queueRepo/.test(src));
  ok('不导出任何「建议分数」字段', !/suggestedScore|nextScore|patchedScore/.test(src));
  ok('导入侧只依赖类型（FitLevel）', !/^import\s+(?!type\b)/m.test(src.replace(/^import type .*$/gm, '')));

  const statsSrc = read('src/pages/Stats.tsx');
  ok('统计页接线：调用 buildCalibration', /buildCalibration\(/.test(statsSrc));
  ok('统计页：校准卡标题存在', statsSrc.includes('评分校准'));
  ok('统计页：校准不写回 pending（只读快照）',
    !/updatePending\([^)]*calibration/.test(statsSrc));
  ok('档位中文标签兜底表覆盖四档',
    Object.keys(M.CALIBRATION_LEVEL_LABEL).join(',') === 'strong,match,cautious,unfit');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ calibration-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ calibration-regression: ${pass} 项全部通过`);
