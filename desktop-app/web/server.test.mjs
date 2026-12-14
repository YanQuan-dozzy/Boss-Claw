import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdir, readFile } from 'node:fs/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { serve } from './server.mjs';
import { createServer } from 'node:http';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

// An ephemeral loopback port and one isolated directory per test.
async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'bossclaw-test-'));
  const password = randomBytes(24).toString('hex');
  let app, origin, cookie;
  async function restart() {
    if (app) await app.close();
    app = await serve({ origin: 'http://127.0.0.1', port: 0, dataDir, password });
    origin = 'http://127.0.0.1:' + app.address.port;
    cookie = '';
  }
  t.after(async () => { if (app) await app.close(); await rm(dataDir, {recursive: true, force: true}); });
  await restart();
  async function post(path, body = {}, headers = {}) {
    return fetch(origin + '/api/' + path, { method: 'POST', headers: {origin, cookie, 'Content-Type': 'application/json', 'X-BossClaw': '1', ...headers}, body: JSON.stringify(body) });
  }
  async function login() {
    const res = await post('login', { password });
    assert.equal(res.status, 200);
    const set = res.headers.get('set-cookie');
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    cookie = set.split(';')[0];
  }
  return { dataDir, post, login, restart };
}

test('the optional HTTPS proxy shares state with the main listener but has an independent login', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bossclaw-proxy-'));
  const origin = 'https://workspace.example:8446';
  const settings = { origin: 'http://127.0.0.1', port: 0, dataDir, password: randomBytes(24).toString('hex') };
  const app = await serve({ ...settings, proxy: { origin, port: 0 } });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  assert.equal(app.proxyAddress.address, '127.0.0.1');
  const primary = 'http://127.0.0.1:' + app.address.port;
  const proxy = 'http://127.0.0.1:' + app.proxyAddress.port;
  let directCookie = '', proxyCookie = '';
  async function direct(path, body = {}) {
    return fetch(primary + '/api/' + path, { method: 'POST', headers: {
      origin: primary, cookie: directCookie, 'Content-Type': 'application/json', 'X-BossClaw': '1',
    }, body: JSON.stringify(body) });
  }
  const { request } = await import('node:http');
  function viaProxy(path, body = {}) {
    return new Promise((resolve, reject) => {
      const req = request(proxy + '/api/' + path, { method: 'POST', headers: {
        host: new URL(origin).host, origin, cookie: proxyCookie, 'Content-Type': 'application/json', 'X-BossClaw': '1',
      } }, res => {
        let json = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { json += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(json) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }
  const auth = await direct('login', { password: settings.password });
  assert.equal(auth.status, 200);
  directCookie = auth.headers.get('set-cookie').split(';')[0];
  assert.equal((await viaProxy('bootstrap')).status, 401);
  const login = await viaProxy('login', { password: settings.password });
  assert.equal(login.status, 200);
  const set = login.headers['set-cookie'][0];
  assert.match(set, /; Secure/);
  assert.match(set, /HttpOnly/);
  proxyCookie = set.split(';')[0];
  const key = 'bossclaw-data';
  const value = JSON.stringify({ state: { resumeText: 'demo' }, version: 2 });
  assert.equal((await direct('state', { key, value, revision: 0 })).status, 200);
  assert.equal((await viaProxy('bootstrap')).json.items[key], value);
  assert.equal((await viaProxy('logout')).status, 200);
  assert.equal((await viaProxy('bootstrap')).status, 401);
  assert.equal((await direct('bootstrap')).status, 200);
});

test('proxy setup requires a separate HTTPS hostname and a valid port', async () => {
  for (const proxy of [
    { origin: 'http://workspace.example', port: 18446 },
    { origin: 'https://workspace.example/path', port: 18446 },
    { origin: 'https://127.0.0.1:8446', port: 18446 },
    { origin: 'https://workspace.example', port: 65536 },
  ]) {
    await assert.rejects(serve({ origin: 'http://127.0.0.1', proxy }), /HTTPS proxy origin/);
  }
});

test('a private workspace requires login, same origin and live authorization', async t => {
  const { post, login } = await fixture(t);
  for (const path of ['bootstrap', 'state', 'model', 'browser', 'analysis', 'analysis/status', 'schedule', 'backup']) assert.equal((await post(path)).status, 401);
  await login();
  assert.equal((await post('bootstrap', {}, {origin:'https://example.org'})).status, 403);
  assert.equal((await post('bootstrap', {}, {'X-BossClaw':''})).status, 415);
  const data = await (await post('bootstrap')).json();
  assert.deepEqual(data.items, {});
  assert.equal((await post('logout')).status, 200);
  assert.equal((await post('bootstrap')).status, 401);
});

test('racing writes have one winner; persistence survives restart and deletion retains a revision', async t => {
  const {post, login, restart, dataDir} = await fixture(t);
  await login();
  const key = 'bossclaw-data';
  const changes = ['one','two'].map(resumeText => ({key, revision:0, value: JSON.stringify({state:{resumeText},version:2})}));
  const responses = await Promise.all(changes.map(c => post('state',c)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200,409]);
  const winning = changes[responses.findIndex(r => r.status === 200)];
  assert.equal((await stat(join(dataDir,'state.json'))).mode & 0o777, 0o600);
  await restart();
  await login();
  const restored = await (await post('bootstrap')).json();
  assert.equal(restored.items[key], winning.value);
  assert.equal(restored.revisions[key], 1);
  assert.equal((await post('state',{key,revision:1,value:null})).status,200);
  assert.equal((await post('state',winning)).status,409);
  const after = await (await post('bootstrap')).json();
  assert.equal(after.items[key],undefined);
  assert.equal(after.revisions[key],2);
});

test('malformed writes fail without changing storage', async t => {
  const {post,login} = await fixture(t);
  await login();
  for (const change of [{key:'invalid',value:null},{key:'bossclaw-data',value:'{'},{key:'bossclaw-data',value:'[]'}]) {
    assert.equal((await post('state',{...change,revision:0})).status,400);
  }
  assert.deepEqual((await (await post('bootstrap')).json()).items,{});
});

for (const changed of ['bossclaw-data', 'bossclaw-settings-v2']) {
  test('an in-flight profile cannot overwrite new edits to ' + changed, {timeout:15000}, async t => {
    const { post, login } = await fixture(t);
    const release = Promise.withResolvers();
    const arrived = Promise.withResolvers();
    const mock = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      arrived.resolve();
      await release.promise;
      const content = JSON.stringify({summary:'测试工程师，从事软件开发和交付工作', primaryDirections:['软件工程师'],
        facts:{skills:['TypeScript']}, hardConstraints:{}, searchKeywords:['软件开发']});
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    });
    await new Promise(resolve => mock.listen(0,'127.0.0.1',resolve));
    const env = { BOSSCLAW_LLM_BASE_URL:'http://127.0.0.1:' + mock.address().port + '/v1',
      BOSSCLAW_LLM_API_KEY:randomBytes(20).toString('hex'), BOSSCLAW_LLM_MODEL:'fixture' };
    const original = Object.fromEntries(Object.keys(env).map(k => [k,process.env[k]]));
    Object.assign(process.env, env);
    t.after(() => {
      release.resolve();
      mock.close();
      for (const [k,v] of Object.entries(original)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    });
    await login();
    const key = 'bossclaw-data';
    const value = JSON.stringify({state:{resumeText:'测试候选人，软件工程师。工作经历包括前后端研发、交付和工程质量改进，熟悉 TypeScript、React、Node.js。'},version:2});
    assert.equal((await post('state',{key,revision:0,value})).status,200);
    const call = await post('analysis',{kind:'profile',revision:1});
    assert.equal(call.status,202);
    const {task} = await call.json();
    await Promise.race([arrived.promise,delay(5000,null,{ref:false}).then(()=>{ throw Error('No model request'); })]);
    assert.equal((await post('analysis',{kind:'profile',revision:1})).status,409);
    const newer = JSON.stringify({state:changed===key ? {resumeText:'new data'} : {config:{salary:'不限'}}});
    assert.equal((await post('state',{key:changed,revision:changed===key?1:0,value:newer})).status,200);
    release.resolve();
    let record;
    for (let n=0;n<100;n++) {
      record = (await (await post('analysis/status',{id:task.id})).json()).task;
      if (record.state !== 'running') break;
      await delay(40);
    }
    assert.equal(record.error,'stale');
    const snap = await (await post('bootstrap')).json();
    assert.equal(snap.items[changed],newer);
    assert.equal(snap.items[key],changed===key?newer:value);
  });
}

test('damaged private state is never silently replaced', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bossclaw-broken-'));
  t.after(() => rm(dir,{force:true,recursive:true}));
  await writeFile(join(dir, 'state.json'), '{');
  await assert.rejects(serve({origin:'http://127.0.0.1', dataDir:dir, port:0, password:randomBytes(20).toString('hex')}));
});

test('static assets are compressed, immutably cached and revalidate with an ETag', async t => {
  const dist = fileURLToPath(new URL('../dist-web/', import.meta.url));
  const names = (await readdir(join(dist, 'assets')).catch(() => [])).filter(name => name.endsWith('.js'));
  if (!names.length) return t.skip('run npm run build:web first');
  const sizes = await Promise.all(names.map(async name => (await stat(join(dist, 'assets', name))).size));
  const bundle = names[sizes.indexOf(Math.max(...sizes))];
  assert.ok(Math.max(...sizes) > 100_000, 'largest bundle should be sizeable');
  const { dataDir } = await fixture(t);
  const app = await serve({ origin: 'http://127.0.0.1', port: 0, dataDir, password: randomBytes(20).toString('hex') });
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.address.port;
  const raw = await readFile(join(dist, 'assets', bundle));

  const page = await fetch(base + '/', { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('content-encoding'), 'br', 'index.html must be compressed');
  await page.text();

  // fetch() transparently decodes, so raw bytes are read over http for the size checks.
  const rawGet = (path, headers) => new Promise((resolve, reject) => {
    http.get(base + path, { headers }, res => {
      const parts = [];
      res.on('data', chunk => parts.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });

  const asset = await rawGet('/assets/' + bundle, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['content-encoding'], 'br');
  assert.equal(asset.headers.vary, 'Accept-Encoding');
  assert.match(asset.headers['cache-control'], /immutable/);
  assert.ok(asset.body.length < raw.length / 3, 'largest bundle should compress to under a third');
  assert.deepEqual(brotliDecompressSync(asset.body), raw);

  const gz = await rawGet('/assets/' + bundle, { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(gunzipSync(gz.body), raw);

  const plain = await rawGet('/assets/' + bundle, {});
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(Number(plain.headers['content-length']), raw.length);
  assert.deepEqual(plain.body, raw);

  const etag = asset.headers.etag;
  const cached = await rawGet('/assets/' + bundle, { 'If-None-Match': etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
  assert.equal((await rawGet('/assets/' + bundle, { 'If-None-Match': '"stale"' })).status, 200);
});

test('a password shorter than the 8 character floor is refused', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bossclaw-short-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const weak of ['', '1234567', 'abc']) {
    await assert.rejects(
      serve({ origin: 'http://127.0.0.1', port: 0, dataDir, password: weak }),
      /8\+ characters/,
      `expected ${JSON.stringify(weak)} to be refused`,
    );
  }
});
