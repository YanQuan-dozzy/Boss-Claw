// 个人故事库（P1-5）—— 把「真实做过的事」沉淀成可复用的 STAR 素材
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P1-5）：
//   模拟面试是全项目能力密度最高的一块（13.6K 题库 + 本地语音 + 评分），但它与主流程的唯一连接
//   是「从采集队列导入 JD」。对标 career-ops 的 Interview Story Bank：它沉淀的是**素材**（可复用），
//   我们产出的是**评分**（只能看）。
//
// 设计口径（唯一权威）：
//   1. **不可凭空生成**：每条素材必须挂 `source.excerpt`，且摘录必须**逐字来自简历原文**
//     （`isStoryStale` 用 `indexOf` 校验）。摘录对不上 = 来源已失效，只标记、**绝不静默删除**。
//   2. 本轮的抽取是**确定性重组**，不是生成：把简历里「带动作 + 带结果」的经历行原样搬进
//      `action` / `result`，`situation` / `task` 留空交用户填 —— 库里出现任何一句简历没写过的
//      事实，信任就没了，这条比覆盖率重要得多。
//   3. 故事库**不自动进入任何投递链路**：它只是素材池。定制简历要引用必须经用户确认，且仍受
//      「只引用真实事实」约束（本轮未接 `tailoredExperiences`，见方案文档状态块）。
//   4. 纯本地、零 Token。
//
// 回归：scripts/story-bank-regression.mjs
import type { StoryCandidate, StoryEntry, StorySource } from './types';

/** 动作动词：命中即认为该行是一条「可沉淀的经历」 */
const ACTION_WORDS = /(负责|主导|设计|实现|开发|搭建|推动|落地|重构|迁移|上线|优化|排查|治理|沉淀|带教|协同|对接|交付|维护|改进|提升|降低|增长|支撑)/;

/** 量化证据（与 resumeMatch.resumeHasQuantifiedEvidence 同口径，但这里要定位到行） */
const QUANTIFIED = /\d+\s*[+~至\-]?\s*(年|个月|月|天|小时|时|分钟|分|秒|毫秒|万|千|亿|%|人|个|次|篇|项|条|单|台|家|倍|MB|GB|TB|QPS)/i;

/** 分点/序号前缀（与简历体检同一套形态） */
const BULLET_PREFIX = /^(?:[·•\-*▪◦]|\d+[.、)）]|[（(]\d+[）)])\s*/;

/** 章节标题的粗判（短行、无句末标点、含经历类词） */
const HEADING_RE = /(经历|项目|工作|实习|实践|科研|竞赛|校园|社团)/;

function cleanLine(raw: string): string {
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

/**
 * 从简历原文抽取候选素材（纯本地、确定性）。
 *
 * 只挑「有动作词 或 有量化证据」且长度 ≥ 12 的行；标题取最近的短章节行，没有就用该行前 16 字。
 * @param max 最多返回多少条（默认 8）
 */
export function extractStoryCandidates(resumeText: string, max = 8): StoryCandidate[] {
  const lines = String(resumeText || '').split(/\r?\n/);
  const out: StoryCandidate[] = [];
  let heading = '';
  for (let i = 0; i < lines.length; i += 1) {
    const raw = cleanLine(lines[i]);
    if (!raw) continue;
    const plain = cleanLine(raw.replace(BULLET_PREFIX, ''));
    // 章节标题：短、无句末标点、含经历类词 —— 记为后续条目的标题来源
    if (plain.length <= 20 && !/[。；;！!？?]$/.test(plain) && HEADING_RE.test(plain)) {
      heading = plain;
      continue;
    }
    const isBullet = BULLET_PREFIX.test(raw);
    const hasAction = ACTION_WORDS.test(plain);
    const hasNumber = QUANTIFIED.test(plain);
    // 太短的行多为「技能罗列」或标签，沉淀成 STAR 没有信息量（10 字是下限而非筛选重点）
    if (plain.length < 10) continue;
    if (!(isBullet ? (hasAction || hasNumber) : (hasAction && hasNumber))) continue;
    const resultMatch = plain.match(QUANTIFIED);
    const title = heading || plain.slice(0, 16);
    // 去重：同一句不重复入候选
    if (out.some((c) => c.excerpt === plain)) continue;
    out.push({
      title,
      excerpt: plain,
      // 原样搬用，不做任何改写（改写就是编造的第一步）
      action: plain,
      result: resultMatch ? plain : '',
      line: i + 1,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** 候选 → 可入库条目（situation / task 留空交用户填，不替用户想） */
export function buildStoryFromCandidate(candidate: StoryCandidate, now: number = Date.now()): StoryEntry {
  const id = `st_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const source: StorySource = { kind: 'resume', excerpt: candidate.excerpt, ref: `简历 · 第 ${candidate.line} 行` };
  return {
    id,
    title: candidate.title || candidate.excerpt.slice(0, 16),
    situation: '',
    task: '',
    action: candidate.action || candidate.excerpt,
    result: candidate.result || '',
    source,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 来源是否已失效：摘录必须能**逐字**在简历原文中找到。
 * 只标记不删除 —— 用户删改简历后素材不该消失，只是失去依据。
 */
export function isStoryStale(entry: Pick<StoryEntry, 'source'> | null | undefined, resumeText: string): boolean {
  const excerpt = String(entry?.source?.excerpt || '').trim();
  if (!excerpt) return true; // 没有来源 = 天然失效（不可凭空生成）
  return !String(resumeText || '').includes(excerpt);
}

/** 入库前校验：摘录必须非空且确实来自简历（防止 UI 侧拼错或未来接 AI 时漏校验） */
export function validateStoryEntry(entry: Pick<StoryEntry, 'source'> | null | undefined, resumeText: string): { ok: boolean; reason: string } {
  const excerpt = String(entry?.source?.excerpt || '').trim();
  if (!excerpt) return { ok: false, reason: '缺少来源摘录：故事库不允许凭空生成' };
  if (!String(resumeText || '').includes(excerpt)) return { ok: false, reason: '来源摘录无法在简历原文中逐字找到，拒绝入库' };
  return { ok: true, reason: '' };
}

export interface StoryBankSummary {
  total: number;
  active: number;
  stale: number;
}

export function storyBankSummary(entries: StoryEntry[] | null | undefined, resumeText: string): StoryBankSummary {
  const list = Array.isArray(entries) ? entries : [];
  let stale = 0;
  for (const e of list) if (isStoryStale(e, resumeText)) stale += 1;
  return { total: list.length, active: list.length - stale, stale };
}

/** 入库（同摘录去重：同一条经历不重复沉淀） */
export function addStory(entries: StoryEntry[] | null | undefined, entry: StoryEntry, resumeText: string): { bank: StoryEntry[]; added: boolean; reason: string } {
  const list = Array.isArray(entries) ? entries : [];
  const valid = validateStoryEntry(entry, resumeText);
  if (!valid.ok) return { bank: list, added: false, reason: valid.reason };
  if (list.some((e) => String(e?.source?.excerpt || '').trim() === entry.source.excerpt.trim())) {
    return { bank: list, added: false, reason: '该经历已在故事库中' };
  }
  return { bank: [...list, entry], added: true, reason: '' };
}

/** 删除（用户显式动作；「来源失效」不走这里） */
export function removeStory(entries: StoryEntry[] | null | undefined, id: string): StoryEntry[] {
  return (Array.isArray(entries) ? entries : []).filter((e) => e.id !== id);
}
