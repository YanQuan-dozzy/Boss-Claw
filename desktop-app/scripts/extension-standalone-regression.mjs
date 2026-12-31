// extension-standalone-regression.mjs —— 扩展「独立模式」回归（不连接 BossClaw 也能工作）
//
// 锁三件事：
//   ① localStore.js：本地记录生成 / URL 归一化 / 判重入库 / 状态流转 / 已投标记 / 导出 CSV/JSON；
//   ② localMatch.js：独立模式关键词覆盖匹配（JD 词提取、命中、分档、缺口、招呼语、职级定位）；
//   ③ 静态口径：background 先存本机再同步、content 只被动观察提交信号（不拦截/不点击/不写入）。
//
// 用法：node scripts/extension-standalone-regression.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const store = require(join(root, 'extension', 'localStore.js'));
const match = require(join(root, 'extension', 'localMatch.js'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

const payload = (over = {}) => ({
  url: 'https://www.zhipin.com/job_detail/abc.html?ka=search_list_1&utm_source=x',
  pageTitle: '高级前端工程师 - BOSS直聘',
  job: {
    title: '高级前端工程师',
    company: '示例科技',
    location: '北京·朝阳区',
    salary: '30-50K',
    description: '岗位职责：负责 React 组件库与工程化建设。任职要求：熟练掌握 TypeScript、Node.js，三年以上经验。',
    platform: 'boss',
    site: 'www.zhipin.com',
    ...over,
  },
  extract: { method: 'heuristic', confidence: 0.8 },
});

// ===== ① localStore =====
eq('URL 归一化去跟踪参数', store.normalizeUrl(payload().url), 'https://www.zhipin.com/job_detail/abc.html');
eq('非 http 协议 URL 归一化为空', store.normalizeUrl('javascript:alert(1)'), '');

{
  const rec = store.makeJobRecord(payload(), { now: 1000, source: 'local' });
  ok('记录 id 形如 ext-<14位hex>', /^ext-[0-9a-f]{14}$/.test(rec.id), rec.id);
  ok('记录默认状态 new', rec.status === 'new' && rec.source === 'local' && rec.capturedAt === 1000);
  ok('字段清洗：platform 合法保留', rec.job.platform === 'boss');
  const bad = store.makeJobRecord(payload({ platform: 'evil' }), { now: 1000 });
  ok('非法 platform 归空', bad.job.platform === '');
  const js = store.makeJobRecord({ ...payload(), url: 'javascript:alert(1)' });
  ok('非 http URL 不写入记录', js.url === '');
  ok('确定性 id：同一岗位两次生成一致', store.makeJobRecord(payload()).id === rec.id);
}

{
  let list = [];
  const a = store.makeJobRecord(payload(), { now: 1 });
  let r = store.upsertJob(list, a);
  ok('首次入库', r.duplicate === false && r.list.length === 1);
  list = r.list;
  // 同 URL 不同跟踪参数 → 判重
  const b = store.makeJobRecord(payload({ title: '高级前端工程师（急招）' }), { now: 2 });
  r = store.upsertJob(list, b);
  ok('URL 归一化后判重', r.duplicate === true && r.list.length === 1, JSON.stringify({ dup: r.duplicate }));
  // 没有 URL 时按 标题 + 公司 判重
  const c1 = store.makeJobRecord({ url: '', job: { title: '数据分析师', company: '另一家', description: 'x'.repeat(30) } }, { now: 3 });
  const c2 = store.makeJobRecord({ url: '', job: { title: ' 数据分析师 ', company: '另一家', description: 'y'.repeat(30) } }, { now: 4 });
  list = store.upsertJob(list, c1).list;
  const rr = store.upsertJob(list, c2);
  ok('标题+公司判重', rr.duplicate === true && rr.list.length === 2);
  // 上限 300
  let big = [];
  for (let i = 0; i < 305; i += 1) {
    const rec = store.makeJobRecord({ url: `https://example.com/j/${i}`, job: { title: `岗位${i}`, company: '公司', description: 'd'.repeat(30) } }, { now: i });
    big = store.upsertJob(big, rec).list;
  }
  ok('本地库上限 300', big.length === store.MAX_JOBS && big.length === 300, String(big.length));
}

{
  let list = [store.makeJobRecord(payload({ title: 'A' }), { now: 1 })];
  const id = list[0].id;
  let r = store.setJobStatus(list, id, 'applied');
  ok('手动标记已投并记录时间', r.changed === true && r.list[0].status === 'applied' && r.list[0].appliedAt > 0);
  r = store.setJobStatus(r.list, id, 'applied');
  ok('同状态重复改 changed=false', r.changed === false);
  r = store.setJobStatus(r.list, id, 'bogus');
  ok('非法状态回退 new', r.list[0].status === 'new');
  const rm = store.removeJob(r.list, id);
  ok('删除记录', rm.removed === 1 && rm.list.length === 0);
  eq('清空', store.clearJobs(), []);
}

{
  // 页面提交信号：只把「新采集」的对应岗位记为已投
  const mk = (url, job, now) => store.makeJobRecord({ ...payload(), url, job: { ...payload().job, ...job } }, { now });
  const j1 = mk('https://www.zhipin.com/job_detail/abc.html', { title: '前端工程师' }, 1);
  const j2 = mk('https://example.com/other', { title: '后端工程师', company: '别家' }, 2);
  const j3 = mk('https://example.com/ignored', { title: '被忽略岗位' }, 3);
  let list = [j1, j2, { ...j3, status: 'ignored' }];
  let r = store.markApplied(list, { url: 'https://www.zhipin.com/job_detail/abc.html' });
  ok('按 URL 标记已投', r.marked === 1 && r.list[0].status === 'applied' && r.list[0].appliedBy === 'page_signal', JSON.stringify(r));
  ok('其他岗位不受影响', r.list[1].status === 'new' && r.list[2].status === 'ignored');
  r = store.markApplied(r.list, { title: '后端工程师', url: 'https://example.com/portal' });
  ok('同标题不同链接不能自动记为已投', r.marked === 0 && r.list[1].status === 'new');
  ok('只提供标题时不猜测', !store.markApplied(list, { title: j2.job.title, company: j2.job.company }).changed);
  ok('链接对应多个记录时不猜测', !store.markApplied([j2, { ...j2, id: 'other' }], { url: j2.url }).changed);
  ok('同名同公司不同岗位链接分别保留', !store.isSameJob(j2, { ...j2, url: j1.url }));
  ok('以参数区分的岗位分别保留', !store.isSameJob({ ...j2, url: j2.url + '?id=1' }, { ...j2, url: j2.url + '?id=2' }));
  ok('手动恢复清除投递时间与自动标记来源', !store.setJobStatus(r.list, j1.id, 'new').list[0].appliedAt && !store.setJobStatus(r.list, j1.id, 'new').list[0].appliedBy);
  r = store.markApplied(r.list, { title: '不存在的岗位' });
  ok('匹配不到不改任何记录', r.changed === false && r.marked === 0);
  r = store.markApplied(r.list, { url: 'https://www.zhipin.com/job_detail/abc.html' });
  ok('已投岗位不重复标记', r.marked === 0);
}

{
  const list = [
    store.makeJobRecord({ url: 'https://a.com/1', job: { title: '前端, "高级"', company: '甲', description: 'd'.repeat(30) } }, { now: Date.UTC(2026, 11, 30, 2, 0) }),
    { ...store.makeJobRecord({ url: 'https://a.com/2', job: { title: '后端', company: '乙', description: 'e'.repeat(30) } }, { now: Date.UTC(2026, 11, 30, 3, 0) }), status: 'applied' },
  ];
  const st = store.statsOf(list);
  eq('统计', st, { total: 2, new: 1, applied: 1, ignored: 0 });
  const csv = store.exportJobsCsv(list);
  ok('CSV 带 BOM', csv.charCodeAt(0) === 0xfeff);
  ok('CSV 表头正确', csv.split('\r\n')[0].includes('采集时间,状态,岗位,公司'));
  ok('CSV 转义引号与逗号', csv.includes('"前端, ""高级"""'), csv.split('\r\n')[1]);
  ok('CSV 状态中文', csv.includes('已投'));
  const json = JSON.parse(store.exportJobsJson(list));
  ok('JSON 导出可解析且含 2 条', json.version === 1 && json.items.length === 2);
}

// ===== ② localMatch =====
{
  const terms = match.extractJdTerms('负责 React 与 TypeScript 开发，熟悉 Node.js，具备分布式与高并发系统设计经验，团队协作与沟通能力强');
  ok('提取 React', terms.some((t) => t.toLowerCase() === 'react'), JSON.stringify(terms));
  ok('提取 TypeScript', terms.some((t) => t.toLowerCase() === 'typescript'));
  ok('提取中文技能词（分布式）', terms.includes('分布式'));
  ok('不提取停用词', !terms.some((t) => ['and', 'the', 'team', '负责'].includes(t.toLowerCase())), JSON.stringify(terms));
}
{
  const job = {
    title: '高级前端工程师',
    description: '任职要求：3-5年经验，熟练掌握 React、TypeScript、Node.js，具备分布式与性能优化经验。',
  };
  const profile = { skills: 'React、TypeScript、CSS', years: '3', degree: '本科' };
  const r1 = match.buildLocalMatch(job, profile, '');
  ok('来源标记 standalone', r1.source === 'standalone' && r1.ok === true);
  ok('关键词命中里含 React', r1.evidence.some((t) => t.toLowerCase() === 'react'), JSON.stringify(r1));
  ok('缺口含 Node.js（简历没写）', r1.gaps.some((t) => t.toLowerCase() === 'node.js'), JSON.stringify(r1.gaps));
  ok('分数是 0-100 数字', typeof r1.score === 'number' && r1.score >= 0 && r1.score <= 100, String(r1.score));
  ok('档位与分数一致', (() => {
    const s = r1.score;
    const exp = s >= 81 ? 'strong' : s >= 65 ? 'match' : s >= 50 ? 'cautious' : 'unfit';
    return r1.fitLevel === exp;
  })(), `${r1.fitLevel} / ${r1.score}`);
  ok('招呼语是求职者口吻且含岗位名', r1.greeting.includes('您好，我想应聘贵公司的高级前端工程师岗位'), r1.greeting);
  ok('招呼语单行', !/\n/.test(r1.greeting));
  eq('职级定位平级', r1.seniority.verdict, 'match');

  // 空资料：不硬给分
  const empty = match.buildLocalMatch(job, {}, '');
  ok('空简历 → 分数为 null', empty.score === null, String(empty.score));
  eq('空简历 → 档位谨慎', empty.fitLevel, 'cautious');
  ok('空简历 → 缺口覆盖所有词', empty.gaps.length > 0);
}
{
  // 职级定位：要求 5 年以上 vs 本人 2 年 → 上浮
  const job = { title: '后端工程师', description: '任职要求：5年以上工作经验，熟悉 Java 与 MySQL。' };
  const r = match.buildLocalMatch(job, { skills: 'Java', years: '2' }, '');
  eq('5年要求 vs 2年 → 上浮', r.seniority.verdict, 'stretch');
  // 简历时间段估算
  const s = match.seniorityLocal({ title: '后端', description: '任职要求：3-5年经验' }, {}, '2021.07-2024.07 某公司 后端开发');
  ok('简历时间估算约 3 年', s.candidateYears === 3 && s.verdict === 'match', JSON.stringify(s));
  // 简历显式年限优先于画像年限？画像年限优先（用户自己填的）
  const s2 = match.seniorityLocal({ title: '后端', description: '任职要求：1-3年经验' }, { years: '6' }, '');
  eq('6年 vs 1-3年 → 降级', s2.verdict, 'over');
}

// ===== ③ 静态口径 =====
{
  const bg = readFileSync(join(root, 'extension', 'background.js'), 'utf8');
  ok('background 引入本地库与本地匹配', bg.includes('importScripts(') && bg.includes("'localStore.js'") && bg.includes("'localMatch.js'"));
  const cap = bg.slice(bg.indexOf("if (type === 'CAPTURE')"), bg.indexOf("if (type === 'LOCAL_LIST')"));
  ok('CAPTURE 先落本地再同步桌面端', cap.includes('upsertJob') && cap.indexOf('upsertJob') < cap.indexOf('/ext/v1/capture'));
  ok('CAPTURE 不因未配对而失败', cap.includes('unpaired: !st[K_TOKEN]'));
  ok('CAPTURE 未连接时不做端口扫描（cachedBase 守卫）', cap.includes('if (st[K_TOKEN] && cachedBase)'));
  ok('MATCH 未连接时直接走独立匹配', bg.includes('if (st[K_TOKEN] && cachedBase)') && bg.includes('buildLocalMatch'));
  ok('background 不自动点击/提交', !/\.submit\s*\(/.test(bg) && !/\.click\s*\(/.test(bg));

  const content = readFileSync(join(root, 'extension', 'content.js'), 'utf8');
  ok('content 被动监听 submit（addEventListener）', content.includes("addEventListener('submit'"));
  ok('content 仍无提交/点击/写入动作', !/\.\s*submit\s*\(/.test(content) && !/requestSubmit\s*\(/.test(content) && !/\.click\s*\(/.test(content) && !/dispatchEvent\s*\(/.test(content) && !/\.value\s*=(?!=)/.test(content));

  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('侧栏含本地列表与资料区', html.includes('id="localBox"') && html.includes('id="profileDetails"') && html.includes('localStore.js'));
  ok('侧栏不再把采集区默认隐藏', !/id="captureSection"[^>]*hidden/.test(html));

  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  ok('版本已升级到 0.2+', /^0\.[2-9]\./.test(manifest.version), manifest.version);
  ok('权限仍为最小集', manifest.permissions.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)));
  ok('host_permissions 仍仅 127.0.0.1', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)/.test(h)));
}

console.log(`\n[扩展独立模式回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：本地采集库 / 独立匹配 / 被动已投标记 / 静态口径');
