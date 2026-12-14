import { createServer } from 'node:http';
import { createServer as createTLS } from 'node:https';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { modelAction } from './model.mjs';
import { createAnalysisQueue } from './analysis.mjs';
import { createSchedules } from './schedule.mjs';
import { createActions, listenLocal } from './local-control.mjs';

const root = fileURLToPath(new URL('../dist-web/', import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp' };
const digest = s => createHash('sha256').update(s).digest();
const fail = status => Object.assign(new Error('Request rejected'), { status });

// Hashed bundle names are immutable, so they are cached by the browser forever.
// Everything else (index.html, API replies) stays no-store so a deploy applies at once.
const compressible = new Set(['.html', '.js', '.css', '.svg']);
const assets = new Map();
async function asset(name) {
  const info = await stat(join(root, name));
  const cached = assets.get(name);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached;
  const body = await readFile(join(root, name));
  const entry = { size: info.size, mtimeMs: info.mtimeMs, body,
    etag: '"' + digest(body).toString('hex').slice(0, 32) + '"' };
  if (compressible.has(extname(name))) {
    // Quality 9 is within 9% of quality 11 for a fraction of the CPU time, so a cold
    // cache stays responsive; the warm-up below hides even that.
    entry.gzip = gzipSync(body, { level: 9 });
    entry.br = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
  }
  // A deploy adds new hashed names; bound the cache instead of growing silently.
  if (assets.size >= 128) assets.clear();
  assets.set(name, entry);
  return entry;
}

async function json(req, limit) {
  if (req.headers['x-bossclaw'] !== '1' || req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail(415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* invalid JSON */ }
  throw fail(400);
}

function storage(dir) {
  const worker = new Worker(new URL('./state.mjs', import.meta.url), { workerData: dir, env: {} });
  const pending = new Map();
  let seq = 0, offline = false;
  worker.on('message', ({ id, result }) => { pending.get(id)?.(result); pending.delete(id); });
  worker.on('error', () => console.error('State worker failed; refusing writes'));
  worker.on('exit', () => {
    offline = true;
    for (const finish of pending.values()) finish({ status: 503 });
    pending.clear();
  });
  return {
    request(change) {
      if (offline || pending.size >= 16) throw fail(503);
      return new Promise(done => {
        pending.set(++seq, done);
        worker.postMessage({ id: seq, change });
      });
    },
    stop: () => worker.terminate(),
  };
}

export async function serve({ origin, dataDir, password, host = '127.0.0.1', port = 18445, tls, localControl = false, proxy }) {
  const base = new URL(origin);
  if (base.origin !== origin || (!['127.0.0.1', 'localhost'].includes(base.hostname) && base.protocol !== 'https:')) throw Error('Invalid public origin');
  // A local reverse proxy can serve a second HTTPS origin without opening
  // another database or accepting arbitrary forwarded host headers.
  let proxyBase;
  if (proxy) {
    proxyBase = new URL(proxy.origin);
    if (proxyBase.protocol !== 'https:' || proxyBase.origin !== proxy.origin ||
        proxyBase.hostname === base.hostname || !Number.isInteger(proxy.port) || proxy.port < 0 || proxy.port > 65535) {
      throw Error('Expected a distinct HTTPS proxy origin and loopback port');
    }
  }
  if (!tls && host !== '127.0.0.1') throw Error('Non-local binds require TLS');
  if (!password || password.length < 8) throw Error('Set a web password (8+ characters)');
  const secret = digest(password);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if ((await stat(dataDir)).mode & 0o077) throw Error('Private data directory required (chmod 700)');
  const db = storage(dataDir);
  const analysis = createAnalysisQueue(db);
  let schedules, closeControl;
  const sessions = new Map();

  let attempts = [], modelInFlight = 0, browser;
  async function handle(site, req, res) {
    const secure = site.protocol === 'https:';
    const cookieName = secure ? '__Host-bossclaw' : 'bossclaw-local';
    const cookie = value => cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Strict' +
      (secure ? '; Secure' : '') + (value ? '' : '; Max-Age=0');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const reply = (status, obj = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.headers.host !== site.host || (req.headers.origin && req.headers.origin !== site.origin)) throw fail(403);
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && (path === '/' || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path))) {
        const file = path === '/' ? 'index.html' : path.slice(1);
        if (!mime[extname(file)]) throw fail(404);
        const entry = await asset(file);
        res.setHeader('Cache-Control', path === '/' ? 'no-store' : 'public, max-age=31536000, immutable');
        res.setHeader('ETag', entry.etag);
        res.setHeader('Vary', 'Accept-Encoding');
        if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304); return res.end(); }
        const accept = String(req.headers['accept-encoding'] || '');
        const encoding = entry.br && /\bbr\b/.test(accept) ? 'br' : entry.gzip && /\bgzip\b/.test(accept) ? 'gzip' : '';
        if (encoding) res.setHeader('Content-Encoding', encoding);
        res.writeHead(200, { 'Content-Type': mime[extname(file)], 'Content-Length': (encoding === 'br' ? entry.br : encoding === 'gzip' ? entry.gzip : entry.body).length });
        return res.end(encoding === 'br' ? entry.br : encoding === 'gzip' ? entry.gzip : entry.body);
      }
      if (req.method !== 'POST' || !path.startsWith('/api/')) throw fail(404);
      if (req.headers.origin !== site.origin) throw fail(403);
      const now = Date.now();
      for (const [k, entry] of sessions) if (entry.expires <= now) sessions.delete(k);
      if (path === '/api/login') {
        const body = await json(req, 2048);
        attempts = attempts.filter(t => t > now - 60000);
        if (attempts.length >= 10) throw fail(429);
        if (typeof body.password !== 'string' || !timingSafeEqual(secret, digest(body.password))) {
          attempts.push(now);
          throw fail(401);
        }
        const token = randomBytes(32).toString('base64url');
        if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
        sessions.set(token, { site, expires: now + 7 * 24 * 3600000 });
        res.setHeader('Set-Cookie', cookie(token));
        return reply(200);
      }
      const token = req.headers.cookie?.split(/;\s*/).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      if (!token || sessions.get(token)?.site !== site) throw fail(401);
      const body = await json(req, path === '/api/state' ? 16 << 20 : path === '/api/model' ? 8 << 20 : path === '/api/analysis' ? 128 << 10 : 16384);
      switch (path) {
        case '/api/logout':
          sessions.delete(token);
          if (sessions.size === 0) await browser?.closeBrowser();
          res.setHeader('Set-Cookie', cookie(''));
          return reply(200);
        case '/api/bootstrap': {
          const result = await db.request(null);
          const env = process.env;
          const model = env.BOSSCLAW_LLM_BASE_URL && env.BOSSCLAW_LLM_API_KEY ? env.BOSSCLAW_LLM_MODEL : '';
          return reply(result.status, { ...result, model, task: analysis.current(), context: Number(env.BOSSCLAW_LLM_CONTEXT) || 128000 });
        }
        case '/api/schedule': {
          if (!Object.keys(body).length) return reply(200, schedules.view());
          const result = await schedules.update(body);
          return reply(result.status, result);
        }
        case '/api/backup': {
          return reply(200, await schedules.backup());
        }
        case '/api/analysis': {
          const result = await analysis.submit(body);
          return reply(result.status, result);
        }
        case '/api/analysis/status': {
          const task = analysis.status(body.id);
          return reply(task ? 200 : 404, { task });
        }
        case '/api/state': {
          const result = await db.request(body);
          return reply(result.status, result);
        }
        case '/api/model': {
          if (modelInFlight >= 4) throw fail(429);
          modelInFlight++;
          try {
            const result = await modelAction(body);
            return reply(result.error?.status || 200, result);
          } finally { modelInFlight--; }
        }
        case '/api/browser': {
          browser ??= await import('./browser.mjs');
          return reply(200, await browser.browserAction(body, { dataDir }));
        }
        default: throw fail(404);
      }
    } catch (err) {
      reply(err.code === 'ENOENT' ? 404 : err.status || 500);
    }
  }
  const primary = handle.bind(null, base);
  const app = tls ? createTLS(tls, primary) : createServer(primary);
  const loopback = proxyBase && createServer(handle.bind(null, proxyBase));
  const close = async () => {
    await Promise.all([app, loopback].filter(s => s?.listening).map(s => new Promise(done => s.close(done))));
    await closeControl?.();
    await browser?.closeBrowser();
    await schedules?.stop();
    await db.stop();
  };
  try {
    if ((await db.request(null)).status !== 200) throw Error('Cannot open state');
    schedules = await createSchedules({dataDir, db, analysis});
    await new Promise((ok, bad) => app.once('error', bad).listen(port, host, ok));
    if (port === 0 && base.origin === 'http://127.0.0.1') {
      base.port = String(app.address().port);
    }
    if (loopback) {
      await new Promise((ok, bad) => loopback.once('error', bad).listen(proxy.port, '127.0.0.1', ok));
    }
    if (localControl) closeControl = await listenLocal(dataDir, createActions(db, analysis, schedules));
    schedules.start();
    // Precompress the current bundle so the first visitor never waits on it.
    void (async () => {
      const names = await readdir(root, { recursive: true }).catch(() => []);
      for (const name of names.filter(n => compressible.has(extname(n))).slice(0, 128)) {
        await asset(name).catch(() => {});
      }
    })();
  } catch (e) { await close(); throw e; }
  return { close, address: app.address(), proxyAddress: loopback?.address() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const port = Number(env.BOSSCLAW_PORT || 18445);
  const proxyPort = env.BOSSCLAW_PROXY_PORT;
  const proxyOrigin = env.BOSSCLAW_PROXY_ORIGIN;
  if ((proxyPort || proxyOrigin) && (!proxyOrigin || !/^[1-9][0-9]{0,4}$/.test(proxyPort))) {
    throw Error('Set both BOSSCLAW_PROXY_PORT and BOSSCLAW_PROXY_ORIGIN');
  }
  const server = await serve({
    proxy: proxyOrigin ? { origin: proxyOrigin, port: Number(proxyPort) } : undefined,
    host: env.BOSSCLAW_HOST, port, localControl: env.BOSSCLAW_WEB_MCP === '1',
    origin: env.BOSSCLAW_ORIGIN || 'http://127.0.0.1:' + port,
    dataDir: resolve(env.BOSSCLAW_DATA_DIR || join(homedir(), '.bossclaw-web')),
    password: (await readFile(env.BOSSCLAW_PASSWORD_FILE, 'utf8')).trimEnd(),
    tls: env.BOSSCLAW_CERT ? { cert: await readFile(env.BOSSCLAW_CERT), key: await readFile(env.BOSSCLAW_KEY) } : undefined,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.close());
}
