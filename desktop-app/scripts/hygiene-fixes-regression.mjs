// hygiene-fixes-regression.mjs —— 「止血四件」的回归断言（登录态串台 / 隐身登录归因 / 首页成功率 / 开机自启）
//
// 为什么需要它：这四处的共同点是**失效后界面一切正常**，用户只能从结果反推，而且每一种都能指向行号：
//   C1 camoufoxStatus 不透传 platform → 猎聘/智联/51job 的登录卡显示 BOSS 的登录态，用户带着错觉启动；
//   C2 隐身模式登录校验 `return true` → 登录失效时只说「采不到」，没有「你可能没登录」的归因；
//   C5 首页成功率「今日投递 ÷ 队列总数」→ 量纲不一致，任意数据下都能算出 >100%；
//   C9 开机自启不 await IPC → 系统拒绝时开关仍停在「已开启」。
// 所以本脚本两头都测：①算式本身的正反例（import 纯函数）；②这些算式**真的接在代码路径上**（静态断言）。
//
// 用法：node scripts/hygiene-fixes-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const read = (rel) => readFileSync(join(root, rel), 'utf8');

/* ============================ C1 平台参数透传 ============================ */

const appPreload = read('electron/preload/app.cjs');
const mainCjs = read('electron/main.cjs');

ok(
  'C1 preload 把 platform 透传给主进程',
  /camoufoxStatus:\s*\(platform\)\s*=>\s*ipcRenderer\.invoke\(\s*'jc:camoufox-status'\s*,\s*platform\s*\)/.test(appPreload),
  'camoufoxStatus 必须写成 (platform) => invoke(channel, platform)',
);
ok(
  'C1 主进程 handler 声明了 platform 形参',
  /safeHandle\(\s*'jc:camoufox-status'\s*,\s*async\s*\(_event\s*,\s*platform\s*\)/.test(mainCjs),
  '主进程若不声明 platform，渲染层传了也会被丢掉',
);
ok(
  'C1 /status 查询带上 platform（否则桥只返回 boss 的登录态）',
  /\/status\?token=\$\{CAMOUFOX_TOKEN\}&platform=\$\{encodeURIComponent\(pf\)\}/.test(mainCjs),
);
ok(
  'C1 无参调用仍按 boss 兜底（老调用点不能崩）',
  /String\(\s*platform\s*\|\|\s*'boss'\s*\)/.test(mainCjs),
);

/* ============================ C2 隐身模式登录归因 ============================ */

const workbench = read('src/pages/Workbench.tsx');

ok(
  'C2 cloak 分支不再无条件放行',
  !/engineMode\s*===\s*'cloak'\s*\)\s*return true/.test(workbench),
  '`if (engineMode === "cloak") return true;` 会让登录失效时完全没有归因',
);
ok(
  'C2 cloak 分支用页面自身事实（pageStatus）判登录墙',
  /pageStatus\?\.\(tabId\)/.test(workbench) && /st\.loginWall/.test(workbench),
);
ok(
  'C2 登录墙必须同时满足「0 张岗位卡」（正常页的登录按钮也会让 loginWall 为 true）',
  /st\.loginWall\s*&&\s*!\(Number\(st\.cards\)\s*>\s*0\)/.test(workbench),
);
ok(
  'C2 命中登录墙时给出「去隐身窗口登录」的人话提示',
  /隐身浏览器未登录 BOSS 直聘/.test(workbench),
);
ok(
  'C2 探测不到页面时仍放行（交给 waitTabReady 的 reason=login 收口，不在这里误拦）',
  /let st:\s*any\s*=\s*null/.test(workbench) && /if \(st && st\.loginWall/.test(workbench),
);

/* ============================ C5 成功率算式 ============================ */

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-hygiene-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { deliverySuccessRate, pct } from './src/lib/bossclaw/statsAggregate.ts';",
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

  // 正例：成功 5 / 失败 3 → 62.5% → 63%
  eq('C5 成功 5 失败 3 → 63%', M.deliverySuccessRate(5, 3), 63);
  eq('C5 全成功 → 100%', M.deliverySuccessRate(10, 0), 100);
  eq('C5 全失败 → 0%', M.deliverySuccessRate(0, 4), 0);
  eq('C5 一次没投 → 0（不返回 NaN）', M.deliverySuccessRate(0, 0), 0);
  // 反例：旧口径（今日投递 ÷ 队列总数）在 sent 150 / pending 120 时是 125%，新算式不可能越界
  ok('C5 任意输入恒 ≤100%（旧口径可算出 125%）', M.deliverySuccessRate(150, 0) === 100);
  ok('C5 成功数大于总尝试数也不会越界', M.deliverySuccessRate(30, 0) <= 100);
  eq('C5 脏输入（负数）归零', M.deliverySuccessRate(-5, 3), 0);
  eq('C5 脏输入（NaN）归零', M.deliverySuccessRate(Number.NaN, 2), 0);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

const home = read('src/pages/Home.tsx');
ok(
  'C5 首页改用 deliverySuccessRate（单一实现）',
  /deliverySuccessRate\(\s*stats\.sent\s*,\s*stats\.failed\s*\)/.test(home),
);
ok(
  'C5 首页不再用「今日投递 ÷ 队列总数」当成功率',
  !/sentToday\s*\/\s*pending\.length/.test(home),
);
ok(
  'C5 文案写明累计口径与分母（不含跳过/外部网申）',
  /累计成功/.test(home) && /跳过与外部网申不计/.test(home),
);

/* ============================ C9 开机自启等待结果 ============================ */

const settings = read('src/pages/Settings.tsx');

ok(
  'C9 必须 await autostart.set 的返回值',
  /await\s+electronApi\.autostart\.set\(/.test(settings),
  '不 await 时失败也会显示「已开启」',
);
ok(
  'C9 按 ok=false 回滚开关并给出失败原因',
  /r\.ok === false/.test(settings) && /setAutostart\(!v\)/.test(settings),
);
ok(
  'C9 以主进程回读的 enabled 为准',
  /typeof r\.enabled === 'boolean' \? r\.enabled : v/.test(settings),
);

/* ============================ 汇总 ============================ */

if (fails.length) {
  console.error(`\n✗ hygiene-fixes: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ hygiene-fixes: ${pass}/${pass} 项通过`);
