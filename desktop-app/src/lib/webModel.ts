// BossClaw Web 模式的浏览器侧模型适配层。
//
// 用途：Web 部署下没有 Electron preload，Web 入口会把本模块导出对象挂到
// `window.electron`（与现有 preload 同名方法），使 `electronApi.llmProxy` /
// `electronApi.modelsProbe` 及上层 llm.ts **零改动**复用：
//
//   window.electron = { ...window.electron, ...webModelApi }
//
// 浏览器侧只使用**占位**地址 / 凭证 / 模型名（见 WEB_MODEL_PLACEHOLDER）；
// 真实上游地址、模型名与 API Key 全部固定在服务端环境变量中：
//   BOSSCLAW_LLM_BASE_URL（含 /v1）、BOSSCLAW_LLM_MODEL、BOSSCLAW_LLM_API_KEY。
//
// 传输契约（HTTP 服务实现）：
//   POST /api/model
//   Content-Type: application/json
//   X-BossClaw: 1
//   body = OpenAI chat completion 请求体（本模块只透传给服务端做白名单校验）
//   response = 服务端 modelAction(body) 的返回值，直接作为 JSON 响应，不再套信封。
//   成功：{ choices: [...] }；失败：{ error: { message, code, status } }。
//
// 安全：不发送浏览器传入的 URL / API Key，不跟随重定向，不写日志，不在请求头里带凭证。

/** HTTP 服务唯一路由：服务端负责 HTTP 鉴权与转发。 */
export const WEB_MODEL_ENDPOINT = '/api/model';

/** HTTP 服务要求的最小反 CSRF 标记（固定值，不是凭证）。 */
export const WEB_MODEL_HEADER = 'X-BossClaw';
export const WEB_MODEL_HEADER_VALUE = '1';

/** 内部模型列表探针（与服务端 model.mjs 约定一致），不触达上游、不消耗 token。 */
export const WEB_MODEL_PROBE_KEY = '__bossclawProbe';
export const WEB_MODEL_PROBE_VALUE = 'models';

/**
 * 浏览器 config.model 的占位约定（Web 入口初始化 config.model 时按此填充）：
 *   · baseUrl 使用不可解析的 .invalid 域名，保证任何残留的直连尝试都不会命中真实服务；
 *   · apiKey 是**公开占位串**，不是密钥；webModelApi 不会把它发给服务端；
 *   · model 只用于设置页展示/缓存 key，服务端会用 BOSSCLAW_LLM_MODEL 覆盖；
 *   · thinking 关闭，避免占位模型名触发未知的思考参数。
 * 注意：provider 'custom' 会让 thinkingCapability 走 fail-safe（不发送思考参数）。
 */
export const WEB_MODEL_PLACEHOLDER = {
  provider: 'custom',
  baseUrl: 'https://web.bossclaw.invalid/v1',
  apiKey: 'bossclaw-web-placeholder',
  model: 'bossclaw-web',
  temperature: 0.1,
  thinking: { enabled: false, effort: '' },
  contextWindow: 128000,
  contextUsage: 'full',
  outputWindow: 8192,
  supportsImageInput: false,
} as const;

/** 与 electronApi.llmProxy / modelsProbe 完全一致的返回形状。 */
export interface WebModelProxyResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

const AI_TIMEOUT_MIN_MS = 30_000;
// Web gateway times out at 240s. Leave enough time for its structured response.
const AI_TIMEOUT_DEFAULT_MS = 250_000;
const PROBE_TIMEOUT_MIN_MS = 5_000;
const PROBE_TIMEOUT_DEFAULT_MS = 15_000;
const TIMEOUT_MAX_MS = 300_000;
/** 单次请求体上限（字符），防止误把巨型对象发进网关；服务端另有更细的字段上限。 */
const MAX_REQUEST_CHARS = 8_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** 耗时 AI 任务：尊重调用方超时（llm.ts 默认 90s），但给出 30s 下限与 5 分钟上限。 */
function normalizeTimeout(value: number | undefined, fallback: number, min: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.floor(n), min), TIMEOUT_MAX_MS);
}

/** 失败信息要能直接显示给用户：区分「超时」「网关不可达」「请求体非法」。 */
function networkErrorMessage(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name?: unknown }).name ?? '')
    : '';
  if (name === 'AbortError') return 'timeout';
  const message = error instanceof Error ? error.message : '';
  return `模型网关不可达：${message || '网络异常'}`;
}

/**
 * 唯一的网络出口：POST /api/model。
 * 成功 = HTTP 2xx 且响应体不是 { error }；失败沿用 llm.ts 已识别的语义：
 *   · 传输层失败 → error 字段（'timeout' 会被 llm.ts 归为 AI_TIMEOUT，其余归为 AI_NETWORK）；
 *   · HTTP/服务端模型失败 → ok:false + status + text（llm.ts 据此抛 AI_HTTP 并展示 error.message）。
 */
async function postModel(body: Record<string, unknown>, timeoutMs: number): Promise<WebModelProxyResult> {
  if (typeof fetch !== 'function') {
    return { ok: false, status: 0, text: '', error: '当前环境不支持 fetch，Web 模式模型网关不可用' };
  }

  let payload: string;
  try {
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') {
      return { ok: false, status: 0, text: '', error: '模型请求体无法序列化' };
    }
    payload = serialized;
  } catch {
    return { ok: false, status: 0, text: '', error: '模型请求体无法序列化' };
  }
  if (payload.length > MAX_REQUEST_CHARS) {
    return { ok: false, status: 413, text: '', error: '模型请求内容过大，请缩短简历或岗位描述后重试' };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(WEB_MODEL_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        [WEB_MODEL_HEADER]: WEB_MODEL_HEADER_VALUE,
      },
      body: payload,
      signal: controller.signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    });
    const text = await response.text();
    if (!response.ok) {
      // 与 Electron 主进程代理一致：HTTP 失败不带 error 字段，让 llm.ts 走 AI_HTTP（保留状态码与响应体）
      return { ok: false, status: response.status, text };
    }
    const parsed = parseJson(text);
    if (isRecord(parsed) && 'error' in parsed) {
      const rawStatus = isRecord(parsed.error) ? Number(parsed.error.status) : Number.NaN;
      const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 400;
      return { ok: false, status, text };
    }
    return { ok: true, status: response.status || 200, text };
  } catch (error) {
    return { ok: false, status: 0, text: '', error: networkErrorMessage(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 与 preload 的 `llmProxy(url, payload, apiKey, timeoutMs)` 同签名。
 * url / apiKey 是上层现有代码习惯携带的值（Web 模式下为占位），此处**显式丢弃**：
 * 服务端地址与凭证永远不由浏览器决定。
 */
export const webModelApi = {
  llmProxy: async (
    _url: string,
    payload: unknown,
    _apiKey: string,
    timeoutMs?: number,
  ): Promise<WebModelProxyResult> => {
    if (!isRecord(payload)) {
      return { ok: false, status: 0, text: '', error: '模型请求体必须是 JSON 对象' };
    }
    // The default desktop deadline is too short for some gateways.
    const deadline = timeoutMs === 90_000 ? AI_TIMEOUT_DEFAULT_MS : timeoutMs;
    return postModel(payload, normalizeTimeout(deadline, AI_TIMEOUT_DEFAULT_MS, AI_TIMEOUT_MIN_MS));
  },

  /**
   * 与 preload 的 `modelsProbe(url, apiKey, timeoutMs)` 同签名。
   * 走同一条 /api/model 路由的内部探针（服务端直接返回 OpenAI /v1/models 形状），
   * 因此 Web 模式不需要额外开放 GET 路由，也不消耗模型 token。
   */
  modelsProbe: async (
    _url: string,
    _apiKey: string,
    timeoutMs?: number,
  ): Promise<WebModelProxyResult> => {
    return postModel(
      { [WEB_MODEL_PROBE_KEY]: WEB_MODEL_PROBE_VALUE },
      normalizeTimeout(timeoutMs, PROBE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_MIN_MS),
    );
  },
};
