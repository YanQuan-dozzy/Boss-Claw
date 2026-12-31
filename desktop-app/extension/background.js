// BossClaw 浏览器扩展 · service worker（MV3）
//
// 采集库、资料和网申记录保存在本机。桌面端配对后同步单条详情；
// 只有用户主动调用 AI 时才访问选定的模型接口。网申按需注入，不提交。
importScripts('localStore.js', 'localMatch.js', 'qaBank.js', 'ai.js', 'settings.js');

const DEFAULT_PORT = 17651;
const PORT_RANGE = 10;
const K_TOKEN = 'bc_token';
const K_PORT = 'bc_port';
const K_LAST = 'bc_last_capture';
const K_JOBS = 'bc_jobs';
const K_PROFILE = 'bc_profile';
const K_AI = 'bc_ai';
const K_HISTORY = 'bc_af_history';
const K_SETTINGS = 'bc_settings';

const localStore = globalThis.BossClawLocalStore;
const localMatch = globalThis.BossClawLocalMatch;
const ai = globalThis.BossClawAi;
const settingsApi = globalThis.BossClawSettings;

async function loadAiConfig() {
  const st = await storageGet([K_AI]);
  return ai ? ai.normalizeAiConfig(st[K_AI]) : { provider: 'custom', baseUrl: '', apiKey: '', model: '', customSkill: '' };
}

async function loadSettings() {
  const st = await storageGet([K_SETTINGS]);
  if (settingsApi) return settingsApi.normalizeSettings(st[K_SETTINGS]);
  return { version: 1, preference: {}, match: {}, records: { maxJobs: localStore ? localStore.MAX_JOBS : 300 } };
}

/** 统一的 OpenAI 兼容 chat/completions 调用（45s 超时；错误码不包含 key / 响应体敏感内容）。 */
async function aiChat(cfg, messages, opts) {
  if (!ai) return { ok: false, error: 'ai_module_missing' };
  const c = ai.normalizeAiConfig(cfg);
  const ready = ai.configReady(c);
  if (!ready.ok) return { ok: false, error: ready.error };
  const url = ai.chatCompletionsUrl(c.baseUrl);
  if (!ai.isHttpUrl(url)) return { ok: false, error: 'ai_base_url' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (c.apiKey) headers.authorization = 'Bearer ' + c.apiKey;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(ai.buildChatBody(c, messages, opts || {})),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok) {
      let err = 'ai_http_' + res.status;
      if (res.status === 401 || res.status === 403) err = 'ai_auth';
      else if (res.status === 404) err = 'ai_not_found';
      else if (res.status === 429) err = 'ai_rate_limit';
      return { ok: false, error: err };
    }
    const content = ai.extractChatContent(json);
    if (!content) return { ok: false, error: 'ai_empty' };
    return { ok: true, content };
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, error: 'ai_timeout' };
    return { ok: false, error: 'ai_network' };
  } finally {
    clearTimeout(timer);
  }
}

let cachedBase = '';

async function loadJobs() {
  const st = await storageGet([K_JOBS]);
  const list = st[K_JOBS];
  return Array.isArray(list) ? list.filter((x) => x && typeof x === 'object' && typeof x.id === 'string') : [];
}

async function saveJobs(list) {
  await storageSet({ [K_JOBS]: Array.isArray(list) ? list : [] });
  updateBadge(list);
}

async function loadProfile() {
  const st = await storageGet([K_PROFILE]);
  const p = st[K_PROFILE];
  const base = { skills: '', years: '', city: '', degree: '', direction: '', resumeText: '', name: '', phone: '', email: '', gender: '', birthday: '', school: '', major: '', graduationDate: '', workYears: '', currentCompany: '', currentTitle: '', qa: [] };
  if (!p || typeof p !== 'object') {
    base.qa = globalThis.BossClawQaBank ? globalThis.BossClawQaBank.defaults() : [];
    return base;
  }
  const merged = { ...base, ...p };
  merged.qa = globalThis.BossClawQaBank ? globalThis.BossClawQaBank.normalizeBank(p.qa) : [];
  return merged;
}

function updateBadge(list) {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    const arr = Array.isArray(list) ? list : [];
    const fresh = arr.filter((it) => it && (it.status || 'new') === 'new').length;
    chrome.action.setBadgeText({ text: fresh ? String(fresh > 99 ? '99+' : fresh) : '' });
    if (chrome.action.setBadgeBackgroundColor) chrome.action.setBadgeBackgroundColor({ color: '#087f75' });
  } catch {
    /* 非 Chrome / 老版本忽略 */
  }
}

function isLocalBase(base) {
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(String(base || ''));
}

async function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

async function storageSet(obj) {
  try { await chrome.storage.local.set(obj); }
  catch { throw new Error('storage_error'); }
}

async function storageRemove(keys) {
  try { await chrome.storage.local.remove(keys); }
  catch { throw new Error('storage_error'); }
}

async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 6000);
  try {
    return await fetch(url, { ...(opts || {}), signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function pingBase(base) {
  try {
    const res = await fetchWithTimeout(base + '/ext/v1/ping', { method: 'GET' }, 2500);
    if (!res.ok) return false;
    const j = await res.json();
    return Boolean(j && j.ok && j.app === 'BossClaw');
  } catch {
    return false;
  }
}

/** 解析本机桥地址：优先上一次成功地址 → 设置端口 → 默认端口向后探测最多 10 个。 */
async function resolveBase(force) {
  if (cachedBase && !force) return cachedBase;
  const saved = await storageGet([K_PORT]);
  const startPort = Number(saved[K_PORT]) >= 1024 && Number(saved[K_PORT]) <= 65535 ? Number(saved[K_PORT]) : DEFAULT_PORT;
  const candidates = [];
  if (saved[K_PORT]) candidates.push(`http://127.0.0.1:${startPort}`);
  for (let i = 0; i < PORT_RANGE && startPort + i <= 65535; i += 1) {
    const b = `http://127.0.0.1:${startPort + i}`;
    if (!candidates.includes(b)) candidates.push(b);
  }
  for (const base of candidates) {
    if (!isLocalBase(base)) continue;
    if (await pingBase(base)) {
      cachedBase = base;
      return base;
    }
  }
  cachedBase = '';
  return '';
}

async function apiPost(path, body, useToken, expectedToken) {
  const base = await resolveBase(false);
  if (!base) return { ok: false, error: 'bridge_offline' };
  const headers = { 'content-type': 'application/json' };
  if (useToken) {
    const st = await storageGet([K_TOKEN]);
    if (!st[K_TOKEN]) return { ok: false, error: 'unpaired' };
    if (expectedToken && expectedToken !== st[K_TOKEN]) return { ok: false, error: 'unpaired' };
    headers['x-bossclaw-token'] = st[K_TOKEN];
  }
  try {
    const res = await fetchWithTimeout(base + path, { method: 'POST', headers, body: JSON.stringify(body || {}) }, 12000);
    const j = await res.json().catch(() => ({}));
    return { ...j, ok: Boolean(j && j.ok), status: res.status };
  } catch {
    cachedBase = '';
    return { ok: false, error: 'bridge_offline' };
  }
}

async function apiGet(path) {
  const base = await resolveBase(false);
  if (!base) return { ok: false, error: 'bridge_offline' };
  const st = await storageGet([K_TOKEN]);
  const headers = {};
  if (st[K_TOKEN]) headers['x-bossclaw-token'] = st[K_TOKEN];
  try {
    const res = await fetchWithTimeout(base + path, { method: 'GET', headers }, 6000);
    const j = await res.json().catch(() => ({}));
    return { ...j, ok: Boolean(j && j.ok), status: res.status };
  } catch {
    cachedBase = '';
    return { ok: false, error: 'bridge_offline' };
  }
}

async function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve((tabs && tabs[0]) || null);
    });
  });
}

/** 注入 content script（幂等：脚本自身有重复注入守卫）。 */
async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/** 注入列表页扫描脚本（只读；仅在用户点「采集本页列表」时注入）。 */
async function ensureListScan(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['listParse.js', 'listScan.js'] });
    return true;
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/** 注入网申辅助脚本（A2，只在用户点「扫描/填入」时按需注入；与只读采集的 content.js 分开）。 */
async function ensureAutofill(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['fillProfile.js', 'autofill.js'] });
    return true;
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

async function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message || 'tab_unreachable' });
          return;
        }
        resolve(resp || { ok: false, error: 'no_response' });
      });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

// 同一后台可能同时收到多个侧栏和网页的消息。顺序执行采集库的读改写，避免后写覆盖跟进或状态。
const jobWrites = new Set([
  'CAPTURE', 'LINK_JOB', 'LOCAL_EDIT', 'LOCAL_TRACK', 'LOCAL_SET_STATUS', 'LOCAL_REMOVE', 'LS_SCAN',
  'LOCAL_IMPORT_JSON', 'LOCAL_WIPE', 'LOCAL_CLEAR', 'PAGE_APPLY_SIGNAL',
]);
let jobQueue = Promise.resolve();
function enqueueJobs(action) {
  const result = jobQueue.then(action);
  jobQueue = result.catch(() => {});
  return result;
}

// 网络等待不占采集库写锁。只传已经由 /capture 关联的岗位，未修改的记录只发送链接、标识和版本。
let syncInFlight;
async function exchangeTracking(port) {
  const st = await storageGet([K_TOKEN, K_PORT]);
  const token = st[K_TOKEN];
  if (!token) return { ok: false, error: 'unpaired' };
  const records = (await loadJobs()).filter(it => it.bridgeId && it.syncedAt && localStore.normalizeUrl(it.url));
  if (!records.length) return { ok: true, total: 0, missing: 0 };
  if (!cachedBase) {
    const lastPort = port || st[K_PORT] || DEFAULT_PORT;
    if (!Number.isInteger(lastPort) || lastPort < 1024 || lastPort > 65535) return { ok: false, error: 'bad_port' };
    const base = 'http://127.0.0.1:' + lastPort;
    if (!await pingBase(base)) return { ok: false, error: 'bridge_offline' };
    cachedBase = base;
  }
  const received = new Map();
  let missing = 0;
  let error = '';
  const batches = [];
  // 留足多字节文本空间，避免超过本机桥 512 KB 限制。
  let items = [];
  let bytes = 0;
  for (const rec of records) {
    const request = localStore.syncRequest(rec);
    const size = JSON.stringify(request).length * 3 + 1;
    if (items.length >= 50 || bytes + size > 480000) {
      if (items.length) batches.push(items);
      items = [];
      bytes = 0;
    }
    items.push(request);
    bytes += size;
  }
  if (items.length) batches.push(items);
  for (const batch of batches) {
    const r = await apiPost('/ext/v1/sync', { items: batch }, true, token);
    if (r.status === 401 && (await storageGet([K_TOKEN]))[K_TOKEN] === token) await storageRemove([K_TOKEN]);
    if (!r.ok || !Array.isArray(r.items) || r.items.length !== batch.length) {
      error = r.status === 404 ? 'sync_unsupported' : r.error || 'sync_unavailable';
      break;
    }
    for (const reply of r.items) {
      if (reply.missing) missing++;
      received.set(reply.id, reply);
    }
  }
  if (received.size) {
    await enqueueJobs(async () => {
      if ((await storageGet([K_TOKEN]))[K_TOKEN] !== token) return;
      const sent = new Map(records.map(x => [x.id, x]));
      const current = await loadJobs();
      const next = current.map(job => {
        const before = sent.get(job.id);
        return before ? localStore.applySyncReply(job, before, received.get(before.bridgeId)) : job;
      });
      if (next.some((item, i) => item !== current[i])) await saveJobs(next);
    });
  }
  return { ok: !error, error, total: received.size, missing };
}

function syncTracking(port) {
  if (!syncInFlight) syncInFlight = exchangeTracking(port).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

function handleMessage(msg) {
  if (msg?.type === 'SYNC_TRACKING') return syncTracking(msg.port);
  if (!jobWrites.has(msg?.type)) return dispatchMessage(msg);
  const write = enqueueJobs(() => dispatchMessage(msg));
  // 已投信号也可能在侧栏已关闭时到达，保持消息通道直到本次尝试结束。
  if (msg.type === 'PAGE_APPLY_SIGNAL') return write.then(async result => {
    if (result.marked) await syncTracking().catch(() => {});
    return result;
  });
  return write;
}

async function dispatchMessage(msg) {
  const type = String((msg && msg.type) || '');
  // MV3 后台休眠会丢失内存缓存。仅在侧栏已配对且连通过时复查那一个本机端口。
  if ((type === 'MATCH' || type === 'CAPTURE') && !cachedBase &&
      Number.isInteger(msg.bridgePort) && msg.bridgePort >= 1024 && msg.bridgePort <= 65535) {
    const base = 'http://127.0.0.1:' + msg.bridgePort;
    if (await pingBase(base)) cachedBase = base;
  }
  if (type === 'PING') {
    const st = await storageGet([K_TOKEN, K_PORT]);
    const base = msg.pairedOnly && !st[K_TOKEN] ? '' : await resolveBase(true);
    if (base && st[K_TOKEN]) {
      const auth = await apiGet('/ext/v1/status');
      if (auth.status === 401) {
        await storageRemove([K_TOKEN]);
        delete st[K_TOKEN];
      }
    }
    return {
      ok: Boolean(base),
      connected: Boolean(base),
      base,
      tokenSet: Boolean(st[K_TOKEN]),
      port: base ? Number(new URL(base).port) : st[K_PORT] || DEFAULT_PORT,
    };
  }
  if (type === 'PAIR') {
    const code = String((msg && msg.code) || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6,10}$/.test(code)) return { ok: false, error: 'bad_code' };
    const r = await apiPost('/ext/v1/pair', { code }, false);
    if (r.ok && typeof r.token === 'string') {
      await storageSet({ [K_TOKEN]: r.token });
      return { ok: true };
    }
    return { ok: false, error: r.error || 'pair_failed' };
  }
  if (type === 'UNPAIR') {
    await storageRemove([K_TOKEN]);
    return { ok: true };
  }
  if (type === 'SET_PORT') {
    const port = Number(msg.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, error: 'bad_port' };
    cachedBase = '';
    await storageSet({ [K_PORT]: port });
    return { ok: true };
  }
  if (type === 'INJECT_EXTRACT') {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureContentScript(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    const r = await sendToTab(tab.id, { type: 'EXTRACT_JOB' });
    return { ...r, tabId: tab.id };
  }
  if (type === 'INJECT_PICK') {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureContentScript(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    const r = await sendToTab(tab.id, { type: 'PICK_JD' });
    return { ...r, tabId: tab.id };
  }
  if (type === 'LINK_JOB') {
    const record = (await loadJobs()).find(it => it.id === msg.id);
    if (!record) return { ok: false, error: 'missing_job' };
    if (!localStore.normalizeUrl(record.url)) return { ok: false, error: 'bad_url' };
    // 显式关联历史岗位，按字段白名单采集，跟踪信息走独立通道。
    const { job, url, pageTitle, extract } = record;
    return dispatchMessage({ type: 'CAPTURE', payload: { job, url, pageTitle, extract }, bridgePort: msg.bridgePort });
  }
  if (type === 'CAPTURE') {
    // 独立模式优先：先落扩展本机存储（不依赖桌面端，断网/未配对也能用），再按需同步到 BossClaw。
    const payload = msg.payload || {};
    const now = Date.now();
    const record = localStore.makeJobRecord(payload, { now, source: 'local' });
    if (!record.job.title) return { ok: false, error: 'missing_title' };
    if (record.job.description.length < 20) return { ok: false, error: 'description_too_short' };
    record.incomplete = localStore.isIncomplete(record);
    const jobs = await loadJobs();
    const settings = await loadSettings();
    const up = localStore.upsertJob(jobs, record, { merge: true, maxJobs: settings.records.maxJobs });
    if (!up.duplicate || up.updated) await saveJobs(up.list);
    updateBadge(up.list);

    let bridge = { sent: false };
    const st = await storageGet([K_TOKEN]);
    // 只有上一次 PING 确认过本机桥可达（cachedBase 有值）才尝试同步；未连接时不做端口扫描，保证采集秒回
    if (st[K_TOKEN] && cachedBase) {
      const r = await apiPost('/ext/v1/capture', payload, true);
      if (r.ok) {
        bridge = { sent: true, id: r.id, duplicate: Boolean(r.duplicate) };
        // 记录已同步到桌面端（本地仍保留）
        const cur = await loadJobs();
        const synced = cur.map((it) => (it.id === up.record.id ? { ...it, syncedAt: now, bridgeId: r.id, syncRevision: 0, syncMissing: false } : it));
        await saveJobs(synced);
      } else if (r.status === 401) {
        await storageRemove([K_TOKEN]);
        bridge = { sent: false, error: 'unauthorized' };
      } else {
        bridge = { sent: false, error: r.error || 'bridge_offline' };
      }
    } else {
      bridge = { sent: false, unpaired: !st[K_TOKEN] ? true : false, offline: Boolean(st[K_TOKEN]) };
    }
    if (!up.duplicate) await storageSet({ [K_LAST]: { at: now, id: up.record.id } });
    return { ok: true, id: up.record.id, duplicate: up.duplicate, updated: up.updated, bridge };
  }
  if (type === 'LOCAL_LIST') {
    const jobs = await loadJobs();
    return { ok: true, jobs, stats: localStore.statsOf(jobs), settings: await loadSettings() };
  }
  if (type === 'SETTINGS_GET') {
    return { ok: true, settings: await loadSettings() };
  }
  if (type === 'SETTINGS_SET') {
    if (!settingsApi) return { ok: false, error: 'settings_module_missing' };
    const clean = settingsApi.normalizeSettings(msg.settings);
    await storageSet({ [K_SETTINGS]: clean });
    return { ok: true, settings: clean };
  }
  if (type === 'SETTINGS_RESET') {
    await storageRemove([K_SETTINGS]);
    return { ok: true, settings: await loadSettings() };
  }
  if (type === 'DIAGNOSE_PAGE') {
    // 当前页面采集诊断（只读：不写库、不保存）。
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureContentScript(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    const r = await sendToTab(tab.id, { type: 'EXTRACT_JOB' });
    if (!r || !r.ok) return r && r.error ? r : { ok: false, error: 'extract_failed' };
    const p = r.payload || {};
    const j = p.job || {};
    const ex = p.extract || {};
    let host = '';
    try { host = new URL(p.url || '').hostname; } catch { host = ''; }
    const platform = String(j.platform || '');
    return {
      ok: true,
      report: {
        host,
        platform,
        method: String(ex.method || ''),
        confidence: Number(ex.confidence) || 0,
        title: String(j.title || ''),
        company: String(j.company || ''),
        descLen: String(j.description || '').length,
        hasSalary: Boolean(j.salary),
        hasLocation: Boolean(j.location),
        listCapable: ['boss', 'liepin', 'zhaopin', 'job51'].includes(platform),
      },
    };
  }
  if (type === 'LOCAL_TRACK') {
    const r = localStore.setJobTracking(await loadJobs(), msg.id, msg.patch);
    if (!r.ok) return r;
    await saveJobs(r.list);
    return { ok: true };
  }
  if (type === 'LOCAL_EDIT') {
    const jobs = await loadJobs();
    const index = jobs.findIndex(it => it.id === msg.id);
    if (index < 0) return { ok: false, error: 'missing_job' };
    const current = jobs[index];
    if (current.editedAt !== msg.editedAt) return { ok: false, error: 'stale_job' };
    const { job } = localStore.makeJobRecord({ job: { ...msg.job, platform: current.job.platform, site: current.job.site } });
    if (!job.title) return { ok: false, error: 'missing_title' };
    if (job.description.length < 20) return { ok: false, error: 'description_too_short' };
    const editedAt = Date.now();
    jobs[index] = { ...current, job, editedAt, incomplete: false };
    await saveJobs(jobs);
    return { ok: true, editedAt };
  }
  if (type === 'LOCAL_SET_STATUS') {
    const jobs = await loadJobs();
    const r = localStore.setJobStatus(jobs, String(msg.id || ''), String(msg.status || 'new'));
    if (r.changed) await saveJobs(r.list);
    return { ok: true, changed: r.changed, stats: localStore.statsOf(r.list) };
  }
  if (type === 'LOCAL_REMOVE') {
    const jobs = await loadJobs();
    const r = localStore.removeJob(jobs, String(msg.id || ''));
    if (r.removed) await saveJobs(r.list);
    return { ok: true, removed: r.removed, stats: localStore.statsOf(r.list) };
  }
  if (type === 'LS_SCAN') {
    // 列表页批量采集：只读取页面上的岗位详情链接（URL + 标题），入库标记「待补 JD」，不打详情请求、不翻页
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureListScan(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    const r = await sendToTab(tab.id, { type: 'LS_SCAN' });
    if (!r || !r.ok) return r && r.error ? r : { ok: false, error: 'scan_failed' };
    const items = Array.isArray(r.items) ? r.items : [];
    let jobs = await loadJobs();
    let added = 0;
    let merged = 0;
    const now = Date.now();
    const settings = await loadSettings();
    const maxJobs = settings.records.maxJobs;
    for (const it of items.slice(0, 200)) {
      const rec = localStore.makeJobRecord({
        url: it.url,
        pageTitle: r.pageTitle || '',
        job: { title: it.title || '', platform: r.platform || '', description: '' },
        extract: { method: 'page', confidence: 0 },
      }, { now, source: 'local' });
      if (!rec.url) continue;
      if (!rec.job.title) rec.job.title = '（未识别标题）';
      rec.incomplete = true;
      const up = localStore.upsertJob(jobs, rec, { merge: true, maxJobs });
      jobs = up.list;
      if (!up.duplicate) added += 1;
      else if (up.updated) merged += 1;
    }
    if (added || merged) await saveJobs(jobs);
    updateBadge(jobs);
    return { ok: true, platform: r.platform || '', found: items.length, added, merged, total: jobs.length };
  }
  if (type === 'LOCAL_IMPORT_JSON') {
    const jobs = await loadJobs();
    const settings = await loadSettings();
    const r = localStore.importJobsJson(jobs, msg.text || '', { maxJobs: settings.records.maxJobs });
    if (!r.ok) return { ok: false, error: r.error || 'invalid_json', total: jobs.length };
    if (r.added || r.merged) await saveJobs(r.list);
    updateBadge(r.list);
    return { ok: true, added: r.added, merged: r.merged, invalid: r.invalid, skipped: r.skipped, total: r.list.length };
  }
  if (type === 'LOCAL_WIPE') {
    // 一键清除本机全部数据（采集记录 / 本地资料与问答库 / AI 配置 / 网申开关 / 独立设置）
    await storageRemove([K_JOBS, K_PROFILE, K_AI, K_HISTORY, K_LAST, 'bc_af_enabled', K_SETTINGS]);
    updateBadge([]);
    return { ok: true };
  }
  if (type === 'LOCAL_CLEAR') {
    await saveJobs(localStore.clearJobs());
    return { ok: true };
  }
  if (type === 'AF_HISTORY') {
    const st = await storageGet([K_HISTORY]);
    return { ok: true, entries: st[K_HISTORY] || [] };
  }
  if (type === 'AF_HISTORY_CLEAR') {
    await storageRemove([K_HISTORY]);
    return { ok: true };
  }
  if (type === 'AF_SCAN' || type === 'AF_FILL') {
    const st = await storageGet(['bc_af_enabled']);
    if (!st.bc_af_enabled) return { ok: false, error: 'af_disabled' };
  }
  if (type === 'AF_SCAN') {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureAutofill(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    return sendToTab(tab.id, { type: 'AF_SCAN' });
  }
  if (type === 'AF_FILL') {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    const inj = await ensureAutofill(tab.id);
    if (inj !== true) return { ok: false, error: 'inject_failed', detail: inj && inj.error };
    const items = Array.isArray(msg.items) ? msg.items : [];
    const r = await sendToTab(tab.id, { type: 'AF_FILL', token: msg.token, items });
    // 历史记录只取展示用元数据，不保存建议值、页面地址或选项。
    if (r.ok && r.results && r.results.length) {
      const at = Date.now();
      const entries = r.results.map(result => {
        const item = items.find(x => x.index === result.index) || {};
        return {
          label: String(item.label || '未命名字段').slice(0, 80),
          source: item.source || 'manual', at,
          ok: Boolean(result.ok), reason: result.reason || '',
        };
      });
      try {
        const st = await storageGet([K_HISTORY, 'bc_af_enabled']);
        if (st.bc_af_enabled) await storageSet({ [K_HISTORY]: entries.concat(st[K_HISTORY] || []).slice(0, 100) });
      } catch { r.historyError = true; }
    }
    return r;
  }
  if (type === 'AI_CONFIG_GET') {
    return { ok: true, config: await loadAiConfig() };
  }
  if (type === 'AI_CONFIG_SET') {
    if (!ai) return { ok: false, error: 'ai_module_missing' };
    const c = ai.normalizeAiConfig(msg.config);
    await storageSet({ [K_AI]: c });
    return { ok: true, config: c };
  }
  if (type === 'AI_TEST') {
    const cfg = msg.config ? ai.normalizeAiConfig(msg.config) : await loadAiConfig();
    const t0 = Date.now();
    const r = await aiChat(cfg, [{ role: 'user', content: '请只回复：OK' }], { maxTokens: 16, temperature: 0 });
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, reply: String(r.content || '').trim().slice(0, 40), ms: Date.now() - t0 };
  }
  if (type === 'AI_ANALYZE') {
    if (!ai) return { ok: false, error: 'ai_module_missing' };
    const cfg = await loadAiConfig();
    const profile = msg.profile && typeof msg.profile === 'object' ? msg.profile : await loadProfile();
    const job = msg.job && typeof msg.job === 'object' ? msg.job : {};
    const resumeText = String(msg.resumeText != null ? msg.resumeText : (profile.resumeText || ''));
    const skillSystem = msg.customSkill && String(msg.customSkill).trim()
      ? String(msg.customSkill).slice(0, 4000)
      : ai.SKILLS[0].system;
    const messages = ai.buildAnalyzeMessages(job, profile, resumeText, { skillSystem });
    const t0 = Date.now();
    const r = await aiChat(cfg, messages, { maxTokens: 1200 });
    if (!r.ok) return { ok: false, error: r.error };
    const analysis = ai.parseAnalyzeResponse(r.content);
    if (!analysis) return { ok: false, error: 'ai_parse_failed' };
    return { ok: true, analysis, elapsedMs: Date.now() - t0 };
  }
  if (type === 'AI_GREETING') {
    if (!ai) return { ok: false, error: 'ai_module_missing' };
    const cfg = await loadAiConfig();
    const profile = msg.profile && typeof msg.profile === 'object' ? msg.profile : await loadProfile();
    const job = msg.job && typeof msg.job === 'object' ? msg.job : {};
    const resumeText = String(msg.resumeText != null ? msg.resumeText : (profile.resumeText || ''));
    const messages = ai.buildGreetingMessages(job, profile, resumeText, {});
    const t0 = Date.now();
    const r = await aiChat(cfg, messages, { maxTokens: 600, temperature: 0.5 });
    if (!r.ok) return { ok: false, error: r.error };
    const greeting = ai.parseGreetingResponse(r.content);
    if (!greeting) return { ok: false, error: 'ai_greeting_invalid' };
    return { ok: true, greeting, elapsedMs: Date.now() - t0 };
  }
  if (type === 'AI_RESUME_PARSE') {
    // 由用户点击触发：只发送简历文本，提取本地资料字段；不写入资料（由侧栏核对后保存）。
    if (!ai) return { ok: false, error: 'ai_module_missing' };
    const resumeText = String(msg.resumeText || '').slice(0, 20000);
    if (resumeText.trim().length < 30) return { ok: false, error: 'resume_too_short' };
    const cfg = await loadAiConfig();
    const messages = ai.buildResumeMessages(resumeText);
    const t0 = Date.now();
    const r = await aiChat(cfg, messages, { maxTokens: 900, temperature: 0.1 });
    if (!r.ok) return { ok: false, error: r.error };
    const parsed = ai.parseResumeResponse(r.content);
    if (!parsed) return { ok: false, error: 'ai_parse_failed' };
    return { ok: true, profile: parsed, elapsedMs: Date.now() - t0 };
  }
  if (type === 'LOCAL_PROFILE_GET') {
    return { ok: true, profile: await loadProfile() };
  }
  if (type === 'LOCAL_PROFILE_SET') {
    const p = msg.profile && typeof msg.profile === 'object' ? msg.profile : {};
    const clean = {
      skills: String(p.skills || '').slice(0, 600),
      years: String(p.years || '').slice(0, 10),
      city: String(p.city || '').slice(0, 80),
      degree: String(p.degree || '').slice(0, 40),
      direction: String(p.direction || '').slice(0, 80),
      resumeText: String(p.resumeText || '').slice(0, 20000),
    };
    // A2 网申资料：事实字段 + 问答库（只存本机；缺字段留空）
    const FILL_KEYS = ['name', 'phone', 'email', 'gender', 'birthday', 'school', 'major', 'graduationDate', 'workYears', 'currentCompany', 'currentTitle'];
    FILL_KEYS.forEach((k) => { clean[k] = String(p[k] || '').slice(0, 120); });
    clean.qa = globalThis.BossClawQaBank ? globalThis.BossClawQaBank.normalizeBank(p.qa) : [];
    await storageSet({ [K_PROFILE]: clean });
    return { ok: true, profile: clean };
  }
  if (type === 'PAGE_APPLY_SIGNAL') {
    if (msg.reason !== 'success') return { ok: true, marked: 0 };
    const jobs = await loadJobs();
    const r = localStore.markApplied(jobs, { url: msg.url });
    if (r.changed) await saveJobs(r.list);
    return { ok: true, marked: r.marked };
  }
  if (type === 'MATCH') {
    // 侧栏「匹配参考」：优先桌面端（画像/简历更完整）；未配对或连不上时回退扩展独立匹配。
    const job = msg.job || {};
    let bridgeError = msg.bridgePort && !cachedBase ? 'bridge_offline' : '';
    const st = await storageGet([K_TOKEN]);
    if (st[K_TOKEN] && cachedBase) {
      const r = await apiPost('/ext/v1/match', { job }, true);
      if (r.ok && r.match) return { ok: true, match: { ...r.match, standalone: false } };
      if (r.status === 401) await storageRemove([K_TOKEN]);
      bridgeError = r.status === 401 ? 'unauthorized' : r.error;
      // 其余失败（桥超时/未启用）继续走独立匹配
    }
    const profile = await loadProfile();
    const settings = await loadSettings();
    const match = localMatch.buildLocalMatch(job, profile, String(profile.resumeText || ''), Date.now(), settings.match);
    return { ok: true, match: { ...match, standalone: true }, bridgeError };
  }
  if (type === 'BRIDGE_STATUS') {
    return apiGet('/ext/v1/status');
  }
  return { ok: false, error: 'unknown_message' };
}

chrome.runtime.onInstalled.addListener(() => {
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    }
  } catch {
    /* 老版本 / 非 Chrome 环境忽略 */
  }
  void loadJobs().then(updateBadge).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  void loadJobs().then(updateBadge).catch(() => {});
});

chrome.action.onClicked.addListener(() => {
  // 兜底：若 setPanelBehavior 不可用，点击图标尝试打开侧栏（需 Chrome 116+）
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs && tabs[0] && tabs[0].id;
      if (tabId && chrome.sidePanel && chrome.sidePanel.open) void chrome.sidePanel.open({ tabId });
    });
  } catch {
    /* ignore */
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});
