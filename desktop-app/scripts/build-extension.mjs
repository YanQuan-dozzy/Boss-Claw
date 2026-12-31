// build-extension.mjs —— 打包真实浏览器扩展（MV3）为可加载的 zip
//
// 输出：release/extension/bossclaw-extension-<version>.zip（解压后在 chrome://extensions 开发者模式「加载已解压的扩展程序」）
// 不依赖第三方打包库：用 node:zlib 的 deflateRaw 手写最小 ZIP（local header + central directory + EOCD）。
// 构建前做红线校验：manifest 权限最小化 + content script 无提交/写入动作。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { dirname, join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const extDir = join(root, 'extension');
const outDir = join(root, 'release', 'extension');

function fail(msg) {
  console.error(`[build-extension] ✗ ${msg}`);
  process.exit(1);
}

if (!existsSync(join(extDir, 'manifest.json'))) fail('缺少 extension/manifest.json');

const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
const version = String(manifest.version || '0.0.0');
if (manifest.manifest_version !== 3) fail('manifest_version 必须为 3');
const perms = manifest.permissions || [];
const allowed = new Set(['storage', 'activeTab', 'sidePanel', 'scripting']);
if (!perms.every((p) => allowed.has(p))) fail(`权限超出最小集：${perms.join(', ')}`);
if ((manifest.host_permissions || []).some((h) => !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(h))) {
  fail('host_permissions 只允许本机 127.0.0.1 / localhost');
}

// 红线校验（与 extension-bridge-regression.mjs 同一套判据，构建时再卡一次）
const content = readFileSync(join(extDir, 'content.js'), 'utf8');
if (/\.\s*submit\s*\(/.test(content) || /requestSubmit\s*\(/.test(content)) fail('content.js 出现 form.submit / requestSubmit');
if (/\.value\s*=(?!=)/.test(content) || /dispatchEvent\s*\(/.test(content)) fail('content.js 出现页面写入动作');
if (/\.click\s*\(/.test(content)) fail('content.js 出现模拟点击');
// A2 网申辅助脚本（按需注入）：允许写字段，但同样不得提交表单 / 不得模拟点击
const autofill = readFileSync(join(extDir, 'autofill.js'), 'utf8');
if (/\.\s*submit\s*\(/.test(autofill) || /requestSubmit\s*\(/.test(autofill)) fail('autofill.js 出现 form.submit / requestSubmit');
if (/\.click\s*\(/.test(autofill)) fail('autofill.js 出现模拟点击');
if (!/protected_field/.test(autofill) || !/password/.test(autofill) || !/file/.test(autofill)) fail('autofill.js 缺少受保护字段拦截');
// 列表扫描脚本同样只读：不得点击 / 提交 / 写值 / 派发事件
const listScan = readFileSync(join(extDir, 'listScan.js'), 'utf8');
if (/\.click\s*\(/.test(listScan) || /\.\s*submit\s*\(/.test(listScan) || /\.value\s*=(?!=)/.test(listScan) || /dispatchEvent\s*\(/.test(listScan)) {
  fail('listScan.js 出现写入/点击/提交动作');
}

const OUT_MODE = 0o644;
function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, base));
    else out.push({ full, rel: relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

// 最小 ZIP 写入（deflate / store，UTF-8 文件名，无 zip64）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosDateTime(d) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}
function makeZip(entries) {
  const { time, date } = dosDateTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.rel, 'utf8');
    const raw = e.data;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031e, 4); // made by unix
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE((OUT_MODE << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

const files = walk(extDir).filter((f) => !f.rel.endsWith('.md'));
const entries = files.map((f) => ({ rel: f.rel, data: readFileSync(f.full) }));
const zip = makeZip(entries);
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `bossclaw-extension-${version}.zip`);
writeFileSync(outFile, zip);
console.log(`[build-extension] 已生成 ${outFile}`);
console.log(`[build-extension] ${entries.length} 个文件 / ${(zip.length / 1024).toFixed(1)} KB · 解压后在 Chrome/Edge 开发者模式「加载已解压的扩展程序」`);
