// build/prune-ort.js —— 打包后按目标平台裁剪 onnxruntime-node 的原生二进制
//
// 背景：
//   - onnxruntime-node 的 npm 包同时带全平台预编译二进制：
//     bin/napi-v6/{win32,darwin,linux}/{x64,arm64,...}，解包后约 294MB。
//   - 实际安装包只跑一个平台/架构（win x64 只用到 win32/x64 ≈ 66MB），其余全是死重。
//   - electron-builder 的 files 匹配不支持按平台展开宏，因此放到 afterPack 钩子里删。
//
// 用法：
//   - 由 build/after-pack-win-icon.js 在开头调用（electron-builder 的 afterPack 只接受单个入口）；
//   - 也可直接作为钩子单独配置。
'use strict';

const fs = require('fs');
const path = require('path');

// electron-builder 的 Arch 枚举（builder-util/out/arch.js）
const ARCH_BY_ENUM = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };

function resolveTargetArch(context) {
  if (typeof context.arch === 'number') return ARCH_BY_ENUM[context.arch] || '';
  if (typeof context.arch === 'string' && context.arch) return context.arch;
  return process.arch;
}

function resolveTargetPlatform(context) {
  return String(context.electronPlatformName || context.platform || process.platform || '');
}

/**
 * 裁剪 onnxruntime-node 的 bin 目录：只保留目标平台 + 目标架构。
 * @param {string} binDir  onnxruntime-node/bin
 * @param {string} platform win32 | darwin | linux
 * @param {string} arch     x64 | arm64 | ia32 | armv7l | universal
 * @returns {{ ok: boolean, kept: string[], removed: string[], bytes: number }}
 */
function pruneOrtBinDir(binDir, platform, arch) {
  const result = { ok: false, kept: [], removed: [], bytes: 0 };
  if (!binDir || !fs.existsSync(binDir)) {
    result.error = `目录不存在：${binDir}`;
    return result;
  }
  if (!platform || !arch) {
    result.error = `缺少目标平台/架构（${platform}/${arch}）`;
    return result;
  }
  const keepPlats = platform === 'universal' ? null : platform;
  for (const napi of fs.readdirSync(binDir)) {
    if (!/^napi-/.test(napi)) continue;
    const napiDir = path.join(binDir, napi);
    if (!isDir(napiDir)) continue;
    for (const plat of fs.readdirSync(napiDir)) {
      const platDir = path.join(napiDir, plat);
      if (!isDir(platDir)) continue;
      if (keepPlats && plat !== keepPlats) {
        result.removed.push(path.join(napi, plat));
        rmrf(platDir);
        continue;
      }
      // mac 通用包（universal）保留同一平台下的全部架构
      if (arch === 'universal') {
        result.kept.push(path.join(napi, plat));
        continue;
      }
      for (const a of fs.readdirSync(platDir)) {
        const archDir = path.join(platDir, a);
        if (!isDir(archDir)) continue;
        if (a !== arch) {
          result.removed.push(path.join(napi, plat, a));
          rmrf(archDir);
        } else {
          result.kept.push(path.join(napi, plat, a));
        }
      }
    }
  }
  result.ok = result.kept.length > 0;
  if (!result.ok) result.error = `未找到匹配 ${platform}/${arch} 的二进制`;
  return result;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function rmrf(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (e) {
    // Windows 下偶发只读/占用：去掉只读位再删一次，仍失败则抛出（让打包显式失败）
    try {
      for (const f of fs.readdirSync(p, { withFileTypes: true })) {
        const c = path.join(p, f.name);
        if (f.isDirectory()) rmrf(c);
        else fs.chmodSync(c, 0o666);
      }
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e2) {
      throw new Error(`[prune-ort] 删除失败 ${p}: ${e2.message || e2}（前因：${e.message || e}）`);
    }
  }
}

exports.default = async function pruneOrt(context) {
  const appDir = context && context.appOutDir;
  if (!appDir) return;
  const binDir = path.join(appDir, 'resources', 'app', 'node_modules', 'onnxruntime-node', 'bin');
  if (!fs.existsSync(binDir)) {
    console.log('[prune-ort] 跳过：产物里没有 onnxruntime-node/bin');
    return;
  }
  const platform = resolveTargetPlatform(context);
  const arch = resolveTargetArch(context);
  const r = pruneOrtBinDir(binDir, platform, arch);
  if (!r.ok) {
    // 裁剪失败不应阻断打包（缺二进制时向量功能会以 runtime_missing 降级），但要醒目告警。
    console.warn(`[prune-ort] 未裁剪：${r.error || '未知原因'}`);
    return;
  }
  console.log(`[prune-ort] 保留 ${r.kept.join(', ')}；移除 ${r.removed.length} 项（${r.removed.join(', ')}）`);
};

exports.pruneOrtBinDir = pruneOrtBinDir;
exports._resolveTargetArch = resolveTargetArch;
exports._resolveTargetPlatform = resolveTargetPlatform;
