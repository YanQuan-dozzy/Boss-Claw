// list-window-regression.mjs —— 长列表窗口化（P2-4）回归断言
//
// 为什么需要它：窗口化最容易出的错是「静默少显示」—— 用户以为队列只有 20 个岗位，
// 其实剩下的 980 个永远不会被渲染出来。所以本脚本同时锁两侧：
//   · 窗口算术必须封顶总数、不许返回负数 / 越界；
//   · 「还有更多」的判定必须准确，哨兵必须真的挂在列表末尾（否则自动增量永远不会触发）；
//   · **不许引入虚拟滚动库**（卡片高度可变，固定行高会跳动，取舍见 lib/listWindow.ts）。
//
// 用法：node scripts/list-window-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-listwindow-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { LIST_WINDOW_INITIAL, LIST_WINDOW_STEP, initialCount, nextCount, sliceWindow, hasMore, windowLabel } from './src/lib/listWindow.ts';",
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

  // ===== A. 首屏窗口 =====
  eq('1000 条岗位：首屏只渲染 20 张', M.initialCount(1000), M.LIST_WINDOW_INITIAL);
  ok('首屏数量受控（<= 40 张，避免首屏过重）', M.LIST_WINDOW_INITIAL <= 40);
  eq('总数少于窗口：按总数渲染', M.initialCount(5), 5);
  eq('空列表：0', M.initialCount(0), 0);
  eq('负数：归零（不返回负窗口）', M.initialCount(-3), 0);
  eq('NaN：归零', M.initialCount(Number.NaN), 0);
  eq('可指定更小窗口', M.initialCount(1000, 8), 8);

  // ===== B. 增量 =====
  eq('滚到底：20 → 40', M.nextCount(20, 1000), 40);
  eq('接近末尾：封顶到总数', M.nextCount(990, 1000), 1000);
  eq('已在末尾：保持总数', M.nextCount(1000, 1000), 1000);
  eq('脏输入（负数）不会返回负数', M.nextCount(-5, 100), 20);
  eq('脏输入（NaN）从 0 起算', M.nextCount(Number.NaN, 100), 20);
  ok('step=0 时仍前进（不会卡死）', M.nextCount(20, 1000, 0) > 20);
  ok('步长是导出的常量（防各页面各写一份）', M.LIST_WINDOW_STEP > 0);

  // ===== C. 切片 =====
  const list = Array.from({ length: 1000 }, (_, i) => i);
  const first = M.sliceWindow(list, 20);
  eq('切出首屏 20 条 → DOM 节点数受控', first.length, 20);
  eq('切片是前缀且顺序不变', first[0], 0);
  eq('切片末尾正确', first[19], 19);
  eq('窗口大于总数：返回全部', M.sliceWindow([1, 2, 3], 10).length, 3);
  eq('窗口为负：空数组', M.sliceWindow(list, -1).length, 0);
  eq('null 安全', M.sliceWindow(null, 10).length, 0);
  eq('不修改原数组', list.length, 1000);
  ok('切片返回新数组（不与原表同引用）', M.sliceWindow(list, 5) !== list);

  // ===== D. 「还有更多」判定（少了它 = 用户永远看不到后面 980 个）=====
  ok('20 / 1000 → 还有更多', M.hasMore(20, 1000));
  ok('1000 / 1000 → 没有了', !M.hasMore(1000, 1000));
  ok('0 / 0 → 没有了', !M.hasMore(0, 0));
  ok('超出总数（脏数据）→ 没有了', !M.hasMore(1200, 1000));
  eq('文案：已显示 X / Y', M.windowLabel(20, 1000), '已显示 20 / 1000');
  eq('文案：超出总数时按总数显示', M.windowLabel(1200, 1000), '已显示 1000 / 1000');

  // ===== E. 结构守卫：接线被删掉必须报错 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const hooks = read('src/lib/hooks.ts');
  const wb = read('src/pages/Workbench.tsx');
  const chat = read('src/pages/AutoChat.tsx');
  const mod = read('src/lib/listWindow.ts');

  ok('hooks 导出 useListWindow', /export function useListWindow/.test(hooks));
  ok('用 IntersectionObserver 自动增量', /new IntersectionObserver/.test(hooks));
  ok('有 600px 预加载边距（滚动手感无等待）', /rootMargin: '600px 0px'/.test(hooks));
  ok('没有 IntersectionObserver 时退化（不抛错）', /typeof IntersectionObserver === 'undefined'/.test(hooks));
  ok('筛选/排序变化会重置窗口', /\[resetKey, initial\]/.test(hooks));
  ok('reset 不依赖 total（新增岗位不该把滚动打回顶部）', !/\[resetKey, initial, total\]/.test(hooks));

  ok('工作台：列表已改为按窗口渲染', /visibleJobs\.map\(/.test(wb));
  ok('工作台：旧的「全量 map」已移除', !/\(jobsExpanded \? ranked : ranked\.slice\(0, 5\)\)\.map\(/.test(wb));
  ok('工作台：哨兵挂在列表末尾', /ref=\{listWindow\.sentinelRef\}/.test(wb));
  ok('工作台：有「显示更多」兜底按钮', /listWindow\.grow/.test(wb));

  ok('跟聊页：列表已改为按窗口渲染', /visibleQueueItems\.map\(/.test(chat));
  ok('跟聊页：旧的「全量 map」已移除', !/\{queueItems\.map\(/.test(chat));
  ok('跟聊页：哨兵挂在列表末尾', /ref=\{queueWindow\.sentinelRef\}/.test(chat));

  ok('窗口化模块写明了「不引入虚拟滚动库」的取舍（防后人换库）',
    mod.includes('不引入新依赖') && mod.includes('虚拟滚动'));
  const pkg = read('package.json');
  ok('未引入 react-window / react-virtuoso（保持零新依赖）',
    !/react-window|react-virtuoso/.test(pkg));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ list-window-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ list-window-regression: ${pass} 项全部通过`);
