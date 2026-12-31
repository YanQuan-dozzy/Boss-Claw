// electron/vector/service.cjs —— 本地向量服务（安装 + 嵌入器 + 索引 + 检索 的统一编排层）
//
// 不依赖 Electron：根目录、模型包、embedder 都从参数注入，方便离线回归用假 embedder 驱动。
// 真正的 Electron 接线在 electron/vectorService.cjs（决定目录 + 把进度转成窗口事件）。
//
// 对外契约（IPC 层一一对应）：
//   status() → { ok, installed, installing, model, runtime, collections:{jobs,bank}, indexBytes }
//   install({sourceDir}) → { ok, bytes?, error? }
//   cancel() / remove() / resetIndex(collection?)
//   sync({collection, plan?, items}) → plan ? {ok, stale, indexed, total, missing, removed} : {ok, added, updated, reused, removed, skipped, total, dim}
//   search({collection, query?, text?, candidateIds?, excludeId?, topK}) → {ok, hits:[{id,score}], indexed, dim, tookMs}
//   rank({collection, text, candidateIds?}) → 同上但返回全部候选分数（不截断；供大致匹配度分档）
'use strict';

const path = require('node:path');
const { createVectorInstall, PACK: DEFAULT_PACK } = require('./install.cjs');
const { createVectorStore } = require('./store.cjs');

const COLLECTIONS = ['jobs', 'bank'];

function createVectorService(opts = {}) {
  const rootDir = String(opts.rootDir || '');
  if (!rootDir) throw new Error('createVectorService 需要 rootDir');
  // opts.pack 仅供离线回归注入小型假模型包；正式运行一律用内置 PACK
  const PACK = opts.pack && Array.isArray(opts.pack.files) ? opts.pack : DEFAULT_PACK;
  const install = createVectorInstall(rootDir, opts.pack);
  const store = createVectorStore({ rootDir, modelId: install.PACK.modelId, dim: install.PACK.dim });
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const embedderFactory = typeof opts.embedderFactory === 'function' ? opts.embedderFactory : null;

  let embedder = null;
  let embedderDir = '';
  let probeCache = null; // { dir, at, result }
  const syncChains = new Map();

  function collectionList() {
    const out = {};
    for (const c of COLLECTIONS) out[c] = store.info(c);
    return out;
  }

  async function currentDir() {
    return install.resolveModelDir();
  }

  /**
   * 取得（必要时重建）当前模型目录对应的 embedder。
   * 没有模型目录或工厂缺失时返回 null（上层降级）。
   */
  async function getEmbedder() {
    const dir = await currentDir();
    if (!dir || !embedderFactory) return null;
    if (embedder && embedderDir === dir) return embedder;
    if (embedder) { try { embedder.shutdown(); } catch { /* ignore */ } }
    embedderDir = dir;
    embedder = embedderFactory({
      modelPath: path.join(dir, 'model_quantized.onnx'),
      vocabPath: path.join(dir, 'vocab.txt'),
      dim: PACK.dim,
    });
    probeCache = null;
    return embedder;
  }

  function dropEmbedder() {
    if (embedder) { try { embedder.shutdown(); } catch { /* ignore */ } }
    embedder = null;
    embedderDir = '';
    probeCache = null;
  }

  async function runtimeInfo(dir) {
    if (!dir) return { ok: false, code: 'not_installed', error: '向量模型包未安装' };
    if (!embedderFactory) return { ok: false, code: 'runtime_missing', error: '未配置向量推理运行时' };
    const now = Date.now();
    if (probeCache && probeCache.dir === dir && now - probeCache.at < 30000) return probeCache.result;
    let result;
    try {
      const e = await getEmbedder();
      result = await e.probe();
    } catch (e) {
      result = { ok: false, code: 'init_failed', error: String((e && e.message) || e) };
    }
    probeCache = { dir, at: now, result };
    return result;
  }

  async function status() {
    const st = await install.status();
    const dir = await currentDir();
    return {
      ok: true,
      installed: st.installed,
      installing: st.installing,
      dir: st.dir,
      model: st.model,
      runtime: await runtimeInfo(dir),
      collections: collectionList(),
      indexBytes: st.indexBytes,
    };
  }

  async function installPack(opts2 = {}) {
    // 覆盖安装前先停 worker：Windows 下模型文件被占用会让目录替换失败
    dropEmbedder();
    const r = await install.install({ onProgress, sourceDir: opts2.sourceDir || '' });
    if (r && r.ok) {
      probeCache = null;
    }
    return r;
  }

  function cancelInstall() {
    return install.cancel();
  }

  function removePack() {
    dropEmbedder();
    store.clearCache();
    return install.remove();
  }

  function resetIndex(collection) {
    if (collection) {
      if (!COLLECTIONS.includes(collection)) return { ok: false, error: `未知集合：${collection}` };
      store.reset(collection);
    } else {
      store.reset();
    }
    return { ok: true };
  }

  function normItems(items) {
    if (!Array.isArray(items)) return [];
    if (items.length > 60000) throw new Error('单次同步条目过多（上限 60000）');
    return items.map((x) => ({
      id: String(x && x.id != null ? x.id : ''),
      hash: String(x && x.hash != null ? x.hash : ''),
      text: x && typeof x.text === 'string' ? x.text : '',
    }));
  }

  async function runSync(collection, items, planOnly) {
    if (!COLLECTIONS.includes(collection)) return { ok: false, error: `未知集合：${collection}` };
    if (!(await install.resolveModelDir())) {
      return { ok: false, code: 'not_installed', error: '向量模型包未安装' };
    }
    if (planOnly) {
      return { ok: true, ...store.plan(collection, items) };
    }
    const e = await getEmbedder();
    if (!e) return { ok: false, code: 'runtime_missing', error: '向量推理运行时不可用' };
    // 先确认运行时可用（模型权重加载失败时给出可读错误，而不是在批处理中间炸）
    const probe = await e.probe();
    if (!probe || !probe.ok) return { ok: false, code: (probe && probe.code) || 'init_failed', error: (probe && probe.error) || '向量推理运行时不可用' };
    const r = await store.sync(collection, items, (texts) => e.embed(texts), (p) => {
      try { onProgress({ ...p, collection, scope: 'index' }); } catch { /* ignore */ }
    });
    return { ok: true, ...r };
  }

  /** 同一集合的 sync 串行执行，避免并发写同一份文件；只读的 plan 不需要排队 */
  function sync(payload = {}) {
    let collection;
    try { collection = String(payload.collection || ''); } catch { collection = ''; }
    let items;
    try { items = normItems(payload.items); } catch (e) { return Promise.resolve({ ok: false, error: String((e && e.message) || e) }); }
    if (payload.plan) return runSync(collection, items, true).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    const prev = syncChains.get(collection) || Promise.resolve();
    const next = prev.then(() => runSync(collection, items, false), () => runSync(collection, items, false))
      .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    syncChains.set(collection, next);
    return next;
  }

  async function runQuery(payload = {}, all = false) {
    const collection = String(payload.collection || '');
    if (!COLLECTIONS.includes(collection)) return { ok: false, error: `未知集合：${collection}` };
    if (!(await install.resolveModelDir())) {
      return { ok: false, code: 'not_installed', error: '向量模型包未安装' };
    }
    const text = String(payload.text != null ? payload.text : payload.query != null ? payload.query : '').trim();
    if (!text) return { ok: true, hits: [], indexed: 0, dim: PACK.dim, tookMs: 0, modelId: PACK.modelId };
    const t0 = Date.now();
    try {
      const e = await getEmbedder();
      if (!e) return { ok: false, code: 'runtime_missing', error: '向量推理运行时不可用' };
      const vecs = await e.embed([text.slice(0, 2000)]);
      if (!vecs || !vecs.length) return { ok: false, code: 'embed_failed', error: '查询向量生成失败' };
      const r = store.search(collection, vecs[0], {
        candidateIds: payload.candidateIds,
        excludeId: payload.excludeId,
        topK: payload.topK,
        all,
      });
      return { ok: true, hits: r.hits, indexed: r.indexed, dim: r.dim, tookMs: Date.now() - t0, modelId: PACK.modelId };
    } catch (e) {
      return { ok: false, code: 'embed_failed', error: String((e && e.message) || e), tookMs: Date.now() - t0 };
    }
  }

  function search(payload = {}) {
    return runQuery(payload, false);
  }

  /** 全量相似度（不截断 topK）：给「大致匹配度」分档用，返回所有候选 id+余弦分（由上层映射三档） */
  function rank(payload = {}) {
    return runQuery(payload, true);
  }

  function shutdown() {
    dropEmbedder();
    store.clearCache();
  }

  return {
    status,
    install: installPack,
    cancelInstall,
    remove: removePack,
    resetIndex,
    sync,
    search,
    rank,
    shutdown,
    _install: install,
    _store: store,
    PACK,
  };
}

module.exports = { createVectorService, COLLECTIONS };
