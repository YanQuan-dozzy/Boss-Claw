// 岗位性质确定性过滤（P2-2）—— 外包 / 驻场、工作制度（单休 / 大小周）
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P2-2）：
//   「能确定性判的一律不进 LLM」是本项目相对竞品的成本优势，也是「可解释」的来源。
//   已有城市反选 / 公司黑名单 / HR 活跃度 / 面试方式 / JD 截止日期五类；这里补两类
//   **用户最常手工排除**的岗位性质，避免它们白占配额与 Token。
//
// 设计口径（唯一权威）：
//   1. **fail-open 优先**：只有拿到**明确证据**才排除。
//      · 岗位没写工作制度（`detected=false`）≠ 单休，一律放行 —— 否则「仅双休」会把大半岗位
//        无声筛掉，用户还以为平台没岗位；
//      · 正文里的**裸「外包」**（如「负责外包供应商管理」是甲方岗位）不算证据，只认
//        「外包岗位 / 劳务派遣 / 驻场开发」这类**短语级**信号；标题/公司名里的「外包」才算强信号。
//   2. **否定必须识别**：`非外包` / `不驻场` / `无需驻场` / `不接受外包` 一律不触发。
//   3. 外包判定只看 title / company / welfare / cardText / JD 正文的**短行**；
//      工作制度**复用 `workSchedule.ts::detectWorkSchedule`**（禁止另写一套正则）。
//   4. 只做「跳过入队」，不改评分、不改排序、不参与投递判定。
//
// 回归：scripts/job-nature-filter-regression.mjs
import type { AppConfig, JobMeta } from './types';
import { detectWorkSchedule } from './workSchedule';

/** 工作制度筛选口径 */
export type RestFilter = 'any' | 'exclude_single' | 'only_double';

export const REST_FILTER_OPTIONS: { value: RestFilter; label: string; hint: string }[] = [
  { value: 'any', label: '不限', hint: '不按工作制度过滤（默认）' },
  { value: 'exclude_single', label: '排除单休', hint: '排除明确写了单休 / 做六休一的岗位，保留双休与大小周' },
  { value: 'only_double', label: '只看双休', hint: '排除单休与大小周；未写明工作制度的岗位仍然放行（未说明 ≠ 单休）' },
];

/** 标题 / 公司名里的强信号：命中即认定为外包 / 驻场岗 */
const STRONG_RE = /(外包|人力外包|项目外包|服务外包|驻场|外派|派遣)/;

/** 正文里的短语级信号（必须成短语，裸「外包」不算） */
const PHRASE_RES = [
  /(?:本|该|此)?(?:岗位|职位)(?:为|是)?外包/,
  /外包(?:岗位|职位|性质|形式|岗)/,
  /(?:长期|需要|需|驻场)驻场/,
  /(?:劳务|人力|人才)派遣/,
  /(?:项目|服务)外包/,
  /外派(?:岗位|职位|岗)/,
  /(?:华为)?\s*OD\s*(?:岗位|岗|模式)?/i,
];

/** 否定表述：命中则**不**判外包（「非外包」「无需驻场」「不接受外包」） */
const NEGATION_RE = /(非|不|无|免|拒绝|无需|不用|不接受|杜绝|禁止)\s*(?:是)?\s*(?:外包|驻场|外派|派遣)/;

export interface OutsourcingHit {
  hit: boolean;
  /** 命中的信号（强 / 短语） */
  keyword: string;
  /** 命中的原文片段（可解释，最长 40 字） */
  evidence: string;
}

function clip(s: string, n = 40): string {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** 判断是否被否定表述包裹（关键词前 8 个字内出现否定词） */
function negatedNear(text: string, index: number): boolean {
  const start = Math.max(0, index - 8);
  return NEGATION_RE.test(text.slice(start, index + 6));
}

/**
 * 外包 / 驻场识别。
 *
 * @param job 岗位元信息（title / company / welfare / cardText / description）
 */
export function detectOutsourcing(job: Partial<JobMeta> | null | undefined): OutsourcingHit {
  const title = String(job?.title || '');
  const company = String(job?.company || '');
  const welfare = Array.isArray(job?.welfare) ? job!.welfare!.map(String).join(' ') : '';
  const card = String(job?.cardText || '');
  const desc = String(job?.description || '');

  // ① 标题 / 公司名 / 福利标签：强信号（这些字段是平台结构化信息，不是散文）
  for (const [field, value] of [['标题', title], ['公司名', company], ['福利标签', welfare]] as const) {
    if (!value) continue;
    const m = value.match(STRONG_RE);
    if (m && !NEGATION_RE.test(value)) {
      return { hit: true, keyword: m[0], evidence: clip(`${field}：${value}`) };
    }
  }

  // ② 卡片文本 + JD 正文：短语级信号（逐行，避免长句里偶然出现的「外包」）
  const lines = `${card}\n${desc}`.split(/[\n\r]+/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const line of lines) {
    if (line.length > 60) continue; // 长句是散文，不参与判定（与探活同一护栏）
    for (const re of PHRASE_RES) {
      const m = line.match(re);
      if (!m) continue;
      const idx = line.indexOf(m[0]);
      if (idx >= 0 && negatedNear(line, idx)) continue;
      if (NEGATION_RE.test(line)) continue;
      return { hit: true, keyword: m[0].trim(), evidence: clip(line) };
    }
  }

  return { hit: false, keyword: '', evidence: '' };
}

export interface JobNatureResult {
  excluded: boolean;
  /** 跳过原因（写进岗位卡的 error 字段与日志） */
  reason: string;
  /** 判定依据（含命中的原文，便于用户复核是否误伤） */
  evidence: string;
}

/**
 * 综合岗位性质过滤（确定性、零 Token）。
 * @param cfg 全局配置（缺字段时按「不过滤」处理，兼容旧持久化数据）
 */
export function checkJobNature(job: Partial<JobMeta> | null | undefined, cfg: Partial<AppConfig> | null | undefined): JobNatureResult {
  const pass: JobNatureResult = { excluded: false, reason: '', evidence: '' };

  if (cfg?.excludeOutsourcing) {
    const out = detectOutsourcing(job);
    if (out.hit) {
      return {
        excluded: true,
        reason: `岗位疑似外包 / 驻场（命中「${out.keyword}」），已按设置跳过`,
        evidence: out.evidence,
      };
    }
  }

  const rest = String(cfg?.restFilter || 'any') as RestFilter;
  if (rest === 'exclude_single' || rest === 'only_double') {
    const sched = detectWorkSchedule(job as JobMeta);
    // 未说明工作制度 → 放行（未说明 ≠ 单休，见模块头口径 1）
    if (sched.detected) {
      const isSingle = sched.weeklyDays >= 6;
      const isBigSmall = sched.weeklyDays > 5 && sched.weeklyDays < 6;
      const blocked = rest === 'only_double' ? sched.weeklyDays > 5 : isSingle;
      if (blocked) {
        const kind = isSingle ? '单休' : isBigSmall ? '大小周' : `每周 ${sched.weeklyDays} 天`;
        return {
          excluded: true,
          reason: `工作制度为${kind}（${sched.evidence || sched.label}），已按设置跳过`,
          evidence: sched.evidence || sched.label,
        };
      }
    }
  }

  return pass;
}
