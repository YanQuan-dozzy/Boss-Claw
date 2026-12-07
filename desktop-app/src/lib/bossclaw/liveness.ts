// 岗位「是否还在招」探活（确定性规则，非 AI 判断）—— P0-1
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P0-1）：
//   `jobExpiry.ts` 只在 JD 正文**显式写截止日期**时判过期，而绝大多数岗位不写截止日期；
//   一个 3 天前采集的岗位可能早已关闭，出队时照样开页、照样发招呼语、照样消耗配额与 token。
//
// 设计口径（**唯一权威，禁止在别处复制判定逻辑**）：
//   1. **fail-open 是第一原则**：只有拿到**明确**的关闭证据才判死；网络错误 / 页面结构不认识 /
//      字段缺失一律放行。宁可投一个刚关闭的岗位，也不能误杀在招岗位（误杀 = 用户漏掉机会）。
//      ⚠️ 禁止后人把它「优化」成严格模式（例如把探活超时当关闭、把 5xx 当关闭）。
//   2. 文本证据只认「UI 文案行」，**不认 JD 正文散文**：
//      · 只有**短行**（≤ MAX_SIGNAL_LINE 字）里出现关闭文案才算证据 ——
//        「上一轮招聘已结束，欢迎投递下一轮」这类长句每年都会出现在 JD 里；
//      · 调用方只能传 `title` / `cardText` / 页面状态文本，**不得**把 `description` 拼进来
//        （`judgeStoredLiveness` 已按此口径实现，别绕过它自己拼字符串）。
//   3. 跳转判死只在「原链接是详情页 **且** 落到了列表页」时成立 —— 未登录跳登录页、
//      平台网关页、任何不认识的 URL 都不算（fail-open）。
//   4. 「截止日期已过」归 `jobExpiry.ts`（另一条确定性规则），本模块不重复解析日期。
//
// 回归：scripts/liveness-regression.mjs（纯逻辑，无外部运行时）
import type { JobMeta, PendingItem } from './types';

/** 判死信号来源：文本文案 / HTTP 状态 / 详情页被跳回列表页 */
export type LivenessSignal = 'text' | 'http' | 'redirect';

export interface LivenessVerdict {
  dead: boolean;
  /** 面向用户的判定理由（写进岗位卡的「已关闭」说明与日志） */
  reason: string;
  signal: LivenessSignal | null;
  /** 命中的原文（日志与回归定位用，UI 不必展示） */
  evidence: string;
}

function alive(): LivenessVerdict {
  return { dead: false, reason: '', signal: null, evidence: '' };
}

/**
 * 关闭文案行的长度上限。
 * 超过此长度的行视为「正文 / 散文」，不参与判死 —— 这是本模块防误杀的核心护栏，
 * 改动前先读上面的口径 2。
 */
export const MAX_SIGNAL_LINE = 30;

/**
 * 关闭类 UI 文案。每条都必须能在真实页面横幅 / 卡片上独立成行，
 * 且**不得**与 JD 常见表述混淆：
 *   · 不收「招满即止」（JD 里表示「招满为止」，是在招）；只收「已招满」；
 *   · 不收「长期有效」「长期招聘」；
 *   · 「截止」只收「招聘/投递已结束」，不碰「截止日期」（那是 jobExpiry 的事）。
 */
const CLOSED_PATTERNS: { re: RegExp; label: string }[] = [
  // 行尾裸「已关闭」：标题 / 卡片上常见「前端开发工程师（已关闭）」这种写法，
  // 前面不一定出现「职位 / 岗位」二字。行尾锚定 + 短行上限两道护栏防误伤正文。
  { re: /[（(【[]?\s*已关闭\s*[）)】\]]?\s*$/, label: '已关闭' },
  { re: /(?:该|此)?职位(?:已|已经)?(?:关闭|下线|下架|失效|过期|撤销|取消)/, label: '职位已关闭' },
  { re: /(?:该|此)?岗位(?:已|已经)?(?:关闭|下线|下架|失效|过期|撤销|取消)/, label: '岗位已关闭' },
  { re: /(?:该|此)?(?:职位|岗位)(?:不存在|已不存在)/, label: '职位不存在' },
  { re: /(?:招聘|投递|招募)(?:已|已经)(?:结束|截止)/, label: '招聘已结束' },
  { re: /(?:已|正在)?(?:停止|暂停|终止)招聘/, label: '停止招聘' },
  { re: /已停招/, label: '已停招' },
  { re: /(?:已|已经)招满/, label: '已招满' },
  { re: /职位已下线/, label: '职位已下线' },
];

/**
 * 在文本中找关闭证据（逐行、短行）。
 * @returns 命中时返回 dead=true 的判定；没有明确证据一律返回 dead=false
 */
export function judgeClosedText(text: unknown): LivenessVerdict {
  const src = String(text ?? '');
  if (!src) return alive();
  for (const rawLine of src.split(/[\n\r]+/)) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line || line.length > MAX_SIGNAL_LINE) continue;
    for (const p of CLOSED_PATTERNS) {
      if (p.re.test(line)) {
        return { dead: true, reason: `页面提示「${line}」`, signal: 'text', evidence: line };
      }
    }
  }
  return alive();
}

/** 各平台的「列表 / 搜索页」URL 形态（窄匹配，认不出来就返回 false → 不判死） */
const LIST_URL_PATTERNS: Record<string, RegExp[]> = {
  boss: [/zhipin\.com\/web\/geek\/job(?:[/?#]|$)/i],
  liepin: [/liepin\.com\/zhaopin(?:[/?#]|$)/i],
  zhaopin: [/zhaopin\.com\/sou(?:[/?#]|$)/i],
  job51: [/51job\.com\/pc\/search(?:[/?#]|$)/i, /51job\.com\/pc\/joblist(?:[/?#]|$)/i],
};

/** 各平台的「岗位详情页」URL 形态（窄匹配，认不出来 → 不启用跳转判死） */
const DETAIL_URL_PATTERNS: Record<string, RegExp[]> = {
  boss: [/\/job_detail\//i],
  liepin: [/\/job\/[^/?#]+\.shtml/i, /\/a\/[^/?#]+\.shtml/i],
  zhaopin: [/\/jobdetail\//i, /zhaopin\.com\/jobs?\//i],
  job51: [/\/pc\/jobdetail/i, /jobdetail/i],
};

/** 该 URL 是否是平台列表 / 搜索页（窄匹配；未登记平台返回 false） */
export function isJobListUrl(url: unknown, platform?: string | null): boolean {
  const u = String(url || '');
  const pf = String(platform || '').trim();
  const list = LIST_URL_PATTERNS[pf];
  if (!u || !list) return false;
  return list.some((re) => re.test(u));
}

/** 该 URL 是否是平台岗位详情页（窄匹配；未登记平台返回 false） */
export function isJobDetailUrl(url: unknown, platform?: string | null): boolean {
  const u = String(url || '');
  const pf = String(platform || '').trim();
  const detail = DETAIL_URL_PATTERNS[pf];
  if (!u || !detail) return false;
  return detail.some((re) => re.test(u));
}

export interface LivenessInput {
  /** 页面状态文本 / 卡片文本 / 岗位标题（**不含 JD 正文**，见口径 2） */
  text?: string | null;
  /** 详情页 HTTP 状态码（采集侧拿到时才有） */
  httpStatus?: number | null;
  /** 请求前的岗位详情 URL */
  url?: string | null;
  /** 跟随跳转后的最终 URL */
  finalUrl?: string | null;
  platform?: string | null;
}

/**
 * 综合判定（HTTP → 文本 → 跳转，命中即返回）。
 * 任何一路缺数据都只是「这条路没有证据」，不影响其它路，也不会因此判死。
 */
export function judgeLiveness(input: LivenessInput | null | undefined): LivenessVerdict {
  if (!input) return alive();
  const { text, httpStatus, url, finalUrl, platform } = input;

  // 1. HTTP：只有 404 / 410 是明确证据（403/429/5xx 都可能是风控或临时故障 → 放行）
  const status = typeof httpStatus === 'number' ? httpStatus : Number(httpStatus);
  if (Number.isFinite(status) && (status === 404 || status === 410)) {
    return { dead: true, reason: `岗位详情页返回 ${status}，页面已不存在`, signal: 'http', evidence: String(status) };
  }

  // 2. 文本：UI 文案行
  const byText = judgeClosedText(text);
  if (byText.dead) return byText;

  // 3. 跳转：原链接是详情页，最终落到列表页 → 平台把该岗位下线了
  if (url && finalUrl && String(url) !== String(finalUrl)) {
    if (isJobDetailUrl(url, platform) && isJobListUrl(finalUrl, platform)) {
      return {
        dead: true,
        reason: '岗位详情页已跳回职位列表，该岗位已被平台下线',
        signal: 'redirect',
        evidence: String(finalUrl),
      };
    }
  }

  return alive();
}

/**
 * 对**已入库**的岗位做本地探活（出队前置校验用，零成本、不开页面）。
 *
 * ⚠️ 只拼 `title` + `cardText`：JD 正文是散文，拼进来会误杀（见口径 2）。
 */
export function judgeStoredLiveness(
  job: Pick<JobMeta, 'title' | 'cardText' | 'url' | 'platform'> | null | undefined
): LivenessVerdict {
  if (!job) return alive();
  const text = [job.title, job.cardText]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean)
    .join('\n');
  return judgeLiveness({ text, url: job.url, platform: job.platform });
}

/** 判死后的状态收口：转 `skipped`（不是 `failed`），并记下判定时间与理由供 UI 标注 */
export function closedSkipPatch(
  verdict: LivenessVerdict,
  now: number = Date.now()
): Partial<PendingItem> & Pick<PendingItem, 'status'> {
  const reason = verdict.reason || '岗位已关闭';
  return { status: 'skipped', error: reason, closedDetectedAt: now, closedReason: reason };
}

/** 该岗位是否已被探活判定为「已关闭」（UI 用它出中立标签，不要拿 status==='skipped' 反推） */
export function isClosedJob(p: { closedDetectedAt?: number } | null | undefined): boolean {
  return Number(p?.closedDetectedAt || 0) > 0;
}
