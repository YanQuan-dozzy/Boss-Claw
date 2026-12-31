// electron/vector/embedder.cjs —— 向量推理 worker 的主进程封装（排队 / 探测 / 空闲回收）
//
// 设计：
//   · 主进程只做排队，不跑任何 ONNX 计算；
//   · 所有 embed 调用复用同一个 worker（单模型常驻内存），按到达顺序串行；
//   · 无人使用时 idleMs 后终止 worker（释放 ~100MB 内存），下次调用自动重建；
//   · 任何失败（运行时缺失 / 模型损坏 / worker 崩溃）都以 reject 返回，由上层降级为 BM25/关键词。
'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

function createEmbedder(opts = {}) {
  const workerPath = opts.workerPath || path.join(__dirname, 'embedderWorker.cjs');
  const modelPath = String(opts.modelPath || '');
  const vocabPath = String(opts.vocabPath || '');
  const maxLen = Number(opts.maxLen) || 512;
  const threads = Math.max(1, Math.min(8, Number(opts.threads) || 2));
  const idleMs = Math.max(5000, Number(opts.idleMs) || 180000);

  let worker = null;
  let state = 'idle'; // idle | starting | ready | failed
  let readyPromise = null;
  let readyInfo = null;
  let readyError = '';
  let seq = 0;
  let chain = Promise.resolve();
  const pending = new Map(); // id -> {resolve, reject}
  let idleTimer = null;
  let disposed = false;

  function clearIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function armIdle() {
    clearIdle();
    if (!worker || pending.size) return;
    idleTimer = setTimeout(() => {
      if (pending.size) return;
      terminate();
    }, idleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function terminate() {
    clearIdle();
    const w = worker;
    worker = null;
    state = 'idle';
    readyPromise = null;
    readyInfo = null;
    for (const [, p] of pending) p.reject(new Error('向量推理 worker 已关闭'));
    pending.clear();
    // 队列清零：worker 已死，后续调用重新排队
    chain = Promise.resolve();
    if (w) {
      try { void w.terminate(); } catch { /* ignore */ }
    }
  }

  function failAll(error) {
    readyError = error;
    for (const [, p] of pending) p.reject(new Error(error));
    pending.clear();
  }

  function ensureWorker() {
    if (disposed) return Promise.reject(new Error('向量推理已关闭'));
    if (state === 'ready' && worker) return Promise.resolve(readyInfo || {});
    if (readyPromise && (state === 'starting')) return readyPromise;
    // 上一轮失败后重建前先清干净
    if (worker) { try { void worker.terminate(); } catch { /* ignore */ } }
    worker = null;
    readyError = '';
    readyInfo = null;
    state = 'starting';
    readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      let w;
      try {
        w = new Worker(workerPath, {
          workerData: { modelPath, vocabPath, maxLen, threads },
          name: 'bossclaw-vector-embedder',
        });
      } catch (e) {
        state = 'failed';
        readyError = String((e && e.message) || e);
        settle(reject, new Error(readyError));
        return;
      }
      worker = w;
      w.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          state = 'ready';
          readyInfo = { ok: true, runtime: msg.runtime || 'onnxruntime-node', version: msg.version || '', threads: msg.threads || threads };
          settle(resolve, readyInfo);
          armIdle();
          return;
        }
        if (msg.type === 'init-error') {
          state = 'failed';
          readyError = String(msg.error || '向量运行时初始化失败');
          settle(reject, new Error(readyError));
          failAll(readyError);
          // 初始化失败的 worker 不会再处理请求，直接回收（下次调用按需重建）
          if (worker === w) { worker = null; state = 'failed'; }
          try { void w.terminate(); } catch { /* ignore */ }
          return;
        }
        if (msg.type === 'result') {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.ok) p.resolve({ dim: Number(msg.dim) || 0, vectors: (msg.vectors || []).map((v) => (v instanceof Float32Array ? v : new Float32Array(v))) });
          else p.reject(new Error(String(msg.error || '向量推理失败')));
          if (!pending.size) armIdle();
        }
      });
      w.on('error', (e) => {
        state = 'failed';
        readyError = `向量推理 worker 异常：${String((e && e.message) || e)}`;
        settle(reject, new Error(readyError));
        failAll(readyError);
        if (worker === w) { worker = null; state = 'idle'; }
      });
      w.on('exit', (code) => {
        if (worker !== w) return;
        // 非主动关闭（terminate 时 worker 已先置空）
        if (state === 'starting') {
          state = 'failed';
          readyError = `向量推理 worker 提前退出（code ${code}）`;
          settle(reject, new Error(readyError));
        }
        failAll(readyError || `向量推理 worker 已退出（code ${code}）`);
        worker = null;
        state = 'idle';
        readyPromise = null;
      });
    });
    return readyPromise;
  }

  function postEmbed(texts) {
    const id = (seq += 1);
    return new Promise((resolve, reject) => {
      const w = worker;
      if (!w) { reject(new Error('向量推理 worker 未就绪')); return; }
      pending.set(id, { resolve, reject });
      try {
        w.postMessage({ type: 'embed', id, texts, maxLen });
      } catch (e) {
        pending.delete(id);
        reject(new Error(String((e && e.message) || e)));
      }
    });
  }

  /**
   * 探测运行时就绪（加载 onnxruntime-node + 词表；不加载模型权重）。
   * 返回 { ok, runtime?, version?, threads? } 或 { ok:false, error }。
   */
  async function probe() {
    try {
      const info = await ensureWorker();
      armIdle();
      return { ok: true, ...info };
    } catch (e) {
      const msg = String((e && e.message) || e);
      return {
        ok: false,
        error: msg,
        code: readyError.includes('onnxruntime-node') ? 'runtime_missing' : 'init_failed',
      };
    }
  }

  /**
   * texts → 归一化向量数组（顺序一致）。调用串行执行，避免并发堆满 worker 内存。
   */
  function embed(texts) {
    const list = Array.isArray(texts) ? texts.map((t) => String(t == null ? '' : t)) : [];
    if (!list.length) return Promise.resolve([]);
    const run = async () => {
      await ensureWorker();
      clearIdle();
      const r = await postEmbed(list);
      return r.vectors;
    };
    const next = chain.then(run, run);
    // 队列本身不因单次失败而中断
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  function shutdown() {
    disposed = true;
    clearIdle();
    const w = worker;
    worker = null;
    state = 'idle';
    readyPromise = null;
    for (const [, p] of pending) p.reject(new Error('向量推理已关闭'));
    pending.clear();
    chain = Promise.resolve();
    if (w) { try { void w.terminate(); } catch { /* ignore */ } }
  }

  return {
    probe,
    embed,
    shutdown,
    get busy() { return pending.size > 0; },
  };
}

module.exports = { createEmbedder };
