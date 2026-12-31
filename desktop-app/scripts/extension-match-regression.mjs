// extension-match-regression.mjs —— 侧栏「匹配参考」纯函数回归（职级定位 + 本地匹配复用）
//
// 锁三件事：
//   ① 职级定位：岗位要求年限 vs 本人年限 → 平级 / 上浮 / 降级 / 未知，信息不足不硬给结论；
//   ② 匹配参考：复用 computeLocalMatch 的口径（档位与分数不矛盾、硬约束封顶 35、缺画像不硬判）；
//   ③ 静态口径：App.tsx 的 /match 往返只做只读计算（不写缓存、不改 store、不触发投递）。
//
// 用法：node scripts/extension-match-regression.mjs

import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-extmatch-'));
const outfile = join(dir, 'bundle.cjs');
let mod = null;
try {
  await build({
    stdin: {
      contents: [
        "export { buildExtensionMatch, extJobToMeta } from './src/lib/bossclaw/extensionMatch.ts';",
        "export { seniorityFit, parseRequiredYears } from './src/lib/bossclaw/seniorityFit.ts';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  const require = (await import('node:module')).createRequire(import.meta.url);
  mod = require(outfile);
} catch (e) {
  console.error('bundle failed:', e?.message || e);
  process.exit(1);
}

const { buildExtensionMatch, extJobToMeta, seniorityFit, parseRequiredYears } = mod;

// ===== 1. 要求年限解析 =====
eq('区间 3-5年', parseRequiredYears('要求 3-5年 工作经验'), { min: 3, max: 5, raw: '3-5年' });
eq('以上 5年以上', parseRequiredYears('5年以上后端开发经验'), { min: 5, max: 99, raw: '5年以上' });
eq('以内 1年以内', parseRequiredYears('1年以内经验均可'), { min: 0, max: 1, raw: '1年以内' });
ok('经验不限 → 0 年', (parseRequiredYears('经验不限，欢迎应届') || {}).min === 0);
ok('无关的「3年规划」不当作要求', parseRequiredYears('参与公司3年规划制定，负责产品研发') === null);
ok('没有年限字样 → null', parseRequiredYears('负责前端开发，熟悉 React 与 TypeScript') === null);

// ===== 2. 职级定位 =====
const jd5 = '岗位职责：负责服务端架构设计。任职要求：5年以上工作经验，熟悉 Node.js。';
{
  const r = seniorityFit({ title: '高级后端工程师', description: jd5 }, null, '拥有5年工作经验，负责过支付系统');
  eq('5年要求 vs 5年本人 → 平级', r.verdict, 'match');
  eq('平级标签', r.label, '平级');
}
{
  const r = seniorityFit({ title: '高级后端工程师', description: jd5 }, null, '拥有2年工作经验，负责过后台系统');
  eq('5年要求 vs 2年本人 → 上浮', r.verdict, 'stretch');
}
{
  const r = seniorityFit({ title: '后端工程师', description: '任职要求：1-3年经验，熟悉 Node.js。' }, null, '拥有6年工作经验');
  eq('1-3年要求 vs 6年本人 → 降级', r.verdict, 'over');
}
{
  const r = seniorityFit({ title: '后端工程师', description: jd5 }, null, '');
  eq('无本人年限 → 未知', r.verdict, 'unknown');
  ok('未知时给出说明', r.note.includes('无法比较'));
}
{
  const r = seniorityFit({ title: '后端工程师', description: '负责服务端开发' }, null, '拥有3年工作经验');
  eq('JD 未写年限 → 未知', r.verdict, 'unknown');
}
{
  // 简历里用时间段估算跨度（2021.07 - 2024.07 ≈ 3 年）
  const r = seniorityFit({ title: '后端工程师', description: '任职要求：3-5年经验' }, null, '2021.07-2024.07 某公司 后端开发');
  eq('时间段估算本人年限', r.candidateYears, 3);
  eq('时间段估算 → 平级', r.verdict, 'match');
}
{
  // 只有画像的求职经验区间可回退（「1-3年」取下界 1）
  const profile = { hardConstraints: { experience: '1-3年' }, facts: {} };
  const r = seniorityFit({ title: '后端', description: '任职要求：3-5年经验' }, profile, '');
  eq('画像经验区间回退', r.candidateYears, 1);
  eq('1年 vs 3年要求 → 上浮', r.verdict, 'stretch');
}

// ===== 3. 匹配参考（复用本地匹配口径） =====
const profile = {
  facts: {
    education: ['本科 · 计算机科学与技术'],
    experiences: ['2021.07-2024.07 某科技 前端开发'],
    projects: ['组件库建设'],
    skills: ['React', 'TypeScript', 'JavaScript', 'CSS'],
    certificates: [],
    capabilities: [],
  },
  primaryDirections: [{ name: '前端开发', confidence: 0.9, evidence: [] }],
  secondaryDirections: [],
  searchKeywords: ['前端', 'React'],
  hardConstraints: { locations: ['北京'], employmentTypes: ['全职'], salary: '30-50K', experience: '3-5年', degree: '本科' },
  excludeDirections: [],
  summary: '',
};
const rawJob = {
  title: '高级前端工程师',
  company: '示例科技',
  location: '北京',
  salary: '35-50K',
  description: '任职要求：3-5年经验，熟练掌握 React、TypeScript、Node.js，有组件库或工程化经验优先。',
  url: 'https://example.com/job/1',
};

{
  const r = buildExtensionMatch(rawJob, { profile, resumeText: '2021.07-2024.07 某科技 前端开发，负责 React 组件库', config: {}, now: 123 });
  ok('返回 ok 与本地来源', r.ok === true && r.source === 'local' && r.generatedAt === 123);
  ok('档位是四档之一', ['strong', 'match', 'cautious', 'unfit'].includes(r.fitLevel));
  ok('档位与分数不矛盾', r.score === null || r.fitLevel === undefined || (() => {
    const M = { strong: [81, 100], match: [65, 80], cautious: [50, 64], unfit: [0, 49] }[r.fitLevel];
    return r.fitLevel === 'unfit' ? r.score <= 49 : (r.score >= M[0] && r.score <= M[1]);
  })(), `level=${r.fitLevel} score=${r.score}`);
  ok('招呼语是求职者口吻', typeof r.greeting === 'string' && r.greeting.includes('您好，我想应聘贵公司的高级前端工程师岗位'), r.greeting);
  ok('职级定位平级', r.seniority.verdict === 'match', JSON.stringify(r.seniority));
  ok('缺口里不应把已具备的 React 报缺', !r.gaps.includes('React'), JSON.stringify(r.gaps));
  ok('缺口/证据是数组', Array.isArray(r.gaps) && Array.isArray(r.evidence) && Array.isArray(r.hardBlocks));
}

{
  // 缺画像：沿用 computeLocalMatch 的中性默认分（不硬判），档位仍落「谨慎」，且不给招呼语
  const r = buildExtensionMatch(rawJob, { profile: null, resumeText: '', config: {} });
  eq('缺画像 → cautious', r.fitLevel, 'cautious');
  ok('缺画像 → 仍是数值分（本地中性默认）', typeof r.score === 'number', `score=${r.score}`);
  eq('缺画像 → 无招呼语', r.greeting, '');
  eq('缺画像 → 档位标签', r.fitLabel, '谨慎');
}

{
  // 硬约束：岗位地点不在目标城市 → hardBlocks 非空 → 强制不推荐且分数封顶 35
  const offCity = { ...rawJob, location: '深圳' };
  const r = buildExtensionMatch(offCity, { profile, resumeText: '2021.07-2024.07 某科技 前端开发', config: {} });
  ok('异地命中硬约束', r.hardBlocks.length > 0, JSON.stringify(r.hardBlocks));
  eq('硬约束 → unfit', r.fitLevel, 'unfit');
  ok('硬约束 → 分数封顶 35', r.score === null || r.score <= 35, `score=${r.score}`);
}

{
  // 字段清洗：首尾空白去掉、超长截断，不补猜测值
  const meta = extJobToMeta({ title: '  前端工程师  ', description: 'x'.repeat(30000), company: '  示例  ', location: undefined });
  ok('title 去空白', meta.title === '前端工程师', meta.title);
  ok('company 去空白', meta.company === '示例', meta.company);
  ok('description 截断到 20000', meta.description.length === 20000, String(meta.description.length));
  ok('缺失字段留空', meta.location === '' && meta.salary === '');
}

// ===== 4. 静态口径：/match 往返只读 =====
{
  const app = readFileSync(join(root, 'src', 'App.tsx'), 'utf8');
  const seg = app.slice(app.indexOf('buildExtensionMatch(req.job'), app.indexOf('buildExtensionMatch(req.job') + 600);
  ok('App.tsx 已接入 /match 往返', seg.includes('buildExtensionMatch'));
  ok('App.tsx /match 不写 store', !/setPending|addPendingItem|setAnalysis|updatePending|saveAiCache/.test(seg), seg.slice(0, 200));
  const pre = readFileSync(join(root, 'electron', 'preload', 'app.cjs'), 'utf8');
  ok('preload 白名单含匹配往返通道', pre.includes("'jc:ext-match-request'") && pre.includes("'jc:ext-match-reply'"));
  const side = readFileSync(join(root, 'extension', 'sidepanel.js'), 'utf8');
  ok('侧栏不写页面/不提交', !/\.submit\s*\(/.test(side) && !/requestSubmit/.test(side));
  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('侧栏标注只采集不投递', html.includes('只采集') && html.includes('不自动投递'));
}

rmSync(dir, { recursive: true, force: true });

console.log(`\n[扩展匹配参考回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：职级定位 / 匹配参考 / 只读往返');
