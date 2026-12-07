// interview-feedback-regression.mjs —— 面试补强方向（P1-5 回流一）回归断言
//
// 为什么需要它：这块直接把面试结论翻译成「改简历」的建议，一旦翻译错了，
// 用户会照着改简历 —— 补了假事实、或者去改一个根本不归简历管的问题（口条）。
// 所以本脚本把四条钉死：
//   1. 表达类优先于内容类（「回答太长又没量化」首先是个时长问题）；
//   2. 表达类**绝不**出现在简历方向里（改简历解决不了口条）；
//   3. 不足两场不出结论（一场的漏答点可能只是那道题特殊）；
//   4. 只读零 Token：不 import 模型、不写存储、面板不碰简历字段。
//
// 用法：node scripts/interview-feedback-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-ifb-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { buildInterviewFeedback, classifyWeakPoint, FEEDBACK_RULES, FEEDBACK_MAX_SESSIONS, FEEDBACK_MAX_EVIDENCE } from './src/lib/bossclaw/interviewFeedback.ts';",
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

  /** 造一场「已结束」的报告；points 是本题漏答点 */
  const rep = (id, finishedAt, points, skipped = []) => ({
    id,
    finishedAt,
    report: {
      questions: points.map((p, i) => ({
        questionId: `${id}-q${i}`,
        missedPoints: p,
        skipped: skipped.includes(i),
      })),
    },
  });

  // ===== A. 单条弱项 → 方向（表达类优先） =====
  eq('「回答太长」→ 时长节奏', M.classifyWeakPoint('回答太长，没能在时间内讲完').key, 'pace');
  eq('「没有条理」→ 回答结构', M.classifyWeakPoint('回答没有条理，东一句西一句').key, 'structure');
  eq('「没有量化结果」→ 成果量化', M.classifyWeakPoint('没有给出量化结果').key, 'quantify');
  eq('「没讲清技术原理」→ 技术深度', M.classifyWeakPoint('没有讲清技术原理和实现细节').key, 'depth');
  eq('「没说明协作」→ 跨团队协作', M.classifyWeakPoint('没有说明跨部门怎么对齐').key, 'collab');
  eq('「没提业务价值」→ 业务价值', M.classifyWeakPoint('没有提到对业务的价值').key, 'business');
  eq('「线上故障处理」→ 质量与稳定性', M.classifyWeakPoint('线上故障的排查路径不完整').key, 'quality');
  ok('「回答太长 + 没有量化结果」判为时长问题（表达类优先）',
    M.classifyWeakPoint('回答太长，而且没有量化结果').key === 'pace');
  eq('映射不到的弱项 → 兜底', M.classifyWeakPoint('没有主动补充岗位相关的准备').key, 'other');
  eq('兜底归 unsorted（不硬塞进简历建议）', M.classifyWeakPoint('没有主动补充岗位相关的准备').bucket, 'unsorted');
  ok('表达类规则排在内容类之前',
    M.FEEDBACK_RULES[0].bucket === 'interview'
    && M.FEEDBACK_RULES.findIndex((r) => r.bucket === 'resume') > 3);

  // ===== B. 状态机：空 / 不足 / 无重复 / 可用 =====
  const empty = M.buildInterviewFeedback([]);
  eq('无报告 → no-sessions', empty.status, 'no-sessions');
  eq('无报告 → 场次 0', empty.sessionCount, 0);
  ok('无报告也给可读文案', empty.summary.length > 0);

  const one = M.buildInterviewFeedback([rep('s1', 1000, [['没有给出量化结果']])]);
  eq('只有 1 场 → need-more', one.status, 'need-more');
  eq('只有 1 场 → 不产出任何方向', one.resumeDirs.length + one.interviewDirs.length, 0);
  ok('只有 1 场 → 文案说明「至少 2 场」', one.summary.includes('2 场'));

  const disjoint = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果']]),
    rep('s2', 2000, [['回答太长']]),
  ]);
  eq('两场但无重复弱项 → no-repeat', disjoint.status, 'no-repeat');

  const repeated = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果']]),
    rep('s2', 2000, [['没有给出量化结果'], ['回答太长，没讲完']]),
  ]);
  eq('两场重复同一弱项 → ok', repeated.status, 'ok');
  eq('重复弱项计数为 1', repeated.weakTotal, 1);
  eq('场次统计为 2', repeated.sessionCount, 2);
  eq('量化弱项归入简历方向', repeated.resumeDirs.length, 1);
  eq('简历方向名 = 成果量化', repeated.resumeDirs[0].direction, '成果量化');
  eq('简历方向场次 = 2', repeated.resumeDirs[0].sessions, 2);
  eq('表达类没有混进简历方向', repeated.resumeDirs.some((d) => d.key === 'pace'), false);

  // ===== C. 同一场重复读入不得放大场次 =====
  const dupInput = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果']]),
    rep('s1', 1000, [['没有给出量化结果']]),
    rep('s2', 2000, [['没有给出量化结果']]),
  ]);
  eq('同 id 去重后场次 = 2', dupInput.sessionCount, 2);
  eq('同 id 去重后场次仍为 2（不虚增）', dupInput.resumeDirs[0].sessions, 2);

  // ===== D. 同方向多条弱项合并 =====
  const merged = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果'], ['缺少数据支撑']]),
    rep('s2', 2000, [['没有给出量化结果']]),
    rep('s3', 3000, [['缺少数据支撑']]),
  ]);
  eq('同方向合并为 1 条', merged.resumeDirs.length, 1);
  eq('合并后提到次数累加', merged.resumeDirs[0].mentions, 4);
  eq('合并后场次取最大（下限口径）', merged.resumeDirs[0].sessions, 2);
  ok('合并后保留多条依据', merged.resumeDirs[0].evidences.length >= 2);
  ok('依据条数不超过上限', merged.resumeDirs[0].evidences.length <= M.FEEDBACK_MAX_EVIDENCE);

  // ===== E. 三类分桶互不串场 =====
  const mixed = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果'], ['回答太长，没讲完'], ['没有主动补充岗位相关的准备']]),
    rep('s2', 2000, [['没有给出量化结果'], ['回答太长，没讲完'], ['没有主动补充岗位相关的准备']]),
  ]);
  eq('混合样本 → ok', mixed.status, 'ok');
  eq('简历桶 1 条', mixed.resumeDirs.length, 1);
  eq('表达桶 1 条', mixed.interviewDirs.length, 1);
  eq('其他桶 1 条', mixed.unsortedDirs.length, 1);
  ok('简历桶全是 resume', mixed.resumeDirs.every((d) => d.bucket === 'resume'));
  ok('表达桶全是 interview', mixed.interviewDirs.every((d) => d.bucket === 'interview'));
  ok('表达桶建议指向「去练」而不是「改简历」',
    mixed.interviewDirs.every((d) => /练|面试里|过一遍/.test(d.advice)));
  ok('简历桶建议都带「真实 / 别编」的约束',
    mixed.resumeDirs.every((d) => /真实|不要补|别编/.test(d.advice)));
  ok('summary 报出场次与方向数', mixed.summary.includes('2 场') && mixed.summary.includes('简历'));

  // ===== F. 跳过题不计入弱项（没答 ≠ 漏答）=====
  const skippedOnly = M.buildInterviewFeedback([
    rep('s1', 1000, [['没有给出量化结果']], [0]),
    rep('s2', 2000, [['没有给出量化结果']], [0]),
  ]);
  eq('全部跳过的题不产生弱项', skippedOnly.status, 'no-repeat');

  // ===== G. 结构守卫：只读、零 Token =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const mod = read('src/lib/bossclaw/interviewFeedback.ts');
  const panel = read('src/components/InterviewFeedbackPanel.tsx');
  ok('不调用模型（零 Token）', !/from '\.\/llm'|callModel|cachedCallModel|fetch\(/.test(mod));
  ok('不引入 electron / 投递链路', !/electronApi|camoufox|webviewApi/.test(mod));
  ok('模块自身不写任何存储', !/localStorage|setResumeText|setStoryBank|persistSafe/.test(mod));
  ok('聚合复用面试页同一套聚类（不另写）', /aggregateWeakPoints/.test(mod));
  ok('面板只调 list/read，不写会话', /listMockSessions/.test(panel) && /readMockSession/.test(panel)
    && !/saveMockSession|deleteMockSession|write\(/.test(panel));
  ok('面板不碰简历字段', !/setResumeText|setProfile|writeResume/.test(panel));
  ok('面板只取已结束的会话', panel.includes("status === 'finished'"));
  ok('读取场次有上限（不无限读盘）', /FEEDBACK_MAX_SESSIONS/.test(panel) && M.FEEDBACK_MAX_SESSIONS === 12);
  ok('简历中心已挂载面试补强方向面板', read('src/pages/Resume.tsx').includes('<InterviewFeedbackPanel'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ interview-feedback-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ interview-feedback-regression: ${pass} 项全部通过`);
