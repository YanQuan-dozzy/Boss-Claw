// 评分校准（P1-1）—— 回答「AI 给高分的岗位，回复率真的更高吗？」
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P1-1）：
//   `matching.ts` 已有输入侧校准（本地六维锚定 AI 分、薪资幻觉校准），但没有任何机制回头验证
//   「分数 → 真实结果」这条预测关系。README 又明确「AI 分即最终分，不做跨档加权」，
//   等于把所有判断压在一次推理上、且永不修正。
//
// 设计口径（**唯一权威**）：
//   1. **只给结论，永不改分**：本模块是纯函数，不读写 store、不 import 任何持久化模块，
//      也不返回「建议分数」。校准的输出是给人看的一句话，改不改提示词由人决定。
//      （对标 career-ops 的 `calibrate`：它也只建议、从不自动改分。）
//   2. **样本不足就不说话**：低于 `minSample`（与归因共用 `ATTRIBUTION_MIN_SAMPLE`）的分组
//      不参与任何判断，UI 标「样本不足」。20 条以下的任何比例都是噪音，据此改提示词只会过拟合。
//   3. **只看档位序关系**，不看绝对数值：不同行业回复率天然不同（校招 vs 社招差几倍），
//      有意义的信号是「高分段是否比低分段更容易推进」，而不是「回复率有没有到 30%」。
//   4. 输入行序即档位序（从强到弱），由 `statsAggregate` 的 `FIT_ATTR_ORDER` 保证，
//      本模块不再自己排一遍 —— 两处排序必然漂移。
//
// 回归：scripts/calibration-regression.mjs
import type { FitLevel } from './fitLevel';

/** 输入行：与 `AttributionRow` 结构兼容（Stats 页直接把 `attribution.byFitLevel` 传进来） */
export interface CalibrationInputRow {
  key: string;
  label: string;
  sent: number;
  replied: number;
  interview?: number;
}

export interface CalibrationBucketRow {
  key: string;
  label: string;
  /** 样本（已投递数） */
  sample: number;
  replied: number;
  replyRate: number | null;
  interviewRate: number | null;
  /**
   * 相对整体的百分点差（正值 = 比整体更容易收到回复）。
   * 单位是**比例**（0.12 = 高 12 个百分点），展示层自己 ×100。
   */
  lift: number | null;
  /** 样本是否达到阈值（false 时该行不参与判断） */
  enough: boolean;
}

export type CalibrationVerdict = 'insufficient' | 'ok' | 'watch' | 'inverted';

export interface CalibrationReport {
  sampleTotal: number;
  overallReplyRate: number | null;
  minSample: number;
  buckets: CalibrationBucketRow[];
  verdict: CalibrationVerdict;
  /** 一句话结论（UI 直接显示，不需要再拼） */
  headline: string;
  findings: string[];
  /** 可执行建议（**只关于提示词/口径复核**，绝不包含「把分改成 X」） */
  suggestions: string[];
}

/**
 * 相邻档位的容差（百分点）。真实数据里相邻档差 1~3 个点是正常波动，
 * 只有**低档明显高于高档**才说明评分方向反了。5 个点是经验阈值，写在常量里便于回归锁定。
 */
export const CALIBRATION_INVERSION_TOLERANCE = 0.05;

function pctText(r: number | null): string {
  return r === null ? '—' : `${Math.round(r * 100)}%`;
}

function rate(numerator: number, denominator: number): number | null {
  if (!denominator || denominator <= 0) return null;
  return numerator / denominator;
}

/**
 * 生成校准报告。
 *
 * @param rows 档位归因行（**顺序即档位强弱序**，来自 `statsAggregate.attribution.byFitLevel`）
 * @param minSample 样本阈值（应与归因共用同一个常量）
 */
export function buildCalibration(
  rows: CalibrationInputRow[] | null | undefined,
  minSample: number
): CalibrationReport {
  const list = Array.isArray(rows) ? rows : [];
  const sampleTotal = list.reduce((s, r) => s + (Number(r?.sent) || 0), 0);
  const repliedTotal = list.reduce((s, r) => s + (Number(r?.replied) || 0), 0);
  const overallReplyRate = rate(repliedTotal, sampleTotal);
  const buckets: CalibrationBucketRow[] = list.map((r) => {
    const sample = Number(r?.sent) || 0;
    const replied = Number(r?.replied) || 0;
    const interview = Number(r?.interview) || 0;
    const replyRate = rate(replied, sample);
    return {
      key: String(r?.key || ''),
      label: String(r?.label || r?.key || '未命名档位'),
      sample,
      replied,
      replyRate,
      interviewRate: rate(interview, sample),
      lift: replyRate !== null && overallReplyRate !== null ? replyRate - overallReplyRate : null,
      enough: sample >= Math.max(1, Number(minSample) || 0),
    };
  });

  const base: CalibrationReport = {
    sampleTotal,
    overallReplyRate,
    minSample: Math.max(1, Number(minSample) || 0),
    buckets,
    verdict: 'insufficient',
    headline: '',
    findings: [],
    suggestions: [],
  };

  if (sampleTotal === 0) {
    return { ...base, headline: '还没有已投递样本，无法校准评分' };
  }
  if (sampleTotal < base.minSample) {
    return {
      ...base,
      headline: `已投递样本 ${sampleTotal} 条，少于 ${base.minSample} 条，暂不做校准判断`,
      findings: ['样本太少时任何比例都只是噪音；继续按现有口径投递，积累样本后再看。'],
    };
  }

  const usable = buckets.filter((b) => b.enough && b.replyRate !== null);
  if (usable.length === 0) {
    return {
      ...base,
      headline: `各档样本都不足 ${base.minSample} 条，暂不做校准判断`,
      findings: buckets.map((b) => `${b.label}：样本 ${b.sample} 条（不足）`),
    };
  }

  // 相邻档倒挂检测：低档明显高于高档 → 评分方向反了
  const inversions: string[] = [];
  const ordered = buckets.filter((b) => b.replyRate !== null);
  for (let i = 0; i + 1 < ordered.length; i += 1) {
    const hi = ordered[i];
    const lo = ordered[i + 1];
    if (!hi.enough || !lo.enough) continue;
    const diff = (lo.replyRate as number) - (hi.replyRate as number);
    if (diff > CALIBRATION_INVERSION_TOLERANCE) {
      inversions.push(
        `${lo.label}（${pctText(lo.replyRate)}）明显高于 ${hi.label}（${pctText(hi.replyRate)}），高 ${Math.round(diff * 100)} 个百分点`
      );
    }
  }

  const findings = buckets
    .filter((b) => b.enough && b.replyRate !== null)
    .map((b) => {
      const liftText = b.lift === null
        ? ''
        : `，${b.lift >= 0 ? '高' : '低'}于整体 ${Math.abs(Math.round(b.lift * 100))} 个百分点`;
      const ivText = b.interviewRate !== null && b.interviewRate > 0 ? `，约面率 ${pctText(b.interviewRate)}` : '';
      return `${b.label}：样本 ${b.sample} 条，回复率 ${pctText(b.replyRate)}${liftText}${ivText}`;
    });
  findings.push(`整体回复率 ${pctText(overallReplyRate)}（样本 ${sampleTotal} 条）`);
  const skipped = buckets.filter((b) => !b.enough).map((b) => b.label);
  if (skipped.length) findings.push(`样本不足未参与判断：${skipped.join('、')}`);

  let verdict: CalibrationVerdict = 'ok';
  let headline = '评分方向与真实结果一致：高分段确实更容易收到回复';
  const suggestions: string[] = [];

  if (inversions.length) {
    verdict = 'inverted';
    headline = '评分与真实结果出现倒挂：低分档比高分档更容易收到回复';
    findings.push(...inversions.map((s) => `倒挂：${s}`));
    suggestions.push('先复核评分提示词的档位定义（strong / match / cautious 的实际边界是否与你的判断一致）。');
    suggestions.push('若确认提示词没问题，再考虑调整权重；**不要**按这一次结论直接改分。');
  } else {
    const top = buckets.find((b) => b.enough && b.replyRate !== null);
    // 「最高档优势不明显」= 最高档相对整体的 lift 小于容差。
    // 注意不能写成「最高档 <= 整体」：最高档是最大值，只有全档相等时才成立，那样这条判断几乎永不触发。
    // 只有一个可用档位时没有「档位间比较」可言（lift 恒为 0），也不判 watch。
    if (usable.length >= 2 && top && top.lift !== null && top.lift < CALIBRATION_INVERSION_TOLERANCE) {
      verdict = 'watch';
      headline = '最高档没有体现出明显优势：评分没把「更合适的岗位」拉开';
      const gap = Math.abs(Math.round(top.lift * 100));
      findings.push(
        top.lift >= 0
          ? `${top.label} 回复率 ${pctText(top.replyRate)}，仅比整体高 ${gap} 个百分点`
          : `${top.label} 回复率 ${pctText(top.replyRate)}，反而比整体低 ${gap} 个百分点`
      );
      suggestions.push('观察是否「高分岗竞争也更激烈」：若连续两个统计周期都是这样，再复核评分提示词对「强匹配」的判定标准。');
    }
  }
  if (verdict !== 'inverted' && verdict !== 'watch') {
    suggestions.push('保持现有评分口径；样本继续累积后每期复核一次即可。');
  }
  suggestions.push('校准结果只用于复核评分提示词，不参与投递判定，也不会自动改动任何分数。');

  return { ...base, buckets, verdict, headline, findings, suggestions };
}

/** 档位 key → 中文（用于展示层兜底；主来源仍是传入行的 label） */
export const CALIBRATION_LEVEL_LABEL: Record<FitLevel, string> = {
  strong: '强匹配',
  match: '匹配',
  cautious: '谨慎',
  unfit: '不适配',
};
