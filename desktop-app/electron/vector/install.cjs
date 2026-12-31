// electron/vector/install.cjs —— 向量模型包安装 / 校验 / 删除（与语音包同构的「按需领取」模式）
//
// 设计约束（方案 §3.3）：
//   · 模型不进安装包，首次启用时才下载（约 23MB），装到 <vectorRoot>/models/<modelId>/；
//   · 文件级 sha256 固定 + 体积校验，任何一步失败都清半成品；
//   · 主源走 ModelScope 镜像（国内可达），备用 hf-mirror；都可在设置页改为「从本地目录安装」；
//   · 删除时连同 <vectorRoot>/index 一起删——索引绑定模型与维度，留着没有意义。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const MODEL_ID = 'bge-small-zh-v1.5-quant';
const MIRRORS = {
  modelscope: (p) => `https://www.modelscope.cn/models/Xenova/bge-small-zh-v1.5/resolve/master/${p}`,
  hfmirror: (p) => `https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/${p}`,
};

/**
 * 模型包定义（sha256 取自 2026-12-30 实测下载件；换模型/换导出件必须同步此表）。
 * 文件顺序即下载顺序：先小文件再大模型，失败更早、进度更平滑。
 */
const DEFAULT_PACK = {
  id: MODEL_ID,
  modelId: MODEL_ID,
  name: 'BGE 中文向量包（bge-small-zh-v1.5 量化）',
  desc: '本地离线语义检索：工作台语义搜索 / 找相似 / 面试题库混合召回；不联网、不上传数据',
  dim: 512,
  license: 'MIT',
  licenseNote: '模型 BAAI/bge-small-zh-v1.5（MIT），ONNX 量化导出来自 Xenova/bge-small-zh-v1.5',
  source: 'https://huggingface.co/BAAI/bge-small-zh-v1.5',
  files: [
    {
      name: 'config.json',
      bytes: 716,
      sha256: 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
      required: false,
      remote: 'config.json',
    },
    {
      name: 'vocab.txt',
      bytes: 109540,
      sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
      required: true,
      remote: 'vocab.txt',
    },
    {
      name: 'model_quantized.onnx',
      bytes: 24010842,
      sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
      required: true,
      remote: 'onnx/model_quantized.onnx',
    },
  ],
};
DEFAULT_PACK.archiveBytes = DEFAULT_PACK.files.reduce((s, f) => s + f.bytes, 0);

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

function dirBytes(dir) {
  let total = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch { /* ignore */ } }
    }
  };
  walk(dir);
  return total;
}

function followDownload(url, dest, onProgress, signal, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) { reject(new Error('下载重定向次数过多')); return; }
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': 'BossClaw-VectorInstaller' } }, (res) => {
        const code = Number(res.statusCode || 0);
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          resolve(followDownload(new URL(res.headers.location, url).toString(), dest, onProgress, signal, redirects + 1));
          return;
        }
        if (code !== 200) {
          res.resume();
          reject(new Error(`下载失败：HTTP ${code}`));
          return;
        }
        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        const out = fs.createWriteStream(dest);
        let lastEmit = 0;
        if (signal) {
          signal.onAbort = () => {
            try { out.destroy(); } catch { /* ignore */ }
            try { req.destroy(); } catch { /* ignore */ }
            reject(new Error('已取消'));
          };
        }
        res.on('data', (chunk) => {
          received += chunk.length;
          const now = Date.now();
          if (now - lastEmit > 250) {
            lastEmit = now;
            onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : 0 });
          }
        });
        res.on('error', (e) => { try { out.destroy(); } catch { /* ignore */ } reject(e); });
        out.on('error', (e) => reject(e));
        out.on('finish', () => {
          onProgress({ received, total, percent: 100 });
          if (total > 0 && received !== total) {
            reject(new Error(`下载不完整：${received}/${total} 字节`));
            return;
          }
          resolve({ received, total });
        });
        res.pipe(out);
      });
    } catch (e) {
      reject(e);
      return;
    }
    req.on('error', (e) => reject(e));
    if (signal) signal.req = req;
  });
}

function createVectorInstall(root, packOverride) {
  const PACK = packOverride && Array.isArray(packOverride.files)
    ? { ...packOverride, archiveBytes: Number(packOverride.archiveBytes) || packOverride.files.reduce((s, f) => s + (Number(f.bytes) || 0), 0) }
    : DEFAULT_PACK;
  const rootDir = () => path.resolve(root);
  const modelsDir = () => path.join(rootDir(), 'models');
  const downloadsDir = () => path.join(rootDir(), 'downloads');
  const indexDir = () => path.join(rootDir(), 'index');
  const manifestPath = () => path.join(rootDir(), 'manifest.json');
  const packDir = () => path.join(modelsDir(), PACK.modelId);

  let active = null; // { signal, canceled }

  function readManifest() {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 缺失/损坏按空处理 */ }
    return {};
  }

  function writeManifest(m) {
    try {
      fs.mkdirSync(rootDir(), { recursive: true });
      const tmp = `${manifestPath()}.tmp-${process.pid}-${Date.now().toString(36)}`;
      fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8');
      fs.renameSync(tmp, manifestPath());
    } catch { /* manifest 只是缓存：目录探测仍能工作 */ }
  }

  /** 找到完整模型目录（优先固定目录，兼容手动放进 models/ 下的同结构目录） */
  function findCompleteDirCandidate() {
    const fixed = packDir();
    const required = PACK.files.filter((f) => f.required);
    const complete = (dir) => {
      if (!dir || !fs.existsSync(dir)) return false;
      return required.every((f) => {
        try { return fs.statSync(path.join(dir, f.name)).size === f.bytes; } catch { return false; }
      });
    };
    if (complete(fixed)) return fixed;
    try {
      for (const e of fs.readdirSync(modelsDir(), { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const p = path.join(modelsDir(), e.name);
        if (complete(p)) return p;
      }
    } catch { /* 还没建目录 */ }
    return '';
  }

  /** 校验一组文件是否齐全且哈希正确（安装完成后的最终门槛；按当前包的 sha256/体积） */
  async function verifyDir(dir) {
    for (const f of PACK.files) {
      const p = path.join(dir, f.name);
      let st;
      try { st = fs.statSync(p); } catch { st = null; }
      if (!st || !st.isFile()) {
        if (f.required) return { ok: false, error: `缺少 ${f.name}` };
        continue;
      }
      if (st.size !== f.bytes) return { ok: false, error: `${f.name} 体积不符（${st.size} / ${f.bytes}）` };
      const hash = await sha256File(p);
      if (hash !== f.sha256) return { ok: false, error: `${f.name} 校验失败（sha256 不匹配）` };
    }
    return { ok: true };
  }

  // 进程内已通过哈希校验的模型目录：每次 status/search 都重新算 24MB 的 sha256 太贵；
  // 安装/删除时主动清空，其余时候按「目录 + 关键文件体积」快速判定。
  let verifiedDir = '';

  function resolveModelDir() {
    const dir = findCompleteDirCandidate();
    if (!dir) return Promise.resolve('');
    if (verifiedDir === dir) return Promise.resolve(dir);
    return verifyDir(dir).then((check) => {
      if (!check.ok) return '';
      verifiedDir = dir;
      return dir;
    });
  }

  function cancel() {
    if (!active) return { ok: true, canceled: false };
    active.canceled = true;
    try { if (active.signal && active.signal.onAbort) active.signal.onAbort(); } catch { /* ignore */ }
    try { if (active.signal && active.signal.req) active.signal.req.destroy(); } catch { /* ignore */ }
    return { ok: true, canceled: true };
  }

  function checkLocalSource(sourceDir) {
    const src = path.resolve(String(sourceDir || ''));
    if (!sourceDir || !fs.existsSync(src)) return { ok: false, error: '本地目录不存在' };
    const resolve = (f) => {
      const direct = path.join(src, f.name);
      if (fs.existsSync(direct)) return direct;
      // 兼容用户下载的是 HuggingFace 原始仓库（onnx/ 子目录）或同名子目录
      if (f.remote && f.remote.includes('/')) {
        const nested = path.join(src, f.remote);
        if (fs.existsSync(nested)) return nested;
        const modelName = f.name;
        try {
          for (const entry of fs.readdirSync(src)) {
            const cand = path.join(src, entry, modelName);
            if (fs.existsSync(cand)) return cand;
          }
        } catch { /* ignore */ }
      }
      return '';
    };
    const map = {};
    for (const f of PACK.files) {
      const hit = resolve(f);
      if (!hit && f.required) return { ok: false, error: `本地目录缺少 ${f.name}（应包含 model_quantized.onnx 与 vocab.txt）` };
      if (hit) map[f.name] = hit;
    }
    return { ok: true, map };
  }

  async function install({ onProgress = () => {}, sourceDir = '' } = {}) {
    if (active) return { ok: false, error: '已有安装任务在进行' };
    active = { signal: { onAbort: null, req: null }, canceled: false };
    const signal = active.signal;
    const tmpDir = path.join(modelsDir(), '.tmp-embed');
    const dlDir = path.join(downloadsDir(), 'embed');
    let done = false;
    try {
      fs.mkdirSync(modelsDir(), { recursive: true });
      rmrf(tmpDir);
      fs.mkdirSync(tmpDir, { recursive: true });

      if (sourceDir) {
        onProgress({ phase: 'prepare', percent: 0, source: 'local' });
        const local = checkLocalSource(sourceDir);
        if (!local.ok) throw new Error(local.error);
        for (let i = 0; i < PACK.files.length; i += 1) {
          const f = PACK.files[i];
          const from = local.map[f.name];
          if (!from) continue;
          fs.copyFileSync(from, path.join(tmpDir, f.name));
          onProgress({ phase: 'copy', percent: Math.round(((i + 1) / PACK.files.length) * 100), file: f.name });
        }
        onProgress({ phase: 'verify', percent: 100, source: 'local' });
        const check = await verifyDir(tmpDir);
        if (!check.ok) throw new Error(`本地文件校验失败：${check.error}`);
      } else {
        onProgress({ phase: 'prepare', percent: 0 });
        fs.mkdirSync(dlDir, { recursive: true });
        let doneBytes = 0;
        for (let i = 0; i < PACK.files.length; i += 1) {
          const f = PACK.files[i];
          const dest = path.join(dlDir, f.name);
          const urls = [MIRRORS.modelscope(f.remote), MIRRORS.hfmirror(f.remote)];
          let lastErr = null;
          let downloaded = false;
          for (let u = 0; u < urls.length && !downloaded; u += 1) {
            if (active.canceled) throw new Error('已取消');
            try {
              await followDownload(urls[u], dest, (p) => {
                const overall = Math.round(((doneBytes + (p.percent || 0) / 100 * f.bytes) / PACK.archiveBytes) * 100);
                onProgress({
                  phase: 'download',
                  percent: Math.min(100, overall),
                  file: f.name,
                  fileIndex: i + 1,
                  fileTotal: PACK.files.length,
                  received: p.received,
                  total: p.total || f.bytes,
                  percentOfFile: p.percent || 0,
                });
              }, signal);
              downloaded = true;
            } catch (e) {
              lastErr = e;
              try { fs.unlinkSync(dest); } catch { /* ignore */ }
              const msg = String((e && e.message) || e);
              if (msg === '已取消' || active.canceled) throw e;
            }
          }
          if (!downloaded) throw new Error(`${f.name} 下载失败：${String((lastErr && lastErr.message) || lastErr)}`);
          const st = fs.statSync(dest);
          if (st.size !== f.bytes) throw new Error(`${f.name} 大小不符（${st.size} / ${f.bytes}）`);
          const hash = await sha256File(dest);
          if (hash !== f.sha256) throw new Error(`${f.name} 校验失败（sha256 不匹配）`);
          fs.renameSync(dest, path.join(tmpDir, f.name));
          doneBytes += f.bytes;
          onProgress({ phase: 'verify', percent: Math.round((doneBytes / PACK.archiveBytes) * 100), file: f.name });
        }
        const check = await verifyDir(tmpDir);
        if (!check.ok) throw new Error(check.error);
      }

      const target = packDir();
      rmrf(target);
      try {
        fs.renameSync(tmpDir, target);
      } catch {
        fs.cpSync(tmpDir, target, { recursive: true });
      }
      const finalCheck = await verifyDir(target);
      if (!finalCheck.ok) throw new Error(`安装校验失败：${finalCheck.error}`);

      const bytes = dirBytes(target);
      const manifest = readManifest();
      manifest.pack = {
        modelId: PACK.modelId,
        version: `${PACK.id}@${PACK.files.find((f) => f.name === 'model_quantized.onnx') ? PACK.files.find((f) => f.name === 'model_quantized.onnx').sha256.slice(0, 12) : ''}`,
        installedAt: Date.now(),
        bytes,
        source: sourceDir ? `local:${path.resolve(String(sourceDir))}` : 'modelscope/hf-mirror',
      };
      writeManifest(manifest);
      verifiedDir = target;
      onProgress({ phase: 'done', percent: 100, bytes });
      done = true;
      return { ok: true, bytes };
    } catch (e) {
      const msg = String((e && e.message) || e);
      return { ok: false, error: msg === '已取消' || active.canceled ? '已取消安装' : msg };
    } finally {
      rmrf(tmpDir);
      if (!done) rmrf(dlDir);
      active = null;
    }
  }

  /** 删除模型包与全部索引（索引绑定模型与维度） */
  function remove() {
    cancel();
    verifiedDir = '';
    rmrf(modelsDir());
    rmrf(indexDir());
    rmrf(downloadsDir());
    const manifest = readManifest();
    delete manifest.pack;
    writeManifest(manifest);
    return { ok: true };
  }

  /** 只清索引，保留模型包 */
  function resetIndex() {
    rmrf(indexDir());
    return { ok: true };
  }

  async function status() {
    const installing = Boolean(active);
    const dir = await resolveModelDir();
    const m = readManifest().pack || {};
    return {
      installed: Boolean(dir),
      dir,
      installing,
      model: {
        id: PACK.modelId,
        name: PACK.name,
        desc: PACK.desc,
        dim: PACK.dim,
        license: PACK.license,
        licenseNote: PACK.licenseNote,
        source: PACK.source,
        archiveBytes: PACK.archiveBytes,
        version: m.version || '',
        installedAt: m.installedAt || 0,
        bytes: dir ? (Number(m.bytes) || dirBytes(dir)) : 0,
      },
      indexBytes: dirBytes(indexDir()),
    };
  }

  return {
    PACK,
    rootDir,
    modelsDir,
    indexDir,
    manifestPath,
    status,
    resolveModelDir,
    install,
    cancel,
    remove,
    resetIndex,
    verifyDir,
    _checkLocalSource: checkLocalSource,
  };
}

module.exports = { createVectorInstall, PACK: DEFAULT_PACK, MODEL_ID, sha256File, dirBytes };
