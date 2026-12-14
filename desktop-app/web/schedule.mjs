// The Web schedule is separate from the desktop schedule. Restoring a desktop
// backup can never turn on network activity. Times use the server time zone.
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const kinds = ['backup', 'profile'];
const dateKey = now => [now.getFullYear(), now.getMonth()+1, now.getDate()].join('-');
const pad = n => String(n).padStart(2, '0');
const localTime = now => pad(now.getHours()) + ':' + pad(now.getMinutes());
const validClock = value => typeof value === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);

async function atomic(file, data) {
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(data), { flag:'wx', mode:0o600, flush:true });
    await rename(tmp, file);
  } finally { await rm(tmp, {force:true}); }
}

export async function createSchedules({ dataDir, db, analysis, clock = () => new Date() }) {
  const config = join(dataDir, 'web-schedule.json');
  const backups = join(dataDir, 'backups');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let state = { revision:0, backup:{ enabled:false, time:'02:00' }, profile:{ enabled:false, time:'08:00' } };
  try {
    const stored = JSON.parse(await readFile(config, 'utf8'));
    if (!Number.isSafeInteger(stored.revision) || kinds.some(k => !validClock(stored[k]?.time) || typeof stored[k]?.enabled !== 'boolean')) throw Error('Invalid Web schedule');
    state = stored;
    // Never retry an interrupted network operation implicitly after a restart.
    for (const kind of kinds) if (state[kind].result === 'running') state[kind].result = 'interrupted';
  } catch (err) { if (err.code !== 'ENOENT') throw err; }

  let queue = Promise.resolve(), timer;
  function serial(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  const view = () => structuredClone({ ...state, zone });
  async function patch(kind, fields) {
    const next = { ...state, revision:state.revision + 1, [kind]:{ ...state[kind], ...fields } };
    await atomic(config, next);
    state = next;
  }
  function update({kind, enabled, time, revision}) {
    return serial(async () => {
      if (!kinds.includes(kind) || typeof enabled !== 'boolean' || !validClock(time)) return {status:400};
      if (revision !== state.revision) return {status:409};
      await patch(kind, { enabled, time });
      return {status:200, ...view()};
    });
  }
  async function backup() {
    const snap = await db.request(null);
    if (snap.status !== 200) throw Error('Cannot read workspace');
    const {format,items,revisions} = snap;
    await mkdir(backups, {recursive:true, mode:0o700});
    const name = 'workspace-' + clock().toISOString().replaceAll(':','-') + '-' + randomUUID() + '.json';
    await atomic(join(backups, name), {format,items,revisions});
    const owned = (await readdir(backups)).filter(f => /^workspace-[0-9T.Z-]{24}-[0-9a-f-]{36}[.]json$/.test(f)).sort();
    for (const file of owned.slice(0, -14)) await rm(join(backups,file), {force:true});
    return { name, revision:revisions['bossclaw-data'] ?? 0 };
  }
  const tick = () => serial(async () => {
    const now = clock();
    for (const kind of kinds) {
      const spec = state[kind];
      if (!spec.enabled || spec.time !== localTime(now) || spec.day === dateKey(now)) continue;
      // Claim before invoking the action. Missed times do not cause catch-up bursts.
      await patch(kind, {day:dateKey(now), lastRun:now.toISOString(), result:'running'});
      try {
        if (kind === 'backup') {
          await backup();
          await patch(kind, {result:'done'});
        } else {
          const snap = await db.request(null);
          const revision = snap.revisions?.['bossclaw-data'];
          if (!revision) { await patch(kind,{result:'empty'}); continue; }
          const submission = await analysis.submit({kind:'profile',revision});
          if (!submission.task) { await patch(kind,{result:submission.error || 'failed'}); continue; }
          const id = submission.task.id;
          void analysis.settled().then(() => serial(async () => {
            const result = analysis.status(id);
            await patch(kind,{result:result?.error || result?.state || 'failed'});
          })).catch(() => console.error('Could not update schedule status'));
        }
      } catch { await patch(kind,{result:'failed'}); }
    }
  });
  return {
    view, update, tick, backup:() => serial(backup),
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick().catch(() => console.error('Scheduler unavailable')); },15000);
      timer.unref();
    },
    async stop() { clearInterval(timer); timer = undefined; await queue; await analysis.settled(); await queue; },
  };
}
