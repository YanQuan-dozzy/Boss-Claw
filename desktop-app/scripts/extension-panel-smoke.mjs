// 真实 Chromium DOM + 离线样本页。仅模拟扩展 API，运行打包前的侧栏、后台和注入脚本。
// BOSSCLAW_TEST_BROWSER 可指定本机 Chrome/Edge 可执行文件路径。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { chromium } from 'playwright-core';

const base = fileURLToPath(new URL('../extension/', import.meta.url));
const executablePath = process.env.BOSSCLAW_TEST_BROWSER;
const browser = await chromium.launch({ headless: true, executablePath });
const errors = [];
try {
  const tab = await browser.newPage();
  const panel = await browser.newPage({ viewport: { width: 360, height: 760 } });
  for (const p of [panel, tab]) {
    p.setDefaultTimeout(5000);
    p.on('pageerror', e => { errors.push(e.message); console.error(e); });
  }
  const shot = async name => {
    if (process.env.BOSSCLAW_PANEL_SHOTS) {
      await panel.screenshot({ path: join(process.env.BOSSCLAW_PANEL_SHOTS, name + '.png'), fullPage: true });
    }
    assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name);
  };

  // 所有页面均为本地 HTML，浏览器不会访问招聘网站。
  const url = 'https://www.zhipin.com/job_detail/1.html';
  const job = {
    '@type': 'JobPosting', title: '前端开发工程师', hiringOrganization: { name: '示例科技' },
    url, jobLocation: [{ address: { addressLocality: '上海' } }, { address: { addressLocality: '杭州' } }],
    jobLocationType: 'TELECOMMUTE', applicantLocationRequirements: [{ name: '中国' }],
    baseSalary: { currency: 'CNY', value: { minValue: 19000, maxValue: 28000, unitText: 'MONTH' } },
    description: '负责数据看板和组件库的开发与维护，要求熟悉 React、TypeScript、Vue 和 CSS，有 3 年以上相关经验。需要对复杂应用进行性能优化，并参与新产品的交互设计与可用性测试。',
  };
  const html = '<script type="application/ld+json">' + JSON.stringify(job) + '</script>' +
    Array.from({ length: 90 }, (_, i) => '<a href="/job_detail/' + (i + 1) + '.html">' +
      (i ? '测试岗位 ' + (i + 1) : job.title) + '</a>').join('') +
    '<form><label>姓名<input id="name" value="原值"></label><label>邮箱<input id="email"></label>' +
    '<label>手机<input id="phone"></label><label>信用卡号<input autocomplete="cc-number"></label>' +
    '<label>密码<input type="password"></label><label>同意条款<input type="checkbox"></label>' +
    '<input type="submit"></form>';
  await tab.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await tab.goto(url);
  await tab.evaluate(() => {
    window.submits = 0;
    document.addEventListener('submit', e => { e.preventDefault(); window.submits++; });
    window.listeners = [];
    window.signals = [];
    window.chrome.runtime = { sendMessage: msg => window.signals.push(msg), onMessage: { addListener: fn => window.listeners.push(fn) } };
  });

  const storage = {};
  const noop = { addListener() {} };
  const worker = vm.createContext({
    URL, setTimeout, clearTimeout, AbortController,
    chrome: {
      runtime: { onMessage: noop, onInstalled: noop, onStartup: noop },
      action: { onClicked: noop },
      storage: { local: {
        get: async () => structuredClone(storage),
        set: async obj => { Object.assign(storage, structuredClone(obj)); },
        remove: async keys => { for (const key of keys) delete storage[key]; },
      } },
      tabs: {
        query: (_, cb) => cb([{ id: 1 }]),
        sendMessage: (_, msg, cb) => tab.evaluate(data => new Promise(resolve => {
          for (const fn of window.listeners) fn(data, {}, resolve);
        }), msg).then(cb),
      },
      scripting: { executeScript: async ({ files }) => {
        for (const file of files) await tab.addScriptTag({ path: join(base, file) });
      } },
    },
    importScripts(...files) {
      for (const file of files) vm.runInContext(readFileSync(join(base, file), 'utf8'), worker, { filename: file });
    },
  });
  worker.importScripts('background.js');
  const jobRequests = [];
  await panel.exposeFunction('sendToWorker', msg => {
    if (['MATCH', 'CAPTURE', 'LOCAL_EDIT', 'AI_ANALYZE'].includes(msg.type)) jobRequests.push(msg);
    return worker.handleMessage(msg);
  });
  await panel.exposeFunction('saveLocal', obj => worker.chrome.storage.local.set(obj));
  await panel.addInitScript(() => {
    window.chrome.runtime = { sendMessage: (msg, cb) => window.sendToWorker(msg).then(cb) };
    window.chrome.storage = { local: { get: (_, cb) => cb({}), set: window.saveLocal }, onChanged: { addListener() {} } };
  });
  await panel.goto(pathToFileURL(join(base, 'sidepanel.html')).href);
  const click = selector => panel.locator(selector).click();
  const view = name => click('nav [data-view="' + name + '"]');
  await shot('home');
  assert.equal(await panel.isVisible('#preview'), false);
  await click('#listScanBtn');
  await panel.waitForSelector('#scanResultBtn');
  assert.equal(storage.bc_jobs.length, 90);
  await click('#scanResultBtn');
  assert.equal(await panel.inputValue('#jobFilter'), 'incomplete');
  for (let i = 0; i < 3; i++) await click('#moreJobs');
  assert.equal(await panel.locator('.jobitem').count(), 90);
  await panel.fill('#jobSearch', '前端');
  assert.equal(await panel.locator('.jobitem').count(), 1);
  await click('[data-act="applied"]');
  await panel.waitForSelector('.s-applied');

  await view('profile');
  await panel.fill('#pSkills', 'React, TypeScript, CSS');
  await panel.fill('#pYears', '4');
  await click('#facts summary');
  await panel.fill('#pName', '测试用户');
  await panel.fill('#pEmail', 'applicant@example.org');
  await panel.fill('#pPhone', '13800000000');
  await click('#saveProfileBtn');
  await panel.waitForSelector('#profileHint.ok');
  await shot('profile');
  await view('capture');
  await click('#extractBtn');
  await panel.waitForSelector('#matchGreetingWrap');
  assert.equal(await panel.inputValue('#fTitle'), job.title);
  assert.equal(await panel.inputValue('#fLoc'), '上海 / 杭州 / 远程（中国）');
  assert.equal(await panel.inputValue('#fSalary'), '19000–28000 CNY/月');
  assert.equal(await panel.isVisible('#aiAnalyzeBtn'), false);
  await click('#captureBtn');
  await panel.waitForSelector('#saveStatus.ok');
  assert.equal(await panel.isDisabled('#captureBtn'), true);
  assert.equal(storage.bc_jobs.length, 90);
  assert.equal(storage.bc_jobs.find(j => j.url === url).status, 'applied');
  await shot('match');
  await panel.fill('#fTitle', '另一份岗位');
  assert.equal(await panel.isVisible('#matchGreetingWrap'), false);
  await view('library');
  await panel.selectOption('#jobFilter', 'applied');
  await panel.fill('#jobSearch', 'React 性能优化');
  assert.equal(await panel.locator('.jobitem').count(), 1);
  const tracked = () => storage.bc_jobs.find(j => j.url === url);
  const today = await panel.evaluate(() => window.BossClawLocalStore.localDay());
  await click('[data-act="star"]');
  await panel.waitForSelector('.star[aria-pressed=true]');
  await panel.selectOption('#jobFilter', 'starred');
  await click('[data-act="track"]');
  await panel.fill('#trackNote', '备好作品集 <b>本人备注</b>');
  await panel.fill('#trackEntry', '已预约周五面试');
  await click('[data-days="3"]');
  assert.ok(await panel.inputValue('#trackDate') > today);
  await click('[data-days="0"]');
  await shot('follow');
  await click('#trackSave');
  await panel.waitForSelector('.job-note');
  assert.equal(await panel.locator('.job-note b').count(), 0);
  assert.equal(tracked().followUp, today);
  await click('[data-act="log"]');
  assert.ok((await panel.textContent('#trackEntries')).includes('已预约周五面试'));
  await click('#trackCancel');
  await panel.fill('#jobSearch', '预约周五 React');
  assert.equal(await panel.locator('.jobitem').count(), 1);
  await panel.fill('#jobSearch', '作品集 React');
  assert.equal(await panel.locator('.jobitem').count(), 1);
  await shot('library');
  await view('capture');
  panel.once('dialog', dialog => dialog.accept());
  await click('#closePreview');
  await shot('today');
  await click('#dueBanner');
  assert.equal(await panel.inputValue('#jobFilter'), 'due');
  assert.equal(await panel.locator('.jobitem').count(), 1);
  await click('[data-act="review"]');
  await panel.waitForSelector('#matchGreetingWrap');
  assert.equal(await panel.inputValue('#fTitle'), job.title);
  assert.equal(jobRequests.at(-1).type, 'MATCH');
  await panel.fill('#fTitle', '前端开发工程师（组件库）');
  await click('#captureBtn');
  await panel.waitForSelector('#saveStatus.ok');
  assert.equal(tracked().job.title, '前端开发工程师（组件库）');
  assert.equal(tracked().status, 'applied');
  assert.ok(tracked().starred && tracked().note.includes('作品集'));
  assert.equal(jobRequests.at(-1).type, 'LOCAL_EDIT');
  assert.ok(!JSON.stringify(jobRequests).includes('本人备注'));
  await click('#closePreview');
  await click('[data-act="track"]');
  await click('#clearDate');
  await click('#trackSave');
  await panel.waitForSelector('#localEmpty');
  assert.equal(tracked().followUp, '');
  await panel.selectOption('#jobFilter', 'starred');
  await click('[data-act="track"]');
  await panel.fill('#trackNote', '取消的修改');
  await click('#trackCancel');
  assert.ok(tracked().note.includes('作品集'));
  panel.once('dialog', dialog => dialog.dismiss());
  await click('[data-act="remove"]');
  assert.equal(storage.bc_jobs.length, 90);

  await view('apply');
  assert.equal(await panel.isChecked('#afEnabled'), false);
  await click('#afEnabled');
  await click('#afScanBtn');
  await panel.waitForSelector('.af-row');
  assert.equal(await panel.locator('.af-row').count(), 6);
  assert.equal(await panel.locator('.af-row.blocked').count(), 3);
  assert.equal(await panel.locator('.af-check:checked').count(), 2);
  await shot('apply');
  await click('.af-row:first-child .af-check');
  panel.once('dialog', dialog => dialog.dismiss());
  await click('#afFillBtn');
  assert.equal(await tab.inputValue('#name'), '原值');
  assert.equal(await tab.inputValue('#email'), '');
  await tab.fill('#email', '已修改');
  panel.once('dialog', dialog => dialog.accept());
  await click('#afFillBtn');
  await panel.waitForSelector('.af-row.failed');
  assert.equal(await tab.inputValue('#name'), '测试用户');
  assert.equal(await tab.inputValue('#email'), '已修改');
  assert.equal(await tab.inputValue('#phone'), '');
  assert.equal(storage.bc_af_history.length, 2);
  assert.ok(!JSON.stringify(storage.bc_af_history).includes('测试用户'));
  await click('#afScanBtn');
  await panel.waitForSelector('#afReview');
  await tab.evaluate(() => history.pushState({}, '', '/other'));
  await click('#afFillBtn');
  await panel.waitForSelector('#afStatus.warn');
  assert.equal(await tab.inputValue('#phone'), '');
  assert.equal(await tab.evaluate(() => window.submits), 0);
  // 提交搜索表单、只点击申请、失败提示和隐藏文字都不能作为成功依据。
  await tab.evaluate(link => {
    history.replaceState({}, '', link);
    document.body.insertAdjacentHTML('beforeend', '<button id="apply">申请职位</button>');
  }, url);
  await tab.click('input[type="submit"]');
  await tab.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<p>投递成功</p>'));
  assert.equal(await tab.evaluate(() => window.signals.length), 0);
  await tab.click('#apply');
  await tab.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<p>投递失败</p><p hidden>投递成功</p>'));
  assert.equal(await tab.evaluate(() => window.signals.length), 0);
  await tab.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<p>投递成功！</p><p>投递成功！</p>'));
  const signals = await tab.evaluate(() => window.signals);
  assert.deepEqual(signals, [{ type: 'PAGE_APPLY_SIGNAL', reason: 'success', url }]);
  await tab.click('#apply');
  await tab.evaluate(() => {
    history.pushState({}, '', '/other');
    document.body.insertAdjacentHTML('beforeend', '<p>投递成功</p>');
  });
  assert.equal(await tab.evaluate(() => window.signals.length), 1);
  await worker.handleMessage({ type: 'LOCAL_SET_STATUS', id: tracked().id, status: 'new' });
  await worker.handleMessage({ type: 'PAGE_APPLY_SIGNAL', reason: 'click', url });
  assert.equal(tracked().status, 'new');
  await Promise.all([
    worker.handleMessage(signals[0]),
    worker.handleMessage({ type: 'LOCAL_TRACK', id: tracked().id, patch: { followUp: today } }),
  ]);
  assert.equal(tracked().status, 'applied');
  assert.equal(tracked().followUp, today);
  assert.equal(tracked().appliedBy, 'page_signal');
  // @graph 多岗位仅在 URL 唯一命中时提取，不把整页导航当作短 JD。
  const alternative = { ...job, url: '/other', title: '结构化岗位', baseSalary: { currency: 'USD', value: 35, unitText: 'HOUR' },
    description: '负责数据可视化、开发和维护前端组件库与通用工具。' };
  await tab.evaluate(postings => {
    document.querySelector('script[type="application/ld+json"]').textContent = JSON.stringify({ '@graph': postings });
  }, [job, alternative]);
  const extracted = await worker.handleMessage({ type: 'INJECT_EXTRACT' });
  assert.equal(extracted.payload.job.title, alternative.title);
  assert.equal(extracted.payload.job.salary, '35 USD/小时');
  assert.equal(extracted.payload.job.description, alternative.description);
  await tab.evaluate(() => history.replaceState({}, '', '/unknown'));
  assert.equal((await worker.handleMessage({ type: 'INJECT_EXTRACT' })).error, 'ambiguous_job');
  // 当前页面诊断：只读返回提取摘要，不保存岗位。
  await tab.evaluate(link => history.replaceState({}, '', link), url);
  const diag = await worker.handleMessage({ type: 'DIAGNOSE_PAGE' });
  assert.equal(diag.ok, true);
  assert.equal(diag.report.title, job.title);
  assert.ok(diag.report.descLen > 20 && diag.report.method && diag.report.listCapable === true);
  assert.equal(storage.bc_jobs.length, 90);

  await click('#settingsBtn');
  // 独立设置：填写求职偏好并保存 → 记录按偏好标记与筛选（设置存 bc_settings，可独立于桌面端）
  await click('#prefDetails > summary');
  await panel.fill('#prefCities', '上海');
  await panel.fill('#prefMinSalary', '15');
  await panel.fill('#prefInclude', '前端');
  await click('#settingsSaveBtn');
  await panel.waitForSelector('#settingsHint.ok');
  assert.equal(storage.bc_settings.preference.cities[0], '上海');
  assert.equal(storage.bc_settings.preference.minSalaryK, 15);
  assert.equal(storage.bc_settings.records.maxJobs, 300);
  await view('library');
  await panel.selectOption('#jobFilter', 'fit');
  assert.equal(await panel.textContent('#localStats'), '1 / 90 条');
  assert.equal(await panel.locator('.s-pref-fit').count(), 1);
  await panel.selectOption('#jobFilter', 'unfit');
  assert.equal(await panel.textContent('#localStats'), '89 / 90 条');
  await panel.selectOption('#jobFilter', 'starred');
  await click('#settingsBtn');
  await panel.emulateMedia({ colorScheme: 'dark' });
  await panel.setViewportSize({ width: 300, height: 700 });
  await click('#aiDetails summary');
  await shot('settings-dark');
  for (const name of ['library', 'apply', 'profile', 'capture']) {
    await view(name);
    await shot(name + '-dark');
    if (name === 'library') {
      await click('[data-act="track"]');
      await shot('follow-dark');
      await panel.keyboard.press('Escape');
    }
  }
  await click('#settingsBtn');
  await click('section[data-panel="settings"] > details:last-of-type summary');
  panel.once('dialog', dialog => dialog.accept());
  await click('#wipeAllBtn');
  await panel.waitForSelector('#wipeHint:not(:empty)');
  assert.deepEqual(storage, {});
  assert.deepEqual(errors, []);
  console.log('扩展侧栏冒烟通过：多岗位采集、搜索与分页、收藏跟进、历史编辑与匹配、投递信号、网申审阅与失败即停、填写记录、清除、窄屏布局。');
} finally {
  await browser.close();
}
