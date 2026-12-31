// extension-capture-regression.mjs —— 外部采集岗位的「入库 + 永不投递」护栏回归
//
// 锁两件事：
//   ① 纯函数：capturedToPending / newCapturedItems 的校验、清洗与判重口径；
//   ② 投递护栏：确认 / 批量确认 / 引擎选岗 / 自动沟通 / 统计 都必须跳过 source='extension' 的岗位，
//      且工作台卡片只给「去原网站申请」不给「确认沟通」。
// 护栏失效的表现是「外部岗位被站内引擎自动打招呼」——严重且不报错，所以用源码断言锁住。
//
// 用法：node scripts/extension-capture-regression.mjs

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
  fails.push(name + (detail ? `  → ${detail}` : ''));
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-extcap-'));
const outfile = join(dir, 'bundle.cjs');
let mod = null;
try {
  await build({
    stdin: {
      contents: [
        "export { capturedToPending, newCapturedItems, isExternalPending, capturedSummary, normalizeCapturedUrl, normalizeExtensionStatus, EXTERNAL_PLATFORM_LABEL, EXTERNAL_SOURCE } from './src/lib/bossclaw/extensionCapture.ts';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile,
    logLevel: 'silent',
  });
  mod = require(outfile);
} catch (e) {
  console.error('bundle failed:', e.message || e);
  process.exit(1);
}

const { capturedToPending, newCapturedItems, isExternalPending, capturedSummary, normalizeCapturedUrl, normalizeExtensionStatus, EXTERNAL_SOURCE } = mod;

const rawJob = (over = {}) => ({
  id: 'ext-abc123def456',
  source: 'extension',
  capturedAt: 1_800_000_000_000,
  url: 'https://www.zhipin.com/job_detail/a.html?ka=search_1&utm_source=x',
  pageTitle: '岗位 - BOSS直聘',
  job: {
    title: '高级前端工程师',
    company: '示例科技',
    location: '北京',
    salary: '30-50K',
    description: '负责 React 组件库与工程化建设，要求熟悉 TypeScript 和前端性能优化。',
    platform: 'boss',
    site: 'www.zhipin.com',
  },
  extract: { method: 'heuristic', confidence: 0.8 },
  ...over,
});

// ===== 1) 转换与校验 =====
{
  const p = capturedToPending(rawJob());
  ok('合法采集转为 pending', p && p.status === 'pending' && p.source === EXTERNAL_SOURCE);
  ok('外部岗位判据', isExternalPending(p) === true);
  ok('保留 job 字段', p.job.title === '高级前端工程师' && p.job.company === '示例科技' && p.job.platform === 'boss' && p.job.url.startsWith('https://'));
  ok('不预填招呼语', p.deliveryGreeting === '');
  ok('普通岗位不算外部岗位', isExternalPending({ source: undefined }) === false && isExternalPending(null) === false);
}
ok('非对象拒绝', capturedToPending(null) === null && capturedToPending('x') === null);
ok('非 http(s) URL 拒绝', capturedToPending(rawJob({ url: 'javascript:alert(1)', job: { ...rawJob().job, url: 'javascript:alert(1)' } })) === null);
ok('缺标题拒绝', capturedToPending(rawJob({ job: { ...rawJob().job, title: '   ' } })) === null);
ok('JD 过短拒绝', capturedToPending(rawJob({ job: { ...rawJob().job, description: '太短了' } })) === null);
{
  const p = capturedToPending(rawJob({ job: { ...rawJob().job, platform: 'evil' } }));
  ok('非法 platform 丢弃', p && p.job.platform === undefined);
  const p2 = capturedToPending(rawJob({ id: 'weird-id', capturedAt: 123 }));
  ok('非法 id 走兜底', p2 && /^ext-/.test(p2.id), p2 && p2.id);
  const p3 = capturedToPending(rawJob({ job: { ...rawJob().job, title: '标'.repeat(300) } }));
  ok('标题截断 200', p3 && p3.job.title.length === 200);
}

// ===== 2) 判重 =====
{
  const existing = [
    { id: 'old1', job: { title: '高级前端工程师', company: '示例科技', url: 'https://www.zhipin.com/job_detail/a.html' }, deliveryGreeting: '', status: 'sent', createdAt: 1, source: 'extension' },
  ];
  const items = newCapturedItems(existing, [
    rawJob({ id: 'ext-new1' }), // 同 URL（不同跟踪参数）/ 同 标题+公司 → 应被去重
    rawJob({ id: 'ext-new2', url: 'https://www.liepin.com/job/1.shtml', job: { ...rawJob().job, title: '后端工程师', company: '另一家公司', platform: 'liepin' } }),
    rawJob({ id: 'ext-new3', url: 'https://www.liepin.com/job/2.shtml', job: { ...rawJob().job, title: '后端工程师', company: '另一家公司', platform: 'liepin' } }), // 与上一同 标题+公司
    rawJob({ id: 'ext-new4', url: 'https://www.liepin.com/job/2.shtml?lid=abc&securityId=xyz' }),
    rawJob({ id: 'ext-bad', job: { ...rawJob().job, title: '' } }),
  ]);
  ok('已存在的同岗位不重复导入', !items.some((x) => x.id === 'ext-new1'));
  ok('同名同公司不同链接分别保留', items.length === 2 && items[0].id === 'ext-new2' && items[1].id === 'ext-new3');
  ok('同批跟踪参数变体被去掉', !items.some((x) => x.id === 'ext-new4'));
  ok('非法条目被跳过', !items.some((x) => x.id === 'ext-bad'));
}
{
  const a = normalizeCapturedUrl('https://www.zhipin.com/job_detail/abc.html?ka=1&utm_source=x#top');
  const b = normalizeCapturedUrl('https://www.zhipin.com/job_detail/abc.html');
  ok('URL 归一化去跟踪参数/hash/尾斜杠', a === b, `${a} vs ${b}`);
  const local = require(join(root, 'extension/localStore.js')).normalizeUrl;
  const bridge = require(join(root, 'electron/extensionBridge.cjs')).normalizeUrl;
  for (const [input, expected] of [
    ['https://careers.example.org/post?id=AbC&utm_source=list#top', 'https://careers.example.org/post?id=AbC'],
    ['https://careers.example.org/#/jobs/002', 'https://careers.example.org#/jobs/002'],
    ['https://www.zhipin.com/job_detail/Aa.html?securityId=42&lid=abc', 'https://www.zhipin.com/job_detail/Aa.html'],
    ['https://example.org/post?lid=ABC', 'https://example.org/post?lid=ABC'],
  ]) {
    ok('扩展、桌面桥和工作台使用同一链接判重规则 ' + input,
      [normalizeCapturedUrl, local, bridge].every(fn => fn(input) === expected));
  }
}
ok('摘要拼接', capturedSummary(rawJob()) === '示例科技 · 高级前端工程师');

// ===== 3) 状态默认值 =====
{
  const st = normalizeExtensionStatus({ enabled: true, running: true, port: '17653', hasToken: true, whitelist: ['zhipin.com'], inboxCount: '2' });
  ok('状态缺省收敛', st.enabled && st.running && st.port === 17653 && st.hasToken && st.whitelist[0] === 'zhipin.com' && st.inboxCount === 2);
  const st2 = normalizeExtensionStatus(null);
  ok('空状态默认 17651', st2.port === 17651 && st2.enabled === false);
}

// ===== 4) 源码护栏断言（不允许被删掉）=====
const read = (p) => readFileSync(join(root, p), 'utf8');
const wb = read('src/pages/Workbench.tsx');
const ac = read('src/pages/AutoChat.tsx');
const app = read('src/App.tsx');

function has(src, needle, name) { ok(name, src.includes(needle), `缺少: ${needle}`); }

// Workbench：确认入口、批量、引擎选岗、可投递计数、一键投递、卡片按钮
has(wb, "if (isExternalPending(target)) {", 'Workbench onApprove 拒绝外部岗位');
has(wb, "pending.filter((p) => p.status === 'pending' && !isExternalPending(p))", 'Workbench 批量确认跳过外部岗位');
has(wb, 'if (isExternalPending(p)) return false;', 'Workbench approveAllNow 跳过外部岗位');
has(wb, "selectedVisible.filter((p) => p.status === 'pending' && !isExternalPending(p))", 'Workbench 选中批量确认跳过外部岗位');
has(wb, "p.status === 'approved_queue' && !isExternalPending(p) && !isDeliveryClaimed", 'Workbench 引擎选岗跳过外部岗位');
has(wb, "(p.status === 'approved' || p.status === 'approved_queue') && !isExternalPending(p)).length", 'Workbench deliverableCount 不数外部岗位');
has(wb, "p.status === 'approved_queue' && !isExternalPending(p)).length", 'Workbench 一键投递 queued 不数外部岗位');
has(wb, 'isExternalPending(p) ? (', 'Workbench 卡片对外部岗位走独立分支');
has(wb, '去原网站申请', 'Workbench 外部岗位提供「去原网站申请」');
ok('Workbench 外部岗位分支内不出现 onApprove(p.id)', !/isExternalPending\(p\) \? \([\s\S]{0,1200}?onApprove\(p\.id\)/.test(wb));

// AutoChat：队列与待批准列表都排除
has(ac, '.filter((p) => !isExternalPending(p))', 'AutoChat 队列排除外部岗位');
has(ac, "p.status === 'pending' && !isExternalPending(p) && platformEnabled", 'AutoChat 待批准列表排除外部岗位');
has(ac, "(p.status === 'approved' || p.status === 'opened') && !isExternalPending(p)", 'AutoChat 批量队列排除外部岗位');

// App：订阅采集事件并确认采集箱
has(app, 'electronApi.ext.onCaptured(', 'App 订阅扩展采集事件');
has(app, 'newCapturedItems(pending, rawList)', 'App 入库前判重');
ok('App 导入使用 addPendingItem', /addPendingItem\(item\)/.test(app));
ok('App 导入后 ack 采集箱', /electronApi\.ext\.ackInbox\(ids\)/.test(app));

// 统计：外部岗位单独分组，不计入站内今日投递
const stats = read('src/lib/bossclaw/statsAggregate.ts');
ok('统计按平台聚合区分外部采集', /p\.source === 'extension'/.test(stats) && /'外部采集'/.test(stats));
ok('统计今日投递跳过外部采集', /if \(p\.source === 'extension'\) continue;/.test(stats));

rmSync(dir, { recursive: true, force: true });

console.log(`\n[外部采集护栏回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：转换/判重 + 外部岗位永不进入投递与自动沟通');
