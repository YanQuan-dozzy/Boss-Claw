// Run after npm run build:web. No network access to real models or job platforms.
import { chromium } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { buildReadResult } from './browser.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { serve } from './server.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'bossclaw-e2e-'));
const password = randomUUID();
const sample = '测试求职者 · 全栈工程师。工作经历：负责测试系统的前后端开发与交付。专业技能：熟悉 TypeScript、Node.js 和 React。项目经历：参与数据分析平台研发，编写自动化测试并承担系统交付与培训。';
let server, browser, requests = 0, unavailable = false;
let lowScore = false;
let releaseResponse;
let waitForRelease;
const gateway = createServer(async (req, res) => {
  const body = [];
  for await (const chunk of req) body.push(chunk);
  if (unavailable) { res.writeHead(503); res.end(); return; }
  if (waitForRelease) await waitForRelease;
  const content = JSON.stringify(requests > 0 ? {
    score: lowScore ? 53 : 90, fitLevel: lowScore ? 'cautious' : 'strong', greeting:'您好，希望沟通前端岗位。',
    matched:['React'], gaps:[], reasons:['TypeScript'], summary:'TypeScript 与 React 技能匹配'
  } : {
    summary:'模拟画像结果，具备前后端项目交付与测试经验。',
    primaryDirections:[{ name:'全栈工程师', confidence:0.9, evidence:['全栈工程师'] }],
    facts:{ skills:['TypeScript','React'] }, hardConstraints:{ locations:[], employmentTypes:[] },
    searchKeywords:['全栈开发']
  });
  if (JSON.parse(Buffer.concat(body).toString()).model === 'test-model') requests++;
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({choices:[{message:{role:'assistant', content},finish_reason:'stop'}]}));
});
const errors = [];
const start = async () => serve({ origin: 'http://127.0.0.1', port: 0, dataDir, password });
const editor = page => page.getByPlaceholder(/在此粘贴简历正文/);
async function open(firstVisit = false) {
  const page = await browser.newPage({viewport:{width:1536,height:950}});
  page.setDefaultTimeout(8000);
  const tab = browser.contexts().length;
  page.on('response', res => {
    if (res.url().endsWith('/api/state')) {
      const {key, revision} = res.request().postDataJSON();
      console.log('State', tab, key, revision, res.status());
    }
  });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('401')) console.log(m.text().slice(0,130)); });
  const origin = 'http://127.0.0.1:' + server.address.port;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.getByLabel('访问密码').fill(password);
  await page.getByRole('button',{name:'登录', exact:true}).click();
  if (firstVisit) await page.getByRole('button',{name:'我知道了'}).click();
  await page.getByText('简历中心',{exact:true}).first().click();
  await editor(page).waitFor({ state:'attached' });
  return page;
}
function saved(page, code = 200) {
  return page.waitForResponse(res => res.url().endsWith('/api/state') && res.request().postDataJSON()?.key === 'bossclaw-data' && res.status() === code);
}
try {
  await new Promise(ok => gateway.listen(0,'127.0.0.1',ok));
  process.env.BOSSCLAW_LLM_BASE_URL = 'http://127.0.0.1:' + gateway.address().port + '/v1';
  process.env.BOSSCLAW_LLM_MODEL = 'test-model';
  process.env.BOSSCLAW_LLM_API_KEY = randomUUID();
  server = await start();
  browser = await chromium.launch({executablePath:process.env.BOSSCLAW_CHROMIUM});
  const first = await open(true);
  await Promise.all([saved(first), first.locator('input[type=file][accept*=".pdf"]').first().setInputFiles({name:'fixture.txt',mimeType:'text/plain',buffer:Buffer.from(sample)})]);
  assert.equal(await editor(first).inputValue(),sample);
  console.log('Upload OK');
  await first.waitForFunction(() => document.getElementById('sync-status')?.innerText.includes('已同步'));
  const second = await open();
  assert.equal(await editor(second).inputValue(),sample);
  const revised = sample + ' 负责自动化测试。';
  await first.bringToFront();
  await editor(first).fill(revised);
  assert.equal(await editor(first).inputValue(), revised);
  first.on('requestfailed', r=>console.log('failed', r.url().split('/').at(-1), r.failure()?.errorText));
  await Promise.all([saved(first),first.getByText('保存原文',{exact:true}).click()]);
  let warned = false;
  second.on('dialog', async dlg => { warned = dlg.message().includes('未保存'); await dlg.dismiss(); });
  await second.bringToFront();
  await editor(second).fill('stale');
  await Promise.all([saved(second,409),second.getByText('保存原文',{exact:true}).click()]);
  await second.getByText(/其他窗口已更新/).waitFor();
  assert.ok(warned);
  await second.close();
  console.log('Conflict warning OK');
  await first.bringToFront();
  await first.getByRole('button',{name:'生成职业画像'}).click();
  await first.waitForFunction(() => Array.from(document.querySelectorAll('textarea')).some(el=>el.value.includes('模拟画像结果')));
  assert.ok(requests>0);
  await first.waitForFunction(() => JSON.parse(localStorage.getItem('bossclaw-data') || '{}').state?.profile?.generation?.aiStatus === 'success' && document.getElementById('sync-status')?.textContent.includes('已同步'));
  unavailable = true;
  // Force a second call with the same saved resume, as in a user retry.
  await first.getByRole('button',{name:'生成职业画像'}).click();
  await first.getByText(/已保留原画像/).waitFor();
  unavailable = false;
  assert.ok(await first.locator('textarea').evaluateAll(els => els.some(el => el.value.includes('模拟画像结果'))));
  console.log('Existing profile preserved on gateway failure');
  await first.getByText('退出登录',{exact:true}).click();
  await first.getByLabel('访问密码').waitFor();
  await first.close();
  await server.close();
  server = await start();
  const restored = await open();
  assert.equal(await editor(restored).inputValue(),revised);
  assert.ok(await restored.locator('textarea').evaluateAll(els => els.some(el=>el.value.includes('模拟画像结果'))));
  await restored.getByText('工作台',{exact:true}).first().click();
  await restored.getByText('启动浏览器',{exact:true}).first().waitFor();
  await restored.locator('.wb-model-row').getByText('test-model',{exact:true}).waitFor();
  const fixture = JSON.parse(await readFile(new URL('./fixtures/boss-job.json',import.meta.url),'utf8'));
  const result = buildReadResult(fixture);
  const actions = [];
  await restored.route('**/api/browser', route => {
    const {action} = route.request().postDataJSON();
    actions.push(action);
    if (!['open','status','snapshot','read'].includes(action)) return route.abort();
    return route.fulfill({json:{ ...result, ok:true, action, running:true, launched:true }});
  });
  await restored.getByText('启动浏览器',{exact:true}).first().click();
  await restored.getByText('读取岗位',{exact:true}).first().click();
  const preview = restored.getByRole('dialog');
  await preview.getByText(fixture.fields.company,{exact:true}).waitFor();
  waitForRelease = new Promise(resolve => { releaseResponse = resolve; });
  const [ack] = await Promise.all([
    restored.waitForResponse(r => r.url().endsWith('/api/analysis')),
    preview.getByText('加入任务',{exact:true}).click(),
  ]);
  assert.equal(ack.status(), 202);
  await restored.close();
  assert.ok(restored.isClosed());
  const whileClosed = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'));
  assert.equal(JSON.parse(whileClosed.items['bossclaw-data']).state.pending.length, 0);
  releaseResponse();
  const resumed = await open();
  await resumed.waitForFunction(() => JSON.parse(localStorage.getItem('bossclaw-data')||'{}').state?.pending?.length === 1);
  const item = await resumed.evaluate(() => JSON.parse(localStorage.getItem('bossclaw-data')).state.pending[0]);
  assert.equal(item.job.company,fixture.fields.company);
  assert.equal(item.analysis?.scoreSource,'ai');
  assert.equal(item.status,'pending');
  assert.ok(actions.includes('read'));
  console.log('Job accepted before close, analyzed after close, review queue restored');
  await resumed.waitForFunction(() => document.getElementById('sync-status')?.innerText.includes('已同步'));
  await editor(resumed).fill(revised + ' 更新');
  await resumed.getByText('保存原文',{exact:true}).click();
  await resumed.close({runBeforeUnload:true});
  const reopened = await open();
  assert.equal(await editor(reopened).inputValue(), revised + ' 更新');
  console.log('Immediate close and reopen OK');
  const scheduleNav = reopened.locator('.nav-btn').filter({hasText:'定时任务'});
  await scheduleNav.click();
  const backups = reopened.getByRole('switch',{name:'工作区备份开关'});
  const profiles = reopened.getByRole('switch',{name:'重建职业画像开关'});
  assert.equal(await backups.getAttribute('aria-checked'),'false');
  assert.equal(await profiles.getAttribute('aria-checked'),'false');
  const clock = reopened.getByLabel('工作区备份时间');
  await clock.fill('15:12');
  await backups.click();
  await reopened.getByRole('button',{name:'保存计划'}).first().click();
  await reopened.getByText('计划已保存').waitFor();
  await reopened.reload();
  await scheduleNav.click();
  await backups.waitFor();
  assert.equal(await backups.getAttribute('aria-checked'),'true');
  assert.equal(await clock.inputValue(),'15:12');
  await reopened.getByRole('button',{name:'立即备份'}).click();
  await reopened.getByText('已备份到服务器私有目录').waitFor();
  console.log('Schedule defaults, save, reload and manual backup OK');
  // Exercise the same UI used by an authenticated user, with no live platform or gateway.
  await reopened.getByText('工作台',{exact:true}).first().click();
  const another = buildReadResult({ ...fixture, url: 'https://www.zhipin.com/job_detail/77665544.html',
    fields: { ...fixture.fields, company: '第二家测试公司', title: '前端研发工程师' } });
  await reopened.route('**/api/browser', route => {
    const { action } = route.request().postDataJSON();
    if (!['open','status','snapshot','read'].includes(action)) return route.abort();
    return route.fulfill({json:{ ...another, ok:true, action, running:true, launched:true }});
  });
  await reopened.getByText('启动浏览器',{exact:true}).first().click();
  await reopened.getByText('读取岗位',{exact:true}).first().click();
  unavailable = true;
  await reopened.getByRole('dialog').getByText('加入任务',{exact:true}).click();
  const filter = label => reopened.locator('.wb-filter-section').getByText(label, {exact:true});
  const jobs = () => reopened.evaluate(() => JSON.parse(localStorage.getItem('bossclaw-data')).state.pending);
  await filter('待复核 1').click();
  const review = (await jobs()).find(p => p.webReview);
  assert.equal(review.status, 'skipped');
  assert.equal(review.deliveryGreeting, '');
  const card = reopened.locator('.wb-jobs .job-card');
  await card.locator('.job-select input').check();
  await reopened.locator('.wb-batch-bar button.ant-btn-primary').click();
  await reopened.getByText(/所选岗位里没有/).waitFor();
  await filter('批量确认').click();
  await Promise.all([saved(reopened), reopened.getByRole('dialog').getByText('确认入队',{exact:true}).click()]);
  await filter('已确认 1').waitFor();
  assert.equal((await jobs()).find(p => p.id === item.id).status, 'approved');
  assert.equal((await jobs()).find(p => p.id === review.id).status, 'skipped');
  unavailable = false;
  lowScore = true;
  const [retry] = await Promise.all([
    reopened.waitForResponse(r => r.url().endsWith('/api/analysis')),
    card.getByText('重新评分',{exact:true}).click(),
  ]);
  assert.equal(retry.request().postDataJSON().retryId, review.id);
  assert.equal(retry.request().postDataJSON().job, undefined);
  await filter('已过滤 1').click();
  await card.getByText(/未达入队门槛/).waitFor();
  await reopened.locator('.wb-filter-section').getByText(/跳过汇总（1）/).click();
  const summary = reopened.getByRole('dialog');
  assert.equal(await summary.getByText('放行',{exact:true}).count(), 0);
  lowScore = false;
  await summary.getByText('重新评分',{exact:true}).click();
  await filter('待确认 1').waitFor();
  const final = await jobs();
  assert.equal(final.length, 2);
  const passed = final.find(p => p.id === review.id);
  assert.equal(passed.status, 'pending');
  assert.equal(passed.retryCount, 2);
  assert.equal(passed.analysis.scoreSource, 'ai');
  assert.ok(!passed.webReview && !passed.error);
  assert.ok(!final.some(p => ['approved_queue','sent'].includes(p.status)));
  await reopened.reload();
  await reopened.getByText('工作台',{exact:true}).first().click();
  await filter('已确认 1').waitFor();
  assert.equal((await jobs()).find(p => p.id === item.id).status, 'approved');
  assert.equal((await jobs()).find(p => p.id === review.id).status, 'pending');
  console.log('Review, batch selection, low score, summary retry, AI recovery and reload OK');
  assert.deepEqual(errors,[]);
  console.log('Mock AI, logout, restart, second device, workbench OK');
} catch (error) {
  for (const ctx of browser?.contexts() || []) for (const page of ctx.pages()) console.error((await page.innerText('body')).slice(0,350));
  console.error(errors);
  throw error;
} finally {
  releaseResponse?.();
  await browser?.close();
  await server?.close();
  gateway.close();
  await rm(dataDir,{recursive:true,force:true});
}
