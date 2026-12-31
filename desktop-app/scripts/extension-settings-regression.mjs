// extension-settings-regression.mjs —— 扩展「独立设置」回归
//
// 锁五件事：
//   ① settings.js 纯函数：默认值 / 清洗 / 表单校验 / 薪资解析 / 偏好评估（缺字段不判不符）/ 设置导出导入；
//   ② localMatch.js：独立模式匹配档位阈值可由设置调整（默认 81/65/50 不变，非法阈值回落默认）；
//   ③ localStore.js：本机记录上限可由设置调整（100–1000，默认 300），入库与备份恢复都生效；
//   ④ ai.js：简历解析 prompt 与 JSON 解析（白名单字段、不编造、空结果返回 null）；
//   ⑤ 静态口径：background/sidepanel 接入设置与诊断，manifest 权限不扩大，settings.js 不联网。
//
// 用法：node scripts/extension-settings-regression.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const settings = require(join(root, 'extension', 'settings.js'));
const store = require(join(root, 'extension', 'localStore.js'));
const match = require(join(root, 'extension', 'localMatch.js'));
const ai = require(join(root, 'extension', 'ai.js'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

// ===== ① settings.js =====
{
  const d = settings.normalizeSettings(null);
  eq('默认偏好为空', [d.preference.cities, d.preference.jobType, d.preference.minSalaryK, d.preference.includeTerms, d.preference.excludeTerms, d.preference.excludeCompanies], [[], 'any', 0, [], [], []]);
  eq('默认阈值 81/65/50', d.match, { strongMin: 81, matchMin: 65, cautiousMin: 50 });
  eq('默认记录上限 300', d.records.maxJobs, 300);
  ok('默认无偏好', settings.hasPreference(null) === false);
}
{
  const s = settings.normalizeSettings({
    preference: {
      cities: '北京、上海, 北京; 杭州\n深圳，上海',
      jobType: 'internship',
      minSalaryK: '15',
      includeTerms: '前端, React、React；Node',
      excludeTerms: '外包, 驻场',
      excludeCompanies: '某某人力',
      unknownField: '忽略我',
    },
    match: { strongMin: 90, matchMin: 75, cautiousMin: 60 },
    records: { maxJobs: '500' },
    ai: { apiKey: 'sk-should-not-leak' },
  });
  eq('城市列表拆分去重', s.preference.cities, ['北京', '上海', '杭州', '深圳']);
  eq('关键词列表拆分去重（大小写不敏感）', s.preference.includeTerms, ['前端', 'React', 'Node']);
  eq('排除词/公司解析', [s.preference.excludeTerms, s.preference.excludeCompanies], [['外包', '驻场'], ['某某人力']]);
  eq('自定义阈值保留', s.match, { strongMin: 90, matchMin: 75, cautiousMin: 60 });
  eq('自定义记录上限保留', s.records.maxJobs, 500);
  ok('未知字段被忽略', !('ai' in s) && !('unknownField' in s.preference));
  ok('有偏好配置', settings.hasPreference(s) === true);
  eq('城市数量上限 10', settings.cleanList(Array.from({ length: 20 }, (_, i) => '城市' + i), 10, 20).length, 10);
  eq('空项被丢弃', settings.cleanList(' 、 , ; 北京 ', 10, 20), ['北京']);
}
{
  const bad = settings.normalizeSettings({
    preference: { jobType: 'evil', minSalaryK: -5 },
    match: { strongMin: 60, matchMin: 70, cautiousMin: 50 },
    records: { maxJobs: 99999 },
  });
  eq('非法 jobType 回落 any', bad.preference.jobType, 'any');
  eq('负薪资下限夹紧 0', bad.preference.minSalaryK, 0);
  eq('阈值倒挂回落默认 81/65/50', bad.match, { strongMin: 81, matchMin: 65, cautiousMin: 50 });
  eq('超界记录上限夹紧 1000', bad.records.maxJobs, 1000);
  eq('过小记录上限夹紧 100', settings.normalizeSettings({ records: { maxJobs: 50 } }).records.maxJobs, 100);
  eq('空记录上限回落 300', settings.normalizeSettings({ records: { maxJobs: '' } }).records.maxJobs, 300);
  ok('阈值超 100 回落默认', settings.thresholdsValid({ strongMin: 120, matchMin: 60, cautiousMin: 40 }) === false);
  ok('阈值相等不合法', settings.thresholdsValid({ strongMin: 70, matchMin: 70, cautiousMin: 40 }) === false);
}
{
  const good = { preference: { minSalaryK: 10, jobType: 'fulltime' }, match: { strongMin: 80, matchMin: 60, cautiousMin: 40 }, records: { maxJobs: 400 } };
  eq('合法表单校验通过', settings.validateSettingsInput(good), { ok: true });
  eq('阈值倒挂被拒绝', settings.validateSettingsInput({ ...good, match: { strongMin: 50, matchMin: 60, cautiousMin: 40 } }).error, 'match_thresholds');
  eq('阈值超界被拒绝', settings.validateSettingsInput({ ...good, match: { strongMin: 101, matchMin: 60, cautiousMin: 40 } }).error, 'match_thresholds');
  eq('阈值留空被拒绝', settings.validateSettingsInput({ ...good, match: { strongMin: '', matchMin: 60, cautiousMin: 40 } }).error, 'match_thresholds');
  eq('记录上限过小被拒绝', settings.validateSettingsInput({ ...good, records: { maxJobs: 99 } }).error, 'records_max');
  eq('记录上限过大被拒绝', settings.validateSettingsInput({ ...good, records: { maxJobs: 1001 } }).error, 'records_max');
  eq('薪资下限越界被拒绝', settings.validateSettingsInput({ ...good, preference: { minSalaryK: 501 } }).error, 'min_salary');
  eq('求职类型非法被拒绝', settings.validateSettingsInput({ ...good, preference: { jobType: 'x' } }).error, 'job_type');
}
{
  eq('薪资 30-50K → 30K', settings.parseSalaryMonthlyK('30-50K'), 30);
  eq('薪资 15K-25K → 15K', settings.parseSalaryMonthlyK('15K-25K'), 15);
  eq('薪资 1.5-2.5万 → 15K', settings.parseSalaryMonthlyK('1.5-2.5万'), 15);
  eq('薪资混合单位 8千-1.2万 → 8K', settings.parseSalaryMonthlyK('8千-1.2万'), 8);
  eq('薪资 元/月 → 19K', settings.parseSalaryMonthlyK('19000–28000 CNY/月'), 19);
  eq('薪资 元/天 → 按 5 天×52/12 月工作日折算', settings.parseSalaryMonthlyK('200-300元/天'), Math.round((200 * (5 * 52 / 12) / 1000) * 10) / 10);
  eq('薪资 元/小时 → 按 8 小时折算', settings.parseSalaryMonthlyK('25元/小时'), Math.round((25 * 8 * (5 * 52 / 12) / 1000) * 10) / 10);
  eq('薪资 万/年 → 月薪', settings.parseSalaryMonthlyK('20-30万/年'), Math.round((200000 / 12 / 1000) * 10) / 10);
  eq('薪资 30K·13薪 → 30K', settings.parseSalaryMonthlyK('30K·13薪'), 30);
  eq('薪资 面议 → null', settings.parseSalaryMonthlyK('面议'), null);
  eq('薪资空 → null', settings.parseSalaryMonthlyK(''), null);
  eq('薪资 3-5年经验 → null', settings.parseSalaryMonthlyK('3-5年经验'), null);
}
{
  const job = {
    title: '前端开发工程师',
    company: '示例科技',
    location: '上海·浦东',
    salary: '20-30K',
    description: '负责 React 数据看板与组件库开发，需要熟悉 TypeScript 与 Node.js。',
  };
  const pref = {
    preference: {
      cities: '北京、上海', jobType: 'fulltime', minSalaryK: 15,
      includeTerms: '前端,React', excludeTerms: '外包', excludeCompanies: '某某人力',
    },
  };
  const fit = settings.evaluatePreference(job, pref);
  eq('偏好符合', [fit.configured, fit.level, fit.label, fit.misses.length], [true, 'fit', '符合偏好', 0]);
  ok('符合原因含命中城市/关键词/薪资', fit.hits.some((x) => x.includes('上海')) && fit.hits.some((x) => x.includes('前端')) && fit.hits.some((x) => x.includes('20K')), JSON.stringify(fit.hits));

  const lowSalary = settings.evaluatePreference({ ...job, salary: '10-12K' }, pref);
  eq('薪资低于下限 → 不符合', lowSalary.level, 'unfit');
  ok('原因说明薪资', lowSalary.misses.some((x) => x.includes('低于期望')), JSON.stringify(lowSalary.misses));

  const negotiate = settings.evaluatePreference({ ...job, salary: '面议' }, pref);
  ok('薪资未识别不判不符（unknown 而非 miss）', !negotiate.misses.some((x) => x.includes('薪资')) && negotiate.unknown.some((x) => x.includes('薪资')), JSON.stringify(negotiate));

  const cityMiss = settings.evaluatePreference({ ...job, location: '广州·天河' }, pref);
  eq('城市不符 → 不符合', cityMiss.level, 'unfit');
  ok('原因说明地点', cityMiss.misses.some((x) => x.includes('地点不在目标城市')), JSON.stringify(cityMiss.misses));

  const noLoc = settings.evaluatePreference({ ...job, location: '' }, pref);
  ok('地点未识别记 unknown 不记 miss', !noLoc.misses.some((x) => x.includes('地点')) && noLoc.unknown.some((x) => x.includes('地点')), JSON.stringify(noLoc));

  const keywordMiss = settings.evaluatePreference({ ...job, title: '销售经理', description: '负责客户拓展与渠道维护。' }, pref);
  ok('岗位关键词未命中 → 不符合', keywordMiss.level === 'unfit' && keywordMiss.misses.some((x) => x.includes('岗位关键词')), JSON.stringify(keywordMiss));

  const excluded = settings.evaluatePreference({ ...job, company: '某某人力资源有限公司' }, pref);
  ok('排除公司命中 → 不符合', excluded.level === 'unfit' && excluded.misses.some((x) => x.includes('排除公司')), JSON.stringify(excluded));

  const excludedTerm = settings.evaluatePreference({ ...job, description: job.description + ' 该岗位为外包驻场。' }, pref);
  ok('排除关键词命中 → 不符合', excludedTerm.level === 'unfit' && excludedTerm.misses.some((x) => x.includes('排除关键词')), JSON.stringify(excludedTerm));

  const intern = settings.evaluatePreference({ ...job, title: '前端开发实习生' }, pref);
  ok('全职期望命中实习岗 → 不符合', intern.level === 'unfit' && intern.misses.some((x) => x.includes('实习')), JSON.stringify(intern.misses));

  const none = settings.evaluatePreference(job, null);
  eq('未配置偏好 → 未设置/unknown', [none.configured, none.level, none.label, none.misses.length], [false, 'unknown', '未设置', 0]);

  const internOnly = settings.evaluatePreference({ title: '后端工程师', description: '负责服务端开发' }, { preference: { jobType: 'internship' } });
  ok('只设实习且未发现实习标记 → 未判定（不误判不符）', internOnly.level === 'unknown' && internOnly.misses.length === 0, JSON.stringify(internOnly));
  const internHit = settings.evaluatePreference({ title: '后端开发实习生', description: '实习三个月' }, { preference: { jobType: 'internship' } });
  eq('只设实习且命中实习岗 → 符合', internHit.level, 'fit');
}
{
  const src = {
    preference: { cities: '北京', minSalaryK: 12 },
    match: { strongMin: 85, matchMin: 70, cautiousMin: 55 },
    records: { maxJobs: 450 },
    ai: { apiKey: 'sk-secret' },
  };
  const text = settings.exportSettings(src, 1767225600000);
  const obj = JSON.parse(text);
  ok('导出 kind=settings 且含时间戳', obj.app === 'bossclaw-extension' && obj.kind === 'settings' && obj.exportedAt === '2026-01-01T00:00:00.000Z');
  ok('导出不含 AI 密钥/未知字段', !text.includes('sk-secret') && !('ai' in obj.settings));
  const back = settings.importSettings(text);
  ok('导入成功且与规范化设置一致', back.ok && JSON.stringify(back.settings) === JSON.stringify(settings.normalizeSettings(src)));
  eq('导入非法 JSON → invalid_json', settings.importSettings('{oops').error, 'invalid_json');
  eq('导入非设置备份 → invalid_format', settings.importSettings(JSON.stringify({ items: [] })).error, 'invalid_format');
  eq('导入非对象 → invalid_format', settings.importSettings('[]').error, 'invalid_format');
  const extra = settings.importSettings(JSON.stringify({ kind: 'settings', settings: { preference: { cities: '杭州' }, aiKey: 'leak' } }));
  ok('导入白名单清洗（多余字段丢弃）', extra.ok && extra.settings.preference.cities[0] === '杭州' && !('aiKey' in extra.settings));
  eq('maxJobsOf 读取上限', settings.maxJobsOf(src), 450);
}

// ===== ② localMatch 阈值 =====
{
  eq('默认阈值 70 分 → 匹配', match.fitLevelFromScore(70), { level: 'match', label: '匹配' });
  eq('自定义阈值 70 分 → 推荐', match.fitLevelFromScore(70, { strongMin: 65, matchMin: 40, cautiousMin: 20 }), { level: 'strong', label: '推荐' });
  eq('自定义阈值 70 分 → 谨慎', match.fitLevelFromScore(70, { strongMin: 90, matchMin: 80, cautiousMin: 60 }), { level: 'cautious', label: '谨慎' });
  eq('自定义阈值 30 分 → 不推荐', match.fitLevelFromScore(30, { strongMin: 90, matchMin: 80, cautiousMin: 60 }), { level: 'unfit', label: '不推荐' });
  eq('非法阈值（倒挂）回落默认 70 分 → 匹配', match.fitLevelFromScore(70, { strongMin: 50, matchMin: 60, cautiousMin: 40 }), { level: 'match', label: '匹配' });
  eq('无分数仍为谨慎', match.fitLevelFromScore(null, { strongMin: 65, matchMin: 40, cautiousMin: 20 }).level, 'cautious');

  const job = {
    title: '高级前端工程师',
    description: '任职要求：3-5年经验，熟练掌握 React、TypeScript、Node.js，具备分布式与性能优化经验。',
  };
  const profile = { skills: 'React、TypeScript、CSS', years: '3', degree: '本科' };
  const base = match.buildLocalMatch(job, profile, '');
  ok('默认阈值档位与分数自洽', base.fitLevel === match.fitLevelFromScore(base.score).level, `${base.fitLevel}/${base.score}`);
  const okScore = base.score >= 2;
  ok('样例分数可做自定义阈值测试', okScore, String(base.score));
  if (okScore) {
    const custom = match.buildLocalMatch(job, profile, '', undefined, { strongMin: base.score, matchMin: base.score - 1, cautiousMin: 0 });
    eq('buildLocalMatch 应用自定义阈值（强推荐）', custom.fitLevel, 'strong');
    eq('自定义阈值不影响分数本身', custom.score, base.score);
  }
  if (base.score <= 96) {
    const lower = match.buildLocalMatch(job, profile, '', undefined, { strongMin: base.score + 3, matchMin: base.score + 2, cautiousMin: base.score + 1 });
    eq('buildLocalMatch 应用更高阈值（不推荐）', lower.fitLevel, 'unfit');
  }
}

// ===== ③ localStore 记录上限 =====
{
  eq('normalizeMaxJobs 默认 300', store.normalizeMaxJobs(undefined), 300);
  eq('normalizeMaxJobs 下限 100', store.normalizeMaxJobs(1), 100);
  eq('normalizeMaxJobs 上限 1000', store.normalizeMaxJobs(5000), 1000);
  const rec = (i) => store.makeJobRecord({ url: 'https://jobs.test/' + i, job: { title: '岗位 ' + i } });
  let list = [];
  for (let i = 0; i < 120; i += 1) list = store.upsertJob(list, rec(i), { maxJobs: 100 }).list;
  ok('maxJobs=100 入库裁剪到 100', list.length === 100, String(list.length));
  ok('裁剪保留最新记录', list[0].job.title === '岗位 119');
  eq('不传 maxJobs 仍用默认 300', store.MAX_JOBS, 300);

  const backup = JSON.stringify({ items: Array.from({ length: 150 }, (_, i) => ({ url: 'https://jobs.test/b' + i, job: { title: '备份 ' + i } })) });
  const imported = store.importJobsJson([], backup, { maxJobs: 100 });
  ok('导入备份按 maxJobs 截断并统计 skipped', imported.ok && imported.total === 100 && imported.skipped === 50, JSON.stringify({ total: imported.total, skipped: imported.skipped }));
  const importedDefault = store.importJobsJson([], backup);
  ok('导入备份默认上限 300（150 条全部导入）', importedDefault.total === 150 && importedDefault.skipped === 0, JSON.stringify({ total: importedDefault.total, skipped: importedDefault.skipped }));
}

// ===== ④ ai.js 简历解析 =====
{
  ok('简历 skill 含不编造约束与注入防护', ai.RESUME_SYSTEM.includes('不得编造') && ai.RESUME_SYSTEM.includes(ai.INJECTION_GUARD));
  const msgs = ai.buildResumeMessages('张三，本科，3年前端经验，熟悉 React、TypeScript。');
  ok('简历消息只带简历文本', msgs.length === 2 && msgs[0].role === 'system' && msgs[1].content.includes('React') && !msgs[1].content.includes('apiKey'));
  const parsed = ai.parseResumeResponse('```json\n{"skills":["React"," TypeScript ","React",""],"years":3,"degree":"本科","city":"上海","direction":"前端开发"}\n```');
  ok('解析代码块 JSON 且技能去重', parsed && parsed.skills.length === 2 && parsed.skills[1] === 'TypeScript', JSON.stringify(parsed));
  eq('解析年限/学历/城市/方向', [parsed.years, parsed.degree, parsed.city, parsed.direction], [3, '本科', '上海', '前端开发']);
  const nullYears = ai.parseResumeResponse('{"skills":"Java,Go","years":null,"degree":"","city":"","direction":""}');
  ok('years=null 保留 null，逗号字符串拆技能', nullYears && nullYears.years === null && nullYears.skills.length === 2, JSON.stringify(nullYears));
  eq('years 越界夹紧 40', ai.parseResumeResponse('{"skills":["A"],"years":99}').years, 40);
  eq('全空字段返回 null（不写脏资料）', ai.parseResumeResponse('{"skills":[],"years":null,"degree":"","city":"","direction":""}'), null);
  eq('非 JSON 返回 null', ai.parseResumeResponse('嗯，这是一份不错的简历'), null);
  eq('非法 JSON 返回 null', ai.parseResumeResponse('{oops}'), null);
}

// ===== ⑤ 静态口径 =====
{
  const bg = readFileSync(join(root, 'extension', 'background.js'), 'utf8');
  ok('background 引入 settings.js', bg.includes("importScripts('localStore.js', 'localMatch.js', 'qaBank.js', 'ai.js', 'settings.js')"));
  ok('background 定义 bc_settings 与 SETTINGS 消息', bg.includes("const K_SETTINGS = 'bc_settings'") && bg.includes("type === 'SETTINGS_GET'") && bg.includes("type === 'SETTINGS_SET'") && bg.includes("type === 'SETTINGS_RESET'"));
  ok('background SETTINGS_SET 经 normalize 白名单保存', /type === 'SETTINGS_SET'[\s\S]{0,300}normalizeSettings\(msg\.settings\)[\s\S]{0,100}storageSet/.test(bg));
  const cap = bg.slice(bg.indexOf("if (type === 'CAPTURE')"), bg.indexOf("if (type === 'LOCAL_LIST')"));
  ok('CAPTURE 入库使用设置上限', cap.includes('maxJobs: settings.records.maxJobs'));
  const matchBlock = bg.slice(bg.indexOf("if (type === 'MATCH')"), bg.indexOf("if (type === 'BRIDGE_STATUS')"));
  ok('MATCH 把设置阈值传给独立匹配', matchBlock.includes('settings.match'));
  ok('LOCAL_WIPE 清除设置', /LOCAL_WIPE[\s\S]{0,300}K_SETTINGS/.test(bg));
  const diag = bg.slice(bg.indexOf("if (type === 'DIAGNOSE_PAGE')"), bg.indexOf("if (type === 'LOCAL_TRACK')"));
  ok('DIAGNOSE_PAGE 只读：不写库不保存', diag.includes('EXTRACT_JOB') && !/saveJobs|storageSet|storageRemove/.test(diag));
  const resume = bg.slice(bg.indexOf("if (type === 'AI_RESUME_PARSE')"), bg.indexOf("if (type === 'LOCAL_PROFILE_GET')"));
  ok('AI_RESUME_PARSE 只返回结果不写资料', resume.includes('parseResumeResponse') && !/storageSet|LOCAL_PROFILE|saveJobs/.test(resume));

  const js = readFileSync(join(root, 'extension', 'sidepanel.js'), 'utf8');
  ok('sidepanel 接入设置模块与消息', ['settingsMod', "type: 'SETTINGS_GET'", "type: 'SETTINGS_SET'", "type: 'SETTINGS_RESET'", 'evaluatePreference'].every((s) => js.includes(s)));
  ok('sidepanel 记录筛选/上限使用设置', js.includes("filter === 'fit' || filter === 'unfit'") && js.includes('state.maxJobs'));
  ok('sidepanel 不再写死 store.MAX_JOBS', !js.includes('store.MAX_JOBS'));

  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('侧栏含独立设置卡片与控件', ['id="prefDetails"', 'id="prefCities"', 'id="prefJobType"', 'id="prefMinSalary"', 'id="prefInclude"', 'id="prefExclude"', 'id="prefCompanies"', 'id="matchStrongMin"', 'id="matchMin"', 'id="matchCautiousMin"', 'id="recordsMaxJobs"', 'id="settingsSaveBtn"', 'id="settingsExportBtn"', 'id="settingsImportBtn"', 'id="settingsResetBtn"', 'id="diagBtn"', 'id="resumeParseBtn"', 'id="matchPreference"'].every((s) => html.includes(s)));
  ok('侧栏引入 settings.js', html.includes('<script src="settings.js"></script>'));
  ok('记录筛选含偏好选项', html.includes('<option value="fit">符合偏好</option>') && html.includes('<option value="unfit">不符合偏好</option>'));
  ok('最后一张设置卡片仍是本机数据（清除按钮可达）', /<details class="card">\s*<summary>[^<]*<svg[^>]*>[\s\S]*?<\/svg>本机数据<\/summary>/.test(html));

  const settingsSrc = readFileSync(join(root, 'extension', 'settings.js'), 'utf8');
  ok('settings.js 不联网不直接碰浏览器存储', !/fetch\s*\(|XMLHttpRequest|chrome\.storage|chrome\.runtime/.test(settingsSrc));

  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  ok('权限仍为最小集（未新增 notifications 等）', manifest.permissions.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)));
  ok('host_permissions 仍仅 127.0.0.1', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)/.test(h)));
}

console.log(`\n[扩展独立设置回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：偏好评估 / 薪资解析 / 阈值与记录上限生效 / 设置备份 / 简历解析 / 静态口径');
