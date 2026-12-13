// diagnostics-regression.mjs —— 「待核实原因」与「投递失败诊断摘要」的口径断言
//
// 这两件事解决的是同一个痛点：投递出问题后用户只知道「失败」，维护者也拿不到现场。
// 所以断言分两层：
//   ① 归类/摘要算法本身（纯函数）：原因四分类、耗时分段、末步耗时、裁剪、脏输入；
//   ② 接线（静态断言）：归类真的写进了岗位记录、卡片真的给了两条人工出口、复制内容不含敏感字段。
//
// 用法：node scripts/diagnostics-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-diag-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { classifyReviewReason, reviewReasonLabel, REVIEW_REASON_META } from './src/lib/bossclaw/reviewReason.ts';",
        "export { buildDiagnostics, diagnosticsSummary, formatDiagnosticReport, stageLabel, MAX_DIAGNOSTIC_STEPS } from './src/lib/bossclaw/diagnostics.ts';",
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

  /* ---------- ① 待核实原因归类 ---------- */
  eq('编辑框未清空 → editor_not_cleared',
    M.classifyReviewReason('发送后编辑框未清空，无法确认已发送，请人工核对'), 'editor_not_cleared');
  eq('没出现新气泡 → no_bubble',
    M.classifyReviewReason('未能确认新增完整己方文字气泡，请人工核对，禁止自动重发'), 'no_bubble');
  eq('历史已有相同文字 → duplicate_text',
    M.classifyReviewReason('历史消息已包含相同文字，请人工核对避免重复发送'), 'duplicate_text');
  eq('会话/面板变化 → identity_mismatch',
    M.classifyReviewReason('聊天面板或会话已变化'), 'identity_mismatch');
  eq('弹窗已关闭也算会话变化',
    M.classifyReviewReason('输入前沟通弹窗已关闭'), 'identity_mismatch');
  eq('空原因按最保守的 no_bubble', M.classifyReviewReason(''), 'no_bubble');
  eq('未知原因不硬套，回落 no_bubble', M.classifyReviewReason('某种全新的失败'), 'no_bubble');
  eq('undefined 不抛错', M.classifyReviewReason(undefined), 'no_bubble');
  ok('四种原因都有中文标签与提示', ['no_bubble', 'editor_not_cleared', 'identity_mismatch', 'duplicate_text']
    .every((k) => M.REVIEW_REASON_META[k]?.label && M.REVIEW_REASON_META[k]?.hint));
  eq('label 走同一归类口径', M.reviewReasonLabel('发送后编辑框未清空'), M.REVIEW_REASON_META.editor_not_cleared.label);

  /* ---------- ② 诊断摘要 ---------- */
  eq('空流水返回空数组', M.buildDiagnostics([]).length, 0);
  eq('脏输入不抛错', M.buildDiagnostics(null).length, 0);
  const t0 = 1_700_000_000_000;
  const steps = M.buildDiagnostics([
    { stage: 'open_page', at: t0 },
    { stage: 'fill_message', at: t0 + 700 },
    { stage: 'send_message', at: t0 + 1900 },
    { stage: 'failed', at: t0 + 2100 },
  ], { endAt: t0 + 3000 });
  eq('步数与流水一致', steps.length, 4);
  eq('首步耗时 = 到下一步的时间差', steps[0].ms, 700);
  eq('末步耗时用 endAt 补齐', steps[3].ms, 900);
  eq('末步是 failed → ok=false', steps[3].ok, false);
  eq('中间步都算走完', steps[1].ok, true);
  const shuffled = M.buildDiagnostics([{ stage: 'b', at: t0 + 500 }, { stage: 'a', at: t0 }]);
  eq('乱序输入按时间排序', shuffled.map((s) => s.stage).join(','), 'a,b');
  eq('缺时间的条目被丢弃', M.buildDiagnostics([{ stage: 'a', at: t0 }, { stage: 'x' }]).length, 1);
  const long = Array.from({ length: 20 }, (_, i) => ({ stage: 's' + i, at: t0 + i * 100 }));
  const trimmed = M.buildDiagnostics(long);
  eq('超长流水裁剪到上限', trimmed.length, M.MAX_DIAGNOSTIC_STEPS);
  eq('裁剪保留最早三步', trimmed.slice(0, 3).map((s) => s.stage).join(','), 's0,s1,s2');
  eq('裁剪保留最后一步', trimmed[trimmed.length - 1].stage, 's19');
  const summary = M.diagnosticsSummary(steps);
  ok('摘要含人话阶段名', /打开岗位页/.test(summary) && /发送招呼语/.test(summary), summary);
  ok('摘要标出未完成的一步', /未完成/.test(summary), summary);
  ok('秒级耗时带 1 位小数', /1\.2s/.test(summary) || /1\.9s/.test(summary), summary);
  eq('无流水时摘要为空串', M.diagnosticsSummary(undefined), '');
  eq('未知阶段原样显示', M.stageLabel('weird_stage'), 'weird_stage');

  /* ---------- ③ 诊断报告（可复制文本） ---------- */
  const item = {
    job: { title: '后端工程师', company: '某公司', platform: 'liepin' },
    status: 'failed',
    error: '未能确认新增完整己方文字气泡',
    needsReview: true,
    reviewReason: 'no_bubble',
    retryCount: 1,
    diagnostics: steps,
  };
  const report = M.formatDiagnosticReport(item, { engine: 'webview', at: t0 });
  ok('报告含岗位与平台', /后端工程师/.test(report) && /liepin/.test(report));
  ok('报告含错误与待核实原因', /未能确认新增/.test(report) && /no_bubble/.test(report));
  ok('报告含过程摘要', /摘要：/.test(report));
  ok('报告含引擎信息', /引擎 webview/.test(report));
  ok('报告不含敏感字段（无 sk- 密钥 / 无招呼语正文）',
    !/sk-[A-Za-z0-9]/.test(report) && !/您好，我/.test(report));
  const bare = M.formatDiagnosticReport({ job: { title: 'x' }, status: 'failed' });
  ok('无阶段记录时给出人话，而不是空白', /无阶段记录/.test(bare), bare);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- ④ 接线 ---------- */
const wb = readFileSync(join(root, 'src/pages/Workbench.tsx'), 'utf8');
ok('写库时归类 reviewReason（DOM 通道）', /needsReview: true, reviewReason: classifyReviewReason\(errMsg\)/.test(wb));
ok('写库时归类 reviewReason（非 BOSS 通道）', /needsReview: true, retryable: false, reviewReason: classifyReviewReason\(errMsg\)/.test(wb));
ok('失败时落 diagnostics', (wb.match(/diagnostics: buildDiagnostics\(applyTraceRef\.current/g) || []).length >= 3);
ok('卡片给了两条人工出口', /我已人工确认已发送/.test(wb) && /确认未发送，重新入队/.test(wb));
ok('人工出口不自动重发（只改状态 + 日志）', /人工确认已发送：/.test(wb) && /人工确认未发送，已重新入队/.test(wb));
ok('重试/重置时清掉 reviewReason（不留旧归因）', /needsReview: false, reviewReason: undefined/.test(wb));
ok('卡片展示诊断摘要并支持复制', /diagnosticsSummary\(p\.diagnostics\)/.test(wb) && /复制诊断摘要/.test(wb));

if (fails.length) {
  console.error(`\n✗ diagnostics: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ diagnostics: ${pass}/${pass} 项通过`);
