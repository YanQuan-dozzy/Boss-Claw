// desktop-app/web/browser.mjs —— BossClaw Web 模式的「服务端招聘浏览器」
// ---------------------------------------------------------------------------
// 定位：没有 Electron 的独立 Web 界面里，右侧招聘浏览器改由本模块驱动一个**单用户、
// 持久化、按需启动**的 Chromium。HTTP 服务负责 HTTP 与鉴权：
//
//   POST /api/browser            （JSON body，必须带 X-BossClaw: 1）
//   -> import { browserAction } from './desktop-app/web/browser.mjs'
//   -> const result = await browserAction(body, { dataDir: '/private/state/dir' });
//   -> 直接把 result 序列化为 JSON 返回（本模块不套 { code, data } 信封）
//
// HTTP 服务还需：校验登录态与 X-BossClaw 头、限制请求体大小、不要记录含截图/正文的响应体，
// 并在进程退出/用户登出时调用 closeBrowser()。
//
// 操作范围：
//   1. 只允许 BOSS直聘 / 猎聘 / 智联招聘 / 前程无忧 四个官方平台的 HTTPS 页面；
//      拒绝 http、file、javascript、data、localhost、内网/保留地址与 userinfo 伪装。
//   2. 子资源只允许 https/wss 的公网地址；内网、保留地址、file 一律拦截。
//      说明：网络范围按 URL 主机名/字面量 IP 判定，不做 DNS 解析级重绑定防护；
//      官方页面自身依赖的 CDN 需要放行，因此子资源不限制到四个平台域名。
//   3. 动作白名单：status/open/navigate/back/forward/reload/snapshot/click/type/key/scroll/read/close。
//      **没有** send/apply/upload/script/eval/file/cookie 等动作；未知字段一律拒绝。
//   4. 页面内只执行本文件内置的只读抽取函数；不接受选择器、脚本、文件路径。
//   5. 不自动启动：只有显式 action==='open' 才 launch；status/read 等未启动时直接回错。
//   6. 不自动登录、不自动投递、不自动发消息、不提供验证码绕过或反检测补丁。
//
// 持久会话：Chromium profile 落在 dataDir/chromium-profile（HTTP 服务传入的私有目录）。
// 浏览器可执行文件由 BOSSCLAW_CHROMIUM 指定；本模块不会自动下载 Chromium。
//
// 离线测试：策略函数（validateNavigationUrl / checkNetworkTarget / normalizeBrowserAction /
// buildReadResult）与 Playwright 完全解耦，desktop-app/web/browser.test.mjs 用夹具验证。

import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';

/** 单页视口。截图坐标与鼠标坐标使用同一套 CSS 像素。 */
export const VIEWPORT = Object.freeze({ width: 1280, height: 900 });

const DEFAULT_HOME_URL = 'https://www.zhipin.com';
const MAX_URL_LENGTH = 2048;
const MAX_BODY_TEXT = 12000;
const MAX_JOB_DESCRIPTION = 6000;
const MAX_TYPE_TEXT = 2000;
const MAX_ABSOLUTE_COORD = 10000;
const MAX_SCROLL_DELTA = 2000;
const NAV_TIMEOUT_MS = 20000;
const ACTION_SETTLE_MS = 350;
const POPUP_URL_WAIT_MS = 1500;

/** 官方招聘平台。只允许这些域名及其子域（host === domain || host.endsWith('.' + domain)）。 */
export const PLATFORM_SITES = Object.freeze([
  Object.freeze({ id: 'boss', label: 'BOSS直聘', domain: 'zhipin.com', homeUrl: 'https://www.zhipin.com' }),
  Object.freeze({ id: 'liepin', label: '猎聘', domain: 'liepin.com', homeUrl: 'https://www.liepin.com' }),
  Object.freeze({ id: 'zhaopin', label: '智联招聘', domain: 'zhaopin.com', homeUrl: 'https://www.zhaopin.com' }),
  Object.freeze({ id: 'job51', label: '前程无忧', domain: '51job.com', homeUrl: 'https://www.51job.com' }),
]);

/** 明确支持 / 明确不支持的浏览器能力。UI 直接展示，避免把「没做」误认为「坏了」。 */
export const WEB_BROWSER_CAPABILITIES = Object.freeze({
  manualNavigation: true,
  manualClick: true,
  manualType: true,
  manualKeyboard: true,
  manualScroll: true,
  pageRead: true,
  jobExtract: true,
  screenshot: true,
  persistentSession: true,
  autoLaunch: false,
  autoLogin: false,
  autoApply: false,
  autoMessage: false,
  multiTab: false,
  fileUpload: false,
  fileDownload: false,
  cookieImportExport: false,
  platformInternalApi: false,
  arbitraryScript: false,
  arbitraryFileAccess: false,
  captchaBypass: false,
  stealthAntiDetection: false,
});

export const WEB_BROWSER_LIMITS = Object.freeze([
  '仅允许 BOSS直聘 / 猎聘 / 智联招聘 / 前程无忧 官方域名的 HTTPS 页面。',
  '单页面会话：不提供多标签、文件上传/下载、Cookie 导入导出与平台内部接口。',
  '不自动登录、不自动投递、不自动发送消息；扫码/账号登录与发送动作必须由你手动完成。',
  '不绕过验证码、不注入反检测补丁；页面要求验证时请在画面中手动处理。',
  '暂不提供拖拽动作（如滑块验证码）；需要拖动的验证请在桌面版或官方 App 中完成。',
  '不读取/写入剪贴板；输入内容通过浏览器键盘/文本输入事件发送。',
  '点击/输入/滚动都通过浏览器原生鼠标/键盘/输入事件完成；不会执行用户提供的脚本或选择器。',
  '浏览器只在点击「启动浏览器」后启动；登录态保存在服务端私有 dataDir 的持久 profile 中。',
]);

const ALLOWED_ACTIONS = new Set([
  'status', 'open', 'navigate', 'back', 'forward', 'reload', 'snapshot',
  'click', 'type', 'key', 'scroll', 'read', 'close',
]);

const ACTION_FIELDS = Object.freeze({
  status: [],
  open: ['url'],
  navigate: ['url'],
  back: [],
  forward: [],
  reload: [],
  snapshot: [],
  click: ['x', 'y'],
  type: ['text'],
  key: ['key'],
  scroll: ['dx', 'dy'],
  read: [],
  close: [],
});

const ALLOWED_KEYS = new Set([
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End',
]);

/** 明确拒绝的高危动作：返回可解释的提示，而不是笼统的「未知动作」。 */
const UNSUPPORTED_ACTIONS = Object.freeze({
  apply: 'Web 模式不支持自动投递：请在官方页面人工核对并投递，本服务不会代点投递按钮。',
  send: 'Web 模式不支持自动发送消息：聊天内容必须由你手动输入并发送。',
  message: 'Web 模式不支持自动发送消息：聊天内容必须由你手动输入并发送。',
  chat: 'Web 模式不支持自动打开/发送聊天消息：请在页面中手动操作。',
  login: 'Web 模式不支持自动登录：请在画面中手动扫码或使用官方登录流程。',
  captcha: 'Web 模式不支持验证码识别或绕过：请在画面中手动完成平台验证。',
  verify: 'Web 模式不支持自动完成平台验证：请在画面中手动操作。',
  script: '禁止任意脚本：服务端只执行内置的只读页面抽取函数。',
  eval: '禁止任意脚本：服务端只执行内置的只读页面抽取函数。',
  execute: '禁止任意脚本：服务端只执行内置的只读页面抽取函数。',
  file: '禁止文件操作：本接口不接受文件路径、上传或下载。',
  upload: '禁止文件上传：本接口不提供附件上传能力。',
  download: '禁止文件下载：浏览器会话不落盘下载文件。',
  readfile: '禁止文件操作：本接口不接受文件路径。',
  writefile: '禁止文件操作：本接口不接受文件路径。',
  cookie: '禁止 Cookie 导入/导出：登录态只保留在服务端私有 profile 中。',
  cookies: '禁止 Cookie 导入/导出：登录态只保留在服务端私有 profile 中。',
  api: '禁止调用平台内部接口：Web 模式只做官方页面的手动浏览与只读正文抽取。',
  fetch: '禁止代发网络请求：Web 模式只做官方页面的手动浏览。',
});

let session = null;
let actionQueue = Promise.resolve();

function ok(value) {
  return { ok: true, ...value };
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * 给 Playwright 单步操作加硬超时。
 * page.evaluate / screenshot / keyboard 不像 goto 那样有 navigationTimeout，
 * 页面卡死时会把整个单用户 actionQueue 永久占住；超时后让队列继续，后续动作仍可恢复。
 */
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超过 ${Math.round(ms / 1000)} 秒未完成`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function cleanField(value) {
  // 页面标签常带「薪资：」「地点：」前缀；只去掉明确的字段前缀，不猜内容。
  return cleanText(value).replace(/^(?:薪资|工资|地点|城市|公司|企业|职位|岗位|标题)\s*[:：]\s*/, '').trim();
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function hostnameOf(url) {
  return String(url.hostname || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

function platformSiteForHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return null;
  for (const site of PLATFORM_SITES) {
    if (h === site.domain || h.endsWith('.' + site.domain)) return site;
  }
  return null;
}

export function platformIdFromUrl(raw) {
  const u = parseHttpUrl(raw);
  if (!u) return '';
  const site = platformSiteForHost(hostnameOf(u));
  return site ? site.id : '';
}

function isPrivateIPv4(host) {
  const m = String(host).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const p = m.slice(1).map((n) => Number(n));
  if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isPrivateIPv6(host) {
  const h = String(host).toLowerCase();
  if (!h.includes(':')) return false;
  if (h === '::' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  // IPv4-mapped / IPv4-compatible 形式可绕过点分十进制检查；Web 浏览不需要，直接拒绝。
  if (h.startsWith('::ffff:') || h.startsWith('64:ff9b:')) return true;
  if (/^f[cd][0-9a-f]:/.test(h)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // fe80::/10
  if (/^ff[0-9a-f]{2}:/.test(h)) return true; // multicast
  if (/^2001:db8:/.test(h)) return true; // documentation
  return false;
}

/** 内网 / 回环 / 保留 / 元数据地址。子资源与导航共用。 */
export function isPrivateOrReservedHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata' ||
    h === 'metadata.google.internal'
  ) return true;
  // 十进制/十六进制整数形式的 IPv4（如 2130706433 = 127.0.0.1）也属于内网/回环风险。
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  return isPrivateIPv4(h) || isPrivateIPv6(h);
}

/**
 * 主框架导航白名单：https + 官方平台域名 + 无 userinfo + 默认端口。
 * 返回 { ok:true, url, platform } 或 { ok:false, code, error }。
 */
export function validateNavigationUrl(raw) {
  const u = parseHttpUrl(raw);
  if (!u) return fail('invalid_target', '目标地址不是合法的 URL（或长度超过 2048）。');
  if (u.protocol !== 'https:') {
    return fail('invalid_protocol', '只允许 HTTPS 地址；http / file / javascript / data 等协议一律拒绝。');
  }
  if (u.username || u.password) {
    return fail('invalid_target', 'URL 不允许携带 userinfo（用户名/密码）伪装。');
  }
  if (u.port && u.port !== '443') {
    return fail('invalid_port', '只允许 HTTPS 默认端口（443）。');
  }
  const host = hostnameOf(u);
  if (!host || isPrivateOrReservedHost(host)) {
    return fail('blocked_host', '目标指向 localhost、内网、回环或保留地址，已拒绝。');
  }
  const site = platformSiteForHost(host);
  if (!site) {
    return fail(
      'blocked_host',
      'Web 模式只允许四个官方招聘平台：BOSS直聘、猎聘、智联招聘、前程无忧。',
      { platforms: PLATFORM_SITES.map((s) => ({ id: s.id, label: s.label, homeUrl: s.homeUrl })) },
    );
  }
  return { ok: true, url: u.href, platform: site.id, host };
}

/**
 * 子资源网络白名单：https/wss + 公网主机。
 * 注意：这里不限制到四个平台域名 —— 官方页面依赖的 CDN/静态资源需要可加载；
 * 但内网、回环、保留地址、明文 http/ws 与 file 一律拦截。
 */
export function checkNetworkTarget(raw) {
  const u = parseHttpUrl(raw);
  if (!u) return fail('invalid_target', '网络请求地址不合法。');
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') {
    return fail('invalid_protocol', '网络请求只允许 HTTPS / WSS。');
  }
  if (u.username || u.password) return fail('invalid_target', '网络请求不允许携带 userinfo。');
  const host = hostnameOf(u);
  if (!host || isPrivateOrReservedHost(host)) {
    return fail('blocked_host', '网络请求指向 localhost、内网、回环或保留地址，已拒绝。');
  }
  return { ok: true, url: u.href, host };
}

function validateDataDir(options) {
  const raw = options && typeof options.dataDir === 'string' ? options.dataDir.trim() : '';
  if (!raw) {
    return fail('missing_data_dir', '缺少服务端私有 dataDir；该参数只能由HTTP 服务传入，不能来自请求体。');
  }
  const resolved = path.resolve(raw);
  if (resolved === path.parse(resolved).root) {
    return fail('invalid_data_dir', 'dataDir 不能是文件系统根目录。');
  }
  return { ok: true, path: resolved };
}

function unknownFields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ['<body>'];
  const allowedSet = new Set(['action', ...allowed]);
  return Object.keys(body).filter((key) => !allowedSet.has(key));
}

/**
 * 请求体归一化 / 白名单校验。所有校验在启动浏览器之前完成；
 * 未通过时不会触达 Playwright，也不会读取任何文件。
 */
export function normalizeBrowserAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('invalid_body', '请求体必须是 JSON 对象。');
  }
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (!action) return fail('invalid_action', '缺少 action。');
  if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_ACTIONS, action)) {
    return fail('unsupported_action', UNSUPPORTED_ACTIONS[action]);
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    return fail('unknown_action', `不支持的动作：${action}。仅支持手动浏览、截图、只读正文抽取。`);
  }
  const fields = ACTION_FIELDS[action] || [];
  const extra = unknownFields(body, fields);
  if (extra.length) {
    return fail('unsupported_field', `动作 ${action} 不接受字段：${extra.join('、')}。禁止脚本/文件/选择器参数。`);
  }

  if (action === 'open') {
    const raw = body.url == null ? DEFAULT_HOME_URL : body.url;
    if (typeof raw !== 'string') return fail('invalid_url', 'url 必须是字符串。');
    const target = raw.trim() || DEFAULT_HOME_URL;
    const validated = validateNavigationUrl(target);
    if (!validated.ok) return validated;
    return ok({ action, url: validated.url, platform: validated.platform });
  }

  if (action === 'navigate') {
    const validated = validateNavigationUrl(body.url);
    if (!validated.ok) return validated;
    return ok({ action, url: validated.url, platform: validated.platform });
  }

  if (action === 'click') {
    const x = body.x;
    const y = body.y;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > MAX_ABSOLUTE_COORD || y > MAX_ABSOLUTE_COORD) {
      return fail('invalid_coordinates', `点击坐标必须是 0..${MAX_ABSOLUTE_COORD} 的有限数字。`);
    }
    return ok({ action, x, y });
  }

  if (action === 'type') {
    if (typeof body.text !== 'string' || body.text.length === 0) {
      return fail('invalid_text', '输入内容必须是非空字符串。');
    }
    if (body.text.length > MAX_TYPE_TEXT) {
      return fail('invalid_text', `单次输入最多 ${MAX_TYPE_TEXT} 个字符。`);
    }
    if (/[\u0000-\u001f\u007f]/.test(body.text)) {
      return fail('invalid_text', '输入内容不能包含换行或控制字符；请用「按键」单独发送 Enter/Tab。');
    }
    return ok({ action, text: body.text });
  }

  if (action === 'key') {
    if (typeof body.key !== 'string' || !ALLOWED_KEYS.has(body.key)) {
      return fail('invalid_key', `只允许这些按键：${[...ALLOWED_KEYS].join(' / ')}。不允许组合键。`);
    }
    return ok({ action, key: body.key });
  }

  if (action === 'scroll') {
    const dx = body.dx == null ? 0 : body.dx;
    const dy = body.dy == null ? 0 : body.dy;
    if (typeof dx !== 'number' || typeof dy !== 'number' || !Number.isFinite(dx) || !Number.isFinite(dy)) {
      return fail('invalid_scroll', '滚动距离必须是有限数字。');
    }
    if (Math.abs(dx) > MAX_SCROLL_DELTA || Math.abs(dy) > MAX_SCROLL_DELTA) {
      return fail('invalid_scroll', `单次滚动距离不能超过 ${MAX_SCROLL_DELTA} 像素。`);
    }
    if (dx === 0 && dy === 0) return fail('invalid_scroll', '滚动距离不能同时为 0。');
    return ok({ action, dx, dy });
  }

  return ok({ action });
}

function jobIdFromUrl(raw) {
  const s = String(raw || '');
  // 51job 路径式 /all/12345678.html：必须先于 /job/ 分支，且只取纯 jobId 形状的末段。
  if (/jobs\.51job\.com\//i.test(s)) {
    const seg = s.replace(/[?#].*$/, '').split('/').filter(Boolean).pop() || '';
    const id = seg.replace(/\.html?$/i, '').trim();
    if (id && !id.includes('.') && /^[A-Za-z0-9_-]+$/.test(id)) return id;
  }
  const m = s.match(/jobId=(\d+)/i)
    || s.match(/jobdetail\/([^/?#]+)/i)
    || s.match(/job_detail\/([^/?#]+)/i)
    || s.match(/\/job\/([^/?#.]+)/i)
    || s.match(/\/a\/(\d+)/i)
    || s.match(/\/all\/(\d+)/i);
  return m ? String(m[1]).replace(/\.html?$/i, '').trim() : '';
}

function cleanJobTitle(raw) {
  const original = cleanText(raw);
  if (!original) return '';
  let title = original
    .replace(/_([^_]{1,60}?)招聘.*$/, '')
    .replace(/[-|–—]\s*(BOSS直聘|猎聘|智联招聘|前程无忧|51job).*$/i, '')
    .trim();
  if (!title) title = original.split(/[-_|]/)[0].trim();
  return truncate(title, 160);
}

function companyFromTitle(raw) {
  const title = cleanText(raw);
  const m = title.match(/_([^_]{2,60}?)招聘/) || title.match(/-([^-]{2,60}?)招聘/);
  return m ? cleanText(m[1]) : '';
}

function matchSalary(text) {
  const source = String(text || '');
  const patterns = [
    /(\d+(?:\.\d+)?\s*(?:-|~|—|–)\s*\d+(?:\.\d+)?\s*[kK](?:·\d+薪)?)/,
    /(\d+(?:\.\d+)?\s*(?:-|~|—|–)\s*\d+(?:\.\d+)?\s*[千万元](?:\/\s*[月天年])?)/,
    /(\d+(?:\.\d+)?\s*[kK]\s*(?:-|~|—|–)\s*\d+(?:\.\d+)?\s*[kK])/,
    /(面议)/,
  ];
  for (const re of patterns) {
    const m = source.match(re);
    if (m) return m[1].replace(/\s+/g, '');
  }
  return '';
}

function matchLocation(text) {
  const head = String(text || '').slice(0, 500);
  const m = head.match(/北京|上海|广州|深圳|杭州|成都|西安|武汉|南京|苏州|天津|重庆|长沙|郑州|厦门|青岛|合肥|宁波|东莞|佛山|珠海|无锡|济南|福州|大连|沈阳|哈尔滨|长春|昆明|贵阳|南宁|海口|石家庄|太原|兰州|银川|西宁|乌鲁木齐|呼和浩特|全国/);
  return m ? m[0] : '';
}

function matchHrActive(text) {
  // 只在页面头部找「HR 在线 / 刚刚活跃」这类状态，避免把「在线教育」等公司行业误判成 HR 活跃度。
  const head = String(text || '').slice(0, 1200);
  const status = '(在线|刚刚活跃|今日活跃|本周活跃|\\d+\\s*日内活跃|\\d+\\s*小时前活跃)';
  const contextual = new RegExp(`(?:HR|招聘者|BOSS|hr)[^\\n。]{0,20}?${status}`, 'i');
  const explicit = new RegExp(`${status}\\s*(?:回复|沟通|活跃)`, 'i');
  const m = head.match(contextual) || head.match(explicit);
  if (m) return m[1];
  // 有些详情页把活跃度单独放一行（没有「HR」前缀）；只接受整行完全匹配，避免「在线教育」。
  for (const line of head.split('\n').slice(0, 30)) {
    const value = line.trim();
    if (/^(在线|刚刚活跃|今日活跃|本周活跃|\d+\s*日内活跃|\d+\s*小时前活跃)$/.test(value)) return value;
  }
  return '';
}

function matchWelfare(text) {
  const source = String(text || '');
  const tags = ['五险一金', '六险一金', '周末双休', '双休', '弹性工作', '年终奖', '带薪年假', '节日福利', '定期体检', '餐补', '交通补助', '下午茶'];
  const found = [...new Set(tags.filter((tag) => source.includes(tag)))];
  // 「周末双休」已包含「双休」，只保留更长、更具体的标签，避免同一福利重复展示。
  return found
    .filter((tag, index) => !found.some((other, otherIndex) => otherIndex !== index && other.length > tag.length && other.includes(tag)))
    .slice(0, 8);
}

function detectLoginWall(url, bodyText, listCount) {
  const u = parseHttpUrl(url);
  const loc = u ? `${u.pathname}${u.search}` : '';
  if (/\/login|passport|signin|sign-in|verify/i.test(loc)) return true;
  if (listCount > 0) return false;
  // 详情页正文已出现明确的 JD 结构时，不因页头「登录/注册」等导航文案误判登录墙。
  if (/岗位职责|任职要求|职位描述|工作职责|工作内容/.test(String(bodyText || ''))) return false;
  return /登录后查看|请先登录|扫码登录|立即登录|账号登录|登录\/注册|请登录后/.test(String(bodyText || '').slice(0, 2000));
}

function isDetailPageUrl(url) {
  const u = parseHttpUrl(url);
  const pathname = u ? u.pathname : String(url || '');
  return /job_detail|jobdetail|\/job\/[^/]+\.s?html|\/a\/\d+|\/all\/\d+|\/pc\/jobdetail/i.test(pathname);
}

function isListPageUrl(url) {
  const u = parseHttpUrl(url);
  const pathname = u ? u.pathname : String(url || '');
  return /\/web\/geek\/(job|jobs|recommend)/i.test(pathname);
}

const JOB_LINK_RE = /job_detail|jobdetail|\/job\/\d+|\/a\/\d+\.s?html|\/all\/\d+\.s?html|jobs\.51job\.com/i;

/**
 * 把页面内只读抽取的原始数据（纯 JSON）归一为工作台可直接消费的岗位对象。
 * 纯函数：离线夹具测试直接调用，不需要 DOM / 浏览器。
 *
 * @param {{url?:string,title?:string,bodyText?:string,links?:Array<{text?:string,href?:string}>,fields?:Record<string,string>}} raw
 */
export function buildReadResult(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const url = typeof source.url === 'string' ? source.url : '';
  const documentTitle = cleanText(source.title);
  const bodyText = truncate(cleanText(source.bodyText), MAX_BODY_TEXT);
  const fields = source.fields && typeof source.fields === 'object' ? source.fields : {};
  const platform = platformIdFromUrl(url);
  const jobId = jobIdFromUrl(url);

  const seen = new Set();
  const listCards = [];
  const detailPage = isDetailPageUrl(url);
  const links = Array.isArray(source.links) ? source.links : [];
  for (const link of links) {
    const href = link && typeof link.href === 'string' ? link.href : '';
    const text = cleanText(link && link.text);
    if (detailPage || !href || !JOB_LINK_RE.test(href) || seen.has(href) || text.length < 2) continue;
    const validated = validateNavigationUrl(href);
    if (!validated.ok) continue;
    seen.add(href);
    listCards.push({ title: truncate(text, 120), company: '', salary: '', url: href, location: '' });
    if (listCards.length >= 30) break;
  }
  const listCount = listCards.length;
  const isListPage = !detailPage && (isListPageUrl(url) || listCount > 1);
  const loginWall = detectLoginWall(url, bodyText, listCount);
  const pageLinks = [];
  const linkSeen = new Set();
  for (const link of Array.isArray(source.links) ? source.links : []) {
    const href = link && typeof link.href === 'string' ? link.href : '';
    if (!/^https:\/\//i.test(href) || href.length > MAX_URL_LENGTH || linkSeen.has(href)) continue;
    // 链接只作为只读数据回传；仍然过滤内网/回环/非法协议，避免上层误点或误请求。
    if (!checkNetworkTarget(href).ok) continue;
    linkSeen.add(href);
    pageLinks.push({ text: truncate(cleanText(link && link.text), 120), href });
    if (pageLinks.length >= 80) break;
  }

  const title = cleanJobTitle(cleanField(fields.title) || documentTitle);
  const company = cleanField(fields.company) || companyFromTitle(documentTitle);
  const salary = cleanField(fields.salary) || matchSalary(bodyText);
  const location = cleanField(fields.location) || matchLocation(bodyText);
  const description = truncate(cleanText(fields.description) || bodyText, MAX_JOB_DESCRIPTION);

  const job = {
    platform,
    url,
    title: title || '未识别岗位',
    company,
    salary,
    location,
    description,
    jobId,
    hrActive: matchHrActive(bodyText),
    welfare: matchWelfare(bodyText),
    isListPage,
    listCardCount: listCount,
  };

  return {
    url,
    title: documentTitle || job.title,
    bodyText,
    listCards,
    listCount,
    isListPage,
    listCardCount: listCount,
    loginWall,
    links: pageLinks,
    job,
  };
}

/**
 * 在页面上下文执行的只读抽取函数。
 * 只接受一个数字参数；不读取用户输入、不执行外部脚本、不修改页面。
 * 保持为独立函数：Playwright 会序列化函数源码，不能引用模块作用域变量。
 */
function pageReadScript({ maxBody }) {
  const clean = (value) => String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const textOf = (selector) => {
    try {
      const el = document.querySelector(selector);
      return el ? clean(el.innerText || el.textContent || '') : '';
    } catch {
      return '';
    }
  };
  const pick = (selectors) => {
    for (const selector of selectors) {
      const text = textOf(selector);
      if (text) return text;
    }
    return '';
  };

  const bodyText = clean(document.body ? (document.body.innerText || document.body.textContent) : '').slice(0, maxBody);
  const links = [];
  const seen = new Set();
  try {
    for (const anchor of document.querySelectorAll('a[href]')) {
      const href = String(anchor.href || '');
      if (!/^https:\/\//i.test(href) || href.length > 2048 || seen.has(href)) continue;
      const text = clean(anchor.textContent || '').slice(0, 120);
      if (text.length < 2) continue;
      seen.add(href);
      links.push({ text, href });
      if (links.length >= 80) break;
    }
  } catch {
    /* 页面 DOM 结构异常时 links 为空，不影响正文读取 */
  }

  return {
    url: location.href,
    title: document.title,
    bodyText,
    links,
    fields: {
      title: pick([
        '.job-banner .name', 'h1.job-name', '.job-title-box .name', '.summary-plane__title',
        '[class*="job-title"] .name', '[class*="job-name"]', '.job-title', 'h1',
      ]),
      company: pick([
        '.job-banner .company', '.company-name', '.company-info .name', '.company-brand',
        '.business-name', '[class*="company-name"] .name', '[class*="company-name"]',
        '[class*="companyName"]', '[class*="comp-name"]', '.cname', 'a[href*="gongsi"]',
        'a[href*="company"]',
      ]),
      salary: pick([
        '.job-banner .salary', '.job-salary', '[class*="job-salary"]', '[class*="salary"]',
        '[class*="price"]', '[class*="money"]',
      ]),
      location: pick([
        '.job-banner .location', '.job-area', '.job-location .location-address', '.location-address',
        '[class*="job-address"]', '[class*="location"]', '[class*="area"]', 'a.text-city',
      ]),
      description: pick([
        '.job-detail-section', '.job-sec', '.des', '[class*="job-desc"]',
        '[class*="job-detail"]', '[class*="description"]', '[class*="describtion"]',
      ]),
    },
  };
}

function sanitizeError(error, dataDir) {
  let message = String(error && error.message ? error.message : error || '未知错误').slice(0, 500);
  if (dataDir) message = message.split(dataDir).join('<dataDir>');
  return message.replace(/[A-Za-z]:\\[^\s"']*chromium-profile[^\s"']*/g, '<profile>')
    .replace(/\/[^\s"']*chromium-profile[^\s"']*/g, '<profile>');
}

function humanizeLaunchError(error, dataDir) {
  const message = sanitizeError(error, dataDir);
  if (/Executable doesn't exist|ENOENT|browserType\.launchPersistentContext|Looks like Playwright/i.test(message)) {
    return '未找到可用的 Chromium。请设置环境变量 BOSSCLAW_CHROMIUM 指向本机 Chrome/Chromium 可执行文件；本服务不会自动下载浏览器。';
  }
  if (/Target page, context or browser has been closed/i.test(message)) {
    return '浏览器会话已关闭，请重新点击「启动浏览器」。';
  }
  if (/No usable sandbox|SUID sandbox|Running as root without --no-sandbox/i.test(message)) {
    return 'Chromium 沙箱不可用（常见于容器或 root 运行环境）。请改用非 root 用户或为 Chromium 配置沙箱；本服务不会自动添加 --no-sandbox。';
  }
  if (/Missing X server|DISPLAY|headed/i.test(message)) {
    return '当前没有图形显示环境。默认使用 headless；如需有头模式，请配置 Xvfb 并设置 BOSSCLAW_BROWSER_HEADED=1。';
  }
  return `启动浏览器失败：${message}`;
}

function displayUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return truncate(`${u.origin}${u.pathname}`, 300);
  } catch {
    return truncate(String(raw || ''), 300);
  }
}

function recordBlocked(target, reason) {
  if (!session) return;
  session.blockedCount += 1;
  session.lastBlocked = { url: displayUrl(target), reason: truncate(String(reason || ''), 120), at: Date.now() };
}

function waitForPopupUrl(popup) {
  return new Promise((resolve) => {
    const deadline = Date.now() + POPUP_URL_WAIT_MS;
    const tick = () => {
      let current = '';
      try { current = popup.url(); } catch { current = ''; }
      if (current && current !== 'about:blank') { resolve(current); return; }
      if (Date.now() >= deadline) { resolve(current); return; }
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function launchBrowser(dataDir) {
  if (session) return session;

  // 延迟加载 playwright-core：status / 策略测试完全不需要浏览器依赖。
  const { chromium } = await import('playwright-core');
  const profileDir = path.join(dataDir, 'chromium-profile');
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  try { await chmod(profileDir, 0o700); } catch { /* 某些文件系统不支持 chmod，忽略 */ }

  const executablePath = String(process.env.BOSSCLAW_CHROMIUM || '').trim();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: process.env.BOSSCLAW_BROWSER_HEADED !== '1',
    executablePath: executablePath || undefined,
    viewport: VIEWPORT,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: false,
    permissions: [],
    // 禁止 Service Worker：它是绕过 context.route 网络策略的主要通道，官方页面手动浏览不需要它。
    serviceWorkers: 'block',
    ignoreHTTPSErrors: false,
    timeout: 25000,
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
    ],
  });

  const pages = context.pages();
  const page = pages[0] || await context.newPage();
  // 持久 profile 理论上只恢复一个空白页；若有额外页，启动时全部关掉，保证「单页会话」不变量。
  for (const extra of pages.slice(1)) await extra.close().catch(() => {});
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

  session = {
    context,
    page,
    dataDir,
    profileDir,
    startedAt: Date.now(),
    canGoForward: false,
    blockedCount: 0,
    lastBlocked: null,
    notice: '',
    lastAllowedUrl: 'about:blank',
  };
  const current = session;

  try {
  // 所有网络请求先过本机策略：主框架必须是官方平台 HTTPS；子资源只允许公网 HTTPS/WSS。
  await context.route('**/*', async (route) => {
    const request = route.request();
    let target = '';
    try { target = request.url(); } catch { target = ''; }
    if (target === 'about:blank') {
      await route.continue().catch(() => {});
      return;
    }
    let isTopNavigation = false;
    try {
      isTopNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      isTopNavigation = false;
    }
    // data:/blob: 是页内资源，不产生网络请求；只放行非主框架导航，避免把主页面切到 blob HTML。
    if (!isTopNavigation && (target === 'about:srcdoc' || target.startsWith('data:') || target.startsWith('blob:'))) {
      await route.continue().catch(() => {});
      return;
    }
    const checked = isTopNavigation ? validateNavigationUrl(target) : checkNetworkTarget(target);
    if (!checked.ok) {
      recordBlocked(target, checked.error);
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  page.on('download', (download) => {
    if (session === current) session.notice = '已阻止文件下载：Web 模式不落盘下载文件。';
    download.cancel().catch(() => {});
  });

  // WebSocket 同样受网络范围约束：公网 wss 放行，内网/明文/保留地址直接关闭。
  await context.routeWebSocket(() => true, async (websocketRoute) => {
    let target = '';
    try { target = websocketRoute.url(); } catch { target = ''; }
    const checked = checkNetworkTarget(target);
    if (!checked.ok) {
      recordBlocked(target, checked.error);
      await websocketRoute.close({ code: 1008, reason: 'blocked by BossClaw web policy' }).catch(() => {});
      return;
    }
    try { websocketRoute.connectToServer(); } catch { /* 连接失败由页面自身处理，不升级为服务端错误 */ }
  });

  // 单页会话：点击 target=_blank / window.open 时，若目标在白名单内则收编到当前页；
  // 否则直接关闭新窗口，避免出现第二个不受控页面。
  context.on('page', (popup) => {
    if (popup === page) return;
    void (async () => {
      try {
        const popupUrl = await waitForPopupUrl(popup);
        await popup.close().catch(() => {});
        if (session !== current) return;
        if (!popupUrl || popupUrl === 'about:blank') {
          current.notice = '已拦截新窗口（站内新标签）。请在当前页面手动操作。';
          return;
        }
        const checked = validateNavigationUrl(popupUrl);
        if (!checked.ok) {
          current.notice = '已拦截新窗口：目标不在允许的官方平台域名内。';
          return;
        }
        current.notice = '已拦截新窗口，并在当前页面打开该地址。';
        // 收编导航也要排进 actionQueue，避免与用户正在进行的点击/截图并发改页面。
        await enqueue(async () => {
          if (session !== current) return;
          await navigatePage(current, checked.url);
        });
      } catch {
        /* 关闭/收编失败不影响当前页面 */
      }
    })();
  });

  } catch (error) {
    // 路由/监听器安装失败时不能留下「没有安全路由」的会话，否则下一次 open 会复用它。
    session = null;
    await context.close().catch(() => {});
    throw error;
  }

  try { await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5000 }); } catch { /* 初始页不可用也不阻断启动 */ }
  return session;
}

async function navigatePage(targetSession, url) {
  const page = targetSession.page;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    targetSession.canGoForward = false;
    targetSession.lastAllowedUrl = page.url();
    return { ok: true, url: page.url() };
  } catch (error) {
    const message = sanitizeError(error, targetSession.dataDir);
    if (/ERR_BLOCKED_BY_CLIENT|blockedbyclient/i.test(message)) {
      return fail('navigation_blocked', '导航被安全策略拦截：只允许四个官方招聘平台的 HTTPS 页面。');
    }
    const currentUrl = (() => { try { return page.url(); } catch { return ''; } })();
    if (currentUrl && currentUrl !== 'about:blank' && validateNavigationUrl(currentUrl).ok) {
      targetSession.lastAllowedUrl = currentUrl;
      if (/timeout/i.test(message)) {
        return fail('navigation_timeout', '页面加载超时，已保留当前画面；可点击「刷新画面」重试。', { url: currentUrl });
      }
      return fail('navigation_failed', `打开页面失败：${message}`, { url: currentUrl });
    }
    return fail('navigation_failed', `打开页面失败：${message}`);
  }
}

async function takeSnapshot(targetSession, options = {}) {
  const withScreenshot = options.withScreenshot !== false;
  const page = targetSession.page;
  let title = '';
  try { title = truncate(cleanText(await withTimeout(page.title(), 3000, '读取页面标题')), 300); } catch { title = ''; }
  let canGoBack = false;
  try { canGoBack = await withTimeout(page.evaluate(() => history.length > 1), 3000, '读取页面历史'); } catch { canGoBack = false; }
  let screenshot = '';
  if (withScreenshot) {
    try {
      const buffer = await withTimeout(page.screenshot({ type: 'png', animations: 'disabled', caret: 'hide' }), 10000, '页面截图');
      screenshot = `data:image/png;base64,${buffer.toString('base64')}`;
    } catch {
      screenshot = '';
    }
  }
  let url = '';
  try { url = page.url(); } catch { url = ''; }
  const notice = targetSession.notice || '';
  targetSession.notice = '';
  return {
    ok: true,
    running: true,
    launched: true,
    url,
    title,
    canGoBack,
    canGoForward: Boolean(targetSession.canGoForward),
    viewport: VIEWPORT,
    ...(withScreenshot ? { screenshot } : {}),
    blockedRequests: targetSession.blockedCount,
    ...(targetSession.lastBlocked ? { lastBlocked: targetSession.lastBlocked } : {}),
    ...(notice ? { notice } : {}),
  };
}

async function snapshotWithAction(targetSession, action, extra = {}) {
  const snapshot = await takeSnapshot(targetSession);
  return { ...snapshot, action, ...extra };
}

async function actionFailed(targetSession, action, error, code = 'action_failed') {
  const snapshot = await takeSnapshot(targetSession).catch(() => ({ ok: true, running: Boolean(targetSession) }));
  return {
    ...snapshot,
    ok: false,
    action,
    code,
    error: sanitizeError(error, targetSession.dataDir),
  };
}

async function readPage(targetSession) {
  const raw = await withTimeout(targetSession.page.evaluate(pageReadScript, { maxBody: MAX_BODY_TEXT }), 15000, '页面正文抽取');
  return buildReadResult(raw);
}

function statusResult() {
  const base = {
    ok: true,
    action: 'status',
    running: Boolean(session),
    launched: Boolean(session),
    url: '',
    title: '',
    canGoBack: false,
    canGoForward: false,
    viewport: VIEWPORT,
    capabilities: WEB_BROWSER_CAPABILITIES,
    limits: WEB_BROWSER_LIMITS,
    platforms: PLATFORM_SITES.map((site) => ({ id: site.id, label: site.label, homeUrl: site.homeUrl })),
  };
  if (!session) return base;
  if (session.page.isClosed()) {
    const stale = session;
    session = null;
    void stale.context.close().catch(() => {});
    return base;
  }
  return takeSnapshot(session, { withScreenshot: false })
    .then((snapshot) => ({ ...base, ...snapshot, action: 'status' }))
    .catch(() => ({ ...base, notice: '浏览器会话状态读取失败，请手动刷新或重新启动。' }));
}

async function runAction(body, dataDir) {
  const normalized = normalizeBrowserAction(body);
  if (!normalized.ok) return normalized;
  const action = normalized.action;

  // close 不受 dataDir 绑定影响：否则切换 dataDir 时会话反而无法释放。
  if (action === 'close') {
    const closed = await closeBrowser();
    return { ok: true, action: 'close', running: false, launched: false, closed: closed.closed };
  }

  // 单用户会话也必须绑定同一个私有 dataDir，防止HTTP 服务误把两个用户/两个状态的请求
  // 复用到同一个 Chromium profile 上。
  if (session && session.dataDir !== dataDir) {
    return fail('session_conflict', '当前已有其他 dataDir 的浏览器会话；请先 closeBrowser() 再切换。');
  }

  if (action === 'status') return statusResult();

  if (action === 'open') {
    let targetSession = session;
    // 页面被外部关闭时，open 是显式恢复入口：先彻底释放旧 context，再按需重新启动。
    if (targetSession && targetSession.page.isClosed()) {
      await closeBrowser();
      targetSession = null;
    }
    if (!targetSession) {
      try {
        targetSession = await launchBrowser(dataDir);
      } catch (error) {
        return fail('launch_failed', humanizeLaunchError(error, dataDir), { running: false, launched: false });
      }
    }
    if (targetSession.page.isClosed()) {
      await closeBrowser();
      return fail('session_closed', '浏览器页面已关闭，请重新点击「启动浏览器」。', { running: false, launched: false });
    }
    const navigation = await navigatePage(targetSession, normalized.url);
    if (!navigation.ok) {
      const snapshot = await takeSnapshot(targetSession).catch(() => ({}));
      return { ...snapshot, ...navigation, action };
    }
    return snapshotWithAction(targetSession, action, { url: navigation.url, platform: normalized.platform });
  }

  const targetSession = session;
  if (!targetSession) {
    return fail(
      'not_started',
      '浏览器尚未启动。请手动点击「启动浏览器」；本服务不会自动启动 Chromium，也不会在页面加载时预启动。',
      { running: false, launched: false },
    );
  }
  if (targetSession.page.isClosed()) {
    await closeBrowser();
    return fail('session_closed', '浏览器页面已关闭，请重新点击「启动浏览器」。', { running: false, launched: false });
  }

  try {
    if (action === 'navigate') {
      const navigation = await navigatePage(targetSession, normalized.url);
      if (!navigation.ok) {
        const snapshot = await takeSnapshot(targetSession).catch(() => ({}));
        return { ...snapshot, ...navigation, action };
      }
      return snapshotWithAction(targetSession, action, { url: navigation.url, platform: normalized.platform });
    }

    if (action === 'back') {
      const result = await targetSession.page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      if (!result) {
        return snapshotWithAction(targetSession, action, { warning: '没有可后退的历史记录。' });
      }
      targetSession.canGoForward = true;
      targetSession.lastAllowedUrl = targetSession.page.url();
      return snapshotWithAction(targetSession, action);
    }

    if (action === 'forward') {
      const result = await targetSession.page.goForward({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      if (!result) {
        return snapshotWithAction(targetSession, action, { warning: '没有可前进的历史记录。' });
      }
      targetSession.canGoForward = false;
      targetSession.lastAllowedUrl = targetSession.page.url();
      return snapshotWithAction(targetSession, action);
    }

    if (action === 'reload') {
      await targetSession.page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      targetSession.canGoForward = false;
      targetSession.lastAllowedUrl = targetSession.page.url();
      return snapshotWithAction(targetSession, action);
    }

    if (action === 'snapshot') {
      return snapshotWithAction(targetSession, action);
    }

    if (action === 'click') {
      const viewport = targetSession.page.viewportSize() || VIEWPORT;
      const x = Math.min(Math.max(0, normalized.x), viewport.width - 1);
      const y = Math.min(Math.max(0, normalized.y), viewport.height - 1);
      await withTimeout(targetSession.page.mouse.click(x, y, { delay: 30 }), 10000, '点击页面');
      await targetSession.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, ACTION_SETTLE_MS));
      return snapshotWithAction(targetSession, action, { clicked: { x, y } });
    }

    if (action === 'type') {
      // ASCII 走逐键事件（兼容监听 keydown/keyup 的站点）；含中文/Unicode 时走 insertText，
      // 否则部分输入法字符无法写入。两条路径都不使用剪贴板，也不自动回车。
      if (/^[\x20-\x7E]*$/.test(normalized.text)) {
        await withTimeout(targetSession.page.keyboard.type(normalized.text, { delay: 15 }), 15000, '输入文字');
      } else {
        await withTimeout(targetSession.page.keyboard.insertText(normalized.text), 15000, '输入文字');
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      // 不把输入内容回传/落日志；只回传长度，避免聊天内容或凭据进入响应体。
      return snapshotWithAction(targetSession, action, { typedLength: normalized.text.length });
    }

    if (action === 'key') {
      await withTimeout(targetSession.page.keyboard.press(normalized.key), 10000, '发送按键');
      await new Promise((resolve) => setTimeout(resolve, 250));
      return snapshotWithAction(targetSession, action, { key: normalized.key });
    }

    if (action === 'scroll') {
      const viewport = targetSession.page.viewportSize() || VIEWPORT;
      await withTimeout(targetSession.page.mouse.move(Math.floor(viewport.width / 2), Math.floor(viewport.height / 2)), 5000, '移动鼠标');
      await withTimeout(targetSession.page.mouse.wheel(normalized.dx, normalized.dy), 5000, '滚动页面');
      await new Promise((resolve) => setTimeout(resolve, 250));
      return snapshotWithAction(targetSession, action, { scrolled: { dx: normalized.dx, dy: normalized.dy } });
    }

    if (action === 'read') {
      const read = await readPage(targetSession);
      const snapshot = await takeSnapshot(targetSession);
      return { ...snapshot, ...read, action };
    }

    return fail('unknown_action', `不支持的动作：${action}。`);
  } catch (error) {
    return actionFailed(targetSession, action, error);
  }
}

function enqueue(task) {
  const next = actionQueue.then(task, task);
  actionQueue = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * HTTP 服务唯一入口：POST /api/browser 的 JSON body 直接传入。
 *
 * @param {unknown} body 已解析的 JSON（不允许把 dataDir / 可执行文件路径放进来）
 * @param {{dataDir: string}} options HTTP 服务传入的私有目录；不来自请求体
 * @returns {Promise<Record<string, unknown>>} 可直接 JSON 序列化的结果（不套信封）
 */
export async function browserAction(body, options) {
  const dir = validateDataDir(options);
  if (!dir.ok) return dir;

  return enqueue(async () => {
    try {
      return await runAction(body, dir.path);
    } catch (error) {
      return fail('internal_error', `浏览器操作失败：${sanitizeError(error, dir.path)}`);
    }
  });
}

/**
 * 关闭浏览器并释放持久会话。HTTP 服务在进程退出 / 用户登出时应调用。
 * 可重复调用；没有会话时返回 { ok:true, closed:false }。
 */
export async function closeBrowser() {
  const target = session;
  session = null;
  if (!target) return { ok: true, closed: false };
  try {
    await target.context.close();
    return { ok: true, closed: true };
  } catch (error) {
    return { ok: false, closed: true, error: sanitizeError(error, target.dataDir) };
  }
}
