// 职级定位（N2，S 级小功能）：岗位要求的经验年限 vs 本人年限 → 一句话结论（平级 / 上浮 / 降级）。
//
// 设计口径：
//   · 纯函数、零依赖（只用 types），可离线回归（scripts/extension-match-regression.mjs）。
//   · 只做「年限」这一条轴的粗判，不推断职级名称（P6/P7 之类平台差异太大，猜了就是脏数据）。
//   · 信息不足时返回 verdict='unknown' 并说明缺什么，绝不硬给结论。
//   · 岗位要求年限只从 JD 正文/标题里显式写出的字样提取（如「3-5年」「5年以上」「1年以内」「应届」），
//     不从「3年规划」这类无关短语里猜。
//   · 本人年限优先取简历原文里的显式表述（「X年工作经验」），其次经历时间段跨度，最后回退画像的
//     求职经验区间（`hardConstraints.experience`，如「1-3年」取下界；「在校/应届」按 0）。
import type { JobMeta, Profile } from './types';

export type SeniorityVerdict = 'match' | 'stretch' | 'over' | 'unknown';

export interface SeniorityFit {
  /** 判定结果：平级 / 上浮（岗位要求高于本人年限，属冲刺）/ 降级（岗位要求明显低于本人年限）/ 未知 */
  verdict: SeniorityVerdict;
  /** 展示用短标签：平级 / 上浮 / 降级 / 未知 */
  label: string;
  /** 岗位要求年限下界（年） */
  requiredMin: number | null;
  /** 岗位要求年限上界（年）；「X年以上」为 99 哨兵，不直接展示 */
  requiredMax: number | null;
  /** 岗位要求原文片段（如「3-5年」） */
  requiredText: string;
  /** 本人年限（年） */
  candidateYears: number | null;
  /** 本人年限来源说明 */
  candidateSource: string;
  /** 一句话结论（可直接展示在侧栏） */
  note: string;
}

const VERDICT_LABEL: Record<SeniorityVerdict, string> = {
  match: '平级',
  stretch: '上浮',
  over: '降级',
  unknown: '未知',
};

/** 上下界跨度阈值：要求下界 ≥ 本人年限 + 2 → 上浮；≤ 本人年限 - 2 → 降级；其余为平级。 */
const STRETCH_GAP = 2;
const OVER_GAP = 2;
const MAX_REASONABLE_YEARS = 40;

function clampYears(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_REASONABLE_YEARS, n);
}

/** 从岗位标题 + JD 文本中提取要求年限；取不到返回 null。 */
export function parseRequiredYears(text: string): { min: number; max: number; raw: string } | null {
  const src = String(text || '');
  if (!src.trim()) return null;
  // 先找区间写法：3-5年 / 3~5 年 / 3至5年 / 3 到 5 年
  const range = src.match(/(\d{1,2})\s*[-–—~～至到]\s*(\d{1,2})\s*年/);
  if (range) {
    const a = clampYears(Number(range[1]));
    const b = clampYears(Number(range[2]));
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi - lo <= 15) return { min: lo, max: hi, raw: range[0].replace(/\s+/g, '') };
  }
  // 单边写法：5年以上 / 5年及以上 / 5年或以上
  const above = src.match(/(\d{1,2})\s*年(?:及|或)?以上/);
  if (above) {
    const n = clampYears(Number(above[1]));
    return { min: n, max: 99, raw: above[0].replace(/\s+/g, '') };
  }
  // 上限写法：1年以内 / 1年以下
  const below = src.match(/(\d{1,2})\s*年(?:及|或)?(?:以内|以下)/);
  if (below) {
    const n = clampYears(Number(below[1]));
    return { min: 0, max: n, raw: below[0].replace(/\s+/g, '') };
  }
  // 措辞：经验不限 / 无需经验 / 接受应届 → 0；应届生/在校 → 0
  if (/(?:经验不限|不限经验|无需经验|无须经验|不需要经验|无经验可|欢迎应届|接受应届|应届生|在校生|实习生)/.test(src)) {
    const m = src.match(/(?:经验不限|不限经验|无需经验|无须经验|不需要经验|无经验可|欢迎应届|接受应届|应届生|在校生|实习生)/);
    return { min: 0, max: 1, raw: m ? m[0] : '应届/不限' };
  }
  // 宽松兜底：只写「3年以上工作经验」「3 年经验」「3年工作经验」——要求后面紧跟经验类词
  const bare = src.match(/(\d{1,2})\s*年(?:以上)?\s*(?:工作)?经验/);
  if (bare) {
    const n = clampYears(Number(bare[1]));
    return { min: n, max: n + 2, raw: bare[0].replace(/\s+/g, '') };
  }
  return null;
}

/** 解析画像里的经验区间（如「1-3年」「3-5年」「在校/应届」「不限」「按岗位要求匹配」）。 */
function parseProfileExperience(raw: string): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/在校|应届|实习|毕业生/.test(s)) return 0;
  if (/不限|按岗位|无要求/.test(s)) return null;
  const range = s.match(/(\d{1,2})\s*[-–—~～至到]\s*(\d{1,2})\s*年/);
  if (range) {
    const a = clampYears(Number(range[1]));
    const b = clampYears(Number(range[2]));
    return Math.min(a, b);
  }
  const single = s.match(/(\d{1,2})\s*年/);
  if (single) return clampYears(Number(single[1]));
  if (/1年以内/.test(s)) return 0;
  return null;
}

/** 从简历原文显式表述取本人年限：「3年工作经验」「具有5年经验」等。 */
function yearsFromResumeText(resumeText: string): number | null {
  const t = String(resumeText || '').slice(0, 20000);
  const explicit = t.match(/(\d{1,2})\s*年(?:以上)?(?:的)?(?:工作|从业|相关|开发|研发)?经验/);
  if (explicit) return clampYears(Number(explicit[1]));
  return null;
}

/**
 * 从工作经历时间段估算年限：识别「YYYY.MM - YYYY.MM」「YYYY年M月-YYYY年M月」「YYYY-MM ~ 至今」等写法，
 * 取最早开始到最晚结束（或当前年份）的跨度，四舍五入到整年。只识别到至少一段才返回。
 */
function yearsFromDateRanges(resumeText: string): number | null {
  const t = String(resumeText || '').slice(0, 20000);
  const re = /((?:19|20)\d{2})\s*[.\-/年]\s*(\d{1,2})?\s*月?\s*(?:-|–|—|~|至|到)\s*((?:19|20)\d{2}|至今|现在|今)?\s*[.\-/年]?\s*(\d{1,2})?\s*月?/g;
  let minStart = Infinity;
  let maxEnd = -Infinity;
  let hits = 0;
  let m: RegExpExecArray | null;
  const nowYear = new Date().getFullYear();
  while ((m = re.exec(t))) {
    const sy = Number(m[1]);
    const sm = m[2] ? Number(m[2]) : 1;
    if (sy < 1980 || sy > nowYear + 1) continue;
    const start = sy + (sm >= 1 && sm <= 12 ? (sm - 1) / 12 : 0);
    let end: number;
    if (m[3] === '至今' || m[3] === '现在' || m[3] === '今') {
      end = nowYear + 0.5;
    } else if (m[3]) {
      const ey = Number(m[3]);
      const em = m[4] ? Number(m[4]) : 12;
      if (ey < sy || ey > nowYear + 1) continue;
      end = ey + (em >= 1 && em <= 12 ? em / 12 : 1);
    } else {
      continue;
    }
    if (end < start) continue;
    hits += 1;
    minStart = Math.min(minStart, start);
    maxEnd = Math.max(maxEnd, end);
  }
  if (!hits) return null;
  const span = maxEnd - minStart;
  if (!Number.isFinite(span) || span <= 0) return null;
  return clampYears(Math.round(span));
}

function resolveCandidateYears(profile: Profile | null, resumeText: string): { years: number | null; source: string } {
  const fromResume = yearsFromResumeText(resumeText);
  if (fromResume !== null) return { years: fromResume, source: '简历表述' };
  const fromDates = yearsFromDateRanges(resumeText);
  if (fromDates !== null) return { years: fromDates, source: '简历经历时间' };
  // 结构化经历条目里也可能带时间段（画像 facts.experiences 是从简历摘出的行）
  const fromFacts = yearsFromDateRanges((profile?.facts?.experiences || []).join('\n'));
  if (fromFacts !== null) return { years: fromFacts, source: '画像经历时间' };
  const fromHard = parseProfileExperience(String(profile?.hardConstraints?.experience || ''));
  if (fromHard !== null) return { years: fromHard, source: '求职条件里的经验区间' };
  return { years: null, source: '' };
}

/** 职级定位主函数：岗位要求年限 vs 本人年限 → 一句话结论。 */
export function seniorityFit(job: Pick<JobMeta, 'title' | 'description'>, profile: Profile | null, resumeText = ''): SeniorityFit {
  const req = parseRequiredYears(`${job?.title || ''}\n${job?.description || ''}`);
  const cand = resolveCandidateYears(profile, resumeText);
  const base = {
    requiredMin: req ? req.min : null,
    requiredMax: req ? req.max : null,
    requiredText: req ? req.raw : '',
    candidateYears: cand.years,
    candidateSource: cand.source,
  };
  if (!req) {
    return {
      ...base,
      verdict: 'unknown',
      label: VERDICT_LABEL.unknown,
      note: '岗位描述里没写明确的经验年限要求，无法做职级定位。',
    };
  }
  if (cand.years === null) {
    return {
      ...base,
      verdict: 'unknown',
      label: VERDICT_LABEL.unknown,
      note: `岗位要求 ${req.raw}，但画像/简历里没有可识别的本人年限，无法比较。`,
    };
  }
  const diff = req.min - cand.years;
  let verdict: SeniorityVerdict;
  if (diff >= STRETCH_GAP) verdict = 'stretch';
  else if (diff <= -OVER_GAP) verdict = 'over';
  else verdict = 'match';
  const reqText = req.max >= 99 ? `${req.min}年以上` : req.raw;
  const note =
    verdict === 'stretch'
      ? `岗位要求 ${reqText}，你约 ${cand.years} 年（${cand.source}）——要求高于当前年限，属于冲刺岗位。`
      : verdict === 'over'
        ? `岗位要求 ${reqText}，你约 ${cand.years} 年（${cand.source}）——岗位门槛低于当前年限，注意是否与职级预期匹配。`
        : `岗位要求 ${reqText}，你约 ${cand.years} 年（${cand.source}）——年限基本对得上。`;
  return { ...base, verdict, label: VERDICT_LABEL[verdict], note };
}
