// 浏览器扩展侧栏的「匹配参考」纯函数层（A1 后续，D7 包含职级定位）
//
// 侧栏只读展示，不做投递决策；结果**不写入** posterior 分析缓存、不参与入队门槛、不影响任何统计。
// 口径全部复用桌面端既有实现（避免第二套打分）：
//   · 打分：jobMatch::computeLocalMatch（本地确定性、无 Key 可用）
//   · 档位：fitLevel::fitLevelFromScore + FIT_LEVEL_META（"推荐/匹配/谨慎/不推荐"）
//   · 招呼语草稿：matching::fallbackApplicantGreeting（受控本地模板，与桌面端兜底同一口径）
//   · 职级定位：seniorityFit::seniorityFit（要求年限 vs 本人年限）
import type { AppConfig, JobMeta, Profile } from './types';
import { computeLocalMatch } from './jobMatch';
import { fitLevelFromScore, fitLevelLabel, FIT_LEVEL_META, HARD_BLOCK_SCORE_CAP, type FitLevel } from './fitLevel';
import { fallbackApplicantGreeting } from './matching';
import { seniorityFit, type SeniorityFit } from './seniorityFit';

/** 扩展上报的岗位原始字段（来自 sidepanel，可能全为空字符串） */
export interface ExtRawJob {
  title?: string;
  company?: string;
  location?: string;
  salary?: string;
  description?: string;
  url?: string;
  platform?: string;
  site?: string;
}

export interface ExtMatchContext {
  profile: Profile | null;
  config?: Partial<AppConfig>;
  resumeText?: string;
  /** 仅用于回归固定时间；缺省用 Date.now() */
  now?: number;
}

export interface ExtensionMatchResult {
  ok: true;
  /** 本地综合分 0-100；信息不足为 null */
  score: number | null;
  fitLevel: FitLevel;
  fitLabel: string;
  /** 岗位缺口（JD 明确要求、画像/简历未具备的技能），最多 6 条 */
  gaps: string[];
  /** 本地命中的真实匹配点（技能/方向） */
  evidence: string[];
  /** 命中的硬约束拦截项（如薪资低于底线），非空时档位强制「不推荐」 */
  hardBlocks: string[];
  /** 本地兜底招呼语草稿（供用户复制后自行发送，扩展绝不代发） */
  greeting: string;
  /** 职级定位：要求年限 vs 本人年限 */
  seniority: SeniorityFit;
  /** 结果来源：本地确定性计算 */
  source: 'local';
  generatedAt: number;
}

function str(v: unknown, max: number): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 把扩展字段收成 JobMeta（只填可比对字段，不补猜测值） */
export function extJobToMeta(raw: ExtRawJob | null | undefined): JobMeta {
  const r = raw && typeof raw === 'object' ? raw : {};
  const meta: JobMeta = {
    title: str(r.title, 200),
    company: str(r.company, 120),
    location: str(r.location, 120),
    salary: str(r.salary, 80),
    description: String(r.description ?? '').replace(/\r\n/g, '\n').trim().slice(0, 20000),
    url: str(r.url, 2000),
  };
  return meta;
}

export function buildExtensionMatch(rawJob: ExtRawJob | null | undefined, ctx: ExtMatchContext): ExtensionMatchResult {
  const job = extJobToMeta(rawJob);
  const profile = ctx.profile || null;
  const resumeText = String(ctx.resumeText || '');
  const config = ctx.config || {};
  const local = computeLocalMatch(job, profile, config, resumeText);
  const rawScore = local.dimensions.overall;
  const hasBlock = local.hardBlocks.length > 0;
  let score: number | null = typeof rawScore === 'number' && Number.isFinite(rawScore) ? Math.round(rawScore) : null;
  let fitLevel: FitLevel;
  if (hasBlock) {
    // 与桌面端一致的硬约束封顶：档位「不推荐」，分数不超过 HARD_BLOCK_SCORE_CAP
    fitLevel = 'unfit';
    score = score === null ? HARD_BLOCK_SCORE_CAP : Math.min(score, HARD_BLOCK_SCORE_CAP);
  } else if (score === null) {
    // 信息不足（缺画像/简历等）：不硬判，落到「谨慎」并让 UI 提示先补画像
    fitLevel = 'cautious';
  } else {
    fitLevel = fitLevelFromScore(score);
  }
  const greeting = profile ? fallbackApplicantGreeting(job, profile) : '';
  const seniority = seniorityFit(job, profile, resumeText);
  return {
    ok: true,
    score,
    fitLevel,
    fitLabel: fitLevelLabel(fitLevel) || FIT_LEVEL_META[fitLevel].label,
    gaps: (local.gaps || []).slice(0, 6),
    evidence: (local.evidence || []).slice(0, 6),
    hardBlocks: (local.hardBlocks || []).slice(0, 4),
    greeting,
    seniority,
    source: 'local',
    generatedAt: typeof ctx.now === 'number' ? ctx.now : Date.now(),
  };
}
