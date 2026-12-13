// diag-pack-regression.mjs —— 排障包的「不泄露」口径断言
//
// 排障包最危险的失败方式不是「少字段」，而是**多字段**：把 API Key、模型 Base URL、
// 简历正文一起打进去，用户按提示发给维护者就泄露了。所以这里逐条锁：
//   ① 配置只走白名单，Key / Base URL / 简历 / 招呼语一律不进包；
//   ② 日志逐行脱敏（sk- Key / Bearer / JWT / 邮箱 / 手机号）并截断；
//   ③ 失败任务只留摘要（无招呼语正文、无页面 HTML）；
//   ④ 体量受控（最近 500 条日志 / 最近 20 条失败）。
//
// 用法：node scripts/diag-pack-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-diagpack-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: "export { redactLine, summarizeConfig, buildDiagPack } from './src/lib/bossclaw/diagPack.ts';",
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

  /* ---------- ① 单行脱敏 ---------- */
  eq('sk- Key 被抹掉', M.redactLine('Authorization: sk-abcdefgh12345678'), 'Authorization: sk-***');
  eq('Bearer token 被抹掉', M.redactLine('Bearer eyJhbGciOi.abcdefghijklmn'), 'Bearer ***');
  eq('JWT 被抹掉', M.redactLine('token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9xx'), 'token=***JWT***');
  eq('邮箱被抹掉', M.redactLine('联系 hr@example.com'), '联系 ***@***');
  eq('手机号被抹掉', M.redactLine('电话 13812345678'), '电话 1**********');
  ok('普通日志不被改动', M.redactLine('投递成功：后端工程师（某公司）') === '投递成功：后端工程师（某公司）');
  ok('超长行被截断并标注', M.redactLine('x'.repeat(900)).endsWith('（已截断）'));
  ok('截断后长度受控', M.redactLine('x'.repeat(900)).length <= 520);

  /* ---------- ② 配置白名单 ---------- */
  const cfg = {
    engineMode: 'webview',
    executionMode: 'semi',
    minScore: 80,
    apiKey: 'sk-should-never-appear-123456',
    baseUrl: 'https://secret-proxy.example.com/v1',
    model: 'deepseek-chat',
    resumeText: '我的简历正文绝不该出现',
    chatWatch: { enabled: true, replyUnmatched: false, customScript: '自定义话术也不该出现' },
    platforms: { boss: { enabled: true, dailyTarget: 100 }, liepin: { enabled: false, dailyTarget: 30 } },
  };
  const cfgOut = M.summarizeConfig(cfg);
  const cfgJson = JSON.stringify(cfgOut);
  ok('保留白名单字段（引擎/执行模式/分数）', cfgOut.engineMode === 'webview' && cfgOut.executionMode === 'semi' && cfgOut.minScore === 80);
  ok('不导出 API Key', !cfgJson.includes('sk-should-never-appear'));
  ok('不导出 Base URL', !/secret-proxy/.test(cfgJson));
  ok('不导出简历正文', !/简历正文/.test(cfgJson));
  ok('不导出模型名（避免指纹化）', !cfgJson.includes('deepseek-chat'));
  ok('跟聊只留开关，不留话术', cfgOut.chatWatch && cfgOut.chatWatch.enabled === true && !/自定义话术/.test(cfgJson));
  ok('平台只留开关与额度', cfgOut.platforms?.boss?.enabled === true && cfgOut.platforms?.liepin?.dailyTarget === 30);

  /* ---------- ③ 整包 ---------- */
  const logs = Array.from({ length: 700 }, (_, i) => ({ level: i % 7 === 0 ? 'error' : 'info', at: 1700000000000 + i, message: `日志 ${i} sk-abcdefgh12345${i}` }));
  const pending = [
    { id: 'ok1', status: 'sent', job: { title: 'A' }, deliveryGreeting: '您好，我对该岗位很感兴趣' },
    ...Array.from({ length: 30 }, (_, i) => ({
      id: 'f' + i, status: 'failed', needsReview: i % 2 === 0, retryCount: i,
      error: '未能确认新增完整己方文字气泡 sk-abcdefgh12345678',
      job: { title: '岗位' + i, company: '公司' + i, platform: 'liepin' },
      deliveryGreeting: '您好，我叫某某，这是我的招呼语正文',
      diagnostics: [{ stage: 'fill_message', at: 1700000000000, ms: 1200, ok: true }],
    })),
  ];
  const pack = M.buildDiagPack({
    appVersion: '9.9.9', engine: 'webview', electron: '32.0.0', platform: 'Win32', osRelease: 'Windows',
    config: cfg, logs: logs.map((l) => ({ level: l.level, at: l.at, message: l.message })), pending, now: 1700000500000,
  });
  const parsed = JSON.parse(pack.json);
  ok('kind/version 标记正确', parsed.kind === 'bossclaw-diagnostics' && parsed.version === 1);
  eq('日志只保留最近 500 条', parsed.logs.length, 500);
  eq('保留的是最新的一批（末条是 699）', parsed.logs[parsed.logs.length - 1].message.includes('699'), true);
  eq('失败任务最多 20 条', parsed.failedTasks.length, 20);
  ok('日志里的 Key 已脱敏', !/sk-abcdefgh/.test(pack.json));
  ok('失败任务里的 Key 已脱敏', !/sk-abcdefgh/.test(pack.json));
  ok('不含招呼语正文', !/这是我的招呼语正文/.test(pack.json));
  ok('不含简历正文', !/简历正文绝不该出现/.test(pack.json));
  ok('不含 Base URL', !/secret-proxy/.test(pack.json));
  ok('失败任务带阶段摘要', /填写招呼语/.test(pack.json));
  ok('带队列计数', parsed.counts.total === 31 && parsed.counts.failed === 30);
  ok('带使用提醒（不是悄悄打包）', /已排除简历正文、API Key/.test(parsed.note));
  ok('清单里明确写了「不含 API Key / Base URL」', pack.manifest.some((m) => /不含 API Key \/ Base URL/.test(m)));
  ok('summary 里列出了被排除的字段', pack.summary.droppedFields.includes('apiKey') && pack.summary.droppedFields.includes('resumeText'));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- ④ 接线 ---------- */
const settings = readFileSync(join(root, 'src/pages/Settings.tsx'), 'utf8');
ok('设置页有导出入口', /导出排障包/.test(settings));
ok('导出前先给用户看清单（Modal.confirm + manifest）', /pack\.manifest\.map/.test(settings));
ok('落盘走系统保存对话框（saveFile + json 白名单）', /saveFile\(`bossclaw-diagnostics-\$\{stamp\}\.json`, pack\.json, \['json'\]\)/.test(settings));

if (fails.length) {
  console.error(`\n✗ diag-pack: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ diag-pack: ${pass}/${pass} 项通过`);
