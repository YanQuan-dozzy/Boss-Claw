// 本地向量检索的纯函数层（可离线回归）：文本构造 / 稳定哈希 / RRF 融合 / 展示辅助。
//
// 这里不碰 IPC：真正的调用在 electronApi.vector.* 与 store（useBankStore / Workbench）。
// 规则（方案 §3）：
//   · 向量只做「召回 / 排序辅助 / 展示」，不参与匹配分、fitLevel 与入队阈值；
//   · 岗位文本 = 标题 + 公司 + 地点 + 薪资 + 福利 + JD 正文（截断），不含分析结论 / 招呼语；
//   · 题库文本 = 题干（与 BM25 口径一致：不切答案）。

import type { PendingItem, Profile } from './types';

export type VectorCollection = 'jobs' | 'bank';

/** 岗位大致匹配度三档（本地向量语义相近程度；只分档不打分） */
export type SemanticFitLevel = 'high' | 'mid' | 'low';

export const SEMANTIC_FIT_LABELS: Record<SemanticFitLevel, string> = {
  high: '较高',
  mid: '中等',
  low: '较低',
};

/**
 * 余弦相似度分档阈值（bge-small-zh-v1.5 CLS 向量：口语化长文本整体偏高，实测同向简历/岗位约 0.78–0.9，
 * 跨方向约 0.55–0.65）。只用于「大致匹配度」三档展示，不输出具体分数、不参与任何既有匹配分/档位/入队判定。
 */
export const SEMANTIC_FIT_HIGH = 0.78;
export const SEMANTIC_FIT_MID = 0.70;

export interface VectorModelInfo {
  id: string;
  name: string;
  desc?: string;
  dim: number;
  license?: string;
  licenseNote?: string;
  source?: string;
  archiveBytes?: number;
  version?: string;
  installedAt?: number;
  bytes?: number;
}

export interface VectorRuntimeInfo {
  ok: boolean;
  code?: string;
  error?: string;
  runtime?: string;
  version?: string;
  threads?: number;
}

export interface VectorCollectionInfo {
  exists: boolean;
  count: number;
  dim: number;
  bytes: number;
  updatedAt: number;
  modelId: string;
}

export interface VectorStatus {
  ok: boolean;
  installed: boolean;
  installing: boolean;
  dir?: string;
  model?: VectorModelInfo;
  runtime?: VectorRuntimeInfo;
  collections?: Partial<Record<VectorCollection, VectorCollectionInfo>>;
  indexBytes?: number;
  error?: string;
}

export interface VectorHit {
  id: string;
  score: number;
}

export interface VectorSearchResult {
  ok: boolean;
  hits: VectorHit[];
  indexed?: number;
  dim?: number;
  tookMs?: number;
  modelId?: string;
  code?: string;
  error?: string;
}

export interface VectorPlanResult {
  ok: boolean;
  stale?: boolean;
  indexed?: number;
  total?: number;
  missing?: string[];
  removed?: number;
  code?: string;
  error?: string;
}

export interface VectorSyncResult {
  ok: boolean;
  added?: number;
  updated?: number;
  reused?: number;
  removed?: number;
  skipped?: number;
  total?: number;
  dim?: number;
  /** plan 模式：索引绑定的是别的模型/维度（需整库重建） */
  stale?: boolean;
  /** plan 模式：需要嵌入/更新的 id 列表 */
  missing?: string[];
  code?: string;
  error?: string;
}

export interface VectorProgress {
  phase: string;
  percent?: number;
  file?: string;
  fileIndex?: number;
  fileTotal?: number;
  received?: number;
  total?: number;
  collection?: VectorCollection;
  scope?: 'index' | string;
  done?: number;
  bytes?: number;
  source?: string;
}

/** 岗位 → 向量文本（与渲染层搜索同源；空字段跳过；上限由分词器按 512 token 再截一次） */
export function jobVectorText(p: Pick<PendingItem, 'job'>): string {
  const j = (p && p.job) || {};
  const parts = [
    j.title,
    j.company,
    j.location,
    j.salary,
    Array.isArray(j.welfare) ? j.welfare.join(' ') : '',
    j.description || j.cardText || '',
  ];
  return cleanVectorText(parts.filter(Boolean).join('\n')).slice(0, 1200);
}

/** 题库题干 → 向量文本（不切答案：答案不进提示词，也不该影响召回） */
export function bankQuestionVectorText(text: string): string {
  return cleanVectorText(String(text || '')).slice(0, 600);
}

/**
 * 求职者侧文本（简历 + 职业画像）→ 向量文本，用于与岗位 JD 比较「大致匹配度」。
 * 只取客观事实（方向、关键词、技能、经历/项目、教育、简历原文），不含硬性门槛/工资期望等非能力字段；
 * 画像结构化字段在前（避免被 512 token 截断挤掉），简历原文兜底在后。无任何可用内容返回空串。
 */
export function profileVectorText(profile: Profile | null | undefined, resumeText = ''): string {
  const parts: string[] = [];
  if (profile) {
    const summary = cleanVectorText(profile.summary || '');
    if (summary) parts.push(summary);
    const dirs = (profile.primaryDirections || []).map((d) => String(d && d.name || '').trim()).filter(Boolean);
    if (dirs.length) parts.push('求职方向：' + dirs.slice(0, 6).join('、'));
    const kws = (profile.searchKeywords || []).map((k) => String(k || '').trim()).filter(Boolean);
    if (kws.length) parts.push('关键词：' + kws.slice(0, 20).join('、'));
    const f = profile.facts;
    if (f) {
      const skills = [...(f.skills || []), ...(f.capabilities || [])]
        .map((s) => String(s || '').trim()).filter(Boolean);
      if (skills.length) parts.push('技能：' + skills.slice(0, 40).join('、'));
      const exp = (f.experiences || []).map((s) => cleanVectorText(s)).filter(Boolean);
      if (exp.length) parts.push('经历：' + exp.slice(0, 5).join('；'));
      const proj = (f.projects || []).map((s) => cleanVectorText(s)).filter(Boolean);
      if (proj.length) parts.push('项目：' + proj.slice(0, 5).join('；'));
      const edu = (f.education || []).map((s) => cleanVectorText(s)).filter(Boolean);
      if (edu.length) parts.push('教育：' + edu.slice(0, 3).join('；'));
      const certs = (f.certificates || []).map((s) => cleanVectorText(s)).filter(Boolean);
      if (certs.length) parts.push('证书奖项：' + certs.slice(0, 5).join('；'));
    }
  }
  const resume = cleanVectorText(resumeText || '');
  if (resume) parts.push('简历：' + resume.slice(0, 400));
  return cleanVectorText(parts.join('\n')).slice(0, 1000);
}

/** 余弦相似度 → 大致匹配度三档（不含分数；非法值按较低处理） */
export function semanticFitLevel(score: number): SemanticFitLevel {
  const s = Number(score);
  if (!Number.isFinite(s)) return 'low';
  if (s >= SEMANTIC_FIT_HIGH) return 'high';
  if (s >= SEMANTIC_FIT_MID) return 'mid';
  return 'low';
}

/** 整批岗位相似度 → 各岗位大致匹配度（忽略空 id 与重复项；返回计数便于测试/统计） */
export function buildSemanticFitLevels(hits: VectorHit[] | null | undefined): {
  levels: Record<string, SemanticFitLevel>;
  counts: Record<SemanticFitLevel, number>;
} {
  const levels: Record<string, SemanticFitLevel> = {};
  const counts: Record<SemanticFitLevel, number> = { high: 0, mid: 0, low: 0 };
  const list = Array.isArray(hits) ? hits : [];
  for (const h of list) {
    const id = String(h && h.id != null ? h.id : '');
    if (!id || Object.prototype.hasOwnProperty.call(levels, id)) continue;
    const lv = semanticFitLevel(h.score);
    levels[id] = lv;
    counts[lv] += 1;
  }
  return { levels, counts };
}

export function cleanVectorText(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/ *\n */g, '\n')
    .trim();
}

/**
 * 稳定文本哈希（FNV-1a 32 位 + 第二组混合字 + 长度）：只用于判断「条目是否变化」，
 * 不是安全哈希；渲染层与主进程之间只比较字符串，不互相重算。
 */
export function hashText(input: string): string {
  const s = String(input || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${s.length}`;
}

/** 人工可读的字节数（设置页/进度条用） */
export function formatVectorBytes(n: number): string {
  const v = Number(n) || 0;
  if (v <= 0) return '0 B';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 倒数排名融合（RRF，k=60）：把多个排序列表合并成统一顺序。
 * 只依赖名次、不混入不可比的分数（BM25 分与余弦分不在同一量纲）。
 * 同一 id 在多个列表出现时累加；列表内重复只取首次名次；同分按 id 字典序保证确定性。
 */
export function rrfFuse(rankings: string[][], k = 60): VectorHit[] {
  const kk = Math.max(1, Number(k) || 60);
  const scores = new Map<string, number>();
  for (const list of rankings) {
    if (!Array.isArray(list)) continue;
    const seen = new Set<string>();
    list.forEach((rawId, idx) => {
      const id = String(rawId);
      if (!id || seen.has(id)) return;
      seen.add(id);
      scores.set(id, (scores.get(id) || 0) + 1 / (kk + idx + 1));
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 向量命中 → 按分数排序的 id 列表（过滤非法项，搜索侧已排序，这里只做兜底归一） */
export function hitIds(hits: VectorHit[] | undefined | null): string[] {
  if (!Array.isArray(hits)) return [];
  return hits
    .filter((h) => h && typeof h.id === 'string' && h.id)
    .slice()
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((h) => h.id);
}

/** 向量状态是否可用于检索（已装包 + 运行时可用） */
export function vectorReady(status: VectorStatus | null | undefined): boolean {
  return Boolean(status && status.installed && status.runtime && status.runtime.ok);
}

/** 降级原因文案：给界面显示「为什么现在是关键词召回」，不假装有语义 */
export function vectorFallbackReason(status: VectorStatus | null | undefined): string {
  if (!status) return '向量状态未知';
  if (!status.installed) return '未安装向量包（设置 → 本地能力）';
  if (!status.runtime || !status.runtime.ok) return status.runtime?.error || '向量运行时不可用';
  return '';
}

/** 语义召回结果标识：用于给卡片打「语义相关」角标（不等于匹配分） */
export const SEMANTIC_HIT_LABEL = '语义相关';
