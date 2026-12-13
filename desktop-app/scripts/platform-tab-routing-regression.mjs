// platform-tab-routing-regression.mjs —— 多平台「按平台选标签」回归断言
//
// 为什么需要它（issue #30）：内置浏览器里同时开着 BOSS / 智联 / 猎聘标签时，
// BOSS 官方接口（`boss-api` → `/wapi/zpgeek/…`）与「列表级采集」都必须落在**本平台标签**上。
// 这两处历史上都用过 `tabsRef.current[0]` / `getFirstTabId()` 兜底：
//   · boss-api 用**相对路径**请求，相对路径按标签 origin 解析 → 落到智联/猎聘只会拿到 404，
//     上层只看到「岗位列表获取失败」，无法归因为「选错标签」；
//   · 采集标签被回收后直接退到「第一个标签」→ 非 BOSS 平台把 BOSS 标签导航到自己的搜索页，
//     字段用错页面、用户标签被顶掉。
// 这类错位**不会报错**：tsc 照过、单平台用户 100% 正常，只有多平台同时开启时才静默出错。
// 本脚本用源码断言把「按平台选标签」钉住（同 control-schema-regression 的做法：关键不变量靠
// 源码结构 + schema 真值双重校验，不依赖真机）。
//
// 用法：node scripts/platform-tab-routing-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const read = (p) => readFileSync(join(root, p), 'utf8');
/** 从 `start` 起按大括号配对截取**函数体**（源码断言用；找不到返回 ''）。
 *  优先对 `=> {` 配对 —— 否则参数里的类型字面量（`Record<string, any> = {}`、`{ url: string }`）
 *  会先被当成函数体，断言就会在错误的片段上做。 */
function blockAfter(src, start) {
  const i = src.indexOf(start);
  if (i < 0) return '';
  const arrow = src.indexOf('=> {', i);
  const open = arrow >= 0 && arrow - i < 400 ? arrow + 3 : src.indexOf('{', i);
  if (open < 0) return '';
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    const c = src[j];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, j + 1);
    }
  }
  return '';
}

const registrySrc = read('src/lib/browserRegistry.ts');
const viewSrc = read('src/components/BrowserView.tsx');
const workbenchSrc = read('src/pages/Workbench.tsx');
const runtimeSrc = read('src/lib/controlRuntime.ts');
const mcpSrc = read('../mcp/bossclaw-mcp/src/tools/control.mjs');

// ===== A. 句柄契约：joblist 必须能表达「查哪个平台的列表」 =====
ok(
  'BrowserHandle.joblist 接受 platform 参数',
  /joblist:\s*\(\s*query:\s*string,[\s\S]{0,220}?platform\?:\s*JobPlatform\s*\)\s*=>\s*Promise<unknown>/.test(registrySrc),
  'browserRegistry.ts 的 joblist 声明缺少 platform?: JobPlatform'
);
ok(
  '未声明的平台参数不会被当成 BOSS 处理（契约里写明非 BOSS 必须回错）',
  /不得\*\*静默把请求发到别的平台标签/.test(registrySrc) || /不得.*静默/.test(registrySrc)
);

// ===== B. boss-api 目标标签：唯一入口 bossApiTabId，且优先 BOSS 标签 =====
const bossApiBody = blockAfter(viewSrc, 'const bossApi = useCallback(');
ok('bossApi 使用 bossApiTabId 选标签', /bossApiTabId\(tabId\)/.test(bossApiBody), 'bossApi 里没有走 bossApiTabId');
ok(
  'bossApi 不再用「第一个标签」兜底',
  !/tabId \|\| tabsRef\.current\[0\]/.test(bossApiBody),
  'bossApi 仍存在 tabsRef.current[0] 直接兜底（多平台时会打到别的平台标签）'
);
const tabIdHelper = blockAfter(viewSrc, 'const bossApiTabId = useCallback(');
ok('bossApiTabId 按 URL 判定 BOSS 标签', /resolvePlatform\(t\.url\) === 'boss'/.test(tabIdHelper));
ok(
  'bossApiTabId 先找 BOSS 主标签、再任一 BOSS 标签',
  /kind === 'main' && isBoss\(t\)/.test(tabIdHelper) && /list\.find\(isBoss\)/.test(tabIdHelper)
);
ok(
  'bossApi 无标签时立即回错（不再白等 16s 超时）',
  /无可用标签页/.test(bossApiBody)
);

// ===== C. 句柄实现：非 BOSS 平台当场回错，不静默打到别的标签 =====
const joblistImpl = blockAfter(viewSrc, 'joblist: (q, city, page, pageSize, platform)');
ok(
  'joblist 实现拒绝非 BOSS 平台',
  /platform !== 'boss'/.test(joblistImpl) && /error:/.test(joblistImpl),
  '非 BOSS 平台没有被显式拒绝 → 会静默发到当前/首个标签'
);
ok(
  'joblist 实现把平台提示写进错误信息（可归因）',
  /PLATFORM_META\[platform\]/.test(joblistImpl) && /可视化采集/.test(joblistImpl)
);
ok(
  'joblist 实现不再直接取 tabs 首位',
  !/tabsRef\.current\[0\]/.test(joblistImpl)
);

// ===== D. 控制桥：browserSearch 透传 platform，并校验取值 =====
const searchBody = blockAfter(runtimeSrc, 'browserSearch: async (');
ok('browserSearch 接收 platform', /browserSearch: async \(\{([^}]*)\}\) =>/.test(runtimeSrc) && /platform/.test(blockAfter(runtimeSrc, 'browserSearch: async ({')));
ok('browserSearch 把 platform 作为第 5 个参数传给句柄', /b\.joblist\([\s\S]{0,520}?rawPf \? \(rawPf as JobPlatform\) : undefined\s*\)/.test(searchBody));
ok('browserSearch 校验平台取值（未知平台直接回错）', /PLATFORM_IDS as readonly string\[\]\)\.includes\(rawPf\)/.test(searchBody));
ok('browserSearch 的错误信息带上平台名（便于归因）', /岗位列表获取失败（\$\{pfLabel\}）/.test(searchBody));

// ===== E. schema 真值：能力描述里有 platform 参数 =====
let schemaOk = false;
let schemaDetail = '';
const dir = mkdtempSync(join(tmpdir(), 'bossclaw-tabroute-'));
const outfile = join(dir, 'schema.cjs');
try {
  await build({
    stdin: {
      contents: "export { ACTION_SPECS } from './src/lib/controlSchema.ts';",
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
  const { ACTION_SPECS } = require(outfile);
  const spec = ACTION_SPECS?.browserSearch;
  schemaOk = Boolean(spec && spec.params && typeof spec.params.platform === 'string');
  schemaDetail = JSON.stringify(spec?.params || {});
} catch (e) {
  schemaDetail = String(e && e.message ? e.message : e);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
ok('ACTION_SPECS.browserSearch.params.platform 存在', schemaOk, schemaDetail);

// ===== F. MCP 说明：agent 能发现 platform 参数 =====
ok(
  'MCP 控制工具说明里列出 browserSearch 的 platform 参数',
  /browserSearch\{query,city\?,page\?,pageSize\?,platform\?\}/.test(mcpSrc)
);

// ===== G. 采集标签被回收后的重选必须按平台 =====
const retryBlock = blockAfter(workbenchSrc, 'let tabId = collectTabId;');
ok('采集循环里能定位到标签重选块', retryBlock.length > 0);
ok(
  '标签重选按平台找标签（findTabByPlatform）',
  /findTabByPlatform\?\.\(platform\)/.test(retryBlock),
  '非 BOSS 平台没有按平台重选 → 会退到「第一个标签」'
);
ok(
  '标签重选只在 BOSS 平台沿用「第一个标签」',
  /platform === 'boss'/.test(retryBlock) && /getFirstTabId/.test(retryBlock)
);
ok(
  '非 BOSS 平台找不到标签时按平台新建 main 标签',
  /openInNewTab\?\.\(item\.url, `\$\{platformLabel\(platform\)\} · 采集`, 'main'\)/.test(retryBlock)
);
ok(
  '重选失败时收口而不是静默继续',
  /break;/.test(retryBlock) && /收口/.test(retryBlock)
);

// ===== 汇总 =====
if (fails.length) {
  console.error('\n✗ platform-tab-routing-regression 失败项：');
  for (const f of fails) console.error('  - ' + f);
  console.error(`\n${fails.length} 项失败 / ${pass + fails.length} 项`);
  process.exit(1);
}
console.log(`✓ platform-tab-routing-regression 全部通过（${pass} 项）`);
