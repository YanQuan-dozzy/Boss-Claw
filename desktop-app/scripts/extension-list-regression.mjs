// extension-list-regression.mjs —— 列表页批量采集 / 去重补全 / 备份导入 / 一键清除 回归
//
// 锁四件事：
//   ① listParse.js：四平台岗位详情链接识别、跟踪参数清洗、标题清洗与锚点去重；
//   ② localStore：列表先存（待补 JD）→ 详情页再采集时 merge 补全（不覆盖已有内容/状态）；
//   ③ localStore.importJobsJson：备份导入校验、去重合并、状态保留；
//   ④ 静态口径：列表扫描只读、后台 CAPTURE 使用 merge、侧栏一键清除需二次确认。
//
// 用法：node scripts/extension-list-regression.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const lp = require(join(root, 'extension', 'listParse.js'));
const store = require(join(root, 'extension', 'localStore.js'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

// ===== ① 列表链接识别 =====
eq('平台识别 BOSS', lp.platformOf('https://www.zhipin.com/web/geek/job'), 'boss');
eq('平台识别 猎聘', lp.platformOf('https://www.liepin.com/zhaopin/'), 'liepin');
eq('平台识别 智联', lp.platformOf('https://www.zhaopin.com/'), 'zhaopin');
eq('平台识别 51job', lp.platformOf('https://jobs.51job.com/beijing/'), 'job51');
eq('其它站点不识别', lp.platformOf('https://example.com/job/1'), '');

eq('BOSS 详情链接归一化', lp.matchJobLink('https://www.zhipin.com/job_detail/abc123.html?ka=search_list_1&utm_source=x#top'), 'https://www.zhipin.com/job_detail/abc123.html');
eq('BOSS 列表页不是详情链接', lp.matchJobLink('https://www.zhipin.com/web/geek/job?query=react'), '');
eq('猎聘详情链接', lp.matchJobLink('https://www.liepin.com/job/1951234567.shtml?utm_medium=login'), 'https://www.liepin.com/job/1951234567.shtml');
eq('智联详情链接（jobdetail）', lp.matchJobLink('https://www.zhaopin.com/jobdetail/CC1234567890J40000000000.htm?ref=search'), 'https://www.zhaopin.com/jobdetail/CC1234567890J40000000000.htm');
eq('智联详情链接（jobs 数字）', lp.matchJobLink('https://jobs.zhaopin.com/123456789.htm'), 'https://jobs.zhaopin.com/123456789.htm');
eq('51job 详情链接', lp.matchJobLink('https://jobs.51job.com/beijing/123456789.html?from=search'), 'https://jobs.51job.com/beijing/123456789.html');
eq('非 http 链接拒绝', lp.matchJobLink('javascript:alert(1)'), '');
eq('外部站点岗位页不参与列表采集', lp.matchJobLink('https://careers.example.com/job/123.html'), '');

eq('标题清洗去噪词', lp.cleanTitle('高级前端工程师招聘'), '高级前端工程师');
eq('标题清洗括注', lp.cleanTitle('【急招】后端工程师'), '急招】后端工程师');
ok('锚点标题优先级：text → title', lp.pickTitle({ text: '  前端开发工程师  ', title: '前端开发工程师岗位', aria: '' }) === '前端开发工程师');
eq('锚点文本是动作词时回退 title', lp.pickTitle({ text: '查看详情', title: '数据分析师', aria: '' }), '数据分析师');
eq('全部无效返回空标题', lp.pickTitle({ text: '查看', title: 'https://x.com', aria: '' }), '');

{
  const anchors = [
    { href: 'https://www.zhipin.com/job_detail/aaa.html?ka=1', text: '前端工程师', title: '' },
    { href: 'https://www.zhipin.com/job_detail/aaa.html?ka=2', text: '重复卡片', title: '' },
    { href: 'https://www.zhipin.com/job_detail/bbb.html', text: '后端工程师' },
    { href: 'https://www.zhipin.com/web/geek/job?query=x', text: '更多' },
    { href: 'https://example.com/x', text: '外链' },
  ];
  const r = lp.parseListAnchors(anchors, { limit: 50 });
  eq('去重后保留 2 条', r.items.length, 2);
  eq('平台识别为 boss', r.platform, 'boss');
  eq('首条标题取首次出现', r.items[0].title, '前端工程师');
  eq('第二条标题', r.items[1].title, '后端工程师');
  const r2 = lp.parseListAnchors([
    { href: 'https://www.zhipin.com/job_detail/ccc.html', text: '查看' },
    { href: 'https://www.zhipin.com/job_detail/ccc.html?ka=x', text: '运营专员' },
  ]);
  eq('后出现的同名链接可补全空标题', r2.items[0].title, '运营专员');
  eq('limit 生效', lp.parseListAnchors(anchors, { limit: 1 }).items.length, 1);
}

// ===== ② 列表先存 → 详情补全 =====
{
  const listRec = store.makeJobRecord({ url: 'https://www.zhipin.com/job_detail/abc.html', job: { title: '高级前端工程师', platform: 'boss', description: '' }, extract: { method: 'page', confidence: 0 } }, { now: 100 });
  listRec.incomplete = true;
  ok('列表记录判定为待补 JD', store.isIncomplete(listRec) === true);

  let list = [listRec];
  // 详情页采集同一 URL（带跟踪参数也能判重）
  const detail = store.makeJobRecord({
    url: 'https://www.zhipin.com/job_detail/abc.html?ka=search_list_1',
    pageTitle: '高级前端工程师 - BOSS直聘',
    job: { title: '高级前端工程师', company: '示例科技', location: '北京', salary: '30-50K', description: '负责 React 组件库与工程化建设，要求三年以上前端经验。', platform: 'boss', site: 'www.zhipin.com' },
    extract: { method: 'heuristic', confidence: 0.82 },
  }, { now: 200 });
  const up = store.upsertJob(list, detail, { merge: true });
  ok('重复记录触发合并更新', up.duplicate === true && up.updated === true && up.list.length === 1, JSON.stringify({ dup: up.duplicate, upd: up.updated }));
  const rec = up.list[0];
  ok('补全 JD / 公司 / 地点 / 薪资', rec.job.description.includes('React 组件库') && rec.job.company === '示例科技' && rec.job.location === '北京' && rec.job.salary === '30-50K');
  ok('补全后不再是待补 JD', rec.incomplete === false && store.isIncomplete(rec) === false);
  ok('保留原记录 id 与采集时间', rec.id === listRec.id && rec.capturedAt === 100);

  // 不覆盖已有内容与状态
  const existing = { ...rec, status: 'applied', job: { ...rec.job, title: '高级前端工程师（已收藏）' } };
  const changed = store.upsertJob([existing], detail, { merge: true });
  ok('已有标题/状态不被覆盖', changed.list[0].job.title === '高级前端工程师（已收藏）' && changed.list[0].status === 'applied');
  ok('无变化时 updated=false', changed.updated === false);
  const tracked = { ...detail, url: detail.url + '&lid=1&securityId=example' };
  const missing = { ...listRec, job: { ...listRec.job, title: '（未识别标题）' } };
  const filled = store.upsertJob([missing], tracked, { merge: true });
  ok('列表去掉的跟踪参数不影响补全，详情可替换占位标题', filled.duplicate && filled.list[0].job.title === detail.job.title);
  const longer = { ...detail, job: { ...detail.job, description: '这一版正文更长'.repeat(50) } };
  const preserved = store.upsertJob([existing], longer, { merge: true });
  eq('完整 JD 不因重新采集内容更长而被覆盖', preserved.list[0].job.description, existing.job.description);
  ok('其他网站的 lid 可能为岗位标识，保留用于判重', store.normalizeUrl('https://careers.example.org/job?lid=1') !== store.normalizeUrl('https://careers.example.org/job?lid=2'));

  // 默认（不 merge）仍保持纯判重
  const plain = store.upsertJob([listRec], detail);
  ok('默认 upsert 不合并（向后兼容）', plain.duplicate === true && plain.updated === false && plain.list[0].job.description === '');
}

// ===== ③ 备份导入 =====
{
  const a = store.makeJobRecord({ url: 'https://www.zhipin.com/job_detail/a.html', job: { title: '岗位A', company: '甲', description: '描述'.repeat(20), platform: 'boss' } }, { now: 1000 });
  const b = store.makeJobRecord({ url: 'https://www.liepin.com/job/2.shtml', job: { title: '岗位B', company: '乙', description: '描述'.repeat(20), platform: 'liepin' } }, { now: 2000 });
  const exported = store.exportJobsJson([{ ...a, status: 'applied' }, b]);
  const r1 = store.importJobsJson([], exported);
  ok('导入成功：新增 2 条', r1.ok && r1.added === 2 && r1.merged === 0 && r1.invalid === 0, JSON.stringify(r1));
  ok('导入保留状态', r1.list.find((x) => x.id === a.id).status === 'applied');

  const patch = { note: '  联系 HR\n带上作品集 ', starred: true, followUp: '2028-02-29' };
  const tracked = store.setJobTracking([a, b], a.id, patch);
  ok('跟进不修改原对象和岗位内容', tracked.ok && !a.starred && tracked.list[0].job === a.job && tracked.list[1] === b);
  eq('备注保留换行', tracked.list[0].note, '联系 HR\n带上作品集');
  eq('非法日期拒绝而不自动进位', store.setJobTracking([a], a.id, { followUp: '2027-02-29' }).error, 'invalid_date');
  eq('记录不存在时提示', store.setJobTracking([], a.id, patch).error, 'missing_job');
  eq('日历按本地时间跨年', store.localDay(new Date(2026, 0, 1, 0, 1)), '2026-01-01');
  const rec = tracked.list[0];
  ok('跟进当日和逾期都显示', store.isDue(rec, '2028-02-29') && store.isDue(rec, '2028-03-01'));
  ok('未到期、已忽略和旧记录不提醒', !store.isDue(rec, '2028-02-28') && !store.isDue({ ...rec, status: 'ignored' }, '2028-03-01') && !store.isDue(a));
  const save = store.exportJobsJson(tracked.list);
  const restored = store.importJobsJson([], save);
  eq('恢复保留导出顺序', restored.list.map(j => j.id).join(), [a.id, b.id].join());
  ok('恢复收藏、备注、日期', restored.list[0].starred && restored.list[0].note === rec.note && restored.list[0].followUp === patch.followUp);
  const cleared = store.setJobTracking([rec], a.id, { starred: false, note: '', followUp: '' });
  const merged = store.importJobsJson(cleared.list, save);
  ok('重复导入不撤销用户清空的跟进信息', !merged.list[0].starred && !merged.list[0].note && !merged.list[0].followUp);
  ok('已有岗位可从备份补齐未设置的跟进字段', store.importJobsJson([a], save).list[0].starred);
  const malformed = store.importJobsJson([], JSON.stringify([{ ...a, starred: 'yes', followUp: '2027-02-29', note: 'x'.repeat(3000) }])).list[0];
  ok('忽略无效跟进字段并限制备注长度', !malformed.followUp && !malformed.starred && malformed.note.length === 1000);
  const full = Array.from({ length: store.MAX_JOBS }, (_, i) => store.makeJobRecord({ url: 'https://jobs.test/' + i, job: { title: '岗位' } }));
  const skipped = store.importJobsJson(full, save);
  ok('满库导入不挤掉本机记录', skipped.skipped === 2 && skipped.added === 0 && skipped.list.at(-1) === full.at(-1));
  const csv = store.exportJobsCsv([{ ...rec, note: '=1+2' }]);
  ok('CSV 含跟进信息且备注不被当作公式', csv.includes("是,2028-02-29,'=1+2"));

  const r2 = store.importJobsJson(r1.list, exported);
  ok('重复导入不新增', r2.added === 0 && r2.list.length === 2);

  // 导入含更完整描述的旧记录：空 JD 记录被补全
  const listOnly = { ...store.makeJobRecord({ url: 'https://www.zhipin.com/job_detail/c.html', job: { title: '岗位C', platform: 'boss', description: '' } }, { now: 3000 }), incomplete: true };
  const r3 = store.importJobsJson([listOnly], JSON.stringify([{ url: listOnly.url, job: { title: '岗位C', company: '丙', description: '这是补全后的岗位描述，长度超过二十个字符没问题。' }, status: 'new' }]));
  ok('导入合并补全待补 JD 记录', r3.merged === 1 && r3.added === 0 && r3.list[0].job.description.length > 20 && r3.list[0].incomplete === false, JSON.stringify(r3.list[0]));

  eq('坏 JSON 拒绝', store.importJobsJson([], '{bad').ok, false);
  eq('格式不对拒绝', store.importJobsJson([], '{"foo":1}').ok, false);
  const r4 = store.importJobsJson([], JSON.stringify([{ job: {} }, null, { url: 'https://x.com/1', job: { title: '有效', description: 'd'.repeat(30) } }]));
  ok('无效条目计入 invalid', r4.invalid === 2 && r4.added === 1, JSON.stringify(r4));
  const arr = store.importJobsJson([], JSON.stringify([{ url: 'https://www.zhipin.com/job_detail/z.html', job: { title: '数组格式', description: 'd'.repeat(30) } }]));
  ok('兼容直接数组格式', arr.ok && arr.added === 1);
}

// ===== ④ 静态口径 =====
{
  const scan = readFileSync(join(root, 'extension', 'listScan.js'), 'utf8');
  ok('listScan 只读：无点击/提交/写入/事件派发', !/\.click\s*\(/.test(scan) && !/\.\s*submit\s*\(/.test(scan) && !/requestSubmit/.test(scan) && !/\.value\s*=(?!=)/.test(scan) && !/dispatchEvent/.test(scan));
  ok('listScan 只响应 LS_SCAN 消息', scan.includes("'LS_SCAN'") && scan.includes('__bossclawListScan'));

  const bg = readFileSync(join(root, 'extension', 'background.js'), 'utf8');
  ok('后台含 LS_SCAN / LOCAL_IMPORT_JSON / LOCAL_WIPE', ["'LS_SCAN'", "'LOCAL_IMPORT_JSON'", "'LOCAL_WIPE'"].every((t) => bg.includes(t)));
  ok('列表扫描按需注入 listParse + listScan', bg.includes("files: ['listParse.js', 'listScan.js']"));
  ok('CAPTURE 使用 merge 补全', bg.includes('localStore.upsertJob(jobs, record, { merge: true, maxJobs: settings.records.maxJobs })'));
  ok('列表记录标记待补 JD', bg.includes('rec.incomplete = true'));
  ok('一键清除同时清采集/资料/AI/开关', bg.includes('storageRemove([K_JOBS, K_PROFILE, K_AI,') && bg.includes("'bc_af_enabled'"));

  const side = readFileSync(join(root, 'extension', 'sidepanel.js'), 'utf8');
  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('侧栏含列表采集/导入/清除按钮', html.includes('id="listScanBtn"') && html.includes('id="importJsonBtn"') && html.includes('id="wipeAllBtn"'));
  ok('清除全部数据需二次确认', side.includes('window.confirm') && side.indexOf("type: 'LOCAL_WIPE'") > side.indexOf('window.confirm'));
  ok('侧栏展示「待补 JD」标签', side.includes('待补 JD') && side.includes('isIncomplete'));
  ok('侧栏无 form.submit / requestSubmit 调用', !/\.\s*submit\s*\(/.test(side) && !/requestSubmit\s*\(/.test(side));

  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  ok('版本号保持 0.3.0（不随功能改动递增）', manifest.version === '0.3.0', manifest.version);
  ok('权限未新增（仍最小集）', manifest.permissions.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)), JSON.stringify(manifest.permissions));
  ok('必需 host_permissions 仍仅本机', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)/.test(h)));
}

console.log(`\n[列表采集与备份回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：列表链接识别 / 去重补全 / 备份导入 / 一键清除');
