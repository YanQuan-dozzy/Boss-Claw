// offer-compare-regression.mjs —— Offer 对比与决策矩阵（P2-1）回归断言
//
// 为什么需要它：这是一个「用户会拿它做决定」的工具，两类错误代价不对等：
//   · 算错年总包 / 通勤成本 → 用户按错的数字谈薪或搬家；
//   · 权重归一化出错 → 综合分全 0 或全 100，看着像「都差不多」，实际是 bug。
// 另外把「差异必须引用原文」钉死：缺原文就判「无法核对」，绝不能靠推断补一句「他说的是总包吧」。
//
// 用法：node scripts/offer-compare-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-offer-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { DEFAULT_OFFER_WEIGHTS, OFFER_WEIGHT_META, annualCashK, annualTotalK, commuteHoursPerYear, normalizeWeights, compareOffers, checkSalaryClaim, checkAllClaims, countClaimDiffs, CLAIM_DIFF_EPSILON } from './src/lib/bossclaw/offerCompare.ts';",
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

  const offer = (id, extra = {}) => ({
    id,
    company: `公司${id}`,
    baseMonthlyK: 20,
    bonusMonths: 3,
    equityYearlyK: 0,
    signOnK: 0,
    commuteMin: 45,
    overtimeLevel: 3,
    growth: 3,
    stability: 3,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  });

  // ===== A. 金额口径 =====
  eq('年现金 = base×12 + base×年终月数 + 签字费', M.annualCashK(offer('a', { baseMonthlyK: 20, bonusMonths: 3, signOnK: 5 })), 305);
  eq('年总包 = 年现金 + 股权年折算', M.annualTotalK(offer('a', { baseMonthlyK: 20, bonusMonths: 3, signOnK: 5, equityYearlyK: 30 })), 335);
  eq('年通勤小时 = 单程×2×22×12/60', M.commuteHoursPerYear(offer('a', { commuteMin: 60 })), 528);
  eq('脏输入（负数）按 0 处理', M.annualCashK(offer('a', { baseMonthlyK: -20 })), 0);

  // ===== B. 权重归一化 =====
  const w = M.normalizeWeights({ pay: 40, commute: 15, overtime: 15, growth: 20, stability: 10 });
  ok('百分数形态按比例归一（pay=0.4）', Math.abs(w.pay - 0.4) < 1e-9);
  eq('归一化后权重和 = 1', Math.round((w.pay + w.commute + w.overtime + w.growth + w.stability) * 1e6) / 1e6, 1);
  const zero = M.normalizeWeights({ pay: 0, commute: 0, overtime: 0, growth: 0, stability: 0 });
  eq('全 0 → 回落默认权重（不许让综合分全变 0）', zero.pay, M.DEFAULT_OFFER_WEIGHTS.pay);
  const dirty = M.normalizeWeights({ pay: -5, commute: Number.NaN });
  eq('脏权重 → 回落默认', dirty.pay, M.DEFAULT_OFFER_WEIGHTS.pay);
  const single = M.normalizeWeights({ pay: 7 });
  eq('只填一项 → 该项权重 1', single.pay, 1);
  eq('默认权重和 = 1',
    Math.round((M.DEFAULT_OFFER_WEIGHTS.pay + M.DEFAULT_OFFER_WEIGHTS.commute + M.DEFAULT_OFFER_WEIGHTS.overtime
      + M.DEFAULT_OFFER_WEIGHTS.growth + M.DEFAULT_OFFER_WEIGHTS.stability) * 1e6) / 1e6, 1);

  // ===== C. 决策矩阵 =====
  const empty = M.compareOffers([]);
  eq('空数据：没有行', empty.rows.length, 0);
  eq('空数据：bestId 为 null', empty.bestId, null);
  ok('空数据不崩且权重仍可用', empty.weights.pay > 0);
  eq('null 输入同样安全', M.compareOffers(null).rows.length, 0);

  // A：高薪、通勤远、加班多；B：低薪、通勤近、加班少
  const A = offer('A', { baseMonthlyK: 30, bonusMonths: 4, commuteMin: 90, overtimeLevel: 5, growth: 3, stability: 3 });
  const B = offer('B', { baseMonthlyK: 18, bonusMonths: 2, commuteMin: 15, overtimeLevel: 1, growth: 4, stability: 4 });

  const byPay = M.compareOffers([A, B], { pay: 100 });
  eq('权重全押薪资：高薪的 A 综合最高', byPay.bestId, 'A');
  const byCommute = M.compareOffers([A, B], { commute: 100 });
  eq('权重全押通勤：通勤近的 B 综合最高', byCommute.bestId, 'B');
  const byOvertime = M.compareOffers([A, B], { overtime: 100 });
  eq('权重全押加班：加班少的 B 综合最高', byOvertime.bestId, 'B');
  ok('不同权重确实产生不同排序（不是权重无效）', byPay.bestId !== byCommute.bestId);

  const rowA = byPay.rows.find((r) => r.id === 'A');
  const rowB = byPay.rows.find((r) => r.id === 'B');
  eq('薪资最高者相对分 100', rowA.sub.pay, 100);
  eq('薪资最低者相对分 0', rowB.sub.pay, 0);
  eq('通勤最短者相对分 100', rowB.sub.commute, 100);
  eq('加班最少者相对分 100（1 级）', rowB.sub.overtime, 100);
  eq('年总包正确（A：30×12+120=480）', rowA.annualTotalK, 480);
  eq('月均 = 年总包/12', rowA.monthlyAvgK, 40);

  const same = M.compareOffers([offer('X'), offer('Y')]);
  ok('两份完全相同时综合分相同（归一化不引入随机差异）',
    same.rows[0].total === same.rows[1].total);
  ok('相对维度相同 → 都给满分（不出现人人 0 分）',
    same.rows.every((r) => r.sub.pay === 100 && r.sub.commute === 100));
  ok('并列时 bestId 取先出现的', same.bestId === 'X');

  // ===== D. 薪资表述核对（差异必须引用原文）=====
  const matchCase = M.checkSalaryClaim(offer('A', {
    claim: { text: '转正后 20K，年终 3 个月', monthlyK: 20 },
    written: { text: '月固定工资 20000 元', monthlyK: 20 },
  }));
  eq('口头与书面一致 → match', matchCase.status, 'match');
  eq('一致时差值为 0', matchCase.deltaK, 0);

  const diffCase = M.checkSalaryClaim(offer('A', {
    claim: { text: '转正后 22K', monthlyK: 22 },
    written: { text: '月固定工资 20000 元', monthlyK: 20 },
  }));
  eq('口头高于书面 → diff', diffCase.status, 'diff');
  eq('差值 = 口头 − 书面（K/月）', diffCase.deltaK, 2);
  ok('差异结论文案引用口头原文', diffCase.message.includes('转正后 22K'));
  ok('差异结论文案引用书面原文', diffCase.message.includes('月固定工资 20000 元'));
  ok('差异结论提示「以书面为准」', diffCase.message.includes('以书面为准'));

  const noText = M.checkSalaryClaim(offer('A', { claim: { text: '', monthlyK: 22 }, written: { text: '月薪 20K', monthlyK: 20 } }));
  eq('缺口头原文 → 无法核对', noText.status, 'unverifiable');
  ok('缺原文时明说「无法核对」且不做推断', noText.message.includes('无法核对') && noText.message.includes('不做推断'));

  const noNumber = M.checkSalaryClaim(offer('A', { claim: { text: '转正后 22K', monthlyK: null }, written: { text: '月薪 20K', monthlyK: 20 } }));
  eq('缺数字 → 无法核对（不猜总包/月薪口径）', noNumber.status, 'unverifiable');

  const nearTie = M.checkSalaryClaim(offer('A', {
    claim: { text: '20K 左右', monthlyK: 20.05 },
    written: { text: '20000 元', monthlyK: 20 },
  }));
  eq('差值小于阈值（浮点误差）→ 视为一致', nearTie.status, 'match');
  ok('差异阈值是导出常量', M.CLAIM_DIFF_EPSILON > 0);

  const checks = M.checkAllClaims([
    offer('A', { claim: { text: '22K', monthlyK: 22 }, written: { text: '20K', monthlyK: 20 } }),
    offer('B', { claim: { text: '18K', monthlyK: 18 }, written: { text: '18K', monthlyK: 18 } }),
    offer('C'),
  ]);
  eq('批量核对：3 份都出结果', checks.length, 3);
  eq('差异计数只算 diff', M.countClaimDiffs(checks), 1);
  eq('没有填承诺的 offer 判「无法核对」', checks[2].status, 'unverifiable');

  // ===== E. 结构守卫 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const mod = read('src/lib/bossclaw/offerCompare.ts');
  const panel = read('src/components/OfferComparePanel.tsx');
  ok('纯本地：不调用 AI / 不读网络', !/from '\.\/llm'|callModel|cachedCallModel/.test(mod));
  ok('不引用 store / 持久化（纯函数层）', !/useDataStore|persistSafe|electronApi/.test(mod));
  ok('面板不参与投递 / 发送', !/webviewApi|platformApply|camoufox|updatePending/.test(panel));
  ok('面板只写 offers', /setOffers/.test(panel));
  ok('模块头写明「相对分，不是绝对分」', mod.includes('相对评分') || mod.includes('相对分'));
  const store = read('src/store/useDataStore.ts');
  ok('store 增加 offers 字段', /offers:\s*OfferEntry\[\]/.test(store));
  ok('store 提供 setOffers', /setOffers:\s*\(/.test(store));
  ok('统计页已挂载 Offer 对比面板', read('src/pages/Stats.tsx').includes('<OfferComparePanel'));
  eq('五个权重维度齐全', M.OFFER_WEIGHT_META.map((m) => m.key).join(','), 'pay,commute,overtime,growth,stability');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ offer-compare-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ offer-compare-regression: ${pass} 项全部通过`);
