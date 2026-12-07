// 简历独立体检（P1-3）—— 对「任何一份简历」给可量化反馈，而不只是 AI 生成时自检
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P1-3）：
//   `jobAssistant.ts` 有第二轮 reviewer（招聘方 + ATS 视角），但**只在 AI 生成定制简历这条路径上**；
//   用户导入的原始简历、手动编辑后的简历，此前没有任何可量化反馈。
//
// 设计口径（唯一权威）：
//   1. **不另写一套关键词算法**：关键词提取与三层比对全部复用 `resumeMatch.ts`
//      （`extractJdKeywords` / `analyzeJdKeywords` / `computeMatchScore`），本模块只做
//      「结构可读性 + ATS 风险 + 结论组织」这些原本不存在的能力。
//   2. **纯本地、零 Token**：不调 AI。缺失关键词只报「原文未出现」，**绝不**建议硬塞 ——
//      那会触碰项目「不虚构」红线。是否属于「表述不同」需要人工（或后续 AI 复核）判断。
//   3. **纯文本层能看见的东西才检测**：表格 / 双栏 / 文本框 / 图片文字在纯文本里不可见，
//      不用「假装检测」糊弄用户 —— 这类项统一写进 `notes` 提示自查源文件。
//   4. 时间空档只报「可能」，且必须给出月份数与起止，让用户自己判断（可能是备考 / 待业 / 未列出）。
//
// 回归：scripts/resume-checkup-regression.mjs
import type { Profile } from './types';
import {
  analyzeJdKeywords,
  computeMatchScore,
  extractJdKeywords,
  resumeHasQuantifiedEvidence,
} from './resumeMatch';

export interface KeywordCheckup {
  /** JD 关键词总数 */
  total: number;
  matched: number;
  /** 覆盖率 0-100 */
  coverageRatio: number;
  /** 加权匹配分 0-100（与定制简历评分同口径，便于横向比较） */
  score: number;
  matchedKeywords: string[];
  /** 简历未写、但职业画像里有 —— 「表述不同」最可能落在这里 */
  inProfileOnly: string[];
  /** 简历与画像都没有 —— 真实缺口（仍可能是表述差异，需人工判断） */
  completelyMissing: string[];
}

export interface ResumeSection {
  key: string;
  label: string;
  present: boolean;
  /** 是否核心模块（缺了要单独提示） */
  core: boolean;
}

export interface TimelineGap {
  /** 上一段结束（YYYY-MM） */
  from: string;
  /** 下一段开始（YYYY-MM） */
  to: string;
  months: number;
}

export interface StructureCheckup {
  wordCount: number;
  sections: ResumeSection[];
  missingSections: string[];
  missingCoreSections: string[];
  timelineGaps: TimelineGap[];
  /** 超长段落数（单段 > LONG_PARAGRAPH_CHARS 字） */
  longParagraphs: number;
  /** 分点行数（以 ·•-*、数字序号开头） */
  bulletLines: number;
  hasQuantifiedEvidence: boolean;
}

export interface AtsRisk {
  id: 'no_contact' | 'decorative_chars' | 'overlong_line' | 'no_bullets' | 'table_or_column';
  label: string;
  hit: boolean;
  detail: string;
}

export type IssueLevel = 'high' | 'medium' | 'low';

export interface CheckupIssue {
  level: IssueLevel;
  title: string;
  detail: string;
}

export interface ResumeCheckup {
  hasJd: boolean;
  keyword: KeywordCheckup | null;
  structure: StructureCheckup;
  atsRisks: AtsRisk[];
  issues: CheckupIssue[];
  /** 综合体检分 0-100（无 JD 时为结构与 ATS 分，不含关键词项） */
  score: number;
  notes: string[];
}

/** 单段超过该字数即视为「长段落」（屏幕上是一整块，HR 与 ATS 都难读） */
export const LONG_PARAGRAPH_CHARS = 120;

/** 时间空档的告警阈值（月）。小于半年通常是正常跳槽 / 学期间隔，不值得提示 */
export const TIMELINE_GAP_ALERT_MONTHS = 6;

/** 核心模块（缺了要单独提示，其余模块缺失只做低级别提醒） */
const SECTION_DEFS: { key: string; label: string; re: RegExp; core: boolean }[] = [
  { key: 'contact', label: '联系方式', re: /(?:1[3-9]\d{9}|[\w.+-]+@[\w-]+\.[\w.]+|微信|电话|手机)/, core: true },
  { key: 'education', label: '教育经历', re: /(?:教育经历|教育背景|学历|毕业院校|本科|硕士|博士|大学|学院)/, core: true },
  { key: 'experience', label: '工作/实习经历', re: /(?:工作经历|工作经验|实习经历|实习经验|任职经历|职业经历)/, core: true },
  { key: 'project', label: '项目经历', re: /(?:项目经历|项目经验|项目描述|主要项目)/, core: false },
  { key: 'skills', label: '专业技能', re: /(?:专业技能|技能清单|技术栈|技能|掌握|熟悉)/, core: true },
  { key: 'summary', label: '个人简介/自我评价', re: /(?:自我评价|个人简介|个人优势|个人总结|求职意向)/, core: false },
  { key: 'awards', label: '荣誉/证书', re: /(?:荣誉|奖项|获奖|证书|奖学金|认证)/, core: false },
];

/** 装饰性符号（ATS 解析时常被忽略，人工阅读也显花哨） */
const DECORATIVE_RE = /[■□●○◆◇★☆▶►◀◄→⇒✔✘※]/g;

/**
 * 解析「YYYY.MM – YYYY.MM / 至今」形态的时间区间。
 * 只认明确的年月，认不出的片段直接跳过（宁漏不猜）。
 */
export function parseDateRanges(text: string): { start: number; end: number | null; raw: string }[] {
  const out: { start: number; end: number | null; raw: string }[] = [];
  const src = String(text || '');
  const re = /((?:19|20)\d{2})\s*[年.\-/]\s*(\d{1,2})\s*月?\s*(?:[-–—~至到]+)\s*(?:(?:19|20)(\d{2})\s*[年.\-/]\s*(\d{1,2})\s*月?|(至今|今|现在|目前))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const y1 = Number(m[1]);
    const mo1 = Number(m[2]);
    if (!(mo1 >= 1 && mo1 <= 12)) continue;
    const start = y1 * 12 + (mo1 - 1);
    let end: number | null = null;
    if (m[3] && m[4]) {
      const y2 = 2000 + Number(m[3]);
      const mo2 = Number(m[4]);
      if (mo2 >= 1 && mo2 <= 12) end = y2 * 12 + (mo2 - 1);
    }
    // 结束早于开始 → 脏数据，跳过（不猜是不是写反了）
    if (end !== null && end < start) continue;
    out.push({ start, end, raw: m[0] });
  }
  return out;
}

function monthLabel(abs: number): string {
  const y = Math.floor(abs / 12);
  const mo = (abs % 12) + 1;
  return `${y}-${String(mo).padStart(2, '0')}`;
}

/** 检测经历之间的空档（按开始时间倒序，只看「上一段结束后 → 下一段开始前」） */
export function detectTimelineGaps(text: string, minMonths: number = TIMELINE_GAP_ALERT_MONTHS): TimelineGap[] {
  const ranges = parseDateRanges(text)
    .filter((r) => r.end !== null) // 「至今」的段没有结束点，不参与空档计算
    .sort((a, b) => (b.start - a.start));
  const gaps: TimelineGap[] = [];
  for (let i = 0; i + 1 < ranges.length; i += 1) {
    const newer = ranges[i];
    const older = ranges[i + 1];
    const olderEnd = older.end as number;
    // 重叠或包含（同一时间两段经历）→ 不是空档
    if (olderEnd >= newer.start) continue;
    const months = newer.start - olderEnd;
    if (months >= minMonths) {
      gaps.push({ from: monthLabel(olderEnd), to: monthLabel(newer.start), months });
    }
  }
  return gaps;
}

function splitBlocks(text: string): string[] {
  return String(text || '')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
}

function buildStructure(text: string): StructureCheckup {
  const src = String(text || '');
  const sections: ResumeSection[] = SECTION_DEFS.map((d) => ({
    key: d.key,
    label: d.label,
    present: d.re.test(src),
    core: d.core,
  }));
  const missingSections = sections.filter((s) => !s.present).map((s) => s.label);
  const blocks = splitBlocks(src);
  const longParagraphs = blocks.filter((b) => {
    // 多行块里每行都长才算长段落；一行一行的短句不算
    const lines = b.split(/\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length === 1 && lines[0].length > LONG_PARAGRAPH_CHARS;
  }).length;
  const bulletLines = src
    .split(/\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:[·•\-*▪◦]|\d+[.、)）]|[（(]\d+[）)])\s*\S/.test(l)).length;
  return {
    wordCount: src.replace(/\s/g, '').length,
    sections,
    missingSections,
    missingCoreSections: sections.filter((s) => s.core && !s.present).map((s) => s.label),
    timelineGaps: detectTimelineGaps(src),
    longParagraphs,
    bulletLines,
    hasQuantifiedEvidence: resumeHasQuantifiedEvidence(src),
  };
}

function buildAtsRisks(text: string, structure: StructureCheckup): AtsRisk[] {
  const src = String(text || '');
  const decorative = (src.match(DECORATIVE_RE) || []).length;
  const longLines = src.split(/\n/).filter((l) => l.trim().length > 200).length;
  const hasContact = /(?:1[3-9]\d{9}|[\w.+-]+@[\w-]+\.[\w.]+)/.test(src);
  // 「表格 / 双栏」在纯文本里没有结构，只能看**排版痕迹**：
  //   · 制表符（从 Word/PDF 复制最常见的列分隔）
  //   · 行内 3 个以上连续空格（靠空格对齐的伪表格）
  //   · 一行里出现 2 个以上竖线（Markdown 表格 / 文本框边框残留）
  // 命中只说明「疑似」—— 双栏也可能被提取成一列，所以 detail 里明说可能漏检。
  const lines = src.split(/\n/);
  const tabLines = lines.filter((l) => /\t/.test(l)).length;
  const columnLines = lines.filter((l) => /\S\s{3,}\S/.test(l)).length;
  const pipeLines = lines.filter((l) => (l.match(/\|/g) || []).length >= 2).length;
  const layoutHit = tabLines >= 3 || columnLines >= 5 || pipeLines >= 2;
  return [
    {
      id: 'no_contact',
      label: '缺少手机号或邮箱',
      hit: !hasContact,
      detail: hasContact ? '已能识别到联系方式' : 'ATS 与 HR 都无法直接联系你：请在简历顶部写清手机号与邮箱',
    },
    {
      id: 'table_or_column',
      label: '疑似表格 / 双栏排版',
      hit: layoutHit,
      detail: layoutHit
        ? `检测到排版痕迹（制表符 ${tabLines} 行 / 多列对齐 ${columnLines} 行 / 表格竖线 ${pipeLines} 行）：ATS 按行读取，多列内容容易串行，建议改为单栏纯文本`
        : '未检测到表格或双栏的排版痕迹（纯文本层可能漏检，仍建议对照源文件自查）',
    },
    {
      id: 'decorative_chars',
      label: '装饰性符号过多',
      hit: decorative >= 3,
      detail: decorative >= 3
        ? `检测到 ${decorative} 个装饰符号（如 ■ ● ★ →），部分 ATS 会解析成乱码，建议改用纯文本分点`
        : '未检测到明显的装饰符号',
    },
    {
      id: 'overlong_line',
      label: '单行过长',
      hit: longLines > 0,
      detail: longLines > 0
        ? `有 ${longLines} 行超过 200 字：导出 PDF 后换行会很难看，建议拆成多条分点`
        : '没有超长行',
    },
    {
      id: 'no_bullets',
      label: '缺少分点结构',
      hit: structure.bulletLines < 5,
      detail: structure.bulletLines < 5
        ? `只识别到 ${structure.bulletLines} 条分点：经历建议按「做了什么 → 怎么做 → 结果」拆成分点`
        : `已识别到 ${structure.bulletLines} 条分点`,
    },
  ];
}

/**
 * 执行体检。
 *
 * @param resumeText 简历纯文本（导入解析后的结果或手写内容）
 * @param jd 目标岗位 JD；为空时只做结构与 ATS 体检
 */
export function runResumeCheckup(
  resumeText: string,
  jd?: string | null,
  profile?: Profile | null
): ResumeCheckup {
  const text = String(resumeText || '');
  const jdText = String(jd || '').trim();
  const structure = buildStructure(text);
  const atsRisks = buildAtsRisks(text, structure);

  let keyword: KeywordCheckup | null = null;
  if (jdText) {
    // 关键词口径完全复用定制简历那套（含画像 ×3 权重），保证「体检分」与「匹配分」可比
    const { keywords, weights } = extractJdKeywords(jdText, profile || null);
    const three = analyzeJdKeywords(jdText, text, profile || null, keywords);
    const score = computeMatchScore(keywords, weights, text);
    keyword = {
      total: score.total,
      matched: score.coverage,
      coverageRatio: score.coverageRatio,
      score: score.score,
      matchedKeywords: three.coveredInResume,
      inProfileOnly: three.missingInResumeButInProfile,
      completelyMissing: three.completelyMissing,
    };
  }

  const issues: CheckupIssue[] = [];
  for (const s of structure.missingCoreSections) {
    issues.push({ level: 'high', title: `缺少「${s}」模块`, detail: 'ATS 与 HR 都靠模块定位关键信息，建议补上并保留标准标题。' });
  }
  const contactRisk = atsRisks.find((r) => r.id === 'no_contact');
  if (contactRisk?.hit) issues.push({ level: 'high', title: contactRisk.label, detail: contactRisk.detail });

  if (keyword) {
    if (keyword.coverageRatio < 40) {
      issues.push({
        level: 'medium',
        title: `岗位关键词覆盖率偏低（${keyword.coverageRatio}%）`,
        detail: `JD 提取到 ${keyword.total} 个关键词，简历命中 ${keyword.matched} 个。请在缺失项里核实哪些是你**真的做过但没写**的。`,
      });
    } else if (keyword.coverageRatio < 70) {
      issues.push({
        level: 'low',
        title: `岗位关键词覆盖一般（${keyword.coverageRatio}%）`,
        detail: '还有提升空间：优先把「画像里有、简历没写」的那几项补进经历描述。',
      });
    }
    if (keyword.inProfileOnly.length) {
      issues.push({
        level: 'medium',
        title: '画像里有、简历没写',
        detail: `如 ${keyword.inProfileOnly.slice(0, 6).join('、')} —— 这些大概率只是没写进简历，属于最容易补的真实素材。`,
      });
    }
    if (keyword.completelyMissing.length) {
      issues.push({
        level: 'low',
        title: '简历与画像都未出现的要求',
        detail: `${keyword.completelyMissing.slice(0, 6).join('、')}。**不要为了覆盖率硬塞**：先确认是不是表述不同，确实没有就如实放弃或补学习。`,
      });
    }
  }

  const longRisk = atsRisks.find((r) => r.id === 'overlong_line');
  if (longRisk?.hit) issues.push({ level: 'medium', title: longRisk.label, detail: longRisk.detail });
  const layoutRisk = atsRisks.find((r) => r.id === 'table_or_column');
  if (layoutRisk?.hit) issues.push({ level: 'medium', title: layoutRisk.label, detail: layoutRisk.detail });
  const decoRisk = atsRisks.find((r) => r.id === 'decorative_chars');
  if (decoRisk?.hit) issues.push({ level: 'low', title: decoRisk.label, detail: decoRisk.detail });
  for (const g of structure.timelineGaps.slice(0, 3)) {
    issues.push({
      level: 'low',
      title: `可能有 ${g.months} 个月空档（${g.from} → ${g.to}）`,
      detail: '如果这段是备考 / 待业 / 未列出的兼职，建议在简历里一句话说明，避免 HR 自行猜测。',
    });
  }
  if (structure.bulletLines < 5 && text.length > 200) {
    issues.push({
      level: 'low',
      title: '分点太少',
      detail: '把「一整段经历」拆成 3-5 条分点，HR 扫读成本会显著下降。',
    });
  }

  // 综合分：100 起扣，扣分项与 issues 一一对应（可视化只是入口，可解释才是重点）
  let score = 100;
  score -= structure.missingCoreSections.length * 12;
  if (contactRisk?.hit) score -= 10;
  if (keyword) {
    if (keyword.coverageRatio < 40) score -= 20;
    else if (keyword.coverageRatio < 70) score -= 10;
  }
  score -= Math.min(15, structure.longParagraphs * 5);
  score -= Math.min(10, structure.timelineGaps.length * 5);
  if (structure.bulletLines < 5 && text.length > 200) score -= 5;
  // 内容量过薄：一份只有两三行的简历即使「模块齐全」也不可用（HR 与 ATS 都读不到信息）
  if (structure.wordCount < 200) score -= 15;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const notes: string[] = [
    '体检是纯本地规则（零 Token）：关键词层与「定制简历」的匹配分同口径，可直接横向比较。',
    '缺失关键词只表示「简历原文未出现」，不代表你没做过 —— 是否属于「表述不同」需你本人确认；本体检**不会**建议为覆盖率硬塞关键词。',
    '表格 / 双栏只能靠文本层的排版痕迹（制表符 / 多列对齐 / 表格竖线）推测，**可能漏检**；图片文字完全不可见，请对照源文件或导出的 PDF 自查（导出链路已保证文本可被 ATS 检索）。',
  ];
  if (!keyword) notes.unshift('未提供目标 JD：本次只做结构与 ATS 体检，没有关键词覆盖结论。');

  return { hasJd: !!keyword, keyword, structure, atsRisks, issues, score, notes };
}
