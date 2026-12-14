import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { validateNavigationUrl } from './browser.mjs';

const key = 'bossclaw-data';
const settingsKey = 'bossclaw-settings-v2';
const maxAge = 12 * 60 * 60 * 1000;

// One analysis at a time per single-user workspace. The storage worker performs
// the final revision check, independently of the initiating HTTP connection.
export function createAnalysisQueue(db, spawn = compute) {
  const records = new Map();
  let active;
  function status(id) {
    const record = records.get(id);
    return record ? { ...record } : null;
  }
  async function submit({ kind, revision, job, retryId }) {
    if (active) return { status: 409, error: 'busy' };
    if (!['profile', 'match'].includes(kind) || !Number.isSafeInteger(revision)) return { status: 400 };
    if (retryId !== undefined && (kind !== 'match' || job !== undefined || typeof retryId !== 'string' || !retryId)) return {status:400};
    const snap = await db.request(null);
    if (snap.status !== 200) return { status: 503 };
    if (active) return { status: 409, error: 'busy' };
    if (snap.revisions[key] !== revision) return { status: 409, error: 'stale' };
    const envelope = JSON.parse(snap.items[key] || '{}');
    const data = envelope.state;
    if (!data?.resumeText?.trim() || (kind === 'match' && !data.profile)) return { status: 400 };
    if (kind === 'match') {
      if (retryId) {
        const item = data.pending?.find(p => p.id === retryId);
        if (item?.status !== 'skipped' || item.riskBlocked || item.closedDetectedAt) return {status:400};
        job = item.job;
      }
      const target = validateNavigationUrl(job?.url);
      if (!target.ok || typeof job.title !== 'string' || !job.title.trim() ||
          typeof job.description !== 'string' || !job.description.trim() || job.loginWall || job.isListPage ||
          ![job.company, job.salary, job.location].some(s => typeof s === 'string' && s.trim())) return {status:400};
      job = { ...job, platform: target.platform };
    }
    const settings = JSON.parse(snap.items[settingsKey] || '{}').state?.config || {};
    const task = { id: randomUUID(), kind, revision, state: 'running', created: Date.now() };
    for (const [id, r] of records) if (r.created < task.created - maxAge) records.delete(id);
    while (records.size >= 32) records.delete(records.keys().next().value);
    records.set(task.id, task);
    active = task;
    taskPromise = Promise.resolve().then(async () => {
      const result = await spawn({ kind, data, settings, job, retryId });
      if (!result?.patch) {
        task.state = 'failed';
        task.error = result?.error || 'analysis';
        return;
      }
      const value = JSON.stringify({ ...envelope, state: { ...data, ...result.patch } });
      if (Buffer.byteLength(value) > 15 * 1024 * 1024) throw Error('snapshot too large');
      const write = await db.request({ key, revision, value, expectedSettings: snap.revisions[settingsKey] ?? 0 });
      if (write.status !== 200) {
        task.state = 'failed';
        task.error = write.status === 409 ? 'stale' : 'storage';
      } else {
        task.state = 'done';
        task.committed = write.revision;
      }
    }).catch(() => {
      task.state = 'failed';
      task.error = 'analysis';
    }).finally(() => { active = undefined; });
    return { status: 202, task: status(task.id) };
  }
  let taskPromise = Promise.resolve();
  return { submit, status, current: () => active && status(active.id), settled: () => taskPromise };
}

function compute(input) {
  const env = {};
  for (const k of ['BOSSCLAW_LLM_MODEL', 'BOSSCLAW_LLM_API_KEY', 'BOSSCLAW_LLM_BASE_URL', 'BOSSCLAW_LLM_CONTEXT']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../dist-worker/analysis.cjs', import.meta.url), {
      workerData: input, env, resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const deadline = setTimeout(() => { void worker.terminate(); }, 540000);
    worker.once('message', result => { resolve(result); void worker.terminate(); });
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(deadline); reject(Error('worker stopped')); });
  });
}
