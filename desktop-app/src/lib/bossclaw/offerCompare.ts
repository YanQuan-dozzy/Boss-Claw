// Offer 对比与决策矩阵（P2-1）—— 多份 offer 的结构化比较 + 薪资表述核对
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P2-1）：
//   拿到多个 offer 时，用户只能开表格手算：base / 奖金 / 股权 / 签字费口径混在一起，
//   通勤与加班强度这些「隐形成本」完全没进比较；HR 口头承诺与书面 offer 的差异也没有对照工具。
//
// 设计口径（唯一权威）：
//   1. **纯计算，不做判断**：本模块只算「按你给的权重谁分高」，不替用户下结论，也不预测涨薪 / 期权价值。
//   2. **权重归一化**：用户可能填 40/15/15/20/10 这类「看起来是百分数但不是」的整数，
//      一律按比例归一化（和 = 1）；全 0 时回落到默认权重 —— 否则综合分会全为 0，看着像 bug。
//   3. **相对评分，不是绝对分**：各维度在**本次参与比较的 offer 之间**做 min-max 归一，
//      所以「80 分」只表示「在这几份里偏好」。跨批次比较没有意义，别拿它当绝对指标。
//   4. **薪资表述核对只做数字对照，差异必须引用原文**：任一侧缺原文或缺数字 → 判「无法核对」，
//      **绝不推断**（不猜「他说的是总包还是月薪」）。这是「不编造」红线在对比场景的延伸。
//
// 回归：scripts/offer-compare-regression.mjs
import type { OfferEntry, OfferWeights } from './types';

export const DEFAULT_OFFER_WEIGHTS: OfferWeights = {
  pay: 0.4,
  commute: 0.15,
  overtime: 0.15,
  growth: 0.2,
  stability: 0.1,
};

export const OFFER_WEIGHT_META: { key: keyof OfferWeights; label: string; hint: string }[] = [
  { key: 'pay', label: '薪资', hint: '按年总包（base×12 + 年终 + 签字费 + 股权折算）在本次 offer 之间相对比较' },
  { key: 'commute', label: '通勤', hint: '按单程通勤分钟数反向计分：越短越高' },
  { key: 'overtime', label: '加班强度', hint: '1 = 基本不加班，5 = 常态 996；越低越高' },
  { key: 'growth', label: '成长性', hint: '1-5 主观打分：业务前景、技术挑战、直属领导' },
  { key: 'stability', label: '稳定性', hint: '1-5 主观打分：公司经营状况、裁员风险' },
];

/** 年现金（K）：base×12 + base×年终月数 + 签字费（一次性，只算第一年） */
export function annualCashK(o: Pick<OfferEntry, 'baseMonthlyK' | 'bonusMonths' | 'signOnK'>): number {
  const base = num(o?.baseMonthlyK);
  const months = num(o?.bonusMonths);
  const signOn = num(o?.signOnK);
  return round1(base * 12 + base * months + signOn);
}

/** 年总包（K）：年现金 + 股权年折算 */
export function annualTotalK(o: Pick<OfferEntry, 'baseMonthlyK' | 'bonusMonths' | 'signOnK' | 'equityYearlyK'>): number {
  return round1(annualCashK(o) + num(o?.equityYearlyK));
}

/** 年通勤小时：单程分钟 × 2 × 每月 22 天 × 12 个月 */
export function commuteHoursPerYear(o: Pick<OfferEntry, 'commuteMin'>): number {
  return round1((num(o?.commuteMin) * 2 * 22 * 12) / 60);
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 权重归一化：全 0 / 非法 → 回落到默认权重（不许让综合分全变 0） */
export function normalizeWeights(w?: Partial<OfferWeights> | null): OfferWeights {
  const src = w || {};
  const raw: OfferWeights = {
    pay: num(src.pay), commute: num(src.commute), overtime: num(src.overtime),
    growth: num(src.growth), stability: num(src.stability),
  };
  const sum = raw.pay + raw.commute + raw.overtime + raw.growth + raw.stability;
  if (sum <= 0) return { ...DEFAULT_OFFER_WEIGHTS };
  return {
    pay: raw.pay / sum,
    commute: raw.commute / sum,
    overtime: raw.overtime / sum,
    growth: raw.growth / sum,
    stability: raw.stability / sum,
  };
}

export interface OfferRow {
  id: string;
  company: string;
  title: string;
  annualCashK: number;
  annualTotalK: number;
  /** 月均（年总包 / 12，K） */
  monthlyAvgK: number;
  commuteHoursPerYear: number;
  /** 各维度相对分（0-100，本次 offer 之间） */
  sub: { pay: number; commute: number; overtime: number; growth: number; stability: number };
  /** 加权综合分（0-100） */
  total: number;
}

export interface OfferCompareResult {
  rows: OfferRow[];
  /** 综合分最高的 offer id（并列时取先出现的；空数据为 null） */
  bestId: string | null;
  /** 归一化后的权重（UI 要显示"权重和已按比例归一"） */
  weights: OfferWeights;
}

function scaleUp(v: number, min: number, max: number): number {
  if (max <= min) return 100; // 全部相同 → 没有偏好差异，给满分避免"人人 0 分"
  return ((v - min) / (max - min)) * 100;
}

function scaleDown(v: number, min: number, max: number): number {
  if (max <= min) return 100;
  return ((max - v) / (max - min)) * 100;
}

/** 1-5 主观分 → 0-100 */
function scaleLevel(v: number): number {
  const n = Math.max(1, Math.min(5, Number(v) || 1));
  return ((n - 1) / 4) * 100;
}

/**
 * 计算决策矩阵。
 * @param offers 至少一项才有意义；空数组返回空结果（不崩）
 */
export function compareOffers(offers: OfferEntry[] | null | undefined, weights?: Partial<OfferWeights> | null): OfferCompareResult {
  const list = Array.isArray(offers) ? offers.filter((o) => o && o.id) : [];
  const w = normalizeWeights(weights);
  if (list.length === 0) return { rows: [], bestId: null, weights: w };

  const totals = list.map((o) => annualTotalK(o));
  const commutes = list.map((o) => num(o.commuteMin));
  const payMin = Math.min(...totals);
  const payMax = Math.max(...totals);
  const cMin = Math.min(...commutes);
  const cMax = Math.max(...commutes);

  const rows: OfferRow[] = list.map((o, i) => {
    const total = totals[i];
    const sub = {
      pay: scaleUp(total, payMin, payMax),
      // 通勤越短越好 → 反向
      commute: scaleDown(commutes[i], cMin, cMax),
      overtime: scaleLevel(6 - Math.max(1, Math.min(5, Number(o.overtimeLevel) || 3))),
      growth: scaleLevel(o.growth),
      stability: scaleLevel(o.stability),
    };
    const score = sub.pay * w.pay + sub.commute * w.commute + sub.overtime * w.overtime
      + sub.growth * w.growth + sub.stability * w.stability;
    return {
      id: o.id,
      company: String(o.company || '未命名公司'),
      title: String(o.title || ''),
      annualCashK: annualCashK(o),
      annualTotalK: total,
      monthlyAvgK: round1(total / 12),
      commuteHoursPerYear: commuteHoursPerYear(o),
      sub,
      total: Math.round(score * 10) / 10,
    };
  });

  let bestId: string | null = null;
  let bestScore = -1;
  for (const r of rows) {
    if (r.total > bestScore) { bestScore = r.total; bestId = r.id; }
  }
  return { rows, bestId, weights: w };
}

/* ============================ 薪资表述核对 ============================ */

export type ClaimStatus = 'match' | 'diff' | 'unverifiable';

export interface ClaimCheck {
  offerId: string;
  status: ClaimStatus;
  /** 差异（口头 − 书面，K/月）；无法核对为 null */
  deltaK: number | null;
  /** 口头承诺原文（**差异必须能引用**） */
  claimText: string;
  /** 书面 offer 原文 */
  writtenText: string;
  /** 结论文案（面向用户，含差异说明） */
  message: string;
}

/** 差异阈值（K/月）：小于 0.1K 视为一致，避免浮点误差被报成差异 */
export const CLAIM_DIFF_EPSILON = 0.1;

/**
 * 核对一份 offer 的「口头承诺 vs 书面 offer」。
 *
 * **不做任何推断**：任一侧缺原文或数字 → `unverifiable`，并明确告诉用户去补什么，
 * 绝不根据文本猜「他说的是月薪还是总包」。
 */
export function checkSalaryClaim(offer: Pick<OfferEntry, 'id' | 'claim' | 'written'> | null | undefined): ClaimCheck {
  const offerId = String(offer?.id || '');
  const claimText = String(offer?.claim?.text || '').trim();
  const writtenText = String(offer?.written?.text || '').trim();
  const claimK = Number(offer?.claim?.monthlyK);
  const writtenK = Number(offer?.written?.monthlyK);

  const base: ClaimCheck = { offerId, status: 'unverifiable', deltaK: null, claimText, writtenText, message: '' };

  if (!claimText || !writtenText) {
    return {
      ...base,
      message: `缺少${!claimText ? '口头承诺' : '书面 offer'}原文，无法核对（不做推断，请把原话贴进来）`,
    };
  }
  if (!Number.isFinite(claimK) || claimK <= 0 || !Number.isFinite(writtenK) || writtenK <= 0) {
    return { ...base, message: '任一侧没有填月薪数字，无法做数值对照（可只保留原文人工比对）' };
  }
  // 用**未取整**的原始差值做阈值判断，取整只用于展示 ——
  // 否则 0.05K 会先被四舍五入成 0.1 再和阈值比较，浮点噪声被误报成「有差异」。
  const raw = claimK - writtenK;
  if (Math.abs(raw) < CLAIM_DIFF_EPSILON) {
    return { ...base, status: 'match', deltaK: 0, message: `口头与书面一致（均为 ${writtenK}K/月）` };
  }
  const delta = Math.round(raw * 10) / 10;
  return {
    ...base,
    status: 'diff',
    deltaK: delta,
    message: `口头比书面${delta > 0 ? '高' : '低'} ${Math.abs(delta)}K/月：口头「${claimText}」／书面「${writtenText}」——请以书面为准并要求补书面确认`,
  };
}

/** 批量核对（UI 表格直接用） */
export function checkAllClaims(offers: OfferEntry[] | null | undefined): ClaimCheck[] {
  const list = Array.isArray(offers) ? offers : [];
  return list.map((o) => checkSalaryClaim(o));
}

/** 差异项数量（有差异才需要在 UI 上高亮，避免满屏红字） */
export function countClaimDiffs(checks: ClaimCheck[] | null | undefined): number {
  return (Array.isArray(checks) ? checks : []).filter((c) => c.status === 'diff').length;
}
