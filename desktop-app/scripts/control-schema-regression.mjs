// control-schema-regression.mjs —— 控制桥能力描述与结构化错误（P1-6）回归断言
//
// 为什么需要它：schema 的价值全在「覆盖完整」。漏一个 action，外部 agent 就永远发现不了它；
// 多一个不存在的 action，agent 会调用一个必然失败的动作。这两件事都不会报错、只会让 agent 困惑。
// 另外锁三条兼容性：
//   1. 旧客户端仍能只读 `error` 字段（结构化 code/message/hint 是新增，不是替换）；
//   2. 敏感动作默认不被封禁（BOSSCLAW_CONTROL_DENY_SENSITIVE 是显式开关）；
//   3. MCP 侧动作清单与渲染层 handlers 一一对应（少一个就是「能力对 agent 隐藏」）。
//
// 用法：node scripts/control-schema-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-schema-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { ACTION_SPECS, buildControlSchema, CONTROL_SCHEMA_VERSION, CONTROL_ERROR_CODES } from './src/lib/controlSchema.ts';",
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
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const runtime = read('src/lib/controlRuntime.ts');
  const bridge = read('electron/control-bridge.cjs');
  const mcp = read('../mcp/bossclaw-mcp/src/tools/control.mjs');

  // ===== A. 从源码取「已注册动作」清单（handlers 对象键）=====
  const handlers = [...runtime.matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9]*):\s*(?:async\s*)?\(/gm)].map((m) => m[1]);
  ok('能从 controlRuntime 解析出已注册动作', handlers.length > 50, 'count=' + handlers.length);
  ok('handlers 里有 state（状态快照）', handlers.includes('state'));
  ok('handlers 里有 schema（能力描述本身）', handlers.includes('schema'));

  // ===== B. 覆盖完整性（本脚本的核心断言）=====
  const schema = M.buildControlSchema(handlers);
  eq('没有「已注册但缺 spec」的动作', schema.missing.join(','), '');
  eq('没有「有 spec 但已删除」的动作', schema.stale.join(','), '');
  eq('schema 覆盖全部已注册动作', schema.actions.length, handlers.length);
  eq('动作顺序与注册顺序一致', schema.actions.map((a) => a.action).join(','), handlers.join(','));

  // 反向验证：缺一个动作时必须被识别出来（防止 missing 恒为空）
  const broken = M.buildControlSchema([...handlers, '__not_a_real_action']);
  eq('漏写 spec 的动作会被列进 missing', broken.missing.join(','), '__not_a_real_action');
  const staleCase = M.buildControlSchema(handlers.filter((h) => h !== 'statsExport'));
  eq('删动作忘删 spec 会被列进 stale', staleCase.stale.join(','), 'statsExport');

  // ===== C. 每条 spec 的字段完备性 =====
  ok('每条 spec 都有非空 summary', schema.actions.every((a) => String(a.summary || '').trim().length >= 4));
  ok('每条 spec 的 action 与键名一致', Object.entries(M.ACTION_SPECS).every(([k, v]) => v.action === k));
  ok('风险等级只在 read / write / sensitive 三档',
    schema.actions.every((a) => ['read', 'write', 'sensitive'].includes(a.risk)));
  eq('风险计数之和 = 动作总数', schema.risks.read + schema.risks.write + schema.risks.sensitive, schema.actions.length);
  ok('schema 自带版本号', /^\d+\.\d+\.\d+$/.test(schema.schemaVersion));
  ok('schema 带生成时间戳', schema.generatedAt > 0);

  // ===== D. 风险分级：敏感动作集合必须精确（多一个就误封，少一个就是漏防护）=====
  const sensitive = schema.actions.filter((a) => a.risk === 'sensitive').map((a) => a.action).sort();
  eq('敏感动作集合精确匹配（真实发送 / 页面控件 / 启动投递引擎）',
    sensitive.join(','),
    'autochatStart,autochatStep,deliverySendNow,resumeDelivery,setAutoAssist,uiClick,uiSubmit,uiType');
  ok('只读动作里包含 state / schema / engineStatus',
    ['state', 'schema', 'engineStatus'].every((k) => M.ACTION_SPECS[k]?.risk === 'read'));
  ok('纯写入（不发送）动作不会误标 sensitive',
    ['patchConfig', 'dataPendingUpdate', 'pendingApprove', 'deliveryDraft'].every((k) => M.ACTION_SPECS[k]?.risk === 'write'));
  ok('deliveryDraft 只写输入框、不发送 → write（不是 sensitive）', M.ACTION_SPECS.deliveryDraft.risk === 'write');

  // ===== E. 参数描述（agent 靠它拼参数）=====
  ok('dataPendingUpdate 描述了 id 与 patch',
    M.ACTION_SPECS.dataPendingUpdate.params?.id && M.ACTION_SPECS.dataPendingUpdate.params?.patch);
  ok('autochatStart 描述了 platforms 与 maxCount',
    M.ACTION_SPECS.autochatStart.params?.platforms && M.ACTION_SPECS.autochatStart.params?.maxCount);
  ok('deliverySendNow 的 summary 明说「真实发送」',
    String(M.ACTION_SPECS.deliverySendNow.summary).includes('真实发送'));
  const withParams = schema.actions.filter((a) => a.params && Object.keys(a.params).length).length;
  ok('大部分有参动作都写了参数说明（>= 40 个）', withParams >= 40, 'count=' + withParams);

  // ===== F. 错误码 =====
  const codes = Object.keys(M.CONTROL_ERROR_CODES).sort();
  eq('五个结构化错误码齐全', codes.join(','), 'AUTH,BAD_REQUEST,BLOCKED,INTERNAL,NOT_SUPPORTED');
  ok('schema 里回传错误码说明', Object.keys(schema.errorCodes).length === 5);
  ok('hints 里写明旧客户端仍可读 error 字段', schema.hints.some((h) => h.includes('error')));

  // ===== G. 渲染层接线 =====
  ok('dispatch 未知动作返回 NOT_SUPPORTED', /code:\s*'NOT_SUPPORTED'/.test(runtime));
  ok('dispatch 异常返回 INTERNAL', /code:\s*'INTERNAL'/.test(runtime));
  ok('dispatch 统一附加 risk', /risk:\s*spec\?\.risk/.test(runtime));
  ok('对外暴露 schema()', /schema:\s*\(\)\s*=>\s*buildControlSchema/.test(runtime));
  ok('DEV 下对 schema 缺口报警（生产不打扰用户）', /schema\.missing\.length/.test(runtime));

  // ===== H. 控制桥接线（路由 / 错误信封 / 开关）=====
  ok('控制桥提供 GET /schema', /route === '\/schema'/.test(bridge));
  ok('/schema 需要 token（在鉴权分支之后）',
    bridge.indexOf("route === '/schema'") > bridge.indexOf('tokenMatches'));
  ok('AUTH 分支带结构化 code', /code:\s*'AUTH'/.test(bridge));
  ok('BAD_REQUEST 分支带结构化 code', /code:\s*'BAD_REQUEST'/.test(bridge));
  ok('NOT_SUPPORTED 分支带结构化 code', /code:\s*'NOT_SUPPORTED'/.test(bridge));
  ok('BLOCKED 分支带结构化 code', /code:\s*'BLOCKED'/.test(bridge));
  ok('异常路径带 INTERNAL', /code:\s*'INTERNAL'/.test(bridge));
  ok('保留旧字段 error（旧客户端兼容）', (bridge.match(/error:\s/g) || []).length > 5);
  ok('敏感动作开关存在且默认放行', /BOSSCLAW_CONTROL_DENY_SENSITIVE/.test(bridge)
    && /denySensitive\s*=\s*String\(process\.env\.BOSSCLAW_CONTROL_DENY_SENSITIVE \|\| ''\) === '1'/.test(bridge));
  ok('主进程动作也有 spec（7 个）', Object.keys(bridge.match(/MAIN_ACTION_SPECS = \{([\s\S]*?)\n\};/) || {}).length > 0
    && (bridge.match(/MAIN_ACTION_SPECS = \{[\s\S]*?\n\};/)[0].match(/action:\s*'/g) || []).length === 7);
  ok('敏感动作被拦时返回 403', /403, \{[\s\S]{0,200}BLOCKED/.test(bridge));
  ok('token 比较仍是常量时间（未被改动）', /timingSafeEqual/.test(bridge));

  // ===== I. MCP 侧清单与渲染层一一对应（少一个 = 能力对 agent 隐藏）=====
  const mcpBlock = (mcp.match(/const RENDERER_ACTIONS = \[([\s\S]*?)\n\];/) || ['', ''])[1];
  const mcpActions = [...mcpBlock.matchAll(/'([a-zA-Z][a-zA-Z0-9]*)'/g)].map((m) => m[1]);
  ok('能解析 MCP 动作清单', mcpActions.length > 50, 'count=' + mcpActions.length);
  const rendererOnly = handlers.filter((h) => h !== 'state').sort();
  eq('MCP 清单 = 渲染层动作（state 由 /state 路由承担）', mcpActions.slice().sort().join(','), rendererOnly.join(','));
  ok('MCP 可通过 app_action 调 schema', mcpActions.includes('schema'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ control-schema-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ control-schema-regression: ${pass} 项全部通过`);
