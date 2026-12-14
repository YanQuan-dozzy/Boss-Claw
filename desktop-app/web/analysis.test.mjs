import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createAnalysisQueue } from './analysis.mjs';

// Use the real bundled worker, with an in-memory snapshot and a loopback gateway only.
for (const name of Object.keys(process.env)) if (name.startsWith('BOSSCLAW_LLM_')) delete process.env[name];
const fixture = JSON.parse(await readFile(new URL('./fixtures/boss-job.json', import.meta.url), 'utf8'));
const job = { ...fixture.fields, url: fixture.url };
const key = 'bossclaw-data';
const preferences = 'bossclaw-settings-v2';
const resumeText = 'private-fixture 候选人，工作经历：从事全栈开发工作五年，熟悉 TypeScript、React、Node.js 与数据库开发。';
async function workspace() {
  const state = { resumeText, pending: [] };
  const config = {};
  let revision = 0;
  const queue = createAnalysisQueue({ async request(write) {
    if (!write) return { status: 200, revisions: { [key]: revision }, items: {
      [key]: JSON.stringify({ state }), [preferences]: JSON.stringify({ state: { config } }),
    } };
    assert.equal(write.revision, revision);
    Object.assign(state, JSON.parse(write.value).state);
    return { status: 200, revision: ++revision };
  } });
  const submit = args => queue.submit({ kind: 'match', revision, ...args });
  async function complete(args) {
    const result = await submit(args);
    assert.equal(result.status, 202);
    await queue.settled();
    const task = queue.status(result.task.id);
    assert.equal(task.state, 'done', task.error);
    return state.pending[0];
  }
  await complete({ kind: 'profile' });
  return { state, config, submit, complete };
}

async function mockGateway(t, reply) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    requests++;
    const content = reply();
    if (!content) { res.writeHead(503); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.BOSSCLAW_LLM_BASE_URL = 'http://127.0.0.1:' + server.address().port + '/v1';
  process.env.BOSSCLAW_LLM_MODEL = 'fixture';
  process.env.BOSSCLAW_LLM_API_KEY = randomUUID();
  t.after(() => {
    server.close();
    for (const name of Object.keys(process.env)) if (name.startsWith('BOSSCLAW_LLM_')) delete process.env[name];
  });
  return () => requests;
}

test('52 is below the default 60 and passes exactly at 52 on retry, preserving the original card', async () => {
  const { state, config, submit, complete } = await workspace();
  const first = await complete({ job: { ...job, platform: 'liepin' } });
  assert.equal(first.status, 'skipped');
  assert.match(first.error, /52.*60/);
  assert.equal(first.job.platform, 'boss');
  assert.equal(first.deliveryGreeting, '');
  const retryId = first.id;
  Object.assign(first, { starred: true, userNote: '备注' });
  for (const invalid of [{ job, retryId }, { retryId: 'missing' }, { retryId, kind: 'profile' }, { job: { ...job, loginWall: true } }]) {
    assert.equal((await submit(invalid)).status, 400);
  }
  for (const field of ['closedDetectedAt', 'riskBlocked']) {
    first[field] = true;
    assert.equal((await submit({ retryId })).status, 400);
    delete first[field];
  }
  config.minQueueScore = 52;
  const next = await complete({ retryId });
  assert.equal(next.analysis.score, 52);
  assert.equal(next.status, 'pending');
  assert.equal(next.retryCount, 1);
  for (const field of ['id','createdAt','runId','starred','userNote']) assert.equal(next[field], first[field]);
  assert.equal(state.pending.length, 1);
  assert.equal((await submit({ retryId })).status, 400);
});

test('hard filters prevent gateway calls and retain a reason even with a zero queue threshold', async t => {
  const { config, state, complete } = await workspace();
  const count = await mockGateway(t, () => null);
  for (const [setting, fields, reason] of [
    [{ excludedCompanies: ['星海科技'] }, {}, /公司黑名单/],
    [{ excludedRecruiters: ['张女士'] }, { recruiterName: '张女士' }, /招聘方黑名单/],
    [{ excludedJobDescKeywords: ['TypeScript'] }, {}, /排除关键字/],
    [{ excludeHeadhunters: true }, { isHeadhunter: true }, /猎头/],
    [{ excludeExpiredJobs: true }, { description: '岗位描述，截止日期：2020年01月01日' }, /截止/],
    [{ hrActivityFilter: 'online' }, { hrActive: '本月活跃' }, /活跃/],
    [{ minSalaryMode: 'month', minSalaryPerMonth: 50000 }, {}, /月薪/],
    [{ excludeOutsourcing: true }, { description: '项目外包，长期驻场开发。' }, /外包/],
  ]) {
    state.pending = [];
    for (const key of Object.keys(config)) delete config[key];
    Object.assign(config, setting, { minQueueScore: 0 });
    const item = await complete({ job: { ...job, ...fields } });
    assert.match(item.error, reason);
    assert.equal(item.status, 'skipped');
    assert.ok(!item.webReview);
    assert.equal(item.deliveryGreeting, '');
    assert.equal(count(), 0);
  }
});

test('gateway failures and invalid scores require review until a new AI score is received', async t => {
  const { state, config, complete } = await workspace();
  config.minQueueScore = 0;
  let response = null;
  const count = await mockGateway(t, () => response);
  const first = await complete({ job });
  assert.ok(count() > 0);
  assert.equal(first.webReview, true);
  const retryId = first.id;
  for (const score of [null, '', false, 101, -1, 'unknown']) {
    response = { score, fitLevel: 'strong', greeting: '测试' };
    const failed = await complete({ retryId });
    assert.equal(failed.webReview, true);
    assert.equal(failed.status, 'skipped');
    assert.equal(failed.deliveryGreeting, '');
    assert.equal(failed.analysis.greeting, '');
  }
  response = { score: 34, fitLevel: 'unfit', reason: '测试拒绝' };
  const rejected = await complete({ retryId });
  assert.ok(!rejected.webReview);
  assert.match(rejected.error, /不推荐/);
  response = { score: 90, fitLevel: 'strong', greeting: '您好，希望沟通前端岗位。' };
  const passed = await complete({ retryId });
  assert.equal(passed.id, retryId);
  assert.equal(passed.status, 'pending');
  assert.equal(passed.analysis.scoreSource, 'ai');
  assert.ok(!passed.error && !passed.webReview);
  assert.equal(state.pending.length, 1);
});
