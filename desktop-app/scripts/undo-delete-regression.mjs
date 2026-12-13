// undo-delete-regression.mjs —— 「删除可撤销」缓冲的行为断言
//
// 这些删除都发生在真实用户身上：清理已投递 / 批量删除 / 单条删除。旧实现直接出队，
// 点错了只能重新采集。这里锁四件事：
//   ① 删除先进缓冲、再出队（顺序错了就撤不回来）；
//   ② 恢复是原样插回（id 不重复、字段不丢）；
//   ③ 缓冲有界（50 条 / 7 天），不会变成第二份队列；
//   ④ 页面删除入口都走 softRemove（而不是继续裸 removePending）。
//
// 用法：node scripts/undo-delete-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

// zustand persist 在模块加载时会摸 localStorage：给一个最小 shim，避免 ReferenceError
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
  key: (i) => [...mem.keys()][i] ?? null,
  get length() { return mem.size; },
};

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-undo-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: "export { useDataStore } from './src/store/useDataStore.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  const { useDataStore } = require(outfile);

  const item = (id, over = {}) => ({
    id,
    job: { title: '岗位' + id, company: '公司' + id, platform: 'boss', url: 'https://example.com/' + id },
    status: 'sent',
    deliveryGreeting: '您好',
    createdAt: 1_700_000_000_000,
    sentAt: 1_700_000_100_000,
    starred: true,
    userNote: '备注' + id,
    ...over,
  });

  const store = useDataStore;
  store.setState({ pending: [item('a'), item('b'), item('c')], recentlyDeleted: [] });

  /* ---------- ① 软删除 ---------- */
  const n = store.getState().softRemovePendingMany(['a', 'b']);
  eq('返回实际移动条数', n, 2);
  eq('队列里只剩未删除的', store.getState().pending.map((p) => p.id).join(','), 'c');
  eq('缓冲收到两条', store.getState().recentlyDeleted.length, 2);
  eq('缓冲里保留原始 id', store.getState().recentlyDeleted.map((r) => r.item.id).join(','), 'a,b');
  ok('缓冲保留完整字段（星标/备注/时间戳）',
    store.getState().recentlyDeleted[0].item.starred === true
    && store.getState().recentlyDeleted[0].item.userNote === '备注a'
    && store.getState().recentlyDeleted[0].item.sentAt > 0);
  eq('不存在的 id 不报错也不计数', store.getState().softRemovePendingMany(['zzz']), 0);

  /* ---------- ② 恢复 ---------- */
  const back = store.getState().restoreRecentlyDeleted();
  eq('恢复条数', back, 2);
  eq('队列恢复（追加到末尾，不覆盖已有）', store.getState().pending.map((p) => p.id).sort().join(','), 'a,b,c');
  eq('缓冲已清空', store.getState().recentlyDeleted.length, 0);
  eq('恢复后字段完整', store.getState().pending.find((p) => p.id === 'a').userNote, '备注a');

  // 重复恢复不应插入两遍
  store.getState().softRemovePendingMany(['a']);
  store.setState({ pending: [...store.getState().pending, item('a')] }); // 模拟又被采集回来
  const dup = store.getState().restoreRecentlyDeleted();
  eq('已存在的 id 不再重复插入', dup, 0);
  eq('队列里 a 只有一条', store.getState().pending.filter((p) => p.id === 'a').length, 1);

  /* ---------- ③ 有界 ---------- */
  const many = Array.from({ length: 80 }, (_, i) => item('m' + i));
  store.setState({ pending: many, recentlyDeleted: [] });
  store.getState().softRemovePendingMany(many.map((p) => p.id));
  eq('缓冲上限 50 条', store.getState().recentlyDeleted.length, 50);
  eq('保留的是最近的一批（末条 m79）', store.getState().recentlyDeleted.at(-1).item.id, 'm79');

  const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
  store.setState({ pending: [item('old1')], recentlyDeleted: [{ at: old, item: item('old2') }] });
  store.getState().softRemovePendingMany(['old1']);
  eq('超过 7 天的旧条目被清掉', store.getState().recentlyDeleted.map((r) => r.item.id).join(','), 'old1');

  /* ---------- ④ 只恢复指定条目 ---------- */
  store.setState({ pending: [item('x'), item('y')], recentlyDeleted: [] });
  store.getState().softRemovePendingMany(['x', 'y']);
  const one = store.getState().restoreRecentlyDeleted(['x']);
  eq('只恢复指定的那条', one, 1);
  eq('未指定的仍在缓冲里', store.getState().recentlyDeleted.map((r) => r.item.id).join(','), 'y');
  store.getState().purgeRecentlyDeleted();
  eq('purge 清空缓冲', store.getState().recentlyDeleted.length, 0);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------- ⑤ 页面接线 ---------- */
for (const [file, label] of [['src/pages/Workbench.tsx', '工作台'], ['src/pages/Tasks.tsx', '任务进度']]) {
  const src = readFileSync(join(root, file), 'utf8');
  ok(`${label}删除走软删除缓冲`, /softRemovePendingMany\(ids\)/.test(src));
  ok(`${label}提供撤销入口`, /restoreRecentlyDeleted\(\)/.test(src) && /撤销/.test(src));
  ok(`${label}不再裸删（removePending 直调已移除）`, !/removePending\(p\.id\)|removePendingMany\(/.test(src));
}

if (fails.length) {
  console.error(`\n✗ undo-delete: ${fails.length} 项失败 / ${pass + fails.length} 项`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ undo-delete: ${pass}/${pass} 项通过`);
