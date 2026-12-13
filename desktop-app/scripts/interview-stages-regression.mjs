// interview-stages-regression.mjs —— 模拟面试「开场 / 追问 / 加压 / 收尾」节奏的断言
//
// 节奏写错不会报错，只会让整场面试体验变差：开场就压细节、最后一题还在加码、
// 压力难度从头压到尾。所以这里把边界逐条钉住，并断言提示词真的接上了这一段。
//
// 用法：node scripts/interview-stages-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-stages-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: "export { resolveInterviewStage, stagePromptLine } from './src/lib/bossclaw/interviewStages.ts';",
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
  const stage = (o) => M.resolveInterviewStage(o);

  /* ---------- 段落边界 ---------- */
  eq('一题未答 → 开场', stage({ answered: 0, total: 5, phase: 1, difficulty: 'standard' }).stage, 'opening');
  eq('正常中段 → 追问', stage({ answered: 2, total: 5, phase: 2, difficulty: 'standard' }).stage, 'probing');
  eq('压力难度中段 → 加压', stage({ answered: 2, total: 5, phase: 2, difficulty: 'stress' }).stage, 'pressure');
  eq('压力难度但在开场 → 不加压', stage({ answered: 0, total: 5, phase: 2, difficulty: 'stress' }).stage, 'opening');
  eq('压力难度但到最后一题 → 收尾（不加码）', stage({ answered: 4, total: 5, phase: 2, difficulty: 'stress' }).stage, 'closing');
  eq('反问阶段（phase 3）→ 收尾', stage({ answered: 3, total: 5, phase: 3, difficulty: 'standard' }).stage, 'closing');
  eq('phase 1 中段不加压', stage({ answered: 2, total: 5, phase: 1, difficulty: 'stress' }).stage, 'probing');

  /* ---------- 边界与脏输入 ---------- */
  eq('单题场景：第一题就是最后一题 → 开场优先', stage({ answered: 0, total: 1, phase: 1, difficulty: 'stress' }).stage, 'opening');
  eq('已答数超过总数 → 收尾（不崩）', stage({ answered: 9, total: 5, phase: 2, difficulty: 'standard' }).stage, 'closing');
  eq('总数缺省按 1 处理', stage({ answered: 0, total: 0, phase: 1, difficulty: 'standard' }).stage, 'opening');
  eq('负数已答按 0 处理', stage({ answered: -3, total: 5, phase: 1, difficulty: 'standard' }).stage, 'opening');
  eq('未知难度不触发加压', stage({ answered: 2, total: 5, phase: 2, difficulty: 'weird' }).stage, 'probing');

  /* ---------- 指令文案 ---------- */
  const opening = stage({ answered: 0, total: 5, phase: 1, difficulty: 'standard' });
  ok('开场指令要求不压细节', /不要在开场就压/.test(opening.directive), opening.directive);
  const closing = stage({ answered: 4, total: 5, phase: 2, difficulty: 'standard' });
  ok('收尾指令要求不再开新考点', /不再开新的考点/.test(closing.directive), closing.directive);
  const pressure = stage({ answered: 2, total: 5, phase: 2, difficulty: 'stress' });
  ok('加压指令要求一次只压一层', /一次只压一层/.test(pressure.directive), pressure.directive);
  ok('每段都有中文标签', ['opening', 'probing', 'pressure', 'closing'].every((s) => {
    const d = s === 'opening' ? opening : s === 'closing' ? closing : s === 'pressure' ? pressure
      : stage({ answered: 2, total: 5, phase: 2, difficulty: 'standard' });
    return Boolean(d.label);
  }));
  ok('提示词行带段位与指令', /^阶段：开场 —— /.test(M.stagePromptLine(opening)), M.stagePromptLine(opening));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- 接线 ---------- */
const engine = readFileSync(join(root, 'src/lib/bossclaw/mockInterviewEngine.ts'), 'utf8');
ok('追问链路接了三段节奏', /stagePromptLine\(resolveInterviewStage\(\{/.test(engine));
ok('节奏按真实进度计算（已答 / 总数 / 阶段 / 难度）',
  /answered: session\.attempts\.length/.test(engine) && /total: session\.questions\.length/.test(engine));
ok('节奏不参与评分（只拼进提示词，不改 evidenceState 判定）', !/resolveInterviewStage\([^)]*\)[^;]*score/i.test(engine));

if (fails.length) {
  console.error(`\n✗ interview-stages: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ interview-stages: ${pass}/${pass} 项通过`);
