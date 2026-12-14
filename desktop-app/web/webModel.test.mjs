// Web 模式浏览器侧适配层回归（node --test）
//
// 直接加载 src/lib/webModel.ts（Node 22 原生类型擦除），用内存 fetch 替身断言：
// 只 POST /api/model、只带 X-BossClaw、绝不携带浏览器 URL / Key、错误语义与 electronApi 一致。
// 全部离线，不访问任何模型服务。
//
// 运行：node --test web/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEB_MODEL_ENDPOINT,
  WEB_MODEL_HEADER,
  WEB_MODEL_HEADER_VALUE,
  WEB_MODEL_PLACEHOLDER,
  WEB_MODEL_PROBE_KEY,
  WEB_MODEL_PROBE_VALUE,
  webModelApi,
} from '../src/lib/webModel.ts';

function jsonResponse(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 临时替换全局 fetch，结束后恢复（避免污染同进程其它用例）。 */
async function withFetch(fakeFetch, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function captureFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init, calls.length);
  };
  return { calls, fetchImpl };
}

test('llmProxy 只 POST /api/model，带 X-BossClaw，丢弃浏览器传入的 URL 与 Key', async () => {
  const { calls, fetchImpl } = captureFetch(() => jsonResponse({
    id: 'chatcmpl-local',
    object: 'chat.completion',
    model: 'server-fixed-model',
    choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
  }));

  const browserKey = ['sk', 'browser', 'supplied', 'not', 'used'].join('-');
  const body = {
    model: 'browser-model',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1000,
  };
  const result = await withFetch(fetchImpl, () => webModelApi.llmProxy(
    'https://evil.example/v1/chat/completions',
    body,
    browserKey,
    90_000,
  ));

  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, WEB_MODEL_ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers[WEB_MODEL_HEADER], WEB_MODEL_HEADER_VALUE);
  assert.equal(init.headers.Authorization, undefined);
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.body.includes(browserKey), false);
  assert.deepEqual(JSON.parse(init.body), body);
  assert.ok(init.signal instanceof AbortSignal);

  assert.deepEqual(result, {
    ok: true,
    status: 200,
    text: JSON.stringify({
      id: 'chatcmpl-local',
      object: 'chat.completion',
      model: 'server-fixed-model',
      choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
    }),
  });
});

test('HTTP 4xx/5xx 保持 ok:false + status + text，不设置 error（llm.ts 归类为 AI_HTTP）', async () => {
  const { fetchImpl } = captureFetch(() => jsonResponse({ error: { message: '上游失败' } }, 500));

  const result = await withFetch(fetchImpl, () => webModelApi.llmProxy(
    'https://web.bossclaw.invalid/v1/chat/completions',
    { messages: [{ role: 'user', content: 'hi' }] },
    'placeholder',
  ));

  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.match(result.text, /上游失败/);
  assert.equal(result.error, undefined);
});

test('HTTP 200 内的 { error } 被识别为失败，并沿用服务端 error.status', async () => {
  const { fetchImpl } = captureFetch(() => jsonResponse({
    error: { message: '模型生成超时，请稍后重试', code: 'upstream_timeout', status: 504 },
  }));

  const result = await withFetch(fetchImpl, () => webModelApi.llmProxy(
    'https://web.bossclaw.invalid/v1/chat/completions',
    { messages: [{ role: 'user', content: 'hi' }] },
    'placeholder',
  ));

  assert.equal(result.ok, false);
  assert.equal(result.status, 504);
  assert.match(result.text, /模型生成超时/);
  assert.equal(result.error, undefined);
});

test('网络异常给出可读失败提示；AbortError 归一为 timeout', async () => {
  const network = await withFetch(
    async () => { throw new TypeError('fetch failed'); },
    () => webModelApi.llmProxy('x', { messages: [{ role: 'user', content: 'hi' }] }, 'placeholder'),
  );
  assert.equal(network.ok, false);
  assert.equal(network.status, 0);
  assert.match(network.error, /模型网关不可达/);

  const aborted = await withFetch(
    async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
    () => webModelApi.llmProxy('x', { messages: [{ role: 'user', content: 'hi' }] }, 'placeholder'),
  );
  assert.equal(aborted.ok, false);
  assert.equal(aborted.status, 0);
  assert.equal(aborted.error, 'timeout');
});

test('非对象请求体 / 无法序列化请求体在本地拒绝，不发起网络请求', async () => {
  const { calls, fetchImpl } = captureFetch(() => jsonResponse({}));
  const browserKey = ['sk', 'never', 'sent'].join('-');

  const nonObject = await withFetch(fetchImpl, async () => {
    const results = [];
    results.push(await webModelApi.llmProxy('x', null, browserKey));
    results.push(await webModelApi.llmProxy('x', ['messages'], browserKey));
    results.push(await webModelApi.llmProxy('x', 'raw', browserKey));
    return results;
  });
  for (const result of nonObject) {
    assert.equal(result.ok, false);
    assert.match(result.error, /必须是 JSON 对象/);
  }

  const circular = { messages: [{ role: 'user', content: 'hi' }] };
  circular.self = circular;
  const serialization = await withFetch(fetchImpl, () => webModelApi.llmProxy('x', circular, browserKey));
  assert.equal(serialization.ok, false);
  assert.match(serialization.error, /无法序列化/);

  assert.equal(calls.length, 0);
});

test('modelsProbe 走同一条路由的内部探针，忽略传入 URL/Key 并解析模型列表', async () => {
  const list = {
    object: 'list',
    data: [{ id: 'server-fixed-model', object: 'model', created: 0, owned_by: 'bossclaw-web' }],
  };
  const { calls, fetchImpl } = captureFetch(() => jsonResponse(list));

  const result = await withFetch(fetchImpl, () => webModelApi.modelsProbe(
    'https://web.bossclaw.invalid/v1/models',
    'placeholder-key',
    10_000,
  ));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, WEB_MODEL_ENDPOINT);
  assert.equal(calls[0].init.headers[WEB_MODEL_HEADER], WEB_MODEL_HEADER_VALUE);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    [WEB_MODEL_PROBE_KEY]: WEB_MODEL_PROBE_VALUE,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), list);
});

test('服务端把探针错误放在 200 里时，modelsProbe 同样返回失败状态', async () => {
  const { fetchImpl } = captureFetch(() => jsonResponse({
    error: { message: '服务端模型网关未配置完整', code: 'config_missing', status: 503 },
  }));

  const result = await withFetch(fetchImpl, () => webModelApi.modelsProbe(
    'https://web.bossclaw.invalid/v1/models',
    'placeholder-key',
  ));

  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.match(result.text, /未配置完整/);
});

test('浏览器占位配置是公开约定：无真实凭证、不可路由域名、思考关闭', () => {
  assert.equal(WEB_MODEL_ENDPOINT, '/api/model');
  assert.equal(WEB_MODEL_HEADER, 'X-BossClaw');
  assert.equal(WEB_MODEL_HEADER_VALUE, '1');
  assert.equal(WEB_MODEL_PROBE_KEY, '__bossclawProbe');
  assert.equal(WEB_MODEL_PROBE_VALUE, 'models');

  assert.equal(WEB_MODEL_PLACEHOLDER.provider, 'custom');
  assert.equal(WEB_MODEL_PLACEHOLDER.model, 'bossclaw-web');
  assert.equal(WEB_MODEL_PLACEHOLDER.apiKey, 'bossclaw-web-placeholder');
  assert.match(WEB_MODEL_PLACEHOLDER.baseUrl, /\/v1$/);
  assert.match(WEB_MODEL_PLACEHOLDER.baseUrl, /^https:\/\/web\.bossclaw\.invalid\//);
  assert.equal(WEB_MODEL_PLACEHOLDER.thinking.enabled, false);
  assert.equal(WEB_MODEL_PLACEHOLDER.contextUsage, 'full');
  assert.equal(WEB_MODEL_PLACEHOLDER.supportsImageInput, false);
  assert.equal(WEB_MODEL_PLACEHOLDER.apiKey.startsWith('sk-'), false);
});
