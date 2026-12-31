// electron/vector/store.cjs —— 向量索引存储 / 增量同步 / 暴力余弦检索（零依赖，可用假 embedder 单测）
//
// 文件格式（每个集合两件套，绑定 modelId 与维度）：
//   <vectorRoot>/index/<modelId>/<collection>.f32     无头行主序 Float32（count × dim），已 L2 归一化
//   <vectorRoot>/index/<modelId>/<collection>.meta.json { v, modelId, dim, collection, updatedAt, items:[{id, hash}] }
//
// 设计取舍（方案 §3)：
//   · 万级以内暴力点积足够（5000 × 512 点积 < 10ms），不引向量库；
//   · 同步只嵌入「新增或 hash 变化」的条目；模型/维度变化整库失效重建；
//   · 大集合按进度分批落盘（checkpoint），中断后再次同步只补剩余条目；
//   · 只做计算与存储，模型是否就绪、要不要降级由 service 决定。
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const META_VERSION = 1;
const DEFAULT_CHUNK = 32;

function normalize(v) {
  let norm = 0;
  for (let i = 0; i < v.length; i += 1) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (!(norm > 0)) return null;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] / norm;
  return out;
}

function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) s += a[i] * b[i];
  return s;
}

function createVectorStore(opts = {}) {
  const rootDir = path.resolve(String(opts.rootDir || ''));
  const modelId = String(opts.modelId || 'default');
  const dimHint = Number(opts.dim) || 0;
  const chunkSize = Math.max(1, Math.min(256, Number(opts.chunkSize) || DEFAULT_CHUNK));
  const cache = new Map(); // collection -> { meta, vectors, bytes }

  const indexRoot = () => path.join(rootDir, 'index', modelId);
  const f32Path = (collection) => path.join(indexRoot(), `${collection}.f32`);
  const metaPath = (collection) => path.join(indexRoot(), `${collection}.meta.json`);

  function safeCollection(collection) {
    const c = String(collection || '').trim();
    if (!/^[a-z0-9_-]{1,32}$/i.test(c)) throw new Error(`非法集合名：${collection}`);
    return c;
  }

  function readMetaFromDisk(collection) {
    try {
      const raw = fs.readFileSync(metaPath(safeCollection(collection)), 'utf8');
      const m = JSON.parse(raw);
      if (!m || m.v !== META_VERSION || !Array.isArray(m.items)) return null;
      if (m.modelId !== modelId) return null;
      if (!(Number(m.dim) > 0)) return null;
      for (const x of m.items) {
        if (!x || typeof x.id !== 'string' || !x.id || typeof x.hash !== 'string') return null;
      }
      return {
        v: META_VERSION,
        modelId,
        dim: Number(m.dim),
        collection: safeCollection(collection),
        updatedAt: Number(m.updatedAt) || 0,
        items: m.items,
      };
    } catch {
      return null;
    }
  }

  function loadIntoCache(collection) {
    const c = safeCollection(collection);
    const cached = cache.get(c);
    if (cached) return cached;
    const meta = readMetaFromDisk(c);
    if (!meta) return null;
    let raw;
    try { raw = fs.readFileSync(f32Path(c)); } catch { return null; }
    const floats = meta.items.length * meta.dim;
    if (raw.length !== floats * 4) return null;
    const vectors = new Float32Array(floats);
    vectors.set(new Float32Array(raw.buffer, raw.byteOffset, floats));
    const entry = { meta, vectors, bytes: raw.length };
    cache.set(c, entry);
    return entry;
  }

  function writeSnapshot(collection, rows, dim) {
    // rows: [{id, hash, vec: Float32Array}] 已按目标顺序排好
    const c = safeCollection(collection);
    if (!rows.length || !dim) {
      reset(c);
      return null;
    }
    fs.mkdirSync(indexRoot(), { recursive: true });
    const n = rows.length;
    const data = new Float32Array(n * dim);
    for (let r = 0; r < n; r += 1) data.set(rows[r].vec, r * dim);
    const f32Tmp = `${f32Path(c)}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(f32Tmp, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    fs.renameSync(f32Tmp, f32Path(c));
    const meta = {
      v: META_VERSION,
      modelId,
      dim,
      collection: c,
      updatedAt: Date.now(),
      items: rows.map((x) => ({ id: x.id, hash: x.hash })),
    };
    const metaTmp = `${metaPath(c)}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(metaTmp, JSON.stringify(meta), 'utf8');
    fs.renameSync(metaTmp, metaPath(c));
    const entry = { meta, vectors: data, bytes: data.byteLength };
    cache.set(c, entry);
    return entry;
  }

  /** 集合摘要（只读 meta 与 f32 体积，不加载向量数据） */
  function info(collection) {
    const c = safeCollection(collection);
    const meta = readMetaFromDisk(c);
    if (!meta) return { exists: false, count: 0, dim: 0, bytes: 0, updatedAt: 0, modelId };
    let bytes = 0;
    try { bytes = fs.statSync(f32Path(c)).size; } catch { /* ignore */ }
    const exists = bytes === meta.items.length * meta.dim * 4;
    return { exists, count: exists ? meta.items.length : 0, dim: meta.dim, bytes, updatedAt: meta.updatedAt, modelId };
  }

  function oldRows(collection) {
    const entry = loadIntoCache(collection);
    if (!entry) return { dim: 0, map: new Map() };
    const { meta, vectors } = entry;
    const map = new Map();
    for (let i = 0; i < meta.items.length; i += 1) {
      const it = meta.items[i];
      map.set(it.id, { hash: it.hash, vec: vectors.subarray(i * meta.dim, (i + 1) * meta.dim) });
    }
    return { dim: meta.dim, map };
  }

  /**
   * 规划：给出需要嵌入/更新的 id 列表（不调用模型）。
   * items: [{ id, hash }]（应为本集合的完整快照）
   * 返回：{ stale, indexed, total, missing, removed }
   *   stale=true 表示索引绑定的是别的模型/维度（或维度与当前模型不符），必须整库重建。
   */
  function plan(collection, items) {
    const c = safeCollection(collection);
    const list = Array.isArray(items) ? items : [];
    const allIds = [...new Set(list.filter((x) => x && x.id).map((x) => String(x.id)))];
    const rawExists = fs.existsSync(metaPath(c));
    const meta = readMetaFromDisk(c);
    const stale = (rawExists && !meta) || Boolean(meta && dimHint > 0 && meta.dim !== dimHint);
    if (!meta || stale) {
      return { stale, indexed: 0, total: list.length, missing: allIds, removed: 0 };
    }
    const old = oldRows(c);
    const missing = [];
    const seen = new Set();
    for (const it of list) {
      if (!it || !it.id) continue;
      const id = String(it.id);
      const hash = String(it.hash || '');
      seen.add(id);
      const prev = old.map.get(id);
      if (!prev || prev.hash !== hash) missing.push(id);
    }
    let removed = 0;
    for (const id of old.map.keys()) if (!seen.has(id)) removed += 1;
    return { stale: false, indexed: old.map.size, total: list.length, missing: [...new Set(missing)], removed };
  }

  /**
   * 同步：items 为完整快照 [{id, hash, text?}]；text 仅对缺失/变化项必需。
   * embedFn(texts) → Promise<Float32Array[]>（应已 L2 归一化；本层会再归一化兜底）。
   * onProgress({phase:'embed', done, total}) 在每批完成后回调。
   */
  async function sync(collection, items, embedFn, onProgress = () => {}) {
    const c = safeCollection(collection);
    const list = Array.isArray(items) ? items : [];
    // 去重（同 id 后者覆盖，但保留首次出现的位置）并过滤非法输入
    const desired = [];
    const indexById = new Map();
    for (const raw of list) {
      if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
      const rec = { id: raw.id, hash: String(raw.hash || ''), text: typeof raw.text === 'string' ? raw.text : '' };
      if (indexById.has(rec.id)) desired[indexById.get(rec.id)] = rec;
      else {
        indexById.set(rec.id, desired.length);
        desired.push(rec);
      }
    }

    const old = oldRows(c);
    let dim = old.dim || dimHint || 0;
    // 维度变了（换模型）→ 整库失效：旧向量全部丢弃
    if (dimHint > 0 && old.dim > 0 && old.dim !== dimHint) {
      old.map.clear();
      dim = dimHint;
    }

    const rows = new Array(desired.length).fill(null);
    const toEmbed = [];
    let reused = 0;
    let skipped = 0;
    for (let i = 0; i < desired.length; i += 1) {
      const it = desired[i];
      const prev = old.map.get(it.id);
      if (prev && prev.hash === it.hash) {
        rows[i] = { id: it.id, hash: it.hash, vec: prev.vec };
        reused += 1;
      } else if (it.text && it.text.trim()) {
        toEmbed.push(i);
      } else {
        // 缺失/变化且没给文本：无法嵌入，跳过（不进索引，下次带文本再来）
        skipped += 1;
      }
    }

    let removed = 0;
    for (const id of old.map.keys()) if (!indexById.has(id)) removed += 1;

    let added = 0;
    let updated = 0;

    const totalToEmbed = toEmbed.length;
    // checkpoint 节奏：最多约 8 次落盘（大集合按每批 N 条写一次，避免写放大；小集合只在结束时写）
    const checkpointEvery = totalToEmbed > 64 ? Math.max(32, Math.ceil(totalToEmbed / 8)) : 0;
    let done = 0;
    let lastCheckpoint = 0;

    onProgress({ phase: 'embed', done: 0, total: totalToEmbed });
    for (let p = 0; p < toEmbed.length; p += chunkSize) {
      const part = toEmbed.slice(p, p + chunkSize);
      const texts = part.map((i) => desired[i].text.slice(0, 4000));
      const vecs = await embedFn(texts);
      if (!Array.isArray(vecs) || vecs.length !== part.length) {
        throw new Error(`向量推理返回条数不符（${Array.isArray(vecs) ? vecs.length : 0} / ${part.length}）`);
      }
      for (let k = 0; k < part.length; k += 1) {
        const v = vecs[k] instanceof Float32Array ? vecs[k] : new Float32Array(vecs[k]);
        if (!(v.length > 0)) throw new Error('向量维度为 0');
        if (!dim) dim = v.length;
        if (v.length !== dim) throw new Error(`向量维度不一致（${v.length} / ${dim}）`);
        const norm = normalize(v);
        if (!norm) throw new Error('向量为零向量，已拒绝入库');
        const i = part[k];
        const it = desired[i];
        rows[i] = { id: it.id, hash: it.hash, vec: norm };
        if (old.map.has(it.id)) updated += 1;
        else added += 1;
      }
      done += part.length;
      onProgress({ phase: 'embed', done, total: totalToEmbed });
      if (checkpointEvery && done - lastCheckpoint >= checkpointEvery) {
        const completeRows = rows.filter(Boolean);
        if (completeRows.length) writeSnapshot(c, completeRows, dim);
        lastCheckpoint = done;
      }
    }

    const finalRows = rows.filter(Boolean);
    if (!finalRows.length) {
      reset(c);
      return { added: 0, updated: 0, reused: 0, removed, skipped, total: 0, dim: 0 };
    }
    writeSnapshot(c, finalRows, dim);
    onProgress({ phase: 'done', done: totalToEmbed, total: totalToEmbed });
    return {
      added,
      updated,
      reused,
      removed,
      skipped,
      total: finalRows.length,
      dim,
    };
  }

  /**
   * 暴力余弦检索。queryVector 不必预归一化。
   * opts: { candidateIds?: string[], excludeId?: string, topK?: number, all?: boolean }
   * all=true 时返回全部候选的分数（不做 topK 截断，用于「大致匹配度」分档）。
   */
  function search(collection, queryVector, opts = {}) {
    const c = safeCollection(collection);
    const entry = loadIntoCache(c);
    if (!entry) return { hits: [], indexed: 0, dim: 0 };
    const { meta, vectors } = entry;
    const q = normalize(queryVector instanceof Float32Array ? queryVector : new Float32Array(queryVector || []));
    if (!q || q.length !== meta.dim) return { hits: [], indexed: meta.items.length, dim: meta.dim };
    const topK = Math.max(1, Math.min(200, Number(opts.topK) || 20));
    const candidates = Array.isArray(opts.candidateIds) ? new Set(opts.candidateIds.map(String)) : null;
    const exclude = opts.excludeId ? String(opts.excludeId) : '';
    const hits = [];
    for (let i = 0; i < meta.items.length; i += 1) {
      const it = meta.items[i];
      if (exclude && it.id === exclude) continue;
      if (candidates && !candidates.has(it.id)) continue;
      const base = i * meta.dim;
      let s = 0;
      for (let d = 0; d < meta.dim; d += 1) s += vectors[base + d] * q[d];
      hits.push({ id: it.id, score: s });
    }
    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { hits: opts.all ? hits : hits.slice(0, topK), indexed: meta.items.length, dim: meta.dim };
  }

  /** 彻底删除某集合（或全部）的索引文件并清缓存 */
  function reset(collection) {
    if (collection) {
      const c = safeCollection(collection);
      cache.delete(c);
      rmf(f32Path(c));
      rmf(metaPath(c));
    } else {
      cache.clear();
      rmrf(indexRoot());
    }
  }

  function clearCache() {
    cache.clear();
  }

  return {
    modelId,
    rootDir,
    indexRoot,
    info,
    plan,
    sync,
    search,
    reset,
    clearCache,
  };
}

function rmf(p) {
  try { fs.unlinkSync(p); } catch { /* ignore */ }
}
function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

module.exports = { createVectorStore, normalize, dot };
