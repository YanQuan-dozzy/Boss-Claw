// electron/vectorService.cjs —— 本地向量服务的 Electron 接线（目录解析 / 进度出口 / 真实 embedder）
//
// 纯逻辑都在 electron/vector/*.cjs（不依赖 Electron，可离线回归）；本文件只回答两个问题：
//   1) 向量包与索引放哪：BOSCLAW_VECTOR_DIR > 开发期 desktop-app/tmp/vector（已存在才用）> <userData>/vector；
//   2) 进度往哪发：main.cjs 通过 setProgressHandler 注入（发 'jc:vector-progress' 给主窗口）。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { createVectorService } = require('./vector/service.cjs');
const { createEmbedder } = require('./vector/embedder.cjs');

let service = null;
let progressHandler = null;

function resolveRootDir() {
  const override = String(process.env.BOSCLAW_VECTOR_DIR || '').trim();
  if (override) return override;
  let packaged = true;
  try { packaged = app.isPackaged !== false; } catch { /* app 未就绪按打包处理 */ }
  if (!packaged) {
    try {
      const appPath = String(app.getAppPath() || '');
      if (appPath) {
        const dev = path.join(appPath, 'tmp', 'vector');
        // 只认已有 models/ 的目录：首次运行不会凭空把安装引到项目里
        if (fs.existsSync(path.join(dev, 'models'))) return dev;
      }
    } catch { /* ignore */ }
  }
  return path.join(app.getPath('userData'), 'vector');
}

function threads() {
  return Math.max(1, Math.min(4, Math.ceil((os.cpus().length || 4) / 2)));
}

function getService() {
  if (service) return service;
  const rootDir = resolveRootDir();
  service = createVectorService({
    rootDir,
    onProgress: (p) => {
      if (!progressHandler) return;
      try { progressHandler(p); } catch { /* 发送方已销毁等 */ }
    },
    embedderFactory: ({ modelPath, vocabPath }) => createEmbedder({ modelPath, vocabPath, threads: threads() }),
  });
  return service;
}

module.exports = {
  resolveRootDir,
  setProgressHandler(fn) { progressHandler = typeof fn === 'function' ? fn : null; },
  status: () => getService().status(),
  install: (opts) => getService().install(opts || {}),
  cancelInstall: () => getService().cancelInstall(),
  remove: () => getService().remove(),
  resetIndex: (collection) => getService().resetIndex(collection),
  sync: (payload) => getService().sync(payload || {}),
  search: (payload) => getService().search(payload || {}),
  shutdown: () => { if (service) { try { service.shutdown(); } catch { /* ignore */ } } },
};
