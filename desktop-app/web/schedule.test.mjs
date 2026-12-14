import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSchedules } from './schedule.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'bc-schedule-'));
  t.after(() => rm(dataDir, {recursive:true, force:true}));
  const key = 'bossclaw-data';
  const snap = { format:1, items:{[key]:JSON.stringify({ state:{ resumeText:'fixture' }, version:2 })}, revisions:{[key]:3} };
  const db = {request: async () => ({status:200,...snap})};
  const tasks = [];
  const analysis = {
    submit: async req => { tasks.push(req); return {task:{id:'fixture'}}; },
    status: () => ({state:'done'}), settled: async () => {},
  };
  const now = new Date(2026, 4, 21, 8, 0, 2);
  const make = () => createSchedules({dataDir, db, analysis, clock:() => now});
  return {s:await make(), dataDir, now, make, tasks, snap, analysis};
}

test('disabled by default, only explicit schedules with valid times and current revision can run', async t => {
  const {s,tasks} = await fixture(t);
  await s.tick();
  assert.deepEqual(tasks, []);
  assert.equal(s.view().backup.enabled,false);
  const plan = { kind:'profile', enabled:true, time:'08:00', revision:0 };
  for (const invalid of [{ time:'25:00' },{ time:'07:60' },{ kind:'deliver' },{kind:'collect'},{enabled:1}]) {
    assert.equal((await s.update({...plan,...invalid})).status,400);
  }
  assert.equal((await s.update(plan)).status,200);
  assert.equal((await s.update(plan)).status,409);
  assert.deepEqual(tasks, []);
});

test('one claim per day across simultaneous ticks and service restarts, no catch-up', async t => {
  const {s,make,now,tasks} = await fixture(t);
  await s.update({kind:'profile',enabled:true,time:'08:00',revision:0});
  await Promise.all([s.tick(),s.tick(),s.tick()]);
  await s.stop();
  assert.deepEqual(tasks,[{kind:'profile',revision:3}]);
  assert.equal(s.view().profile.result,'done');
  const next = await make();
  await next.tick();
  now.setDate(now.getDate()+1);
  now.setMinutes(2);
  await next.tick();
  assert.equal(tasks.length,1);
  now.setDate(now.getDate()+1);
  now.setMinutes(0);
  await next.tick();
  await next.stop();
  assert.equal(tasks.length,2);
});

test('backup is private and complete; rotation only handles the 14 newest managed files', async t => {
  const {s,dataDir,now,snap} = await fixture(t);
  const dir = join(dataDir,'backups');
  await s.update({kind:'backup',enabled:true,time:'08:00',revision:0});
  await s.tick();
  await s.tick();
  assert.equal(s.view().backup.result,'done');
  const names = await readdir(dir);
  assert.equal(names.length,1);
  const file = join(dir,names[0]);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),snap);
  assert.equal((await stat(file)).mode & 0o777,0o600);
  await writeFile(join(dir,'other.json'),'external');
  for (let i=0;i<15;i++) { now.setSeconds(now.getSeconds()+1); await s.backup(); }
  const remaining = await readdir(dir);
  assert.equal(remaining.length,15);
  assert.ok(remaining.includes('other.json'));
  assert.ok(!remaining.includes(names[0]));
});

test('a busy analysis queue does not trigger a second submission later in the same minute', async t => {
  const {s,analysis} = await fixture(t);
  let calls = 0;
  analysis.submit = async () => {calls++; return {error:'busy'};};
  await s.update({kind:'profile',enabled:true,time:'08:00',revision:0});
  await s.tick(); await s.tick();
  assert.equal(s.view().profile.result,'busy');
  assert.equal(calls,1);
});
