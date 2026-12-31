// electron/extensionBridge.cjs —— 浏览器扩展 ↔ 桌面应用的本地桥（A1 采集通道）
// ---------------------------------------------------------------------------
// 职责（边界写死）：
//   · 只监听 127.0.0.1（默认端口 17651，被占自动 +1…+9），提供：
//       1) 扩展配对：应用内一次性 8 位配对码（5 分钟有效、最多试 5 次）→ 换长期令牌；
//       2) 采集：扩展把当前页提取出的岗位（标题/公司/地点/薪资/JD/URL）POST 进来；
//       3) 采集箱：按 URL 或 标题+公司 去重后存到 <userData>/extension/inbox.json，等渲染层导入。
//       4) 匹配参考和已关联岗位的跟踪信息同步，由工作台处理，不在采集箱保存备注。
//   · **不提供**任何会触发投递、发送、点击平台按钮、写页面字段的能力（自动投递是红线，见方案 §2.2）。
//   · 默认关闭：用户在「设置 → 浏览器扩展」显式开启后才监听；令牌只在配对成功后写入配置。
//   · 不依赖 Electron：dir / version / onEvent 由 main.cjs 注入，便于离线回归直接 require 本模块。
//
// 配置与数据（均只在本机 userData 下）：
//   <dir>/extension/config.json  { version, enabled, port, token, pairedAt, whitelist }
//   <dir>/extension/inbox.json   { version, items: [{ id, capturedAt, url, pageTitle, job, extract, source }] }
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_PORT = 17651;
const PORT_SPAN = 10;
const MAX_BODY = 512 * 1024;
const MAX_DESC = 20000;
const MAX_INBOX = 300;
const PAIR_TTL_MS = 5 * 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VALID_PLATFORMS = new Set(['boss', 'liepin', 'zhaopin', 'job51']);
const DEFAULT_WHITELIST = [
  'zhipin.com', 'liepin.com', 'zhaopin.com', '51job.com',
  'moka.com', 'beisen.com', 'feishu.cn', 'iguopin.com',
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function randToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function makePairCode() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

/** 归一化 URL：去 hash、常见跟踪参数、尾斜杠，小写用于判重（不用于展示）。 */
function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (!/^#!?\//.test(u.hash)) u.hash = '';
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from', 'ka', 'ref']) {
      u.searchParams.delete(k);
    }
    if (/(^|\.)(zhipin\.com|liepin\.com|zhaopin\.com|51job\.com)$/.test(u.hostname)) {
      u.searchParams.delete('securityId');
      u.searchParams.delete('lid');
    }
    return u.origin + u.pathname.replace(/\/$/, '') + u.search + u.hash;
  } catch {
    return raw.toLowerCase();
  }
}

function normText(v) {
  return String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function cleanLine(v, max) {
  return String(v ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanMultiline(v, max) {
  return String(v ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

/**
 * 校验并收敛扩展上报的岗位数据。
 * 缺字段就留空/拒绝，不做任何猜测（与「不写脏数据」验收口径一致）。
 */
function sanitizeCapture(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'bad_body' };
  const rawJob = body.job && typeof body.job === 'object' ? body.job : body;
  let url = '';
  try {
    const u = new URL(String(body.url || rawJob.url || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'bad_url' };
    url = u.toString();
  } catch {
    return { ok: false, error: 'bad_url' };
  }
  const title = cleanLine(rawJob.title, 200);
  if (!title) return { ok: false, error: 'missing_title' };
  const description = cleanMultiline(rawJob.description, MAX_DESC);
  if (description.length < 20) return { ok: false, error: 'description_too_short' };
  const company = cleanLine(rawJob.company, 120);
  const location = cleanLine(rawJob.location, 120);
  const salary = cleanLine(rawJob.salary, 80);
  const platformRaw = cleanLine(rawJob.platform, 20).toLowerCase();
  const platform = VALID_PLATFORMS.has(platformRaw) ? platformRaw : '';
  const site = cleanLine(rawJob.site || '', 120).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const jobId = cleanLine(rawJob.jobId, 80);
  const extract = body.extract && typeof body.extract === 'object'
    ? {
        method: ['json-ld', 'site', 'heuristic', 'page', 'manual'].includes(body.extract.method) ? body.extract.method : 'page',
        confidence: Number.isFinite(Number(body.extract.confidence)) ? Math.max(0, Math.min(1, Number(body.extract.confidence))) : 0,
      }
    : { method: 'page', confidence: 0 };
  return {
    ok: true,
    job: { title, company, location, salary, description, platform, site, jobId, url },
    pageTitle: cleanLine(body.pageTitle, 200),
    extract,
  };
}

/**
 * 校验并收敛扩展发来的「匹配参考」请求岗位（/match）。
 * 与采集同口径清洗，但 url 可缺省（侧栏在采集前也能先评估）；title / description 必填。
 */
function sanitizeMatchJob(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'bad_body' };
  const rawJob = body.job && typeof body.job === 'object' ? body.job : body;
  const title = cleanLine(rawJob.title, 200);
  if (!title) return { ok: false, error: 'missing_title' };
  const description = cleanMultiline(rawJob.description, MAX_DESC);
  if (description.length < 20) return { ok: false, error: 'description_too_short' };
  let url = '';
  const rawUrl = String(body.url || rawJob.url || '').trim();
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') url = u.toString();
    } catch { /* url 仅展示用，非法就留空 */ }
  }
  const platformRaw = cleanLine(rawJob.platform, 20).toLowerCase();
  return {
    ok: true,
    job: {
      title,
      company: cleanLine(rawJob.company, 120),
      location: cleanLine(rawJob.location, 120),
      salary: cleanLine(rawJob.salary, 80),
      description,
      url,
      platform: VALID_PLATFORMS.has(platformRaw) ? platformRaw : '',
    },
  };
}

function createExtensionBridge(opts = {}) {
  const dir = opts.dir ? path.join(opts.dir, 'extension') : null;
  const version = String(opts.version || '');
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  // 匹配参考回调：由 main.cjs 注入（转到渲染层复用 computeLocalMatch）；不注入则 /match 返回 matcher_unavailable
  const analyze = typeof opts.analyze === 'function' ? opts.analyze : null;
  const syncTracking = typeof opts.syncTracking === 'function' ? opts.syncTracking : null;
  const configFile = dir ? path.join(dir, 'config.json') : null;
  const inboxFile = dir ? path.join(dir, 'inbox.json') : null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  let config = {
    version: 1,
    enabled: false,
    port: DEFAULT_PORT,
    token: '',
    pairedAt: 0,
    whitelist: DEFAULT_WHITELIST.slice(),
  };
  let inbox = [];
  let server = null;
  let runningPort = 0;
  let lastError = '';
  let starting = null;
  let pair = null; // { code, expiresAt, attempts }

  function loadState() {
    if (!dir) return;
    const c = readJson(configFile, null);
    if (c && typeof c === 'object') {
      config = {
        version: 1,
        enabled: Boolean(c.enabled),
        port: Number.isInteger(c.port) && c.port >= 1024 && c.port <= 65535 ? c.port : DEFAULT_PORT,
        token: typeof c.token === 'string' ? c.token : '',
        pairedAt: Number(c.pairedAt) || 0,
        whitelist: Array.isArray(c.whitelist) ? c.whitelist.map((x) => cleanLine(x, 120).toLowerCase()).filter(Boolean) : DEFAULT_WHITELIST.slice(),
      };
    }
    const ib = readJson(inboxFile, null);
    if (ib && Array.isArray(ib.items)) {
      inbox = ib.items.filter((it) => it && typeof it === 'object' && typeof it.id === 'string').slice(0, MAX_INBOX);
    }
  }

  function saveConfig() {
    if (!configFile) return;
    writeJsonAtomic(configFile, config);
  }

  function saveInbox() {
    if (!inboxFile) return;
    writeJsonAtomic(inboxFile, { version: 1, items: inbox });
  }

  function status(extra = {}) {
    return {
      ok: true,
      enabled: Boolean(config.enabled),
      running: Boolean(server),
      host: '127.0.0.1',
      port: server ? runningPort : config.port,
      configuredPort: config.port,
      hasToken: Boolean(config.token),
      tokenPrefix: config.token ? config.token.slice(0, 6) : '',
      pairedAt: config.pairedAt || 0,
      whitelist: config.whitelist.slice(),
      inboxCount: inbox.length,
      lastError,
      ...extra,
    };
  }

  function emit(event, payload) {
    try { onEvent(event, payload); } catch (e) { log('warn', `extension event failed: ${e?.message || e}`); }
  }

  function emitStatus() {
    emit('status', status());
  }

  function cors(req) {
    const origin = String(req.headers.origin || '');
    const allowed = origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://') || origin.startsWith('http://127.0.0.1') || origin.startsWith('http://localhost');
    if (!origin) return {};
    if (!allowed) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-bossclaw-token',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }

  function sendJson(req, res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...cors(req),
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => reject(Object.assign(new Error('read_error'), { code: 400 })));
    });
  }

  async function readJsonBody(req) {
    // 先读完请求体再判 Content-Type：提前回 4xx 而不消费 body 会让客户端收到 ECONNRESET
    const raw = await readBody(req);
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) return { error: Object.assign(new Error('unsupported_media_type'), { code: 415 }) };
    if (!raw || raw.length > MAX_BODY) return { error: Object.assign(new Error('bad_body'), { code: 400 }) };
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? { body: parsed } : { error: Object.assign(new Error('bad_body'), { code: 400 }) };
    } catch {
      return { error: Object.assign(new Error('bad_json'), { code: 400 }) };
    }
  }

  function tokenOk(req) {
    const got = String(req.headers['x-bossclaw-token'] || '');
    const want = config.token;
    if (!got || !want) return false;
    const a = Buffer.from(got, 'utf8');
    const b = Buffer.from(want, 'utf8');
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch { return false; }
  }

  function requireAuth(req, res) {
    if (tokenOk(req)) return true;
    sendJson(req, res, 401, { ok: false, error: 'unauthorized' });
    return false;
  }

  function findDuplicate(job) {
    const urlKey = normalizeUrl(job.url);
    const softKey = `${normText(job.title)}|${normText(job.company)}`;
    return inbox.find((it) => {
      const itUrl = normalizeUrl(it.url);
      if (urlKey && itUrl) return itUrl === urlKey;
      if (job.company && it.job?.company) {
        return `${normText(it.job?.title)}|${normText(it.job?.company)}` === softKey;
      }
      return false;
    }) || null;
  }

  async function handle(req, res) {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors(req));
      res.end();
      return;
    }
    if (req.method === 'GET' && p === '/ext/v1/ping') {
      sendJson(req, res, 200, { ok: true, app: 'BossClaw', version, port: runningPort, auth: 'token' });
      return;
    }
    if (req.method === 'POST' && p === '/ext/v1/pair') {
      const r = await readJsonBody(req);
      if (r.error) return sendJson(req, res, r.error.code || 400, { ok: false, error: r.error.message });
      const code = String(r.body.code || '').trim().toUpperCase();
      if (!pair) return sendJson(req, res, 400, { ok: false, error: 'code_missing' });
      if (now() > pair.expiresAt) { pair = null; return sendJson(req, res, 400, { ok: false, error: 'code_expired' }); }
      if (pair.attempts >= PAIR_MAX_ATTEMPTS) { pair = null; return sendJson(req, res, 429, { ok: false, error: 'too_many_attempts' }); }
      pair.attempts += 1;
      if (code !== pair.code) {
        // 第 PAIR_MAX_ATTEMPTS 次错误即作废，后续请求得到 code_missing（需用户重新生成）
        if (pair.attempts >= PAIR_MAX_ATTEMPTS) pair = null;
        return sendJson(req, res, 400, { ok: false, error: 'code_invalid' });
      }
      config.token = randToken();
      config.pairedAt = now();
      pair = null;
      saveConfig();
      log('info', 'extension paired');
      emitStatus();
      sendJson(req, res, 200, { ok: true, token: config.token, port: runningPort });
      return;
    }
    if (req.method === 'GET' && p === '/ext/v1/status') {
      if (!requireAuth(req, res)) return;
      sendJson(req, res, 200, { ok: true, inboxCount: inbox.length, version });
      return;
    }
    if (req.method === 'POST' && p === '/ext/v1/capture') {
      if (!requireAuth(req, res)) return;
      const r = await readJsonBody(req);
      if (r.error) return sendJson(req, res, r.error.code || 400, { ok: false, error: r.error.message });
      const clean = sanitizeCapture(r.body);
      if (!clean.ok) return sendJson(req, res, 400, { ok: false, error: clean.error });
      const job = clean.job;
      const dup = findDuplicate(job);
      if (dup) return sendJson(req, res, 200, { ok: true, id: dup.id, duplicate: true, inboxCount: inbox.length });
      const id = `ext-${crypto.createHash('sha1').update(`${normalizeUrl(job.url)}|${normText(job.title)}|${normText(job.company)}`).digest('hex').slice(0, 14)}`;
      const item = {
        id,
        source: 'extension',
        capturedAt: now(),
        url: job.url,
        pageTitle: clean.pageTitle,
        job,
        extract: clean.extract,
      };
      inbox.unshift(item);
      if (inbox.length > MAX_INBOX) inbox.length = MAX_INBOX;
      saveInbox();
      log('info', `extension captured: ${job.title}`);
      emit('captured', item);
      emitStatus();
      sendJson(req, res, 200, { ok: true, id, duplicate: false, inboxCount: inbox.length });
      return;
    }
    if (req.method === 'POST' && p === '/ext/v1/sync') {
      if (!requireAuth(req, res)) return;
      if (!syncTracking) return sendJson(req, res, 503, { ok: false, error: 'sync_unavailable' });
      const r = await readJsonBody(req);
      if (r.error) return sendJson(req, res, r.error.code || 400, { ok: false, error: r.error.message });
      const items = r.body?.items;
      if (!Array.isArray(items) || !items.length || items.length > 50)
        return sendJson(req, res, 400, { ok: false, error: 'invalid_sync' });
      if (!requireAuth(req, res)) return;
      try {
        const result = await syncTracking(items);
        if (!requireAuth(req, res)) return;
        if (result?.error === 'invalid_sync') return sendJson(req, res, 400, { ok: false, error: 'invalid_sync' });
        if (!Array.isArray(result?.items)) return sendJson(req, res, 503, { ok: false, error: 'sync_unavailable' });
        return sendJson(req, res, 200, { ok: true, items: result.items });
      } catch {
        return sendJson(req, res, 503, { ok: false, error: 'sync_unavailable' });
      }
    }
    if (req.method === 'POST' && p === '/ext/v1/match') {
      if (!requireAuth(req, res)) return;
      if (!analyze) return sendJson(req, res, 503, { ok: false, error: 'matcher_unavailable' });
      const r = await readJsonBody(req);
      if (r.error) return sendJson(req, res, r.error.code || 400, { ok: false, error: r.error.message });
      const clean = sanitizeMatchJob(r.body);
      if (!clean.ok) return sendJson(req, res, 400, { ok: false, error: clean.error });
      try {
        const result = await analyze(clean.job);
        if (!result || typeof result !== 'object') {
          return sendJson(req, res, 504, { ok: false, error: 'matcher_timeout' });
        }
        return sendJson(req, res, 200, { ok: true, match: result });
      } catch (e) {
        log('warn', `extension match failed: ${e?.message || e}`);
        return sendJson(req, res, 500, { ok: false, error: 'matcher_failed' });
      }
    }
    sendJson(req, res, 404, { ok: false, error: 'not_found' });
  }

  function serverOnError(req, res, e) {
    const code = e && e.code === 413 ? 413 : 400;
    try { sendJson(req, res, code, { ok: false, error: e?.message || 'bad_request' }); } catch { /* socket already closed */ }
  }

  async function start() {
    if (server) return true;
    if (starting) return starting;
    starting = new Promise((resolve) => {
      let port = config.port;
      let attempt = 0;
      const tryListen = () => {
        const s = http.createServer((req, res) => {
          handle(req, res).catch((e) => {
            log('warn', `extension bridge handler error: ${e?.message || e}`);
            serverOnError(req, res, e);
          });
        });
        s.on('error', (e) => {
          if ((e.code === 'EADDRINUSE' || e.code === 'EACCES') && attempt < PORT_SPAN - 1) {
            attempt += 1;
            port += 1;
            try { s.close(); } catch {}
            tryListen();
            return;
          }
          lastError = String(e?.message || e);
          starting = null;
          resolve(false);
        });
        s.listen(port, '127.0.0.1', () => {
          server = s;
          runningPort = port;
          lastError = '';
          starting = null;
          log('info', `extension bridge listening on 127.0.0.1:${runningPort}`);
          emitStatus();
          resolve(true);
        });
      };
      tryListen();
    });
    return starting;
  }

  async function stop() {
    if (!server) return true;
    const s = server;
    server = null;
    runningPort = 0;
    await new Promise((resolve) => {
      try { s.close(() => resolve()); } catch { resolve(); }
      if (typeof s.closeAllConnections === 'function') {
        try { s.closeAllConnections(); } catch {}
      }
    });
    emitStatus();
    return true;
  }

  async function setEnabled(on) {
    config.enabled = Boolean(on);
    saveConfig();
    if (config.enabled) await start();
    else await stop();
    emitStatus();
    return status();
  }

  function setWhitelist(list) {
    const arr = Array.isArray(list) ? list : [];
    config.whitelist = [...new Set(arr.map((x) => cleanLine(x, 120).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean))].slice(0, 100);
    saveConfig();
    emitStatus();
    return status();
  }

  function createPairCode() {
    pair = { code: makePairCode(), expiresAt: now() + PAIR_TTL_MS, attempts: 0 };
    return { ok: true, code: pair.code, expiresAt: pair.expiresAt, ttlMs: PAIR_TTL_MS };
  }

  function revokeToken() {
    config.token = '';
    config.pairedAt = 0;
    saveConfig();
    emitStatus();
    return status();
  }

  function listInbox() {
    return { ok: true, items: inbox.slice(), count: inbox.length };
  }

  function ackInbox(ids) {
    const set = new Set(Array.isArray(ids) ? ids.map(String) : []);
    if (!set.size) return { ok: true, removed: 0, inboxCount: inbox.length };
    const before = inbox.length;
    inbox = inbox.filter((it) => !set.has(it.id));
    if (inbox.length !== before) { saveInbox(); emitStatus(); }
    return { ok: true, removed: before - inbox.length, inboxCount: inbox.length };
  }

  function removeInbox(id) {
    const before = inbox.length;
    inbox = inbox.filter((it) => it.id !== String(id || ''));
    if (inbox.length !== before) { saveInbox(); emitStatus(); }
    return { ok: true, removed: before - inbox.length, inboxCount: inbox.length };
  }

  function clearInbox() {
    const before = inbox.length;
    inbox = [];
    if (before) { saveInbox(); emitStatus(); }
    return { ok: true, removed: before, inboxCount: 0 };
  }

  async function bootstrap() {
    loadState();
    if (config.enabled) {
      try { await start(); } catch (e) { lastError = String(e?.message || e); }
    }
    return status();
  }

  function _debug() {
    return { config: { ...config }, inbox: inbox.slice(), pair: pair ? { ...pair } : null, running: Boolean(server), runningPort, lastError };
  }

  return {
    bootstrap,
    status,
    setEnabled,
    setWhitelist,
    createPairCode,
    revokeToken,
    listInbox,
    ackInbox,
    removeInbox,
    clearInbox,
    start,
    stop,
    _debug,
  };
}

module.exports = {
  createExtensionBridge,
  sanitizeCapture,
  sanitizeMatchJob,
  normalizeUrl,
  DEFAULT_PORT,
  PAIR_TTL_MS,
  MAX_INBOX,
  DEFAULT_WHITELIST,
};
