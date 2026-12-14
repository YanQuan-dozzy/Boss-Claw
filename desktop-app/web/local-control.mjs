// Optional local-only MCP transport. The socket is inside the private data directory.
import { createServer } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

const key = 'bossclaw-data';
const responseError = (error) => ({ error });
export function createActions(db, analysis, schedules) {
  return async function invoke(action, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return responseError('invalid');
    if (action === 'task') return analysis.status(params.id) || responseError('unknown_task');
    if (action === 'schedules') return schedules.view();
    if (action === 'backup') return schedules.backup();
    const snap = await db.request(null);
    if (snap.status !== 200) return responseError('unavailable');
    const revision = snap.revisions[key] ?? 0;
    const envelope = JSON.parse(snap.items[key] || '{"state":{},"version":2}');
    const data = envelope.state;
    switch (action) {
      case 'status':
        return { revision, resumeChars: data.resumeText?.length || 0, profile: data.profile?.generation?.mode || null,
          jobs: data.pending?.length || 0, task: analysis.current() || null, delivery: false };
      case 'profile':
        return { revision, profile: data.profile || null };
      case 'jobs': {
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 20;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) return responseError('invalid_page');
        return { revision, total: data.pending?.length || 0, items: (data.pending || []).slice(offset, offset + limit).map(item => ({
          id: item.id, status: item.status, title: item.job?.title, company: item.job?.company,
          score: item.analysis?.score, source: item.analysis?.scoreSource, decision: item.analysis?.decision,
          review: Boolean(item.webReview), reason: item.error || undefined,
        })) };
      }
      case 'set_resume': {
        if (params.revision !== revision) return responseError('stale');
        if (analysis.current()) return responseError('busy');
        const { text, fileName = 'resume.txt' } = params;
        if (typeof text !== 'string' || !text.trim() || text.length > 160000 ||
            typeof fileName !== 'string' || !fileName.trim() || fileName.length > 240 || /[\\/\x00-\x1f]/.test(fileName)) return responseError('invalid_resume');
        if (text === data.resumeText && fileName === data.resumeFileName) return { revision, unchanged: true };
        if (data.resumeText && params.replace !== true) return responseError('replace_required');
        if (data.resumeText && text !== data.resumeText) {
          await schedules.backup();
          data.profile = null;
          data.profileDraft = null;
          data.directionPlan = null;
        }
        Object.assign(data, {resumeText: text, resumeFileName: fileName});
        const saved = await db.request({key, revision, value: JSON.stringify(envelope)});
        return saved.status === 200 ? { revision: saved.revision, chars: text.length } : responseError(saved.status === 409 ? 'stale' : 'storage');
      }
      case 'rebuild_profile':
      case 'match': {
        if (params.revision !== revision) return responseError('stale');
        const result = await analysis.submit({ kind: action === 'match' ? 'match' : 'profile', revision, job: params.job, retryId: params.retryId });
        return result.task || responseError(result.error || 'invalid');
      }
      default: return responseError('unsupported');
    }
  };
}

// A process killed before close() leaves a socket inode. Do not touch an
// active service or unrelated files in the data directory.
async function recoverSocket(socket) {
  const prior = await lstat(socket).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (!prior) return;
  if (!prior.isSocket() || prior.uid !== process.getuid()) throw Error('Unexpected agent socket path');
  const stale = await new Promise((resolve, reject) => {
    const probe = createConnection(socket);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', err => err.code === 'ECONNREFUSED' ? resolve(true) : reject(err));
    probe.setTimeout(1000, () => probe.destroy(Error('Socket check timed out')));
  });
  if (!stale) throw Error('Web MCP already running');
  const current = await lstat(socket);
  if (current.isSocket() && current.ino === prior.ino && current.dev === prior.dev) await unlink(socket);
}

export async function listenLocal(dataDir, invoke) {
  if (typeof process.getuid !== 'function') throw Error('Web MCP requires Unix sockets');
  const socket = join(dataDir, 'agent.sock');
  await recoverSocket(socket);
  const service = createServer(async (req, res) => {
    const send = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (req.method !== 'POST' || req.url !== '/invoke' || req.headers['content-type'] !== 'application/json') return send(404, {});
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return send(413, {});
        chunks.push(chunk);
      }
      const {action, params} = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await invoke(action, params);
      send(result.error ? 400 : 200, result);
    } catch { send(400, responseError('request_failed')); }
  });
  await new Promise((ok, fail) => service.once('error', fail).listen(socket, ok));
  try { await chmod(socket, 0o600); } catch (err) { service.close(); throw err; }
  return () => new Promise(done => service.close(done));
}
