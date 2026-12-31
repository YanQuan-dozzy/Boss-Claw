// vector-pack-smoke.mjs —— 本地向量包真模型冒烟（无模型包自动跳过）
//
// 回归脚本跑的是 stub embedder；本脚本验证「真 bge-small-zh-v1.5 量化 ONNX + onnxruntime-node」
// 的推理链路：维度 512 / L2 归一化 / 语义相近 > 不相关 / 词表 21128。
// 模型包位置优先取 BOSCLAW_VECTOR_SMOKE_DIR，其次 desktop-app/tmp/vector/models/bge-small-zh-v1.5-quant。
//
// 用法：node scripts/vector-pack-smoke.mjs（无模型时 SKIP 并退出 0）
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

function findModelDir() {
  const candidates = [];
  if (process.env.BOSCLAW_VECTOR_SMOKE_DIR) candidates.push(process.env.BOSCLAW_VECTOR_SMOKE_DIR);
  candidates.push(join(root, 'tmp', 'vector', 'models', 'bge-small-zh-v1.5-quant'));
  const appData = process.env.APPDATA;
  if (appData) candidates.push(join(appData, 'BossClaw', 'vector', 'models', 'bge-small-zh-v1.5-quant'));
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'model_quantized.onnx')) && existsSync(join(dir, 'vocab.txt'))) return dir;
  }
  return '';
}

const modelDir = findModelDir();
if (!modelDir) {
  console.log('[vector-pack-smoke] SKIP：未找到向量模型包（设置 → 本地能力 下载，或设 BOSCLAW_VECTOR_SMOKE_DIR）');
  process.exit(0);
}

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

const { createTokenizer } = require('../electron/vector/bertTokenizer.cjs');
const { createEmbedder } = require('../electron/vector/embedder.cjs');

async function main() {
  const tk = createTokenizer(join(modelDir, 'vocab.txt'));
  ok('真实词表 21128 行', tk.vocabSize === 21128, `实际 ${tk.vocabSize}`);
  const ids = tk.encode('前端事件循环 Event Loop 与微任务', 64);
  ok('真实词表编码：CLS 开头 SEP 结尾', ids[0] === 101 && ids[ids.length - 1] === 102 && ids.length > 4);

  const embedder = createEmbedder({ modelPath: join(modelDir, 'model_quantized.onnx'), vocabPath: join(modelDir, 'vocab.txt'), threads: 2 });
  const probe = await embedder.probe();
  ok('onnxruntime-node 运行时就绪', probe.ok, probe.error || '');
  if (!probe.ok) { embedder.shutdown(); return; }

  const texts = [
    '前端面试：请解释浏览器的事件循环（event loop）机制，宏任务和微任务的区别',
    '后端面试：MySQL 索引底层为什么使用 B+ 树？最左前缀原则',
    '产品经理面试：如何做竞品分析？请结合具体产品说明',
    '面试题：跨域（CORS）是什么？如何解决跨域问题？',
  ];
  const t0 = Date.now();
  const vecs = await embedder.embed(texts);
  const firstMs = Date.now() - t0;
  ok('返回 4 条向量', vecs.length === 4);
  ok('维度 512', vecs[0].length === 512, `实际 ${vecs[0].length}`);
  let norm = 0;
  for (let i = 0; i < vecs[0].length; i += 1) norm += vecs[0][i] * vecs[0][i];
  ok('已 L2 归一化（norm≈1）', Math.abs(Math.sqrt(norm) - 1) < 1e-3, `norm=${Math.sqrt(norm).toFixed(5)}`);

  const qs = await embedder.embed(['浏览器的事件循环和宏任务微任务', '数据库索引为什么要用 B+ 树', '怎么分析竞争对手的产品', '什么是 CORS']);
  const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]; return s; };
  qs.forEach((qv, qi) => {
    const scores = vecs.map((dv) => cos(qv, dv));
    let best = 0;
    for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[best]) best = i;
    ok(`语义 top1：${['事件循环', 'B+树', '竞品分析', 'CORS'][qi]}`, best === qi, `scores=${scores.map((x) => x.toFixed(3)).join(' ')}`);
  });

  // 吞吐：32 条约 100 字文本
  const batch = Array.from({ length: 32 }, (_, i) => `岗位：${['后端', '前端', '算法', '数据'][i % 4]}工程师，负责系统设计与开发，熟悉常用框架与分布式/页面渲染/模型训练/数据分析，有高并发或大型项目经验优先。`);
  const t1 = Date.now();
  await embedder.embed(batch);
  const per = (Date.now() - t1) / batch.length;
  ok('批量嵌入 32 条完成', true);
  console.log(`[vector-pack-smoke] 首轮 4 条 ${firstMs}ms（含模型加载）· 批量约 ${per.toFixed(1)}ms/条`);
  embedder.shutdown();
  console.log(`[vector-pack-smoke] 通过 ${pass} 项，失败 ${fails.length} 项`);
  if (fails.length) {
    for (const f of fails) console.error('  ✗ ' + f);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
