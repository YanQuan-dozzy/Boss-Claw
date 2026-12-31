// 工作台语义索引的渲染层编排（纯客户端）：plan → 只把缺失/变化条目连文本发过去 → sync。
// 同一批岗位（相同 id+文本哈希签名）在途时共享同一个 Promise，避免每次输入防抖都重复发 IPC。
import { electronApi } from '@/lib/electronApi';
import type { PendingItem } from './types';
import { hashText, jobVectorText } from './localVector';

export interface JobsSyncResult {
  ok: boolean;
  indexed?: number;
  embedded?: number;
  code?: string;
  error?: string;
}

let queue: Promise<unknown> = Promise.resolve();
let inflightSig = '';
let inflight: Promise<JobsSyncResult> | null = null;

function prepare(jobs: PendingItem[]) {
  const items = [];
  for (const p of jobs) {
    if (!p || !p.id) continue;
    const text = jobVectorText(p);
    items.push({ id: p.id, hash: hashText(text), text });
  }
  const sig = hashText(items.map((it) => `${it.id}:${it.hash}`).join('\n'));
  return { items, sig };
}

/** 确保 jobs 索引与当前岗位列表一致（增量；未装包/运行时不可用返回 ok:false，不抛错） */
export function ensureJobsVectors(jobs: PendingItem[]): Promise<JobsSyncResult> {
  const { items, sig } = prepare(jobs);
  if (!items.length) return Promise.resolve({ ok: true, indexed: 0, embedded: 0 });
  if (inflight && inflightSig === sig) return inflight;
  const run = queue.then(async (): Promise<JobsSyncResult> => {
    const plan = await electronApi.vector.sync({
      collection: 'jobs',
      plan: true,
      items: items.map(({ id, hash }) => ({ id, hash })),
    });
    if (!plan.ok) {
      return { ok: false, error: plan.error || '向量索引不可用', code: plan.code };
    }
    const missing = new Set(plan.missing || []);
    if (!plan.stale && missing.size === 0) {
      return { ok: true, indexed: plan.total ?? items.length, embedded: 0 };
    }
    const full = items.map((it) => (plan.stale || missing.has(it.id) ? it : { id: it.id, hash: it.hash }));
    const r = await electronApi.vector.sync({ collection: 'jobs', items: full });
    if (!r.ok) return { ok: false, error: r.error || '向量索引同步失败', code: r.code };
    return {
      ok: true,
      indexed: r.total ?? items.length,
      embedded: (r.added || 0) + (r.updated || 0),
    };
  });
  queue = run.then(() => undefined, () => undefined);
  inflight = run;
  inflightSig = sig;
  void run.finally(() => {
    if (inflight === run) inflight = null;
  }).catch(() => undefined);
  return run;
}

/** 测试/复位用：丢弃单飞状态与队列 */
export function resetJobsVectorState() {
  inflight = null;
  inflightSig = '';
  queue = Promise.resolve();
}
