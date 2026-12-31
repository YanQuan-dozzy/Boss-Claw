// electron/vector/embedderWorker.cjs —— 向量推理 worker（worker_threads）
//
// 放在独立线程里：ONNX 推理是 CPU 密集同步调用，跑在主进程会卡住 IPC / 窗口事件。
// 模型：bge-small-zh-v1.5 quantized（512 维，CLS pooling，L2 归一化），输出可直接点积 = 余弦。
//
// 协议：
//   ← { type:'embed', id, texts: string[], maxLen? }
//   → { type:'ready', runtime, threads }（启动即发；onnxruntime-node 缺失则发 init-error）
//   → { type:'result', id, ok:true, dim, vectors: Float32Array[] }（buffer 走 transferList）
//   → { type:'result', id, ok:false, error }
'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createTokenizer } = require('./bertTokenizer.cjs');

const MODEL_PATH = String((workerData && workerData.modelPath) || '');
const VOCAB_PATH = String((workerData && workerData.vocabPath) || '');
const MAX_LEN = Math.max(32, Math.min(512, Number(workerData && workerData.maxLen) || 512));
const BATCH_SIZE = Math.max(1, Math.min(32, Number(workerData && workerData.batchSize) || 8));
const THREADS = Math.max(1, Math.min(8, Number(workerData && workerData.threads) || 2));

let ort = null;
let tokenizer = null;
let session = null;
let sessionError = '';

function post(msg, transfer) {
  try {
    if (transfer && transfer.length) parentPort.postMessage(msg, transfer);
    else parentPort.postMessage(msg);
  } catch (e) {
    parentPort.postMessage({ type: 'result', id: msg && msg.id, ok: false, error: String((e && e.message) || e) });
  }
}

async function getSession() {
  if (session) return session;
  if (sessionError) throw new Error(sessionError);
  const options = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: THREADS,
    interOpNumThreads: 1,
  };
  try {
    session = await ort.InferenceSession.create(MODEL_PATH, options);
    return session;
  } catch (e) {
    sessionError = `向量模型加载失败：${String((e && e.message) || e)}`;
    throw new Error(sessionError);
  }
}

/** 一批文本 → L2 归一化的 CLS 向量 */
async function embedBatch(texts, maxLen) {
  const sess = await getSession();
  const seqs = texts.map((t) => tokenizer.encode(t, maxLen));
  const batch = seqs.length;
  const seqLen = Math.max(...seqs.map((s) => s.length));
  const ids = new BigInt64Array(batch * seqLen);
  const mask = new BigInt64Array(batch * seqLen);
  const types = new BigInt64Array(batch * seqLen);
  for (let b = 0; b < batch; b += 1) {
    const s = seqs[b];
    for (let j = 0; j < s.length; j += 1) {
      ids[b * seqLen + j] = BigInt(s[j]);
      mask[b * seqLen + j] = 1n;
    }
  }
  const feeds = {
    input_ids: new ort.Tensor('int64', ids, [batch, seqLen]),
    attention_mask: new ort.Tensor('int64', mask, [batch, seqLen]),
    token_type_ids: new ort.Tensor('int64', types, [batch, seqLen]),
  };
  const res = await sess.run(feeds);
  // 模型输出节点名以导出时的最后一个为准（Xenova 导出为 last_hidden_state）
  const names = sess.outputNames && sess.outputNames.length ? sess.outputNames : Object.keys(res);
  const out = res.last_hidden_state || res[names[0]];
  if (!out || !out.dims || out.dims.length !== 3) throw new Error('向量模型输出形状异常');
  const [bSize, len, dim] = out.dims;
  if (bSize !== batch) throw new Error('向量模型输出批次不符');
  const data = out.data;
  const vectors = [];
  for (let b = 0; b < batch; b += 1) {
    const vec = new Float32Array(dim);
    let norm = 0;
    // CLS pooling：取首 token 的 hidden state；L2 归一化，零向量拒绝
    const base = b * len * dim;
    for (let d = 0; d < dim; d += 1) {
      const v = Number(data[base + d]);
      if (!Number.isFinite(v)) throw new Error('向量模型输出包含非法数值');
      vec[d] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm);
    if (!(norm > 0)) throw new Error('向量模型输出为零向量');
    for (let d = 0; d < dim; d += 1) vec[d] /= norm;
    vectors.push(vec);
  }
  return { dim, vectors };
}

async function handleEmbed(id, texts, maxLenRaw) {
  try {
    const list = Array.isArray(texts) ? texts.map((t) => String(t == null ? '' : t)) : [];
    if (!list.length) {
      post({ type: 'result', id, ok: true, dim: 0, vectors: [] });
      return;
    }
    const maxLen = Math.max(16, Math.min(MAX_LEN, Number(maxLenRaw) || MAX_LEN));
    const vectors = [];
    let dim = 0;
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const part = list.slice(i, i + BATCH_SIZE);
      const r = await embedBatch(part, maxLen);
      dim = r.dim;
      for (const v of r.vectors) vectors.push(v);
    }
    const transfer = vectors.map((v) => v.buffer);
    post({ type: 'result', id, ok: true, dim, vectors }, transfer);
  } catch (e) {
    post({ type: 'result', id, ok: false, error: String((e && e.message) || e) });
  }
}

function boot() {
  try {
    // 运行时依赖缺失按「向量不可用」处理（不能让整个 worker 崩掉）
    ort = require('onnxruntime-node');
  } catch (e) {
    post({
      type: 'init-error',
      code: 'runtime_missing',
      error: `向量运行时 onnxruntime-node 不可用：${String((e && e.message) || e)}`,
    });
    return;
  }
  try {
    tokenizer = createTokenizer(VOCAB_PATH);
  } catch (e) {
    post({ type: 'init-error', code: 'tokenizer_failed', error: String((e && e.message) || e) });
    return;
  }
  post({ type: 'ready', runtime: 'onnxruntime-node', version: String((ort.env && ort.env.versions && ort.env.versions.node) || ''), threads: THREADS });
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'embed') {
    void handleEmbed(msg.id, msg.texts, msg.maxLen);
  }
});

boot();
