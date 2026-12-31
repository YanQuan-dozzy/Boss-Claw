// 用真实本机桥 + 扩展 service worker + 工作台的合并逻辑做往返，不读写用户数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const local = require('../extension/localStore.js');
const { createExtensionBridge } = require('../electron/extensionBridge.cjs');
const bundle = await build({
  stdin: { resolveDir: root, contents: [
    "export * from './src/lib/bossclaw/extensionTracking';",
    "export * from './src/lib/bossclaw/extensionCapture';",
  ].join('\n') },
  write: false, bundle: true, platform: 'node', format: 'cjs',
});
const target = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, { URL, module: target });
const { reconcileTracking, stampTracking, addTrackingEntry, capturedToPending } = target.exports;
const url = 'https://careers.example.org/jobs?id=AbC';
const job = { title: '工程师', company: '测试公司', description: '负责前端页面开发、组件库测试和业务系统的性能优化。' };
const data = {};
const listener = { addListener() {} };
const requests = [];
let pending = [];
let delayNext;
const bridge = createExtensionBridge({
  onEvent: (name, item) => {
    if (name !== 'captured') return;
    pending.push(capturedToPending(item));
  },
  syncTracking: async items => {
    const result = reconcileTracking(pending, items);
    if (!result) return { error: 'invalid_sync' };
    pending = result.pending;
    if (delayNext) await delayNext();
    return { items: result.items };
  },
});
const worker = vm.createContext({
  URL, AbortController, setTimeout, clearTimeout,
  fetch: async (input, init) => {
    assert.equal(new URL(input).hostname, '127.0.0.1');
    if (input.endsWith('/sync')) requests.push(JSON.parse(init.body));
    return fetch(input, init);
  },
  chrome: {
    runtime: { onMessage: listener, onInstalled: listener, onStartup: listener },
    action: { onClicked: listener },
    storage: { local: {
      get: async () => structuredClone(data),
      set: async patch => { Object.assign(data, structuredClone(patch)); },
      remove: async keys => { for (const k of keys) delete data[k]; },
    } },
  },
  importScripts(...files) {
    for (const file of files) vm.runInContext(readFileSync(join(root, 'extension', file), 'utf8'), worker, { filename: file });
  },
});
worker.importScripts('background.js');
const send = (type, args = {}) => worker.handleMessage({ type, ...args });
const record = () => data.bc_jobs[0];
const lookup = (id, patch) => send('LOCAL_TRACK', { id, patch });
const change = (patch, now) => { pending[0] = stampTracking(pending[0], { ...pending[0], ...patch }, now); };
try {
  const { port } = await bridge.setEnabled(true);
  const sync = () => send('SYNC_TRACKING', { port });
  const endpoint = 'http://127.0.0.1:' + port + '/ext/v1/sync';
  assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await sync()).error, 'unpaired');
  await send('SET_PORT', { port });
  const { id } = await send('CAPTURE', { payload: { job, url } });
  await lookup(id, { starred: true, note: '本机备注', followUp: '2028-02-29', entry: '等待面试' });
  assert.ok((await send('PAIR', { code: bridge.createPairCode().code })).ok);
  assert.equal((await sync()).total, 0, '未关联的记录不会自动上传');
  assert.equal(pending.length, 0);
  assert.ok((await send('LINK_JOB', { id, bridgePort: port })).bridge.sent);
  assert.equal(pending.length, 1);
  assert.ok(!JSON.stringify(bridge.listInbox()).includes('本机备注'));
  bridge.ackInbox([pending[0].id]);
  await send('LOCAL_SET_STATUS', { id, status: 'applied' });
  assert.ok((await sync()).ok);
  const desktop = pending[0];
  assert.equal(desktop.userNote, '本机备注');
  assert.equal(desktop.externalFollowUp, '2028-02-29');
  assert.equal(desktop.starred, true);
  assert.equal(desktop.externalHistory[0].text, '等待面试');
  assert.equal(desktop.status, 'pending');
  assert.equal(desktop.sentAt, undefined);
  assert.equal(desktop.externalAppliedAt, record().appliedAt);
  assert.equal(bridge.listInbox().count, 0);
  assert.ok(!JSON.stringify(requests).includes(job.description));
  assert.ok(!JSON.stringify(requests).includes('bc_token'));
  const before = pending;
  await sync();
  assert.equal(requests.at(-1).items[0].data, undefined, '无本地修改的轮询不传备注');
  assert.equal(pending, before, '重复同步不写入队列');
  assert.equal(pending[0].externalHistory.length, 1);

  // 离线时两边分别编辑，重连后按字段合并，同一字段最后编辑生效。
  await bridge.setEnabled(false);
  await lookup(id, { note: '离线修改', entry: '浏览器离线记录' });
  assert.equal((await sync()).ok, false);
  change({ starred: false, externalFollowUp: '', status: 'ignored',
    externalHistory: addTrackingEntry(desktop, '桌面端离线记录') });
  await bridge.setEnabled(true);
  assert.ok((await sync()).ok);
  assert.equal(pending[0].userNote, '离线修改');
  assert.equal(record().status, 'ignored');
  assert.equal(record().appliedAt, undefined);
  assert.equal(record().starred, false);
  assert.equal(record().followUp, '');
  assert.equal(record().history.length, 3);
  await lookup(id, { note: '稍早的浏览器备注' });
  change({ userNote: '稍后的桌面备注', status: 'pending' }, Date.now() + 2);
  await sync();
  assert.equal(record().note, '稍后的桌面备注');
  assert.equal(record().status, 'new');
  change({ userNote: '', externalAppliedAt: Date.now(), externalFollowUp: '2029-01-01' });
  await sync();
  assert.equal(record().note, '');
  assert.equal(record().status, 'applied');
  assert.equal(record().followUp, '2029-01-01');
  await send('LOCAL_SET_STATUS', { id, status: 'new' });
  await sync();
  assert.ok(!pending[0].externalAppliedAt);
  await send('PAGE_APPLY_SIGNAL', { url, reason: 'success' });
  assert.equal(pending[0].externalAppliedBy, 'page_signal');

  // 请求在途时用户再次编辑，不用旧响应覆盖新内容。
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  change({ starred: true });
  delayNext = () => { started(); return gate; };
  const slow = sync();
  await ready;
  await lookup(id, { note: '等待期间再次编辑' });
  release();
  await slow;
  delayNext = undefined;
  assert.equal(record().note, '等待期间再次编辑');
  await sync();
  assert.equal(pending[0].userNote, '等待期间再次编辑');
  assert.equal(record().starred, true);

  const message = { ...local.syncRequest(record()), data: requests.find(r => r.items[0].data).items[0].data };
  const badStatus = { ...message, data: { ...message.data, status: 'approved_queue' } };
  assert.equal(reconcileTracking(pending, [badStatus]), null);
  assert.equal(reconcileTracking(pending, [{ ...message, data: { ...message.data, followUp: '2027-02-29' } }]), null);
  assert.equal(reconcileTracking(pending, [message, message]), null);
  assert.equal(reconcileTracking(pending, [{ ...message, url: url + 'wrong' }]).items[0].missing, true);
  const native = [{ ...pending[0], source: undefined, userNote: '站内私有备注' }];
  const denied = reconcileTracking(native, [message]);
  assert.equal(denied.pending, native);
  assert.equal(denied.items[0].missing, true);
  assert.ok(!JSON.stringify(denied.items).includes('站内私有备注'));
  const ambiguous = reconcileTracking([pending[0], { ...pending[0], id: 'ext-two' }], [message]);
  assert.equal(ambiguous.items[0].missing, true);
  for (let i = 0; i < 24; i++) await lookup(id, { entry: '沟通 ' + i });
  await sync();
  assert.equal(pending[0].externalHistory.length, 20);
  assert.equal(record().history[0].text, '沟通 23');
  const backup = local.importJobsJson([], local.exportJobsJson([record()]));
  assert.equal(backup.list[0].history.length, 20);
  assert.equal(local.syncRequest(backup.list[0]), null, '导入备份不继承设备关联');
  pending = [];
  assert.equal((await sync()).missing, 1);
  assert.equal(pending.length, 0);
  assert.equal(record().syncMissing, true);
  await bridge.revokeToken();
  assert.equal((await sync()).ok, false);
  assert.equal(data.bc_token, undefined);
  console.log('扩展双向同步通过：配对、独立采集、星标、备注、投递、日期、记录合并、断线重试、冲突、撤销与隔离。');
} finally {
  await bridge.stop();
}
