// Web 模式服务端模型网关回归（node --test）
//
// 全部离线：本地 127.0.0.1 模拟上游，凭证是测试串，不访问任何线上服务。
// 覆盖：固定配置 / 参数白名单 / 模型覆盖 / 密钥脱敏 / 超时 / 重定向 / 错误映射 / 探针 / 日志静默。
//
// 运行：node --test web/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { MODEL_PROBE_KEY, createModelHandler } from './model.mjs';

const TEST_KEY = ['test', 'key', 'not', 'real'].join('-');
const TEST_MODEL = 'deepseek-v4.1-flash';

function chatResponse(overrides = {}) {
  return {
    id: 'chatcmpl-local-test',
    object: 'chat.completion',
    created: 1,
    model: TEST_MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    ...overrides,
  };
}

/** 启动本地模拟上游；onRequest 可自定义响应。 */
async function startUpstream(onRequest) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const entry = { method: req.method, url: req.url, headers: req.headers, bodyText };
    requests.push(entry);
    await onRequest(req, res, bodyText, entry);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function envFor(baseUrl, overrides = {}) {
  return {
    BOSSCLAW_LLM_BASE_URL: baseUrl,
    BOSSCLAW_LLM_MODEL: TEST_MODEL,
    BOSSCLAW_LLM_API_KEY: TEST_KEY,
    ...overrides,
  };
}

function handlerFor(baseUrl, overrides = {}) {
  return createModelHandler({ env: envFor(baseUrl), timeoutMs: 5000, ...overrides });
}

function parseUpstreamBody(entry) {
  return JSON.parse(entry.bodyText);
}

test('聊天请求只发往固定上游，模型名被服务端覆盖，参数按白名单透传', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse()));
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({
    model: 'browser-chosen-model', // 必须被忽略
    messages: [
      { role: 'system', content: '只输出 json' },
      { role: 'user', content: '你好' },
    ],
    temperature: 0.1,
    max_tokens: 1200,
    response_format: { type: 'json_object' },
    thinking: { type: 'enabled' },
    reasoning_effort: 'max',
  });

  assert.equal(upstream.requests.length, 1);
  const request = upstream.requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/chat/completions');
  assert.equal(request.headers.authorization, `Bearer ${TEST_KEY}`);

  const body = parseUpstreamBody(request);
  assert.equal(body.model, TEST_MODEL);
  assert.deepEqual(body.messages, [
    { role: 'system', content: '只输出 json' },
    { role: 'user', content: '你好' },
  ]);
  assert.equal(body.max_tokens, 1200);
  assert.equal(body.max_completion_tokens, undefined);
  assert.equal(body.temperature, 0.1);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.reasoning_effort, 'max');

  // 直接返回上游 JSON，不套 { ok, status, text } 信封
  assert.equal(result.ok, undefined);
  assert.equal(result.status, undefined);
  assert.equal(result.object, 'chat.completion');
  assert.equal(result.choices[0].message.content, '{"ok":true}');
});

test('模型列表探针不触达上游，返回 OpenAI /v1/models 形状', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse()));
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({ [MODEL_PROBE_KEY]: 'models' });

  assert.equal(upstream.requests.length, 0);
  assert.equal(result.object, 'list');
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].id, TEST_MODEL);
  assert.equal(result.data[0].object, 'model');
});

test('未知参数/越界值一律 400，且不触达上游', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse()));
  });
  t.after(() => upstream.close());
  const handler = handlerFor(upstream.baseUrl);
  const base = { messages: [{ role: 'user', content: 'hi' }] };

  const cases = [
    ['未知顶层字段', { baseUrl: 'http://evil.example/v1' }],
    ['流式未支持', { stream: true }],
    ['n 只能为 1', { n: 2 }],
    ['工具调用未支持', { tools: [] }],
    ['输出 token 越界', { max_tokens: 8193 }],
    ['温度越界', { temperature: 3 }],
    ['messages 为空', { messages: [] }],
    ['role 非法', { messages: [{ role: 'tool', content: 'x' }] }],
    ['message 额外字段', { messages: [{ role: 'user', content: 'x', name: 'y' }] }],
    ['输出字段重复', { max_tokens: 10, max_completion_tokens: 10 }],
    ['response_format 非法', { response_format: { type: 'json_schema' } }],
    ['thinking 非法', { thinking: { type: 'auto' } }],
    ['思考开关重复', { thinking: { type: 'enabled' }, enable_thinking: true }],
    ['reasoning_effort 非法', { reasoning_effort: 'ultra' }],
    ['model 类型非法', { model: 123 }],
  ];

  for (const [name, patch] of cases) {
    const result = await handler({ ...base, ...patch });
    assert.equal(result.error?.status, 400, `${name} 应返回 400，实际 ${JSON.stringify(result)}`);
    assert.equal(typeof result.error.message, 'string');
    assert.ok(result.error.message.length > 0, `${name} 应有可读提示`);
  }

  assert.equal(upstream.requests.length, 0, '非法请求不得触达上游');
});

test('单条/总量上下文超限直接拒绝', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse()));
  });
  t.after(() => upstream.close());
  const handler = handlerFor(upstream.baseUrl);

  const tooLong = await handler({ messages: [{ role: 'user', content: 'x'.repeat(800_001) }] });
  assert.equal(tooLong.error?.status, 400);

  const messages = Array.from({ length: 64 }, () => ({ role: 'user', content: 'y'.repeat(30_000) }));
  const tooMuch = await handler({ messages });
  assert.equal(tooMuch.error?.status, 400);
  assert.match(tooMuch.error.message, /总内容过长/);

  assert.equal(upstream.requests.length, 0);
});

test('上游 401 映射为 OpenAI 错误对象，且错误信息不含密钥', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Authentication Fails (no such user)' } }));
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(result.error.status, 401);
  assert.equal(result.error.code, 'upstream_http_401');
  assert.match(result.error.message, /Authentication Fails/);
  assert.equal(JSON.stringify(result).includes(TEST_KEY), false);
});

test('上游 5xx 不把内部细节带回浏览器', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'stack trace: secret-internal-detail' } }));
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(result.error.status, 500);
  assert.match(result.error.message, /上游模型服务暂时不可用/);
  assert.equal(JSON.stringify(result).includes('secret-internal-detail'), false);
});

test('上游回显凭据时响应被脱敏', async (t) => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse({ echo: req.headers.authorization })));
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(result.echo, 'Bearer [redacted]');
  assert.equal(JSON.stringify(result).includes(TEST_KEY), false);
});

test('上游超时返回 504 且不抛异常', async (t) => {
  const upstream = await startUpstream(() => {
    // 故意不响应，等待客户端 Abort
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl, { timeoutMs: 1000 })({
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(result.error.status, 504);
  assert.equal(result.error.code, 'upstream_timeout');
});

test('上游重定向被拒绝，不追加第二次请求', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(302, { Location: '/v1/chat/completions' });
    res.end();
  });
  t.after(() => upstream.close());

  const result = await handlerFor(upstream.baseUrl)({
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(upstream.requests.length, 1);
  assert.equal(result.error.status, 502);
  assert.equal(result.error.code, 'upstream_redirect');
});

test('配置缺失/非法返回 503，不发起上游请求', async () => {
  const missing = createModelHandler({ env: {}, timeoutMs: 1000 });
  const missingResult = await missing({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(missingResult.error.status, 503);
  assert.equal(missingResult.error.code, 'config_missing');

  const invalidBases = [
    'http://127.0.0.1:1/chat', // 不含 /v1
    'ftp://127.0.0.1/v1', // 非 http(s)
    'http://user:' + 'p' + 'w' + '@127.0.0.1/v1', // 禁止 URL 内嵌凭证
    'http://127.0.0.1/v1?x=1', // 禁止查询串
    'not-a-url',
  ];
  for (const baseUrl of invalidBases) {
    const result = await createModelHandler({ env: envFor(baseUrl), timeoutMs: 1000 })({
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(result.error.status, 503, `${baseUrl} 应返回 503`);
    assert.ok(typeof result.error.message === 'string' && result.error.message.length > 0);
  }
});

test('上游为 OpenAI 推理模型时归一 token 字段并省略 temperature', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse({ model: 'gpt-5.6-luna' })));
  });
  t.after(() => upstream.close());

  const result = await createModelHandler({
    env: envFor(upstream.baseUrl, { BOSSCLAW_LLM_MODEL: 'gpt-5.6-luna' }),
    timeoutMs: 5000,
  })({
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 900,
    temperature: 0.2,
  });

  assert.equal(result.object, 'chat.completion');
  const body = parseUpstreamBody(upstream.requests[0]);
  assert.equal(body.model, 'gpt-5.6-luna');
  assert.equal(body.max_completion_tokens, 900);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
});

test('网关不写任何日志', async (t) => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chatResponse()));
  });
  t.after(() => upstream.close());

  const calls = [];
  const original = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    original[level] = console[level];
    console[level] = (...args) => calls.push([level, args]);
  }
  try {
    await handlerFor(upstream.baseUrl)({ messages: [{ role: 'user', content: 'hi' }] });
    await handlerFor('http://127.0.0.1:1/v1')({ messages: [{ role: 'user', content: 'hi' }] });
  } finally {
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) console[level] = original[level];
  }

  assert.deepEqual(calls, []);
});
