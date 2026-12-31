// 浏览器扩展采集 → 工作台「外部岗位」的纯逻辑（A1）
//
// 口径（见 docs/升级方案-扩展与本地向量-2026-12-30.md §2.2）：
//   · 扩展只做只读采集；外部岗位进「待确认」列表供匹配 / 定制简历 / 面试，但 **永不进入投递队列**
//     （护栏：source === 'extension' 的条目在确认 / 批量确认 / 引擎选岗 / 自动沟通全部被跳过）。
//   · 只接受 http/https URL + 标题 + ≥20 字 JD 正文，缺字段就拒绝，不猜。
import type { JobMeta, PendingItem } from './types';

export const EXTERNAL_SOURCE = 'extension' as const;
const VALID_PLATFORMS = new Set(['boss', 'liepin', 'zhaopin', 'job51']);

export interface CapturedJob {
  id: string;
  source?: string;
  capturedAt: number;
  url: string;
  pageTitle?: string;
  job: {
    title: string;
    company?: string;
    location?: string;
    salary?: string;
    description: string;
    platform?: string;
    site?: string;
    jobId?: string;
    url?: string;
  };
  extract?: { method?: string; confidence?: number };
}

export interface ExtensionStatus {
  ok?: boolean;
  enabled: boolean;
  running: boolean;
  host?: string;
  port: number;
  configuredPort?: number;
  hasToken: boolean;
  tokenPrefix?: string;
  pairedAt?: number;
  whitelist: string[];
  inboxCount: number;
  lastError?: string;
  error?: string;
}

export interface ExtensionInboxResult {
  ok: boolean;
  items: CapturedJob[];
  count?: number;
  error?: string;
}

export interface ExtensionPairCodeResult {
  ok: boolean;
  code?: string;
  expiresAt?: number;
  ttlMs?: number;
  error?: string;
}

/** 是否为外部采集岗位（唯一判据；投递护栏全部走这里）。 */
export function isExternalPending(p: Pick<PendingItem, 'source'> | null | undefined): boolean {
  return Boolean(p && p.source === EXTERNAL_SOURCE);
}

/** 归一化 URL：保留业务参数、大小写和 hash 路由，移除锚点与跟踪参数。 */
export function normalizeCapturedUrl(input: string): string {
  try {
    const u = new URL(String(input || '').trim());
    if (!/^#!?\//.test(u.hash)) u.hash = '';
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from', 'ka', 'ref']) {
      u.searchParams.delete(k);
    }
    if (/(^|\.)(zhipin\.com|liepin\.com|zhaopin\.com|51job\.com)$/.test(u.hostname)) {
      u.searchParams.delete('securityId');
      u.searchParams.delete('lid');
    }
    return u.origin + u.pathname.replace(/\/$/, '') + u.search + u.hash;
  } catch {
    return String(input || '').trim().toLowerCase();
  }
}

function softKey(title: string, company: string): string {
  return `${String(title || '').replace(/\s+/g, ' ').trim().toLowerCase()}|${String(company || '').replace(/\s+/g, ' ').trim().toLowerCase()}`;
}

/** 把扩展上报的采集结果转成待确认岗位；数据不合法返回 null（不写脏数据）。 */
export function capturedToPending(raw: unknown): PendingItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<CapturedJob>;
  const j = (c.job && typeof c.job === 'object' ? c.job : {}) as Partial<CapturedJob['job']>;
  const url = String(j.url || c.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const title = String(j.title || '').trim().slice(0, 200);
  if (!title) return null;
  const description = String(j.description || '').trim().slice(0, 20000);
  if (description.length < 20) return null;
  const platformRaw = String(j.platform || '').trim().toLowerCase();
  const platform = VALID_PLATFORMS.has(platformRaw) ? (platformRaw as JobMeta['platform']) : undefined;
  const job: JobMeta = {
    title,
    company: String(j.company || '').trim().slice(0, 120),
    location: String(j.location || '').trim().slice(0, 120),
    salary: String(j.salary || '').trim().slice(0, 80),
    description,
    url,
    ...(platform ? { platform } : {}),
    ...(j.site ? { site: String(j.site).slice(0, 120) } : {}),
    ...(j.jobId ? { jobId: String(j.jobId).slice(0, 80) } : {}),
  };
  const id = typeof c.id === 'string' && /^ext-[a-z0-9]+$/i.test(c.id) ? c.id : `ext-${Number(c.capturedAt) || Date.now()}`;
  return {
    id,
    job,
    status: 'pending',
    createdAt: Number(c.capturedAt) || Date.now(),
    deliveryGreeting: '',
    retryCount: 0,
    source: EXTERNAL_SOURCE,
  };
}

/**
 * 与现有 pending 判重（链接相同，或无链接的旧岗位标题及公司相同），返回尚未入库的条目。
 * 真正写入仍走 useDataStore.addPendingItem（它还有 jobId / 软匹配兜底）。
 */
export function newCapturedItems(pending: PendingItem[], captured: unknown[]): PendingItem[] {
  const ids = new Set(pending.map(p => p.id));
  const urls = new Set<string>();
  const softs = new Set<string>();
  for (const p of pending) {
    const u = normalizeCapturedUrl(String(p.job?.url || ''));
    if (u) urls.add(u);
    else if (p.job?.title && p.job?.company) softs.add(softKey(String(p.job.title), String(p.job.company)));
  }
  const out: PendingItem[] = [];
  for (const raw of captured) {
    const item = capturedToPending(raw);
    if (!item) continue;
    const u = normalizeCapturedUrl(String(item.job.url || ''));
    const s = softKey(String(item.job.title || ''), String(item.job.company || ''));
    if ((u && urls.has(u)) || (item.job.company && softs.has(s)) || ids.has(item.id)) continue;
    urls.add(u);
    ids.add(item.id);
    out.push(item);
  }
  return out;
}

/** 侧栏/日志用的采集摘要（不外传）。 */
export function capturedSummary(raw: unknown): string {
  const c = raw as Partial<CapturedJob> | null;
  const j = c?.job || ({} as Partial<CapturedJob['job']>);
  const t = String(j.title || '').trim() || '未命名岗位';
  const comp = String(j.company || '').trim();
  return comp ? `${comp} · ${t}` : t;
}

export const EXTERNAL_PLATFORM_LABEL = '外部采集';

/** 统一的状态默认值，避免页面拿到半截对象。 */
export function normalizeExtensionStatus(raw: unknown): ExtensionStatus {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ExtensionStatus>;
  return {
    ok: r.ok !== false,
    enabled: Boolean(r.enabled),
    running: Boolean(r.running),
    host: String(r.host || '127.0.0.1'),
    port: Number(r.port) || 17651,
    configuredPort: Number(r.configuredPort) || 17651,
    hasToken: Boolean(r.hasToken),
    tokenPrefix: String(r.tokenPrefix || ''),
    pairedAt: Number(r.pairedAt) || 0,
    whitelist: Array.isArray(r.whitelist) ? r.whitelist.map(String) : [],
    inboxCount: Number(r.inboxCount) || 0,
    lastError: r.lastError || r.error || '',
  };
}
