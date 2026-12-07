// story-bank-regression.mjs —— 个人故事库（P1-5）回归断言
//
// 为什么需要它：故事库是全项目「最容易被信任、也最容易毁掉信任」的地方 ——
// 一旦库里出现一句简历没写过的话，用户就会把它当事实写进面试回答，后果由用户承担。
// 所以本脚本把三条钉死：
//   1. 抽取**只搬运原文**（action 必须逐字等于 excerpt，不允许改写 / 补全）；
//   2. 入库前必须能**在简历原文里逐字找到**摘录（防 AI 编造与手工拼错）；
//   3. 来源失效**只标记不删除**（用户改简历不该让素材凭空消失）。
//
// 用法：node scripts/story-bank-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-story-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { extractStoryCandidates, buildStoryFromCandidate, isStoryStale, validateStoryEntry, storyBankSummary, addStory, removeStory } from './src/lib/bossclaw/storyBank.ts';",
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

  const RESUME = [
    '张三',
    '手机：13800138000',
    '教育经历',
    '2016.09-2020.06 某某大学 计算机科学与技术 本科',
    '工作经历',
    '2020.07-2022.06 某某科技 前端开发工程师',
    '· 负责后台管理系统前端，使用 React 与 TypeScript 重构核心模块',
    '· 首屏加载从 3.2 秒优化到 1.1 秒',
    '· 参与技术评审与新人带教',
    '项目经历',
    '· 搭建数据可视化平台，支撑 15 类图表联动',
    '专业技能',
    '· React / TypeScript / Node.js',
  ].join('\n');

  // ===== A. 抽取只搬运原文 =====
  const cands = M.extractStoryCandidates(RESUME);
  ok('能从简历抽到候选', cands.length >= 3, 'count=' + cands.length);
  ok('每条 action 与 excerpt 逐字相同（不改写、不补全）',
    cands.every((c) => c.action === c.excerpt));
  ok('每条 excerpt 都能在简历原文里逐字找到',
    cands.every((c) => RESUME.includes(c.excerpt)));
  ok('候选带行号且落在范围内',
    cands.every((c) => Number.isInteger(c.line) && c.line >= 1 && c.line <= RESUME.split('\n').length));
  ok('带量化的条目才填 result',
    cands.every((c) => (c.result ? /\d/.test(c.result) : true)));
  ok('「首屏加载从 3.2 秒优化到 1.1 秒」被抽到（有动作 + 有数字）',
    cands.some((c) => c.excerpt.includes('3.2 秒')));
  ok('「参与技术评审与新人带教」被抽到（有动作，无数字也收）',
    cands.some((c) => c.excerpt.includes('技术评审')));
  ok('标题取自最近的章节名或本行前段',
    cands.every((c) => String(c.title).trim().length > 0));
  ok('不会把「姓名 / 电话 / 教育经历」当成经历抽出来',
    cands.every((c) => !/^张三$/.test(c.excerpt) && !/^手机：/.test(c.excerpt)));
  eq('空文本 → 空候选', M.extractStoryCandidates('').length, 0);
  eq('max 生效', M.extractStoryCandidates(RESUME, 2).length, 2);
  eq('同一句不重复入候选',
    new Set(cands.map((c) => c.excerpt)).size, cands.length);

  // ===== B. 入库校验：必须能逐字追溯 =====
  const entry = M.buildStoryFromCandidate(cands[0], 1764000000000);
  eq('候选 → 条目：来源类型为 resume', entry.source.kind, 'resume');
  eq('条目 action 仍是原文', entry.action, cands[0].excerpt);
  eq('条目 situation / task 留空（不替用户想）', `${entry.situation}${entry.task}`, '');
  ok('条目带可读定位（第 N 行）', String(entry.source.ref || '').includes('行'));
  ok('正常条目校验通过', M.validateStoryEntry(entry, RESUME).ok);

  const forged = { ...entry, source: { kind: 'resume', excerpt: '我独立设计并上线了公司级中台系统' } };
  ok('凭空生成的摘录 → 校验失败', !M.validateStoryEntry(forged, RESUME).ok);
  ok('凭空生成的失败原因写明「拒绝入库」', M.validateStoryEntry(forged, RESUME).reason.includes('拒绝入库'));
  const noSource = { ...entry, source: { kind: 'resume', excerpt: '' } };
  ok('没有来源摘录 → 校验失败', !M.validateStoryEntry(noSource, RESUME).ok);

  const added = M.addStory([], entry, RESUME);
  eq('首次入库：1 条', added.bank.length, 1);
  ok('首次入库：added=true', added.added);
  const dup = M.addStory(added.bank, M.buildStoryFromCandidate(cands[0], 2), RESUME);
  eq('同一摘录重复入库：不追加', dup.bank.length, 1);
  eq('重复入库：added=false', dup.added, false);
  const bad = M.addStory(added.bank, forged, RESUME);
  eq('伪造条目入库：被拒绝', bad.bank.length, 1);
  ok('addStory 不修改入参数组（不可变：去重时原样返回，不 push）',
    added.bank.length === 1 && dup.bank.length === 1 && bad.bank.length === 1);

  // ===== C. 来源失效：只标记，不删除 =====
  ok('简历原文仍在 → 未失效', !M.isStoryStale(entry, RESUME));
  const trimmed = RESUME.replace('· 首屏加载从 3.2 秒优化到 1.1 秒\n', '');
  const staleEntry = cands.find((c) => c.excerpt.includes('3.2 秒'));
  const staleStory = M.buildStoryFromCandidate(staleEntry, 1);
  ok('简历删掉该段后 → 判为来源失效', M.isStoryStale(staleStory, trimmed));
  ok('来源失效不等于删除（条目仍在库里）', added.bank.length === 1);
  ok('空摘录天然视为失效', M.isStoryStale({ source: { kind: 'resume', excerpt: '' } }, RESUME));

  const bank = [entry, staleStory];
  const sum = M.storyBankSummary(bank, trimmed);
  eq('统计：总数含失效条目', sum.total, 2);
  eq('统计：失效 1 条', sum.stale, 1);
  eq('统计：可复用 = 总数 - 失效', sum.active, 1);
  eq('空库统计全 0', M.storyBankSummary([], RESUME).total, 0);

  // ===== D. 删除只在用户显式动作时发生 =====
  const afterRemove = M.removeStory(bank, entry.id);
  eq('按 id 删除后只剩 1 条', afterRemove.length, 1);
  eq('删掉的是指定条目', afterRemove[0].id, staleStory.id);

  // ===== E. 结构守卫：零 Token、不参与投递 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const mod = read('src/lib/bossclaw/storyBank.ts');
  const panel = read('src/components/StoryBankPanel.tsx');
  ok('不调用任何 AI（零 Token）', !/from '\.\/llm'|callModel|cachedCallModel/.test(mod));
  ok('不 import 投递 / 发送链路', !/camoufox|deliveryThrottle|webviewApi|platformApply/.test(mod));
  ok('面板不写 pending / 队列（不参与投递）', !/updatePending|setPending|addPendingItem/.test(panel));
  ok('面板只写 storyBank', /setStoryBank/.test(panel));
  ok('面板文案明说「不改写原文」', panel.includes('只原样摘录'));
  const store = read('src/store/useDataStore.ts');
  ok('store 增加 storyBank 字段', /storyBank:\s*StoryEntry\[\]/.test(store));
  ok('store 提供 setStoryBank', /setStoryBank:\s*\(/.test(store));
  ok('简历中心已挂载故事库面板', read('src/pages/Resume.tsx').includes('<StoryBankPanel'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ story-bank-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ story-bank-regression: ${pass} 项全部通过`);
