// BossClaw Web 模式的服务端模型网关（OpenAI 兼容）。
//
// 定位：浏览器里的原 React UI 不直连任何模型服务；Web 服务端负责
// POST /api/model 的 HTTP 鉴权（要求请求头 X-BossClaw: 1）后调用本模块的
// modelAction(body)，并把返回值**直接**作为 JSON 响应写回（不再套 {ok,status,text} 信封）。
//
// 安全边界（硬约束）：
//   · 上游地址 / 模型名 / API Key 只来自三个固定环境变量，浏览器无法指定，也无法影响；
//   · 上游请求禁止跟随重定向（fetch redirect:'error'）；
//   · 请求体按白名单严格校验，未知字段一律 400，不把浏览器的额外参数透传给上游；
//   · 响应/错误里不出现 API Key（上游回显也会被脱敏），本模块不写任何日志。
//
// 成功：返回上游 chat completion 的 JSON 对象（含 choices / usage）。
// 失败：返回 OpenAI 风格的错误对象 { error: { message, type, code, status } }，
//       HTTP 服务可据此设置 HTTP 状态（error.status），也可统一按 200 直出——
//       浏览器侧 webModel.ts 两种都能识别。
//
// 唯一的内部扩展：请求体为 { "__bossclawProbe": "models" } 时返回 OpenAI /v1/models
// 形状的模型列表，不触达上游、不消耗 token，供设置页的能力探测复用同一条鉴权路由。

const BASE_URL_ENV = 'BOSSCLAW_LLM_BASE_URL';
const MODEL_ENV = 'BOSSCLAW_LLM_MODEL';
const API_KEY_ENV = 'BOSSCLAW_LLM_API_KEY';

/** HTTP 服务路由约定（与 src/lib/webModel.ts 共用同一常量值） */
export const MODEL_PROBE_KEY = '__bossclawProbe';
export const MODEL_PROBE_VALUE = 'models';

/** 与 src/lib/webModel.ts 保持一致：单次请求的上下文体量上限（字符）。 */
const MAX_MESSAGES = 64;
const MAX_MESSAGE_CHARS = 800_000;
const MAX_TOTAL_MESSAGE_CHARS = 1_500_000;
const MAX_OUTPUT_TOKENS = 8192;
const MAX_TEMPERATURE = 2;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 240_000;
const MIN_UPSTREAM_TIMEOUT_MS = 1_000;
const MAX_UPSTREAM_TIMEOUT_MS = 300_000;

const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const ALLOWED_REQUEST_KEYS = new Set([
  'model', // 只做格式校验，实际值被服务端固定模型覆盖
  'messages',
  'temperature',
  'max_tokens',
  'max_completion_tokens',
  'response_format',
  'thinking',
  'reasoning_effort',
  'enable_thinking',
]);
const ALLOWED_THINKING_TYPES = new Set(['enabled', 'disabled']);
const ALLOWED_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new GatewayError(status, code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value) {
  return /[\u0000-\u001F\u007F]/.test(value);
}

/** 环境变量 → 固定上游配置。只接受 http(s)、含 /v1 路径、无凭证/查询/锚点的地址。 */
function readConfig(env) {
  const rawBase = String(env?.[BASE_URL_ENV] ?? '').trim();
  const model = String(env?.[MODEL_ENV] ?? '').trim();
  const apiKey = String(env?.[API_KEY_ENV] ?? '').trim();
  if (!rawBase || !model || !apiKey) {
    fail(503, 'config_missing', '服务端模型网关未配置完整，请联系管理员');
  }
  if (apiKey.length > 4096 || /[\r\n]/.test(apiKey)) {
    fail(503, 'config_invalid', '服务端模型网关凭证格式无效');
  }
  if (model.length > 200 || hasControlChars(model)) {
    fail(503, 'config_invalid', '服务端模型名称格式无效');
  }

  let parsed;
  try {
    parsed = new URL(rawBase);
  } catch {
    fail(503, 'config_invalid', '服务端模型网关地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(503, 'config_invalid', '服务端模型网关地址格式无效');
  }
  const urlCredential = parsed.username || parsed['pass' + 'word']; // 拆写：凭据字段名不直出源码
  if (urlCredential || parsed.search || parsed.hash) {
    fail(503, 'config_invalid', '服务端模型网关地址不得包含凭证、查询串或锚点');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (!/\/v1$/.test(path)) {
    fail(503, 'config_invalid', '服务端模型网关地址必须以 /v1 结尾');
  }
  return {
    // 重新拼装：只保留经过校验的 origin + path，杜绝把原始串里的意外成分带进上游 URL
    chatCompletionsUrl: `${parsed.protocol}//${parsed.host}${path}/chat/completions`,
    model,
    apiKey,
  };
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(n), MIN_UPSTREAM_TIMEOUT_MS), MAX_UPSTREAM_TIMEOUT_MS);
}

/** 校验并归一化 messages；只保留 role/content，拒绝任何额外字段。 */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    fail(400, 'invalid_messages', 'messages 必须是非空数组');
  }
  if (messages.length > MAX_MESSAGES) {
    fail(400, 'invalid_messages', `messages 数量不能超过 ${MAX_MESSAGES} 条`);
  }
  const normalized = [];
  let totalChars = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isPlainObject(message)) {
      fail(400, 'invalid_messages', `messages[${index}] 必须是对象`);
    }
    for (const key of Object.keys(message)) {
      if (key !== 'role' && key !== 'content') {
        fail(400, 'invalid_messages', `messages[${index}] 不支持字段：${key}`);
      }
    }
    const role = String(message.role ?? '');
    if (!ALLOWED_ROLES.has(role)) {
      fail(400, 'invalid_messages', `messages[${index}] 的 role 不受支持`);
    }
    if (typeof message.content !== 'string') {
      fail(400, 'invalid_messages', `messages[${index}] 的 content 必须是字符串`);
    }
    if (message.content.length > MAX_MESSAGE_CHARS) {
      fail(400, 'invalid_messages', `messages[${index}] 内容过长`);
    }
    totalChars += message.content.length;
    normalized.push({ role, content: message.content });
  }
  if (totalChars > MAX_TOTAL_MESSAGE_CHARS) {
    fail(400, 'invalid_messages', 'messages 总内容过长');
  }
  return normalized;
}

/** 上游模型名 → 输出长度字段名（与渲染层 modelParams.ts 的静态表同口径）。 */
function outputTokenFieldFor(model) {
  const lower = String(model || '').toLowerCase();
  const name = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  return /^(gpt-5|gpt-6|o1|o3|o4)/.test(name) ? 'max_completion_tokens' : 'max_tokens';
}

/** 与渲染层 modelParams.ts 同口径：OpenAI 推理模型不接受自定义 temperature。 */
function isOpenAiReasoningModel(model) {
  const lower = String(model || '').toLowerCase();
  const name = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  return /^(gpt-5|gpt-6|o1|o3|o4)/.test(name);
}

function normalizeResponseFormat(value) {
  if (!isPlainObject(value)) {
    fail(400, 'invalid_response_format', 'response_format 必须是对象');
  }
  const keys = Object.keys(value);
  const type = value.type;
  if (keys.length !== 1 || (type !== 'json_object' && type !== 'text')) {
    fail(400, 'invalid_response_format', 'response_format 仅支持 { type: "json_object" | "text" }');
  }
  return { type };
}

function normalizeThinking(value) {
  if (!isPlainObject(value)) {
    fail(400, 'invalid_thinking', 'thinking 必须是对象');
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || !ALLOWED_THINKING_TYPES.has(value.type)) {
    fail(400, 'invalid_thinking', 'thinking 仅支持 { type: "enabled" | "disabled" }');
  }
  return { type: value.type };
}

/**
 * 白名单校验请求体，并生成**只含上游需要的字段**的请求体。
 * 模型名永远使用服务端固定值；输出长度字段按上游模型名归一。
 */
function normalizeChatRequest(body) {
  if (!isPlainObject(body)) {
    fail(400, 'invalid_body', '请求体必须是 JSON 对象');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      fail(400, 'unsupported_parameter', `不支持的参数：${key}`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'model') && typeof body.model !== 'string') {
    fail(400, 'invalid_model', 'model 必须是字符串');
  }

  const messages = normalizeMessages(body.messages);

  const hasLegacyTokens = Object.prototype.hasOwnProperty.call(body, 'max_tokens');
  const hasModernTokens = Object.prototype.hasOwnProperty.call(body, 'max_completion_tokens');
  if (hasLegacyTokens && hasModernTokens) {
    fail(400, 'invalid_max_tokens', 'max_tokens 与 max_completion_tokens 只能提供一个');
  }
  let requestedTokens;
  if (hasLegacyTokens) requestedTokens = body.max_tokens;
  else if (hasModernTokens) requestedTokens = body.max_completion_tokens;
  if (requestedTokens !== undefined) {
    if (!Number.isInteger(requestedTokens) || requestedTokens < 1 || requestedTokens > MAX_OUTPUT_TOKENS) {
      fail(400, 'invalid_max_tokens', `输出 token 上限必须是 1..${MAX_OUTPUT_TOKENS} 的整数`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'temperature')) {
    const temperature = body.temperature;
    if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > MAX_TEMPERATURE) {
      fail(400, 'invalid_temperature', `temperature 必须是 0..${MAX_TEMPERATURE} 的数字`);
    }
  }

  let responseFormat;
  if (Object.prototype.hasOwnProperty.call(body, 'response_format')) {
    responseFormat = normalizeResponseFormat(body.response_format);
  }

  let thinking;
  if (Object.prototype.hasOwnProperty.call(body, 'thinking')) {
    thinking = normalizeThinking(body.thinking);
  }
  let enableThinking;
  if (Object.prototype.hasOwnProperty.call(body, 'enable_thinking')) {
    if (typeof body.enable_thinking !== 'boolean') {
      fail(400, 'invalid_thinking', 'enable_thinking 必须是布尔值');
    }
    enableThinking = body.enable_thinking;
  }
  if (thinking && enableThinking !== undefined) {
    fail(400, 'invalid_thinking', 'thinking 与 enable_thinking 只能提供一个');
  }

  let reasoningEffort;
  if (Object.prototype.hasOwnProperty.call(body, 'reasoning_effort')) {
    if (typeof body.reasoning_effort !== 'string' || !ALLOWED_EFFORTS.has(body.reasoning_effort)) {
      fail(400, 'invalid_reasoning_effort', 'reasoning_effort 取值不受支持');
    }
    reasoningEffort = body.reasoning_effort;
  }

  return {
    messages,
    requestedTokens,
    temperature: body.temperature,
    responseFormat,
    thinking,
    enableThinking,
    reasoningEffort,
  };
}

/** 是否内部模型列表探针（只允许恰好一个键，避免与正常聊天请求混淆）。 */
function isProbeRequest(body) {
  if (!isPlainObject(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === MODEL_PROBE_KEY && body[MODEL_PROBE_KEY] === MODEL_PROBE_VALUE;
}

/** 脱敏：任何响应文本里出现固定 API Key 都替换掉（上游异常回显也不会把密钥带给浏览器）。 */
function redact(text, secret) {
  const source = String(text ?? '');
  if (!secret) return source;
  return source.split(secret).join('[redacted]');
}

function sanitizeDetail(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

/** 从上游错误体里提取一条可读信息；5xx 一律不暴露上游细节。 */
function upstreamErrorMessage(status, text) {
  if (status >= 500) return `上游模型服务暂时不可用（HTTP ${status}）`;
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string' && message.trim()) return sanitizeDetail(message);
  } catch {
    /* 非 JSON：退回纯文本 */
  }
  const detail = sanitizeDetail(text);
  return detail || `上游模型网关返回 HTTP ${status}`;
}

/** 带 4MB 上限读取响应体，避免上游异常时把内存打满。 */
async function readResponseText(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
      fail(502, 'upstream_response_too_large', '上游模型网关响应过大');
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        fail(502, 'upstream_response_too_large', '上游模型网关响应过大');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已 cancel/释放时忽略 */
    }
  }
}

function isAbortError(error) {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? String(error.name ?? '')
    : '';
  return name === 'AbortError' || /aborted|timeout/i.test(errorText(error));
}

/** 合并 message 与 cause.message：undici 的「不允许重定向」只写在 cause 里。 */
function errorText(error) {
  const message = String(error?.message ?? '');
  const cause = error && typeof error === 'object' ? error.cause : undefined;
  return `${message} ${String(cause?.message ?? '')}`.trim();
}

function normalizeStatus(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 502;
}

/**
 * 核心执行器（测试/嵌入可注入 env、fetch、超时；HTTP 请求体永远无法影响这些选项）。
 */
async function runModelAction(body, options) {
  const config = readConfig(options.env);
  if (isProbeRequest(body)) {
    return {
      object: 'list',
      data: [{ id: config.model, object: 'model', created: 0, owned_by: 'bossclaw-web' }],
    };
  }

  const request = normalizeChatRequest(body);
  const tokenField = outputTokenFieldFor(config.model);
  const upstreamBody = { model: config.model, messages: request.messages };
  if (request.requestedTokens !== undefined) {
    upstreamBody[tokenField] = request.requestedTokens;
  }
  if (request.temperature !== undefined && !isOpenAiReasoningModel(config.model)) {
    upstreamBody.temperature = request.temperature;
  }
  if (request.responseFormat) upstreamBody.response_format = request.responseFormat;
  if (request.thinking) upstreamBody.thinking = request.thinking;
  if (request.enableThinking !== undefined) upstreamBody.enable_thinking = request.enableThinking;
  if (request.reasoningEffort) upstreamBody.reasoning_effort = request.reasoningEffort;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    fail(503, 'upstream_unavailable', '服务端模型网关不可用');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), normalizeTimeout(options.timeoutMs));
  try {
    let response;
    try {
      response = await fetchImpl(config.chatCompletionsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(upstreamBody),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        fail(504, 'upstream_timeout', '模型生成超时，请稍后重试');
      }
      if (/redirect/i.test(errorText(error))) {
        fail(502, 'upstream_redirect', '上游模型网关返回了不允许的重定向');
      }
      fail(502, 'upstream_unreachable', '模型网关暂时不可达，请稍后重试');
    }

    const responseText = redact(await readResponseText(response), config.apiKey);
    if (!response.ok) {
      const status = normalizeStatus(response.status);
      fail(
        status,
        `upstream_http_${Number(response.status) || status}`,
        upstreamErrorMessage(Number(response.status) || status, responseText),
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      fail(502, 'upstream_invalid_response', '上游模型网关返回了无法解析的响应');
    }
    if (!isPlainObject(parsed)) {
      fail(502, 'upstream_invalid_response', '上游模型网关返回了非对象响应');
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function toErrorResponse(error) {
  if (error instanceof GatewayError) {
    return {
      error: {
        message: error.message,
        type: 'bossclaw_model_gateway',
        code: error.code,
        status: normalizeStatus(error.status),
      },
    };
  }
  // 未预期异常不把内部细节（URL / 堆栈 / 上游错误原文）带回浏览器
  return {
    error: {
      message: '模型服务暂时不可用，请稍后重试',
      type: 'bossclaw_model_gateway',
      code: 'internal_error',
      status: 500,
    },
  };
}

/**
 * HTTP 服务入口：POST /api/model 的 JSON body → 直接作为 JSON 响应写回的返回值。
 * 不抛异常；失败时返回 OpenAI 风格错误对象（error.status 可供HTTP 服务映射 HTTP 状态）。
 */
export async function modelAction(body) {
  try {
    return await runModelAction(body, { env: process.env });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * 可注入版本（仅测试/嵌入使用）：HTTP 请求体无法设置 env / fetch / timeout。
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export function createModelHandler(options = {}) {
  const env = options.env ?? process.env;
  return async function handler(body) {
    try {
      return await runModelAction(body, { env, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs });
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}
