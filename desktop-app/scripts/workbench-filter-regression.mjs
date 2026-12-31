// workbench-filter-regression.mjs —— 工作台「搜索 / 组合筛选 / 排序」的表征断言
//
// 为什么需要它：这一层出错的表现是**岗位静默消失**（多词查询 AND 写错一个词就全灭、
// 城市名带「市」筛不到、薪资解析失败被当成 0 元排到最后），用户只会觉得「岗位变少了」。
// 这里锁四件事：
//   ① 多关键词是 AND、大小写不敏感、覆盖公司/职位/HR/地点/备注；
//   ② 城市归组只做展示，过滤口径稳定（带不带「市」都能归到一起）；
//   ③ 组合条件相互独立，未设置的条件下不参与判定（不能默认排除无分数岗位）；
//   ④ 排序稳定 + 薪资解析不出的岗位排最后（不假装 0 元）。
//
// 用法：node scripts/workbench-filter-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-wbfilter-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { parseQuery, matchesQuery, cityOf, cityOptions, filterJobs, sortJobs, pickExistingIds, WB_SORT_OPTIONS } from './src/lib/bossclaw/workbenchFilter.ts';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const M = require(outfile);

  const job = (over = {}) => ({
    id: 'id-' + (over.idSuffix || Math.random().toString(36).slice(2, 7)),
    job: { title: '后端工程师', company: '字节跳动', location: '北京·朝阳区', salary: '20-30K', platform: 'boss', recruiterName: '李文', ...(over.job || {}) },
    status: 'pending',
    deliveryGreeting: '您好',
    createdAt: 1_700_000_000_000,
    ...over,
    ...(over.job ? { job: { ...{ title: '后端工程师', company: '字节跳动', location: '北京·朝阳区', salary: '20-30K', platform: 'boss', recruiterName: '李文' }, ...over.job } } : {}),
  });

  /* ---------- ① 搜索词 ---------- */
  eq('多词拆分 + 去空 + 去重', JSON.stringify(M.parseQuery('  字节   后端 字节 ')), JSON.stringify(['字节', '后端']));
  eq('大小写不敏感（统一小写）', JSON.stringify(M.parseQuery('AI Agent')), JSON.stringify(['ai', 'agent']));
  eq('空查询不产生词', M.parseQuery('   ').length, 0);
  ok('空词表不筛任何岗位', M.matchesQuery(job(), M.parseQuery('')) === true);
  ok('命中公司', M.matchesQuery(job(), M.parseQuery('字节')));
  ok('命中职位（大小写不敏感）', M.matchesQuery(job({ job: { title: 'Go 后端' } }), M.parseQuery('go')));
  ok('命中 HR 姓名', M.matchesQuery(job(), M.parseQuery('李文')));
  ok('命中地点', M.matchesQuery(job(), M.parseQuery('北京')));
  ok('命中用户备注', M.matchesQuery(job({ userNote: '已投过这家' }), M.parseQuery('已投过')));
  ok('跨 JD、城市、薪资、福利组合搜索', M.matchesQuery(job({ job: { description: '要求 TypeScript', welfare: ['双休'] } }), M.parseQuery('typescript 北京 30K 双休')));
  ok('多词是 AND：只命中一个词不算', M.matchesQuery(job(), M.parseQuery('字节 上海')) === false);
  ok('多词全命中才算', M.matchesQuery(job(), M.parseQuery('字节 北京')));

  /* ---------- ② 城市归组 ---------- */
  eq('地点带「·」', M.cityOf('北京·朝阳区'), '北京');
  eq('地点带「-」', M.cityOf('上海-浦东新区'), '上海');
  eq('地点带「市」去掉后缀', M.cityOf('深圳市南山区'), '深圳');
  eq('地点带括号', M.cityOf('广州（天河）'), '广州');
  eq('空地点', M.cityOf(''), '');
  eq('undefined 地点', M.cityOf(undefined), '');
  const cities = M.cityOptions([job({ job: { location: '北京·朝阳区' } }), job({ job: { location: '北京·海淀区' } }), job({ job: { location: '上海' } })]);
  eq('城市选项按出现次数降序', cities[0].value + ':' + cities[0].count, '北京:2');
  eq('城市选项只保留有地点的岗位', cities.length, 2);

  /* ---------- ③ 组合筛选 ---------- */
  const list = [
    job({ id: 'a', job: { platform: 'boss', location: '北京·朝阳区', salary: '20-30K' }, analysis: { score: 88 }, starred: true }),
    job({ id: 'b', job: { platform: 'liepin', location: '上海', salary: '15-25K' }, analysis: { score: 72 } }),
    job({ id: 'c', job: { platform: 'boss', location: '北京·海淀区', salary: '30-45K' }, analysis: { score: 95 }, starred: true }),
    job({ id: 'd', job: { platform: 'zhaopin', location: '杭州', salary: '面议' } }), // 无分数
  ];
  const ids = (arr) => arr.map((p) => p.id).join(',');
  eq('无条件：原样返回（不做任何默认排除）', ids(M.filterJobs(list, {})), 'a,b,c,d');
  eq('平台筛选', ids(M.filterJobs(list, { platform: 'boss' })), 'a,c');
  const sources = [
    job({ id: 'old', job: { platform: undefined } }),
    job({ id: 'site', source: 'extension', job: { platform: undefined } }),
    job({ id: 'ext', source: 'extension', job: { platform: 'boss' } }),
  ];
  eq('扩展来源含跨平台和企业官网', ids(M.filterJobs(sources, { platform: 'extension' })), 'site,ext');
  const tracked = [
    { ...sources[1], externalAppliedAt: 1000, externalFollowUp: '2026-12-30', externalHistory: [{ text: '面试作品集' }] },
    { ...sources[2], externalFollowUp: '2026-12-31' },
    { ...sources[2], id: 'ignored', status: 'ignored', externalFollowUp: '2026-12-10' },
  ];
  eq('仅筛外部已投', ids(M.filterJobs(tracked, { platform: 'extension-applied' })), 'site');
  eq('到期跟进忽略未来和已忽略岗位', ids(M.filterJobs(tracked, { platform: 'extension-due', calendarDay: '2026-12-30' })), 'site');
  eq('搜索跟进记录', ids(M.filterJobs(tracked, { query: '面试作品集' })), 'site');
  eq('无平台的官网岗位不归到 BOSS，历史记录仍按原规则显示', ids(M.filterJobs(sources, { platform: 'boss' })), 'old,ext');
  eq("平台 'all' 等于不限", ids(M.filterJobs(list, { platform: 'all' })), 'a,b,c,d');
  eq('城市筛选（带不带「市」都能命中）', ids(M.filterJobs(list, { city: '北京' })), 'a,c');
  eq('只看星标', ids(M.filterJobs(list, { onlyStarred: true })), 'a,c');
  eq('分数下限：无分数的岗位被排除（这是显式条件，不是默认行为）', ids(M.filterJobs(list, { minScore: 80, city: '北京' })), 'a,c');
  eq('分数下限不误伤恰好等于阈值的岗位', ids(M.filterJobs(list, { minScore: 72, platform: 'liepin' })), 'b');
  eq('组合条件为 AND', ids(M.filterJobs(list, { platform: 'boss', onlyStarred: true, minScore: 90 })), 'c');
  eq('查询词与筛选叠加', ids(M.filterJobs(list, { query: '字节 海淀', platform: 'boss' })), 'c');
  eq('筛不到时返回空数组而不是原列表', M.filterJobs(list, { query: '不存在的公司' }).length, 0);
  ok('不修改入参数组', list.length === 4 && list[0].id === 'a');

  /* ---------- ④ 排序 ---------- */
  const byNewest = M.sortJobs([job({ id: 'old', createdAt: 100 }), job({ id: 'new', createdAt: 900 })], 'newest');
  eq('最新采集：时间倒序', ids(byNewest), 'new,old');
  const byScore = M.sortJobs([job({ id: 's1', analysis: { score: 60 } }), job({ id: 'no-score' }), job({ id: 's2', analysis: { score: 90 } })], 'score');
  eq('按分数倒序，无分数排最后', ids(byScore), 's2,s1,no-score');
  const bySalary = M.sortJobs([
    job({ id: 'low', job: { salary: '10-15K' } }),
    job({ id: 'high', job: { salary: '30-50K' } }),
    job({ id: 'nego', job: { salary: '面议' } }),
  ], 'salary');
  eq('按薪资倒序，面议排最后', ids(bySalary), 'high,low,nego');
  const smart = [job({ id: 'x' }), job({ id: 'y' })];
  ok('智能排序保持入参顺序（不重排 rerankPending 的结果）', M.sortJobs(smart, 'smart') === smart);
  ok('排序不修改入参数组', smart[0].id === 'x');
  ok('排序键清单包含四种', M.WB_SORT_OPTIONS.map((o) => o.value).join(',') === 'smart,newest,salary,score');

  /* ---------- ⑤ 多选清理 ---------- */
  eq('pickExistingIds 丢掉已不存在的 id', ids(M.pickExistingIds(list, new Set(['a', 'zzz'])).map((id) => ({ id }))), 'a');
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- ⑥ 页面接线（静态断言，防「逻辑写好了但没接上」） ---------- */
const wb = readFileSync(join(root, 'src/pages/Workbench.tsx'), 'utf8');
ok('工作台引用了筛选层（而不是自己再写一套）', /from '@\/lib\/bossclaw\/workbenchFilter'/.test(wb));
ok('列表渲染走筛选后的数组', /rankedFiltered\.length === 0/.test(wb) && /jobsExpanded \? rankedFiltered : rankedFiltered\.slice/.test(wb));
ok('批量操作会按「当前可见列表」收敛勾选', /rankedFiltered\.filter\(\(p\) => selectedIds\.has\(p\.id\)\)/.test(wb));
ok('批量删除不给投递中的岗位开口子', /p\.status !== 'approved_queue' && p\.id !== activeId/.test(wb));
ok('备注落盘只走 updatePending 的 userNote 字段', /updatePending\(p\.id, \{ userNote: v \}\)/.test(wb));

if (fails.length) {
  console.error(`\n✗ workbench-filter: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ workbench-filter: ${pass}/${pass} 项通过`);
