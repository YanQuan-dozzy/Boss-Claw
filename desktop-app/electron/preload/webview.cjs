// electron/preload/webview.cjs —— BossClaw 内置浏览器 webview 预加载（重写版）
//
// 重写目标（对齐 boss-auto-job-main 的官方接口链路，替代脆弱的 DOM 自动化）：
//   1. BOSS 官方 API 通道（boss-api）：在 zhipin.com 页面上下文执行 fetch，
//      自动携带登录 cookie + 页面 JS 生成的反爬 token，稳定拿到岗位列表 / 卡片 / 投递结果。
//      - 采集  : GET  /wapi/zpgeek/search/joblist.json?scene=1&query=..&city=..&page=..&pageSize=30
//      - 详情  : GET  /wapi/zpgeek/job/card.json?encryptJobId=..   （含 encryptUserId）
//      - 投递  : POST /wapi/zpgeek/friend/add.json { encryptJobId, encryptBossId, greeting }
//   2. 页面信息回传（nav / login-state）供地址栏、标签页、登录态显示。
//   3. 真实输入通道（jc:webview-input）——BOSS 受控 contenteditable 只认真实输入（isTrusted:true）。
//      · 收口第一期：**BOSS 聊天链路**（立即沟通 / 发送按钮 / 弹窗确认 / 输入前悬停）
//        已改为真实事件优先（humanClickElement：真实优先、合成兜底，带重复点击去重）。
//      · 采集用的卡片点击**必须保持合成**（依赖 cancelable 事件阻止默认导航），见 clickElement 注释。
//      · 非 BOSS 平台按钮（智联 / 猎聘 / 前程无忧）**本期未收口**：那些平台的合成点击已验证可用，
//        无证据支持下改动属盲改。收口前置条件 = 先在真机确认其同样校验 isTrusted。
//   4. DOM 兜底投递（start-apply 简化版）——仅当 API 返回未知码 / 网络异常时使用。
//
// 安全不变量（AGENTS.md 2.1）：未确认文字气泡不计成功；招呼语非空；验证码/风控立即停止交人工；
// 不绕过平台安全措施。code 36/32/35/37/38 统一映射风控码，由上层（Workbench + safety.ts）处理。
'use strict';

const { ipcRenderer, webFrame } = require('electron');
// 多平台 DOM 适配表（webview 侧唯一权威：列表选择器 / 链接形态 / 页面形态判定）。
// 纯数据 + 纯函数、零 DOM 依赖 → 可直接单测（见 desktop-app/tmp/probe-webview-platforms.cjs）。
const ADAPTERS = require('./platform-adapters.cjs');
// 猎聘 IM 状态读取（纯 DOM 读取，零 Electron 依赖 → 可离线回归）。
// 「会话窗口打开」不等于「招呼语已发送」，故发送与确认都以此模块的状态快照为准。
const { readLiepinImState, findNewLiepinConversation, normalizeLiepinText, readLiepinDeliveryState } = require('./liepin-im.cjs');
// 人类化输入计划（纯函数，零 DOM 依赖 → 单测见 desktop-app/scripts/humanize-regression.mjs）。
// 只负责「怎么动」，不发事件；真实点击/输入仍走 jc:webview-input 主进程通道。
const humanize = require('./humanize.cjs');
// 出站文本闸门（与主进程 electron/lib/outbound-text.cjs 同一实现，事故 A2）：
// 内置浏览器的招呼语 / 预填同样可能拿到结构化对象，必须在写入页面前拒绝 `[object Object]`。
const { validateOutboundText } = require('../lib/outbound-text.cjs');

/** 校验一条即将写入页面 / 发出的文本：ok=false 时调用方必须停止发送并回报 reason。 */
function gateOutboundText(raw) {
  const v = validateOutboundText(raw);
  return v.ok ? { ok: true, text: v.text } : { ok: false, reason: `${v.message}（${v.code}）` };
}
// ===== 防重复注入保护（session.setPreloads 与元素 preload 属性双路径可能重复注入同一脚本）=====
(function () {
  if (typeof window !== 'undefined' && window.__bossclawWebviewPreload) return;
  try { window.__bossclawWebviewPreload = Date.now(); } catch {}

// ===== preload 注入 console 铁证（穿透 sandbox：console 会到达 guest console-message → main 诊断文件）=====
try { console.log('BOSS-CLAW-PRELOAD-INJECTED url=' + location.href); } catch {}

// ===== 基础工具 =====
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function notify(channel, data) {
  try { ipcRenderer.sendToHost(channel, data); } catch {}
}

// ===== preload 健康探针：脚本一旦注入即回传（诊断「preload 未加载/崩溃」）=====
// 若日志区出现 [DOM-DUMP]{"type":"preload-alive"...} 说明 preload 注入成功、IPC 监听器已注册；
// 若完全没有，则 preload 未注入或注入前崩溃（配合 webview 的 preload-error 事件定位）。
try { notify('preload-alive', { url: location.href, time: Date.now() }); } catch {}

// ===== preload 注入标记（供主进程 dom-ready 后 executeJavaScript 检查，写入 diag 文件）=====
// sandboxed preload 与页面共享 window，此标记在页面上下文可见；无此标记 = preload 未注入
try { window.__bossclawPreload = Date.now(); } catch {}

// 注：主世界反检测补丁**不在 preload 注入**，原因见
// tmp/stealth-probe/out/verify-inject-timing-*.json：
//   本 preload 运行在隔离世界，改不了主世界 navigator；改用 webFrame.executeJavaScript 送主世界
//   虽然可行，但实测其执行时机**仍晚于页面第一段内联脚本**（head 采样时补丁标记为 null），
//   与主进程 did-start-loading 通道等价、却多一层依赖 —— 故不做。
//   另实测：preload 内 require 向上跳出目录会 module not found（仅同目录相对路径可用）。
//   补丁注入统一由 main.cjs 的 injectStealth 负责（did-start-loading + dom-ready 双时机）。
//   唯一能抢在文档创建前注入主世界的是 CDP Page.addScriptToEvaluateOnNewDocument（路线 B，见报告 §6）。

function visible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
}

function textOf(el) { return String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim(); }

// 原始文本行（**未压平空白**）：`textOf()` 会把换行压成空格，凡是「按行取字段」的兜底（标题首行 /
// 公司行）都不能用它拆行 —— 旧实现 `textOf(card).split(/\n+/)` 恒得到「整卡一行」，
// 于是标题首行兜底退化成整卡文本（智联新版卡片实测：标题含薪资/标签/公司/地点，再被 slice(0,80) 截断），
// 公司行兜底则恒不命中（slice(1) 为空）而静默失效。取原始行必须走这里。
function rawLines(el) {
  return String(el?.innerText || el?.textContent || '')
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

// BOSS 直聘薪资「字体混淆」还原：平台把薪资里的数字替换为 Unicode 私有区（PUA）码位，
// 再用自定义字体渲染，DOM 文本因此不含可读数字（'0-9' → U+E031-U+E03A，'.' → U+E02F）。
// 实测为固定线性偏移（PUA = 数字 ASCII + 0xE001），还原后才能正常展示/解析薪资区间。
function decodeSalaryDigits(s) {
  return String(s == null ? '' : s).replace(/[\uE02F\uE031-\uE03A]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xE001));
}

// 岗位描述清洗：DOM 兜底抓取详情容器时可能匹配到过大的节点（整页文本），
// 混入页面级噪音——「去App 与BOSS随时沟通」「求职工具 升级VIP」「热门职位/热门城市/
// 热门企业/附近城市」推荐区、以及标题行操作按钮「收藏/立即沟通/举报/微信扫码分享」。
// 统一在此剔除，只保留岗位相关信息（标题行 + 职位描述正文 + HR 信息）。
function cleanJobDescription(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // 终止锚点：首个命中位置之后均为页面级内容，直接截断
  const cutAt = text.search(
    /去App|前往App|与BOSS随时沟通|求职工具|升级VIP|去升级|热门职位|热门城市|热门企业|附近城市|点击查看地图|查看更多信息|查看地图|工作地址|下载BOSS直聘|下载App|打开App|扫码下载/
  );
  let cleaned = cutAt >= 0 ? text.slice(0, cutAt) : text;
  // 显式删除词：标题行/banner 的操作按钮与分享文案
  cleaned = cleaned
    .replace(/\s*收藏\s*/g, ' ')
    .replace(/\s*立即沟通\s*/g, ' ')
    .replace(/\s*举报\s*/g, ' ')
    .replace(/\s*微信扫码分享\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned;
}
const all = (sel, root = document) => {
  try { return Array.from((root && root.querySelectorAll) ? root.querySelectorAll(sel) : document.querySelectorAll(sel)); }
  catch { return []; }
};
const $ = (sel, root = document) => { try { return (root && root.querySelector) ? root.querySelector(sel) : document.querySelector(sel); } catch { return null; } };

async function waitFor(check, timeout = 12000, label = '页面条件') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const v = await check(); if (v) return v; } catch {}
    await sleep(200);
  }
  return null;
}

// 人类化延迟抖动：baseMs 为「标称间隔」，实际等待在 ±jitterRatio（默认 0.35，即 65%~135%）内随机。
// 用途：投递/点击动作链的所有固定等待必须用它——反复出现的固定毫秒间隔是机器人识别特征（对应
// job-claw-main 的 humanizeDelay 思路），每次取值都不同可显著降低被风控规律判定的概率。
function jitterDelay(baseMs, jitterRatio = 0.35) {
  const base = Math.max(40, Number(baseMs) || 0);
  const span = base * jitterRatio;
  return sleep(Math.round(base + (Math.random() * 2 - 1) * span));
}

// ===== 平台分发（多平台适配：BOSS + 猎聘 + 智联 + 51Job）=====
// BOSS 直聘走完整 boss-api / 视觉采集链路（下方原逻辑不变）；
// 其余平台提供轻量适配：列表页判定 + 卡片提取 + 详情提取 + 「加入任务」（手动浏览/采集）。
// 投递动作仍由 Camoufox Python 桥负责（本 preload 不重复实现）。
// 平台判定统一走适配表（hostname 相等或点号后缀，与 src/lib/bossclaw/platforms.ts 同口径）。
// 历史实现是 host.includes('liepin.com')（子串命中）：对真实域名（www./wow./sou./we./jobs. 前缀）
// 结果完全一致，但子串匹配会把 evil-liepin.com 之类误判——改为后缀匹配后更严格。
function detectPlatform() {
  return ADAPTERS.detectPlatform(location.hostname);
}
const PLATFORM = detectPlatform();

// 列表卡片候选选择器（按平台取；BOSS 保留真机验证过的 8 个候选，逐字未改）
const PLATFORM_LIST_SELECTORS = ADAPTERS.PLATFORM_CARD_SELECTORS;
// 当前平台的适配常量（webview 采集链路的唯一差异来源）
const LINK_SELECTOR = ADAPTERS.PLATFORM_LINK_SELECTOR[PLATFORM];
const FIELD_SELECTORS = ADAPTERS.PLATFORM_FIELD_SELECTORS[PLATFORM] || ADAPTERS.PLATFORM_FIELD_SELECTORS.boss;
const LIST_ROOT_SELECTORS = ADAPTERS.PLATFORM_LIST_ROOT_SELECTORS[PLATFORM] || ADAPTERS.PLATFORM_LIST_ROOT_SELECTORS.boss;
const SCROLLER_SELECTORS = ADAPTERS.PLATFORM_SCROLLER_SELECTORS[PLATFORM] || ADAPTERS.PLATFORM_SCROLLER_SELECTORS.boss;

function pickText(selectors, root = document) {
  for (const sel of selectors) {
    const el = $(sel, root);
    if (el) { const t = textOf(el); if (t) return t; }
  }
  return '';
}

function platformCollectCards() {
  const sels = PLATFORM_LIST_SELECTORS[PLATFORM] || [];
  const out = [];
  const seen = new Set();
  for (const sel of sels) {
    for (const el of all(sel)) {
      if (seen.has(el)) continue;
      seen.add(el);
      const card = el.closest(ADAPTERS.PLATFORM_CARD_CONTAINER_SELECTOR[PLATFORM] || 'li') || el;
      if (visible(card) && textOf(card).length > 5 && textOf(card).length <= 900) out.push(card);
    }
  }
  return [...new Set(out)];
}

function platformListPage() {
  const url = String(location.href || '');
  const count = (() => { try { return platformCollectCards().length; } catch { return 0; } })();
  // 列表页判定统一走适配表（URL 形态 + 非详情页）
  return { isListPage: ADAPTERS.isListPage(PLATFORM, url), listCardCount: count };
}

// 非 BOSS 平台详情页岗位提取（URL jobId + 通用文本字段）
function platformExtractJob() {
  const url = location.href;
  // jobId 统一走适配表唯一权威（覆盖猎聘 /job/ 与 SEO /a/ 两种形态，见 jobIdFromUrl 注释）
  const jobId = ADAPTERS.jobIdFromUrl(url);
  const title = pickText(['h1', '[class*="job-title"]', '[class*="job-name"]', '[class*="position"] h3', 'title']) || document.title;
  // 公司名：窄选择器优先，避免 [class*="company"] 命中地点容器；cleanCompanyName 兜底
  const company = cleanCompanyName(pickText(['[class*="company-name"] .name', '[class*="company-name"]', '[class*="companyName"]', '[class*="comp-name"]', '.cname', 'a[href*="gongsi"]', 'a[href*="company"]']));
  const salary = decodeSalaryDigits(pickText(['[class*="salary"]', '[class*="sal"]', '[class*="price"]', '[class*="money"]']));
  const location = pickText(['[class*="job-area"]', '[class*="area"]', '[class*="address"]', '[class*="location"]']);
  const description = textOf(document.body).slice(0, 6000);
  notify('job-extracted', {
    platform: PLATFORM,
    url,
    title,
    company,
    salary,
    location,
    description,
    jobId,
    ...platformListPage(),
  });
}


// ===== 横向滚动兜底（修复 PC 站页面被截断、无法左右滑动）=====
// 根因1：智联等固定宽度站点 html/body 设了 overflow-x:hidden + 固定宽度布局，当内置
// webview 视口宽度小于其设计最小宽度时，右侧内容被裁剪且无横向滚动条，无法左右拖动。
// 根因2：BOSS 直聘为响应式布局，窄视口下内容被压缩填满视口（无横向溢出），同样不会
// 出现横向滚动条（实测确认）。
// 修复：1) 强制 html/body 允许横向滚动并显示滚动条（全平台）；
//      2) BOSS 额外强制根元素保持桌面设计宽度 min-width:1200px —— 视口更窄时产生
//         横向溢出 → 出现横向滚动条，与固定宽度平台行为一致；视口 ≥ 1200px 时
//         无溢出、不产生滚动条，无副作用。
// 部分站点用 JS 反复重置 overflow，用 MutationObserver 兜底覆盖。外部容器
// .browser-viewport/.browser-pane 的 overflow:hidden 不影响 webview 内部 OOPIF
// 自身滚动，故此处从页面上下文修复。
function injectHorizontalScrollFix() {
  const CSS = [
    // 把 html 锁成视口高度的滚动容器：横向滚动条因此固定在 webview 视口底边（与纵向一致常驻），
    // 而非随文档流出现在整页底部（须拉到最底才出现）。body 的 overflow 设为 visible，
    // 让横向/纵向溢出统一由 html 处理（CSS overflow 传播规则）。
    'html {',
    '  height: 100% !important;',
    '  max-height: 100% !important;',
    '  overflow-x: auto !important;',
    '  overflow-y: auto !important;',
    '  -ms-overflow-style: auto !important;',
    '  scrollbar-width: auto !important;',
    PLATFORM === 'boss' ? '  min-width: 1200px !important;' : '',
    '}',
    'body {',
    '  min-height: 100% !important;',
    '  max-width: none !important;',
    '  width: auto !important;',
    '  overflow-x: visible !important;',
    '  overflow-y: visible !important;',
    PLATFORM === 'boss' ? '  min-width: 1200px !important;' : '',
    '}',
    '::-webkit-scrollbar { width: 11px !important; height: 11px !important; display: block !important; }',
    '::-webkit-scrollbar-thumb { background: rgba(0,0,0,0.28) !important; border-radius: 6px !important; }',
    '::-webkit-scrollbar-track { background: rgba(0,0,0,0.04) !important; }',
  ].join('\n');

  const applyStyle = () => {
    if (document.getElementById('bossclaw-scrollfix')) return;
    const s = document.createElement('style');
    s.id = 'bossclaw-scrollfix';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  };

  // 兜底：部分站点用 JS 反复重置 html/body 的 overflow 为 hidden，强制改回
  // （html 改 auto 作为视口滚动容器，body 改 visible 让溢出传播给 html）
  const enforceOverflow = () => {
    try {
      const html = document.documentElement;
      const body = document.body;
      if (html && (html.style.overflowX === 'hidden' || html.style.overflow === 'hidden')) {
        html.style.overflowX = 'auto';
        html.style.overflow = 'auto';
      }
      if (body && (body.style.overflowX === 'hidden' || body.style.overflow === 'hidden')) {
        body.style.overflowX = 'visible';
        body.style.overflow = 'visible';
      }
    } catch {}
  };

  const start = () => {
    applyStyle();
    enforceOverflow();
    try {
      const obs = new MutationObserver(() => enforceOverflow());
      if (document.documentElement) obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
      if (document.body) obs.observe(document.body, { attributes: true, attributeFilter: ['style'] });
    } catch {}
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
  // SPA 路由切换 / 延迟脚本重置后二次兜底
  setTimeout(enforceOverflow, 800);
  setTimeout(enforceOverflow, 2000);
}

// ===== 页面信息回传 =====
// SPA 历史栈：BOSS 直聘内部分页/岗位跳转走 history.pushState/replaceState，
// Electron <webview> 原生 goBack/goForward 只认「整页导航」，pushState 不计入，
// 导致内置浏览器前进/后退在 SPA 内失效。这里在页面上下文自维护 URL 栈 + 索引，
// 用 History API（history.back/forward，同时兼容 SPA 与整页导航）实现前进后退。
const spaHistory = [];
let spaIndex = -1;

function spaRecord() {
  try {
    const url = location.href;
    const existing = spaHistory.indexOf(url);
    if (existing >= 0) {
      spaIndex = existing;
    } else if (spaIndex < 0 && spaHistory.length === 0) {
      spaHistory.push(url);
      spaIndex = 0;
    } else {
      spaHistory.splice(spaIndex + 1); // 丢弃“前进历史”
      spaHistory.push(url);
      spaIndex = spaHistory.length - 1;
    }
  } catch {}
}

// 覆盖 pushState / replaceState，捕获 SPA 内部跳转
try {
  const _push = history.pushState.bind(history);
  history.pushState = function (...args) { _push(...args); spaRecord(); };
  const _replace = history.replaceState.bind(history);
  history.replaceState = function (...args) { _replace(...args); spaRecord(); };
} catch {}
window.addEventListener('popstate', () => spaRecord());
window.addEventListener('hashchange', () => spaRecord());

// 前进/后退命令：由渲染层经 webview.send 触发，页面内调用 History API
ipcRenderer.on('spa-back', () => { try { spaRecord(); history.back(); } catch {} });
ipcRenderer.on('spa-forward', () => { try { spaRecord(); history.forward(); } catch {} });
ipcRenderer.on('force-resize', () => { try { window.dispatchEvent(new Event('resize')); } catch {} });

let lastNavSig = ''; // 导航状态变化去重：内容未变则不重复上报（BOSS 页 DOM 高频变动时防止每帧 IPC 风暴）
function reportNav() {
  try {
    const canGoBack = spaIndex > 0;
    const canGoForward = spaIndex >= 0 && spaIndex < spaHistory.length - 1;
    const sig = location.href + '\u0001' + document.title + '\u0001' + (canGoBack ? '1' : '0') + (canGoForward ? '1' : '0');
    if (sig === lastNavSig) return;
    lastNavSig = sig;
    notify('nav', { url: location.href, title: document.title, canGoBack, canGoForward });
  } catch {}
}

// BOSS 登录态 DOM 检测（权威判断在 main.cjs jc:boss-login 读 wt2 cookie；此处做页面级实时回传）
function detectLogin() {
  try {
    const url = String(location.href || '');
    if (/\/web\/user\/|passport|security-check/i.test(url)) return { loggedIn: false, evidence: 'login-page' };
    const loggedSelectors = ['.avatar-content', '.user-name', '.nav-user', '[class*="avatar"]', 'a[ka*="geek-home"]', '.geek-nav .nav-user'];
    for (const sel of loggedSelectors) {
      const el = $(sel);
      if (el && textOf(el)) return { loggedIn: true, evidence: sel };
    }
    const header = $('header, .header, #header, .nav, .top-nav');
    const headerText = (header && header.textContent) || '';
    if (/登录\s*\/\s*注册|扫码登录|立即登录/.test(headerText)) return { loggedIn: false, evidence: 'header-login' };
    return { loggedIn: false, evidence: 'unknown', url };
  } catch (e) {
    return { loggedIn: false, error: String(e?.message || e) };
  }
}
let lastLoginSig = ''; // 登录态变化去重：结果与上次一致则不重复上报
function reportLogin() { try { const d = detectLogin(); const sig = JSON.stringify(d); if (sig === lastLoginSig) return; lastLoginSig = sig; notify('login-state', d); } catch {} }

// ===== 风控码 =====
function riskCodeMessage(code) {
  switch (Number(code)) {
    case 17: return '登录已失效，请重新登录';
    case 31: return '登录已失效，请重新登录';
    case 32: return '账户已被限制/封禁';
    case 35: return '需要安全验证（滑块/点选）';
    case 36: return '账户异常，需人工验证';
    case 37: return '检测到环境异常';
    case 38: return '检测到环境异常（未登录）';
    case 1006: return '请求过于频繁，已被限速';
    default: return '平台风控拦截';
  }
}

// ===== BOSS 官方 API =====
// 在 zhipin.com 页面上下文执行 fetch：登录 cookie 由 Electron persist:bossclaw 会话自动携带，
// 反爬 token（zp_stoken）由页面 JS 在导航时生成并随请求自动带上，无需手动提取。
// options.timeoutMs 可覆盖单次请求超时（默认 15s；「加入任务」提取链用 8s，确保 API 超时后
// DOM 兜底仍在渲染层 10s 解析预算内完成，避免超时兜底空卡）。
async function zpFetch(path, options = {}) {
  const { timeoutMs = 15000, ...fetchOpts } = options;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      credentials: 'include',
      signal: ctrl.signal,
      headers: { 'X-Requested-With': 'XMLHttpRequest', ...(fetchOpts.headers || {}) },
      ...fetchOpts,
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return await res.json();
  } catch (e) {
    return { error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function handleBossApi(action, params = {}) {
  switch (action) {
    case 'joblist': {
      const query = String(params.query || '').trim();
      const city = String(params.city || '100010000');
      const page = Math.max(1, Number(params.page) || 1);
      const pageSize = Math.min(50, Math.max(1, Number(params.pageSize) || 30));
      const url = `/wapi/zpgeek/search/joblist.json?scene=1&query=${encodeURIComponent(query)}&city=${encodeURIComponent(city)}&page=${page}&pageSize=${pageSize}`;
      return await zpFetch(url);
    }
    case 'jobCard': {
      const jid = String(params.encryptJobId || '').trim();
      if (!jid) return { error: 'missing encryptJobId' };
      return await zpFetch(`/wapi/zpgeek/job/card.json?encryptJobId=${encodeURIComponent(jid)}`);
    }
    case 'jobDetail': {
      const jid = String(params.encryptJobId || '').trim();
      if (!jid) return { error: 'missing encryptJobId' };
      return await zpFetch(`/wapi/zpgeek/job/detail.json?encryptJobId=${encodeURIComponent(jid)}`);
    }
    case 'friendAdd': {
      const encryptJobId = String(params.encryptJobId || '').trim();
      const encryptBossId = String(params.encryptBossId || '').trim();
      const gated = gateOutboundText(params.greeting);
      if (!gated.ok) return { error: gated.reason };
      const greeting = gated.text;
      if (!encryptJobId) return { error: 'missing encryptJobId' };
      const body = { encryptJobId, greeting };
      if (encryptBossId) body.encryptBossId = encryptBossId;
      return await zpFetch('/wapi/zpgeek/friend/add.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    default:
      return { error: 'unknown action: ' + action };
  }
}

// ===== 岗位提取：URL 提取 jobId → card.json API（优先）→ DOM 兜底 =====
function extractEncryptJobIdFromUrl(url) {
  const m = String(url || location.href || '').match(/job_detail\/([^/?#.]+)/i);
  if (m) return m[1].replace(/\.html$/i, '');
  return '';
}

// 从详情页内嵌脚本中的 var _jobInfo = { job_id, user_id, job_name, job_salary, company, ... } 提取权威岗位数据。
// 该对象是页面自身渲染出来的，必然与网页展示一致；card.json API（缺 securityId 可能返回错岗）或
// DOM banner 选择器（新版页面不匹配）拿到与页面不符的数据时，用它覆盖，保证「加入任务」入队信息与网页一致。
// 用正则按 key 精确取值（不 eval 页面脚本，避免注入风险）。
function extractEmbeddedJobInfo() {
  const texts = [];
  document.querySelectorAll('script').forEach((s) => {
    const t = s.textContent || '';
    if (/_jobInfo\s*[:=]/.test(t)) texts.push(t);
  });
  const g = (key) => {
    for (const t of texts) {
      const m = t.match(new RegExp(key + '\\s*[:=]\\s*[\'“]([^\'”]*?)[\'“]'));
      if (m) {
        const v = m[1].trim();
        if (v) return v;
      }
    }
    return '';
  };
  return {
    title: g('job_name'),
    salary: g('job_salary'),
    company: g('company'),
    encryptUserId: g('user_id'),
    securityId: g('securityId'),
  };
}

// meta[name=description] 规格化职场信息（薪资/地点/要求），meta 必然反映当前岗位，作为权威兜底之一。
function metaJobBasics() {
  const c = metaDescriptionText();
  if (!c) return {};
  const out = {};
  const salary = c.match(/薪资\s*[:：]\s*([^，,。；]+)/);
  if (salary) out.salary = salary[1].trim();
  const loc = c.match(/地点\s*[:：]\s*([^，,。；]+)/);
  if (loc) out.location = loc[1].trim();
  const req = c.match(/(?:要求|经验)\s*[:：]\s*([^，,。；]+)/);
  if (req) out.requirement = req[1].trim();
  return out;
}

// meta[name=keywords] 第一个 token 即岗位名（如「中级JAVA工程师,…」）。
function titleFromMetaKeywords() {
  const k = document.querySelector('meta[name="keywords"]');
  const raw = k && k.content ? String(k.content) : '';
  const first = String(raw).split(',')[0].trim();
  if (first && first.length <= 80) return first;
  return '';
}

// 用页面权威数据覆盖 title/company/salary/location：优先 _jobInfo，回退 meta description/keywords 与 <title>。
// meta 与内嵌 _jobInfo 必然反映「当前详情页岗位」，可纠正 card.json API 缺 securityId 时返回的错岗（如把
//「中级JAVA工程师 7-12K」误报成「Java开发工程师 5-10K」），保证「加入任务」入队卡片信息与网页一致。
// 仅当当前页确为岗位详情页时才覆盖，避免列表页的通用 meta 误写。
function applyEmbeddedOverlay(job) {
  if (!/job_detail|jobdetail/i.test(String(location.href || ''))) return job;
  const embedded = extractEmbeddedJobInfo();
  const basics = metaJobBasics();
  const kwTitle = titleFromMetaKeywords();
  const out = { ...job };
  if (embedded.company) out.company = embedded.company;
  else { const ct = companyFromTitle(); if (ct) out.company = ct; }
  if (embedded.title || kwTitle) out.title = embedded.title || kwTitle;
  if (embedded.salary || basics.salary) out.salary = embedded.salary || basics.salary;
  if (basics.location) out.location = basics.location;
  if (!out.description && basics.requirement) out.description = basics.requirement;
  if (embedded.encryptUserId) out.encryptUserId = embedded.encryptUserId;
  if (embedded.securityId) out.securityId = embedded.securityId;
  return out;
}

// DOM 兜底：从详情页 banner 提取岗位基本信息（API 失败时用）
// 工作制度 / 福利标签提取（如「周末双休」「大小周」「单休」「做六休一」）。
// 用途：日薪（元/天）折算月薪时的月工作日基数（双休 22 / 大小周 24 / 单休 26），
// 见渲染层 src/lib/bossclaw/workSchedule.ts。只保留短标签，避免把整段 JD 文本混进来。
//
// 除工作制度外，还提取「有用福利」（五险一金 / 年终奖 / 带薪年假 等展示用福利），
// 供工作台中间「岗位进度」列表直接展示，替代干燥的 HR 活跃度。来源分两个：
//   1) BOSS meta[name=description] 规格化文案里的「福利：年终奖、员工旅游、五险，…」；
//   2) 详情页标签区（.job-tags span 等）。
const WELFARE_BENEFIT_RE =
  /(五险一金|六险一金|三险一金|五险|住房公积金|公积金|年终奖|年终分红|绩效奖金|带薪年假|带薪休假|定期体检|补充医疗|股票期权|股权激励|生日福利|节日福利|节假日福利|团建聚餐|团建|免费午餐|免费三餐|员工食堂|零食下午茶|全勤奖|加班补助|加班补贴|夜班补助|夜班补贴|交通补助|交通补贴|住房补贴|房补|餐补|饭补|有无线网|节假日加班费|企业年金|底薪加提成|保底工资|员工旅游|年度旅游|免费班车|弹性工作|人才公寓|提供宿舍|宿舍|包住|包吃|双休|大小周|单休|轮休)/;
// 工作制度信号（供日薪折算月工作日基数的 workSchedule 识别，见 workSchedule.ts）
const WELFARE_WORK_RE = /休|班|工作制|弹性/;
// 排除非福利噪声（活跃 / 开聊 / 招聘方措辞等）
const WELFARE_NOISE_RE = /在线|刚刚|开聊|随时随地|直接|招聘|hr|擅长|沟通/;

function metaDescriptionText() {
  const m = document.querySelector('meta[name="description"]');
  return m && m.content ? String(m.content) : '';
}

// 从 BOSS 规格化 meta description 提取「有用福利」（如「福利：年终奖、员工旅游、五险」）。
function extractBenefitsFromMeta() {
  const content = metaDescriptionText();
  if (!content) return [];
  const seg = content.match(/福利\s*[:：]\s*([^。；]+)/);
  if (!seg) return [];
  return seg[1]
    .split(/[、,，,;；]/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 12 && !WELFARE_NOISE_RE.test(t) && WELFARE_BENEFIT_RE.test(t));
}

// 采集路径源码兜底（与「加入任务」同口径）：列表页当前文档的 meta description 是列表通用文案，
// 拿不到该岗位详情福利。直接抓岗位详情页 HTML（同源 fetch + 登录态），从源码 meta description
// 提取「福利：…」段与正/负信号关键字并入 welfare，保证工作台五险一金等标签可显示。
// 抓取失败（风控/网络/非详情链接）静默返回空，不阻塞采集主循环。
async function fetchDetailSourceWelfare(jobUrl) {
  try {
    const u = String(jobUrl || '');
    if (!/job_detail|jobdetail/i.test(u)) return [];
    const res = await fetch(u, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    if (!res.ok) return [];
    const html = await res.text();
    if (!html || html.length < 200) return [];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const content = (doc.querySelector('meta[name="description"]')?.content || '').trim();
    if (!content) return [];
    const seg = content.match(/福利\s*[:：]\s*([^。；]+)/);
    const out = [];
    if (seg) {
      for (const t of seg[1].split(/[、,，,;；]/)) {
        const tt = String(t).trim();
        if (tt.length >= 2 && tt.length <= 12 && !WELFARE_NOISE_RE.test(tt) && WELFARE_BENEFIT_RE.test(tt)) out.push(tt);
      }
    }
    return [...new Set([...out, ...scanPositiveKeywords(content), ...scanRiskKeywords(content)])];
  } catch { return []; }
}

// 潜在「陷阱」关键字（工作台标黄提示）。不限于福利段——整段 meta description + JD 描述均参与命中，
// 命中即追加进 welfare 供黄标展示（如 高提成/底薪加提成/期权/押金/培训费/管培生/保录/直签 …）。
const RISK_KEYWORDS = [
  ['弹性工作/弹性工时', /弹性工作|弹性工时|弹性上下班|不定时工时|不固定工时/],
  ['不定时工作制', /不定时工作制|不定时工时制/],
  ['高提成', /高提成|提成上不封顶|上不封顶|提成不封顶/],
  ['底薪加提成', /底薪\s*[加和]?\s*提成|底薪提成/],
  ['有责底薪', /有责底薪/],
  ['无责底薪', /无责底薪/],
  ['期权/股权', /期权|股权激励|虚拟股权/],
  ['分红', /项目分红|事业合伙人|分红/],
  ['押金/培训费', /押金|培训费|岗前培训|服装费|保证金|实训|先交|先付费/],
  ['试岗', /无薪试岗|试岗/],
  ['管培生', /管培生/],
  ['储备干部', /储备干部/],
  ['保录/直签', /保录|直签/],
  ['抗压/吃苦', /抗压能力强|能吃苦耐劳|抗压/],
  // 发散补充的常见用工风险（与渲染层 welfareTag 同口径，确保 meta/JD 中命中即入库）
  ['无偿加班', /无偿加班|加班文化|强制加班|经常加班|加班较多|加班严重|加班多/],
  ['狼性/末位淘汰', /狼性文化|末位淘汰|末尾淘汰/],
  ['试用期不缴社保', /试用期不缴|试用期无社保|不缴社保|转正才缴/],
  ['长期试用期', /试用期\s*(?:[6-9]\d*|1[0-9]|一年|1年|半年)\s*个?月?/],
  ['长期出差/驻场', /长期出差|频繁出差|出差频繁|驻场/],
  ['无薪实习', /无薪实习|无工资实习|不给实习工资/],
  ['就业歧视', /限男性|限女性|限35岁|已婚已育优先|未婚未育优先/],
];
function scanRiskKeywords(...texts) {
  const t = texts.filter(Boolean).join(' ');
  if (!t) return [];
  return RISK_KEYWORDS.filter(([, re]) => re.test(t)).map(([label]) => label);
}

// 好工作「正面信号」关键字（工作台绿标）。不限于福利段——整段 meta description + JD 描述均参与命中，
// 命中即追加进 welfare 供绿标展示（如 六险二金/13薪/带薪病假/加班费/调休/免费班车/上市公司/不内卷 …）。
const POSITIVE_KEYWORDS = [
  ['六险二金', /六险二金|6险2金/],
  ['九险二金', /九险二金|9险2金/],
  ['六险一金', /六险一金/],
  ['五险一金', /五险一金/],
  ['三险一金', /三险一金/],
  ['五险', /[五5]险/],
  ['住房公积金', /住房公积金/],
  ['公积金', /公积金|住房公积金/],
  ['补充医疗', /补充医疗|补充商业保险|补充商业医疗/],
  ['补充养老', /补充养老|企业年金/],
  ['13薪', /13薪/],
  ['14薪', /14薪/],
  ['15薪', /15薪/],
  ['16薪', /16薪/],
  ['年底双薪', /年底双薪|年末双薪|十三薪/],
  ['年终奖', /年终奖/],
  ['绩效奖金', /绩效奖金|绩效奖/],
  ['带薪年假', /带薪年假|带薪休假/],
  ['带薪病假', /带薪病假|全薪病假/],
  ['加班补助', /加班补助|加班补贴|加班费|加班工资/],
  ['调休', /调休/],
  ['加班餐', /加班餐/],
  ['打车报销', /打车报销|车费报销/],
  ['免费三餐', /免费三餐|免费早午餐|免费工作餐|包三餐/],
  ['员工食堂', /员工食堂|食堂/],
  ['餐补', /餐补|饭补/],
  ['交通补助', /交通补助|交通补贴|通勤补助/],
  ['免费班车', /免费班车|班车/],
  ['住房补贴', /住房补贴|房补/],
  ['通讯补贴', /通讯补贴|话费补贴/],
  ['定期体检', /(免费|年度)?体检|年度体检/],
  ['健身房', /健身房/],
  ['节日福利', /节日福利|节假福利|节日礼物|过节费/],
  ['生日福利', /生日福利|生日礼/],
  ['员工旅游', /员工旅游|年度旅游|团建/],
  ['上市公司', /上市(公司)?/],
  ['500强', /500强|五百强/],
  ['不内卷', /不内卷|没有内卷|拒绝内卷/],
  ['无销售性质', /无销售性质|不含销售|纯文职|不推销/],
];
function scanPositiveKeywords(...texts) {
  const t = texts.filter(Boolean).join(' ');
  if (!t) return [];
  return POSITIVE_KEYWORDS.filter(([, re]) => re.test(t)).map(([label]) => label);
}

// 岗位发布时间/更新时间归一（僵尸岗位过滤 + 新鲜度排序的唯一数据源，见 priority.ts::freshnessPriority）。
// 优先结构元素文本（job-update / update-time / job-time），其次卡片/详情文本的关键词形态。
// 返回 priority.ts 可判级的文本（「今日更新」「N天前更新」「本周更新」等），未命中返回 ''。
function extractPublishTime(cardText, detailText) {
  const t = textOf($('[class*="job-update"],[class*="update-time"],[class*="publish"],[class*="job-time"]'))
    || String(cardText || '').match(/刚刚(?:更新|发布)|今日(?:更新|发布)|今天(?:更新|发布)|(?:昨天|昨日)(?:更新|发布)|\d+\s*(?:分钟|小时)前(?:更新|发布)|\d+\s*天前(?:更新|发布)|\d+\s*日内更新|本周更新|本月更新/)?.[0]
    || String(detailText || '').match(/发布于\s*[\d-]+|(?:更新|发布)于\s*\d+\s*(?:分钟|小时|天)前|(?:更新|发布)于\s*[\d]{1,2}[-/月]\d{1,2}/)?.[0]
    || '';
  return String(t || '').trim().slice(0, 40);
}

// 时间戳 → 可判级文本（对齐 Python 侧 camoufox_server.py::_fmt_publish_time）：
// card.json / joblist API 的 lastModifyTime 毫秒时间戳归一为「今日更新 / N天前更新」。
function formatPublishTime(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^\d+$/.test(s)) return s.slice(0, 40);
  const ms = Number(s);
  const ts = ms > 1e11 ? ms : ms * 1000; // 秒级 / 毫秒级兼容
  const delta = Date.now() - ts;
  if (!Number.isFinite(ts) || delta < 0) return '';
  const days = Math.floor(delta / 86400000);
  if (days <= 0) return '今日更新';
  if (days === 1) return '1天前更新';
  return `${days}天前更新`;
}

function extractWelfareTags(root) {
  const scope = root || document;
  // 详情页标签区：保留「有用福利」与工作制度短标签
  const nodes = all(
    '.job-tags span, .tag-all span, [class*="job-tag"] span, [class*="tag-list"] span, [class*="job-labels"] span, [class*="welfare"] span',
    scope
  );
  const domTags = nodes
    .map((el) => textOf(el))
    .filter((t) => t && t.length <= 12 && (WELFARE_BENEFIT_RE.test(t) || WELFARE_WORK_RE.test(t)) && !WELFARE_NOISE_RE.test(t));
  // meta description 兜底（BOSS 规格化文案里带「福利：…」）
  const metaTags = extractBenefitsFromMeta();
  // 「正面信号」与「陷阱」关键字：不限于福利段，整段 meta description + 页面正文均参与命中
  const bodyText = ((scope && scope.innerText) || document.body.innerText || '').slice(0, 3000);
  const positiveTags = scanPositiveKeywords(metaDescriptionText(), bodyText);
  const riskTags = scanRiskKeywords(metaDescriptionText(), bodyText);
  return [...new Set([...domTags, ...metaTags, ...positiveTags, ...riskTags])].slice(0, 16);
}

function extractJobFromDom() {
  const banner = $('.job-banner, .job-detail-header, .job-header');
  const scopeEl = banner || document.body;
  // 用「还原混淆后」的整段文本做兜底（PUA 数字先还原，否则薪资正则永远匹配不到）。
  // scopeText 覆盖更大范围（6000 字），避免薪资/城市出现在前 3000 字之外被漏掉。
  const scopeText = decodeSalaryDigits((scopeEl && scopeEl.innerText) || '').slice(0, 6000);
  const pick = (sels) => { for (const s of sels) { const t = textOf($(s)); if (t) return t; } return ''; };
  const title = pick(['.job-banner .name', 'h1.job-name', '[class*="job-title"] .name', '.job-title', '[class*="job-name"]', '.name', 'h1']) || document.title;
  // 公司名：精确窄选择器优先；末了用标题兜底（BOSS 标题固定含「_公司名招聘-BOSS直聘」），再用 cleanCompanyName 兜掉地点串
  const company = cleanCompanyName(pick(['.job-banner .company', '.company-name', '.company-info .name', '.company-brand', '.business-name', '[class*="company-name"]', '[class*="company"] .name', 'a[href*="gongsi"] .name', 'a[href*="gongsi"]']) || companyFromTitle());
  // 薪资：选择器优先；兜底正则在还原后的整段文本上跑（与采集 cardFields 同口径，
  // 新版页面/选择器不命中时也能从正文拿到薪资）
  const salary = decodeSalaryDigits(pick(['.job-banner .salary', '.salary', '.job-salary', '[class*="job-salary"]', '[class*="salary"]']))
    || matchSalaryText(scopeText)
    || '';
  // 地点：选择器优先（含新版 a.text-city 城市链接）；兜底城市关键字正则（与采集 cardFields 同口径），
  // 之后 applyEmbeddedOverlay 还会用 meta「地点：」权威覆盖。
  const location = pick(['.job-banner .location', '.job-area', '.job-location .location-address', '.location-address', '[class*="job-address"]', '[class*="location"]', 'a.text-city'])
    || scopeText.match(/北京|上海|广州|深圳|杭州|成都|西安|武汉|南京|苏州|天津|重庆|长沙|郑州|厦门|青岛|全国/)?.[0]
    || '';
  const description = cleanJobDescription(scopeText).slice(0, 1500);
  // 内嵌 _jobInfo 为权威：覆盖 title/company/salary，meta「地点：」覆盖 location，保证与网页一致
  const job = applyEmbeddedOverlay({ url: location.href, title, company, salary, location, description, welfare: extractWelfareTags(banner || document), publishTime: extractPublishTime('', scopeText) });
  // 诊断证据：关键字段全缺时带回「页面里到底有没有数据」，用于区分空壳页（未登录/被拦截）还是选择器不匹配
  if (!job.company && !job.salary && !job.location) {
    job.parseDiag = 'dom|' +
      `metaLen=${metaDescriptionText().length}|` +
      `embedded=${JSON.stringify(extractEmbeddedJobInfo())}|` +
      `titleLen=${String(document.title || '').length}|body=${String(scopeText || '').replace(/\s+/g, ' ').slice(0, 160)}`;
  }
  return job;
}

// 列表页判定：URL 是推荐/搜索列表页，或页面上存在 >1 张岗位卡片（供上层「加入任务」守卫用）。
// 详情页 URL（job_detail 等）必须短路为非列表：详情页常带「相关推荐/猜你喜欢」区块，
// 其 a[href*="/job_detail/"] 会被 collectCards 计入，导致 listCardCount>1 被上层误判为列表页。
function listPageInfo() {
  const href = String(location.href || '');
  if (/job_detail|jobdetail|\/job\/\d+/i.test(href)) {
    return { isListPage: false, listCardCount: 0 };
  }
  const cardCount = (() => { try { return collectCards().length; } catch { return 0; } })();
  const isListUrl = /\/web\/geek\/(job|jobs|recommend)\/?/i.test(String(location.pathname || ''));
  return { isListPage: isListUrl && !/job_detail/i.test(href), listCardCount: cardCount };
}

async function extractJob() {
  const jid = extractEncryptJobIdFromUrl();
  // API 风控/异常码仅作元数据回传（供上层感知），不再因 API 被拦而早退——页面 DOM 仍可能渲染完整岗位信息。
  // 若 API 出错就直接以 error/riskCode 早退，会让「加入任务」卡片公司/地点/薪资全缺、长期停留在「信息补全」。
  let apiRiskCode = null;
  let apiError = '';
  if (jid) {
    const card = await zpFetch(`/wapi/zpgeek/job/card.json?encryptJobId=${encodeURIComponent(jid)}`, { timeoutMs: 8000 });
    if (card && card.code === 0 && card.zpData) {
      const d = card.zpData;
      const method = (s) => { try { return String(s || ''); } catch { return ''; } };
      const apiJob = applyEmbeddedOverlay({
        url: location.href,
        title: d.jobName || d.jobTitle || document.title,
        company: cleanCompanyName(d.brandName || d.companyName || companyFromTitle() || ''),
        salary: decodeSalaryDigits(method(d.salaryDesc)),
        location: method(d.cityName || d.areaDistrict),
        description: method(d.jobDesc || d.postDescription),
        jobId: jid,
        encryptUserId: method(d.encryptUserId),
        bossName: method(d.bossName || d.recruiterName),
        bossTitle: method(d.bossTitle),
        skills: Array.isArray(d.skills) ? d.skills : [],
        labels: Array.isArray(d.jobLabels) ? d.jobLabels : [],
        // 福利/工作制度标签（如「周末双休」）：日薪折算月薪的工作日基数识别来源之一
        welfare: [
          ...(Array.isArray(d.welfareList) ? d.welfareList.map(String) : []),
          // 「正面信号」与「陷阱」关键字：对整段 JD 描述 + meta description 扫描（供工作台绿/黄标提示）
          ...scanPositiveKeywords(method(d.jobDesc || d.postDescription), metaDescriptionText()),
          ...scanRiskKeywords(method(d.jobDesc || d.postDescription), metaDescriptionText()),
        ],
        scaleName: method(d.scaleName),
        typeName: method(d.typeName),
        // 岗位发布时间：card.json 的 lastModifyTime（毫秒时间戳）/ lastModifyTimeStr 归一
        publishTime: formatPublishTime(d.lastModifyTime || d.lastModifyTimeStr || d.updateTime),
      });
      // API 数据残缺（连公司/薪资/地点都没有，常见于缺 securityId 或接口返回空壳）时不直接用，
      // 回退到 DOM 兜底：全文正则可补；仍缺则带回 parseDiag 供定位「空壳页 vs 选择器不匹配」。
      if (apiJob.company || apiJob.salary || apiJob.location) {
        try {
          console.log('BOSS-CLAW-WELFARE api descLen=' + method(d.jobDesc || '').length + ' metaLen=' + metaDescriptionText().length
            + ' welfare=' + JSON.stringify(apiJob.welfare));
        } catch (e) {}
        notify('job-extracted', { ...apiJob, ...listPageInfo() });
        return;
      }
    } else if (card && card.code && card.code !== 0) {
      // code 37（环境异常）/17（登录失效）等风控码：记录后仍继续 DOM 兜底（页面本身可能正常渲染）
      apiRiskCode = card.code;
      apiError = `job/card 接口 code=${card.code}`;
    }
  }
  // DOM 兜底：API 失败/空壳/风控码一律执行（避免早退导致「信息补全」）；风控码作为元数据带回，不丢失信号
  try {
    const _r = extractJobFromDom();
    try { console.log('BOSS-CLAW-WELFARE dom descLen=' + String(_r.description || '').length + ' metaLen=' + metaDescriptionText().length + ' welfare=' + JSON.stringify(_r.welfare)); } catch (e) {}
    const full = { ..._r, ...listPageInfo() };
    if (apiRiskCode != null) { full.riskCode = apiRiskCode; full.error = apiError; }
    notify('job-extracted', full);
  } catch (e) {
    const fullErr = { url: location.href, title: document.title, error: String(e?.message || e), ...listPageInfo() };
    if (apiRiskCode != null) fullErr.riskCode = apiRiskCode;
    notify('job-extracted', fullErr);
  }
}

// ===== 可信输入通道（Electron 版 CDP 真实输入）=====
// BOSS 聊天框是 React/Slate/Lexical 受控 contenteditable，只认真实输入（isTrusted:true），
// dispatchEvent 合成事件会被丢弃。等价实现：main.cjs 的 webContents.insertText/selectAll/delete/sendInputEvent。
function trustedInput(action, text, extra) {
  return new Promise((resolve) => {
    const seq = Date.now() + '_' + Math.floor(Math.random() * 1e6);
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; resolve(result || {}); } };
    // 关键：按 seq 匹配回执——并发调用时避免收到别的请求的回执而串包
    const onDone = (_e, data) => { if (String(data?.seq || '') === seq) { ipcRenderer.removeListener('jc:webview-input-done', onDone); done(data); } };
    try { ipcRenderer.on('jc:webview-input-done', onDone); } catch { done({ ok: false, error: 'listener failed' }); }
    try { ipcRenderer.send('jc:webview-input', { seq, action, text, ...(extra || {}) }); } catch { ipcRenderer.removeListener('jc:webview-input-done', onDone); done({ ok: false, error: 'send failed' }); }
    setTimeout(() => { ipcRenderer.removeListener('jc:webview-input-done', onDone); done({ ok: false, error: 'timeout' }); }, 4000);
  });
}

// ===== DOM 兜底投递（简化版：API 失败 / 未知码时使用）=====
// 仅做「找沟通入口 → 进入沟通 → 找输入框 → 真实输入 → 发送 → 气泡确认」，
// 去除旧版复杂的会话绑定 / 断点续跑 / 评分排序，降低脆性。
const BOSS_SELECTORS = {
  // 对齐 job-claw-main communicateButton 的选择器集 + AI-BossJob-plus 的 a.op-btn-chat
  chatButton: 'a.op-btn-chat, .start-chat-btn, .btn-startchat, .btn-start-chat, .btn-chat, .op-btn.chat, .job-detail-op-btn, [class*="start-chat"], [class*="startChat"], [ka*="job-detail-chat"], a[href*="/web/geek/chat"], a[href*="/chat/"]',
};

function chatInput() {
  // 优先 contenteditable（BOSS 新版聊天输入框，#chat-input 即 contenteditable）；其次「立即沟通」弹窗的
  // textarea.input-area（dialog/startchat 容器内），最后才是通用 textarea / input。
  const candidates = [
    ...all('#chat-input'),
    ...all('[contenteditable="true"]'),
    ...all('[contenteditable="plaintext-only"]'),
    ...all('[class*="dialog"] textarea, [class*="startchat"] textarea, [class*="chat"] textarea'),
    ...all('.input-area, [class*="input-area"]'),
    ...all('textarea'),
    ...all('input[type="text"]'),
  ];
  for (const el of candidates) {
    if (visible(el) && !el.disabled) {
      // 排除明显不是聊天输入框的（如搜索框：placeholder 含"搜索"）
      const ph = String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '');
      if (/搜索|search/i.test(ph)) continue;
      // contenteditable 或 textarea 视为聊天输入区；input 需 placeholder 含"回复/消息/输入"等
      if (el.matches('textarea') || el.matches('[contenteditable]')) return el;
      if (/回复|消息|输入|打招呼|沟通/i.test(ph)) return el;
    }
  }
  return null;
}

// 沟通按钮文本匹配（对齐 job-claw-main：立即沟通/继续沟通/打招呼/去沟通/开始沟通）
const CHAT_LABEL_PATTERN = /立即\s*沟通|继续\s*沟通|立\s*刻\s*沟通|打个\s*招呼|打\s*招呼|聊\s*一\s*聊|去\s*沟通|开始\s*沟通/;
// 外部网申按钮文本（对齐 job-claw-main externalApplicationInfo：精确匹配，命中即跳过）
const EXTERNAL_LABEL_PATTERN = /^(立即网申|去网申|前往网申|立即申请|去申请|申请职位|立即投递|投递简历|前往申请)$/;

// 廉价文本读取（不触发重排）：textContent 不做布局计算。
// 对比 textOf() 用 innerText——每调用一次都会强制一次 layout flush。BOSS 岗位详情页 DOM 极大
// （实测 HTML 460KB+），历史实现在「候选筛选」阶段对全量 div/span 逐个调 innerText（每个元素还调两次），
// 会把 preload 长时间占满，表现为「点了投递没反应、日志停在『打开沟通窗口』之后就不动了」。
// 故筛选阶段一律用本函数，innerText 只留给最终少量候选。
function textRaw(el) { return String(el?.textContent || '').replace(/\s+/g, ' ').trim(); }

// 真实可点击元素判定（a / button / [role=button]）。
// 容器 div/span 不算：click 事件只向上冒泡、不会向下传给子节点，点容器不会触发页面绑在
// 内部 <a>/<button> 上的处理器。
function isClickableEl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'a' || tag === 'button' || el.getAttribute?.('role') === 'button';
}

// 把候选解析为「真正可点击」的元素。
// BOSS 详情页「立即沟通」的真实结构（取自线上源码）：
//   <div class="btn btn-startchat-wrap">
//     <a class="btn btn-startchat" ka="go_chat_done_532836075" href="javascript:;"
//        redirect-url="/web/geek/chat?id=...&jobId=..." data-url="/wapi/zpgeek/friend/add.json?...">立即沟通</a>
//   </div>
// 两层文本都是「立即沟通」→ 打分相同。若因数组顺序选中外层容器，resolveClickTarget 只会向上找
// （绝不向下），最终点到容器上 → 页面毫无反应。这里强制下沉到内部可点击元素，容器一律不返回。
function resolveChatClickable(el) {
  if (!el) return null;
  if (isClickableEl(el)) return el;
  const inner = el.querySelector?.('a, button, [role="button"]');
  return isClickableEl(inner) ? inner : null;
}

function buttonScore(el, label) {
  const text = label == null ? textOf(el) : label;
  let score = 0;
  if (text === '立即沟通') score += 40;
  else if (text === '继续沟通') score += 30;
  else if (CHAT_LABEL_PATTERN.test(text)) score += 10;
  // 详情区内的按钮优先（job-claw-main: 在详情内 +100）
  const detail = el.closest('[class*="job-detail"], .job-banner, .job-detail-box, .detail-content');
  if (detail) score += 100;
  // 真实可点击元素优先于纯容器：杜绝「容器与内部按钮同分、被数组顺序选中容器」而点空
  if (isClickableEl(el)) score += 60;
  // 靠右的操作按钮优先（BOSS 详情页主操作按钮在右侧）
  try { if (el.getBoundingClientRect().left > innerWidth * 0.5) score += 20; } catch {}
  return score;
}

// 沟通按钮定位（性能 + 正确性双修）：
//   1) 先用精确选择器（.btn-startchat 等）——命中即返回，绝不再做全量 DOM 扫描；
//   2) 未命中才退化为「仅遍历可点击元素」（button/a/[role=button]，不含 span/div 全量）并使用廉价文本；
//   3) 择优前剔除隐藏/禁用元素，并强制下沉到真实可点击元素（见 resolveChatClickable）。
function communicateButton() {
  const seen = new Set();
  const gather = (list, useInnerText) => {
    const out = [];
    for (const raw of list) {
      const el = resolveChatClickable(raw);
      if (!el || seen.has(el)) continue;
      if (!visible(el) || el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
      const label = useInnerText ? textOf(el) : textRaw(el);
      if (!CHAT_LABEL_PATTERN.test(label)) continue;
      seen.add(el);
      out.push({ el, label });
    }
    return out;
  };
  // 阶段 1：精确选择器直命中（候选极少，可用 innerText 保证文本准确）
  let ranked = gather(all(BOSS_SELECTORS.chatButton), true);
  // 阶段 2：退化扫描（只遍历可点击标签 + 廉价文本）
  if (!ranked.length) ranked = gather(all('button, a, [role="button"]'), false);
  let best = null;
  let bestScore = -1;
  for (const { el, label } of ranked) {
    const score = buttonScore(el, label);
    if (score > bestScore) { bestScore = score; best = el; }
  }
  return best;
}

// 沟通入口跳转地址（仅用于判断 href 是否已是可导航的同站地址）。
// ⚠️ 严禁改成「直接跳 redirect-url」：BOSS 的「立即沟通」是**两步**语义——
//   data-url="/wapi/zpgeek/friend/add.json?…"  先建立会话（friend 关系）
//   redirect-url="/web/geek/chat?id=…"         会话建好后才去的聊天页
// 绕过按钮、只跳 redirect-url 会导致会话未建立：聊天页加载后 BOSS 前端把地址退化成裸
// /web/geek/chat（id 掉了）→ 没有会话可发消息 → 表现为「只能打开聊天页面，不能真正投递」。
// 正确做法：必须让 BOSS 自己的点击处理器跑完整条链（见 enterChat 的注释）。
function isNavigableChatHref(u) {
  if (!u) return false;
  try {
    const p = new URL(u, location.href);
    return /^https?:$/i.test(p.protocol) && /(^|\.)zhipin\.com$/i.test(p.hostname);
  } catch { return false; }
}

// 「继续沟通」入口判定：主沟通按钮文本为「继续沟通」（而非「立即沟通」）——
// 说明该岗位已与 HR 建立过会话（此前已投递/已沟通过），不应再按新投递发送招呼语。
// 交上层将该岗位移入「自动沟通」队列继续跟进（防重复投递同一 HR、不占今日投递名额）。
// 对齐 job-claw-main conversation-identity：已建立会话的岗位不再走首次打招呼。
function isContinueChatEntry() {
  const button = communicateButton();
  if (!button) return false;
  const label = textOf(button).replace(/\s+/g, '');
  return label === '继续沟通';
}

// 外部网申按钮检测（安全不变量：外部网申岗位跳过，job-claw-main externalApplicationInfo 口径）
function externalApplicationButton() {
  return all('button, a, [role="button"]').find((el) => {
    if (!visible(el) || el.disabled) return false;
    return EXTERNAL_LABEL_PATTERN.test(textOf(el));
  }) || null;
}

// 沟通确认弹窗按钮（对齐 job-claw-main dialogConfirmButton + AI-BossJob-plus「留在此页」）：
// 点击「立即沟通」后 BOSS 可能弹「已开始沟通」确认框，需要点确认/留在此页才能继续。
// 只认弹窗容器内的按钮（dialog/modal/popover 或 BOSS 自家的 default-btn/btn-sure-v2），避免误点页面里的普通「确定」。
function dialogConfirmButton() {
  const pattern = /^(继续沟通|确认沟通|去沟通|确定|确认|我知道了|继续|留在此页|留在本页)$/;
  return all('button, [role="button"], .default-btn, .btn-sure-v2').find((el) => {
    if (!visible(el) || el.disabled) return false;
    if (!pattern.test(textOf(el))) return false;
    return Boolean(el.closest('[class*="dialog"], [class*="modal"], [class*="popover"]')) || el.matches('.default-btn, .btn-sure-v2, [class*="dialog"] *, [class*="modal"] *');
  }) || null;
}

// 判定元素是否处于「禁用」态：原生态 disabled、aria-disabled，或 BOSS 用 class `disable/disabled` 表达（如 .send-message.disable）
function isDisabledish(el) {
  if (!el) return true;
  return Boolean(el.disabled)
    || el.getAttribute?.('aria-disabled') === 'true'
    || /(^|\s)disable(d)?(\s|$)/i.test(String(el?.className || ''));
}

function chatSendVisible(el) {
  return Boolean(el?.isConnected && visible(el) && !el.closest('[hidden],[aria-hidden="true"]'));
}

function chatSendEditors(root) {
  const excluded = '[class*="user-list"],[class*="friend-list"],[class*="contact-list"],[class*="conversation-list"],[class*="recommend"],[class*="similar-job"]';
  return all('input,textarea,[contenteditable="true"],[contenteditable="plaintext-only"]', root).filter(el => {
    if (!chatSendVisible(el) || isDisabledish(el) || el.readOnly || el.closest(excluded + ',[aria-readonly="true"],[aria-disabled="true"]')) return false;
    if (el.parentElement?.closest('[contenteditable="true"],[contenteditable="plaintext-only"]')) return false;
    const hints = ['placeholder', 'aria-label', 'title', 'name'].map(attr => el.getAttribute(attr) || '').join(' ');
    const semantics = hints + ' ' + el.id + ' ' + String(el.className || '');
    if (el.type === 'search' || /search|filter|搜索|查找|筛选|关键词/i.test(semantics) || el.closest('[role="search"]')) return false;
    if (el.matches('input') && !el.matches('input[type="text"],input:not([type])')) return false;
    return el.id === 'chat-input' || /chat-input|input-area/.test(String(el.className || ''))
      || /消息|回复|打招呼|沟通/.test(hints) || Boolean(el.isContentEditable && el.closest('.chat-editor'));
  });
}

function chatSendPanel(input) {
  // 面板形态只放宽「容器叫什么」，不放宽确认口径：
  // 「立即沟通」弹窗（.startchat-content）、岗位页右侧会话（.chat-conversation）与
  // 完整聊天页（/web/geek/chat，主区常命名为 chat-content / chat-main）都要能命中；
  // 会话列表侧栏不是发送面板（它没有消息列表 + 头部的成对结构）。
  const panels = '.chat-conversation,[class*="chat-conversation"],[class*="chatConversation"],'
    + '[class*="chat-panel"],[class*="chatPanel"],[class*="chat-window"],[class*="chatWindow"],'
    + '[class*="chat-content"],[class*="chatContent"],[class*="chat-main"],[class*="chatMain"],.startchat-content';
  for (let panel = input?.parentElement; panel && !panel.matches('body,html'); panel = panel.parentElement) {
    if (!panel.matches(panels) || !chatSendVisible(panel)) continue;
    const messages = all('.im-list,.message-list,[class*="message-list"],[class*="messageList"],[class*="msg-list"],[class*="msgList"]', panel).filter(chatSendVisible);
    const headers = all('.chat-header,[class*="chatHeader"],.conversation-header,[class*="chat-title"]', panel)
      .filter(el => chatSendVisible(el) && !el.querySelector('input,textarea,[contenteditable],.im-list,.message-list'));
    // 当前 BOSS 的 .chat-conversation 首个直接子节点是收件人/岗位头部。
    // 只在已确认的聊天面板内使用该结构，不能读取页面正文或会话列表。
    const first = panel.firstElementChild;
    const header = headers.length === 1 ? headers[0] : headers.length === 0 && panel.matches('.chat-conversation')
      && chatSendVisible(first) && !first.matches('input,textarea,[contenteditable],.im-list,.message-list')
      && !first.querySelector('input,textarea,[contenteditable],.im-list,.message-list') ? first : null;
    if (messages.length === 1 && header && normalizeChatText(textOf(header))) return { panel, header, messages: messages[0] };
  }
  return null;
}

function createChatSendContext(input) {
  const editors = chatSendEditors(document);
  if (editors.length !== 1 || editors[0] !== input) return null;
  const scopes = editors.map(editor => ({ editor, scope: chatSendPanel(editor) })).filter(item => item.scope);
  if (scopes.length !== 1 || scopes[0].editor !== input) return null;
  const scope = scopes[0].scope;
  return { ...scope, input, identity: normalizeChatText(textOf(scope.header)), url: location.href };
}

function currentChatSendInput(context) {
  if (!context || location.href !== context.url || !chatSendVisible(context.panel) || !chatSendVisible(context.header)
    || !context.panel.contains(context.header) || !context.panel.contains(context.messages)
    || !chatSendVisible(context.messages) || normalizeChatText(textOf(context.header)) !== context.identity) return null;
  const editors = chatSendEditors(document);
  if (editors.length !== 1) return null;
  const scope = chatSendPanel(editors[0]);
  return scope?.panel === context.panel && scope.header === context.header && scope.messages === context.messages ? editors[0] : null;
}

// 发送按钮候选：只认「指定面板内、语义唯一」的文字发送控件。
// 安全口径：找不到唯一目标就返回空数组（上层转 failed），绝不退回到页面全局按钮。
function textSendCandidates(root, input, header, messages) {
  const selector = 'button,[role="button"],.send-message,[class*="send-message"],[class*="sendMessage"],.send-btn,.btn-send,[class*="sendBtn"],[class*="chat-send"],[aria-label],[title]';
  const matches = all(selector, root).filter(el => {
    if (!chatSendVisible(el) || el === input || input.contains(el) || el.closest('[contenteditable],textarea,input')) return false;
    if ((header && header.contains(el)) || (messages && messages.contains(el))
      || !el.matches('button,[role="button"],[class*="send"],[class*="Send"]')) return false;
    const labels = [textOf(el), el.getAttribute('aria-label') || '', el.getAttribute('title') || ''].map(normalizeChatText);
    if (labels.some(label => /图片|图像|附件|简历|电话|微信|image|photo|attach|resume|phone|wechat/i.test(label))) return false;
    return labels.some(label => /^(发送|发送消息|发送文字|发送文本|发送招呼语|send|send message|send text)$/i.test(label));
  });
  // 内层有相同语义的 span 时只保留其真实 button/role=button，避免祖先重复。
  return matches.filter(el => !matches.some(other => other !== el && other.contains(el)
    && other.matches('button,[role="button"]')));
}

// 发送按钮定位：只认「当前聊天面板内、语义唯一」的文字发送控件。
// 「立即沟通」弹窗的发送是 <div class="send-message disable">发送</div>（非 button），
// allowDisabled=true 时也返回该元素，由调用方 waitFor 其启用后再点击。
function sendButton(input, opts = {}) {
  const context = opts.context || createChatSendContext(input);
  if (!context || currentChatSendInput(context) !== input) return null;
  const candidates = textSendCandidates(context.panel, input, context.header, context.messages);
  if (candidates.length !== 1 || (!opts.allowDisabled && isDisabledish(candidates[0]))) return null;
  return candidates[0];
}

// 文本归一化：去掉零宽字符/统一空白，用于气泡级匹配招呼文案
function normalizeChatText(t) {
  return String(t || '').replace(/[\u200b\u200c\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}
// 聚焦聊天输入框并仅选中/清空「编辑区内」内容（严禁 webContents.selectAll——会把整页文本选中变蓝），
// 返回真实可编辑节点；后续仍用可信 insertText（isTrusted）在编辑区光标处插入。
function focusEditableScoped(input) {
  const editor = input && input.matches('[contenteditable]')
    ? (input.querySelector('[contenteditable]') || input)
    : input;
  if (!editor) return editor;
  try {
    editor.focus();
    if (editor.matches('[contenteditable]')) {
      const sel = window.getSelection && window.getSelection();
      // 范围内仅指向编辑区本身，绝不含页面其余文本
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel?.removeAllRanges?.();
      sel?.addRange?.(range);
      if (normalizeChatText(editor.innerText || '')) {
        try { document.execCommand?.('delete'); } catch {}
      }
      // 收敛为编辑区末尾光标，供 insertText 插入
      const caret = document.createRange();
      caret.selectNodeContents(editor);
      caret.collapse(false);
      sel?.removeAllRanges?.();
      sel?.addRange?.(caret);
    } else {
      // 原生 input/textarea：直接置空再聚焦
      editor.focus();
      if ('value' in editor && editor.value) {
        editor.value = '';
        try { editor.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      }
    }
  } catch {}
  return editor;
}
const OWN_MESSAGE_SELECTOR = '.item-myself,.item-self,.item-own,.message-self,[data-direction="outgoing"],[data-from="self"]';

function ownMessageEntriesIn(root) {
  const own = OWN_MESSAGE_SELECTOR;
  return all(own, root).filter(node => chatSendVisible(node)
    && !node.parentElement?.closest(own) && !node.closest('[contenteditable],textarea,input')
    && !node.matches('.failed,.sending,[data-status="failed"],[data-status="sending"]')).flatMap(node => {
      const texts = all('.text,.message-content,.message-text,.text-content,[data-message-text],.bubble-text', node)
        .filter(el => chatSendVisible(el) && !el.closest('[contenteditable],textarea,input'));
      const leaves = texts.filter(el => !texts.some(other => other !== el && el.contains(other)));
      // 气泡内可能同时有正文与状态/时间（「已发送」等）两个叶子节点：
      // 逐叶子返回并按全文精确匹配，避免整条气泡因叶子数 != 1 被丢弃（有气泡却判失败）。
      return leaves.flatMap(el => {
        const text = normalizeChatText(textOf(el));
        return text ? [{ node, text, id: node.getAttribute('data-message-id') || node.getAttribute('data-mid') || '' }] : [];
      });
    });
}

function ownMessageEntries(context) {
  if (!currentChatSendInput(context)) return [];
  return ownMessageEntriesIn(context.messages);
}

function captureOwnMessages(context) {
  if (!currentChatSendInput(context)) return null;
  const entries = ownMessageEntries(context);
  return { entries, nodes: new Set(entries.map(entry => entry.node)), ids: new Set(entries.map(entry => entry.id).filter(Boolean)),
    messages: context.messages, tail: context.messages.lastElementChild };
}

// 文字气泡确认：只认「本次新增的完整己方气泡」（安全不变量：未确认不计成功）。
// 判据必须同时满足：
//   ① 编辑器已清空（草稿留在输入框 ≠ 已发送，issue #22 的假成功就出在这里）；
//   ② 目标面板与会话身份未变（currentChatSendInput 复核）；
//   ③ 气泡是基线之后新增的节点（节点身份 + 消息 ID + DOCUMENT_POSITION_FOLLOWING）；
//   ④ 正文与招呼语全文精确相等（不设长度阈值，也不做前缀截断）。
// 明确禁止：整页 innerText 兜底、按钮状态推断、长度阈值 —— 它们都会把「写进编辑框」
// 或「页面上任意位置出现过这句话」误判成发送成功。
function confirmOwnMessage(greeting, context, before) {
  const input = currentChatSendInput(context);
  const needle = normalizeChatText(greeting);
  if (!input || !needle || !before || before.messages !== context.messages
    || normalizeChatText(input.value || input.innerText || '') || before.entries.some(entry => entry.text === needle)) return false;
  // 历史列表整段重建/虚拟滚动不能证明本次新增；证据不足时交人工核对。
  if (before.tail && (!before.tail.isConnected || before.tail.parentElement !== context.messages)) return false;
  return ownMessageEntries(context).some(entry => entry.text === needle && !before.nodes.has(entry.node)
    && !(entry.id && before.ids.has(entry.id))
    && (!before.tail || Boolean(before.tail.compareDocumentPosition(entry.node) & Node.DOCUMENT_POSITION_FOLLOWING)));
}

// ===== 首次沟通弹窗通道（issue #6 / #22）=====
// 弹窗（.startchat-content）只有 editor + 发送按钮，没有消息列表，无法建立 chatSendPanel 上下文。
// 但不能因此退回 2.5.5 的「整页正文包含招呼语」兜底 —— 那正是 #22 把「写进编辑框」误判成功的成因。
// 弹窗通道的确认口径与主通道一致：编辑器必须清空 + 页面出现「本次新增的完整己方气泡」。
// 聊天页 URL（BOSS 桌面站 /web/geek/chat，移动站 app.zhipin.com）。
// 只有这类页面才要求「新增己方气泡」级确认；岗位详情页的首次沟通弹窗没有稳定的
// 己方气泡语义（实测有气泡但不带 item-myself 等类），按编辑框是否清空收口。
function isChatPageUrl(url = location.href) {
  const href = String(url || '');
  return /app\.zhipin\.com/i.test(href) || /(\/web\/geek\/chat|\/chat(?:\/|\?|#|$))/i.test(href);
}

function startChatDialog(input) {
  for (let panel = input?.parentElement; panel && !panel.matches('body,html'); panel = panel.parentElement) {
    if (!chatSendVisible(panel) || !panel.matches('.startchat-content, [class*="startchat"]')) continue;
    if (!panel.querySelector('textarea,[contenteditable="true"],[contenteditable="plaintext-only"]')) continue;
    return panel;
  }
  return null;
}

function ownMessageNodes() {
  return ownMessageEntriesIn(document).map(entry => entry.node);
}

function confirmDialogGreeting(greeting, input, beforeNodes) {
  if (!input || !input.isConnected) return false;
  // 草稿留在编辑框 ≠ 已发送（#22 的假成功就出在这里）。
  if (normalizeChatText(input.value || input.innerText || '')) return false;
  const needle = normalizeChatText(greeting);
  if (!needle) return false;
  return ownMessageEntriesIn(document).some(entry => !beforeNodes.has(entry.node) && entry.text === needle);
}

// 非聊天页（岗位详情 + 首次沟通弹窗）：按产品口径不启用气泡确认。
// 仍需「可信点击回执 + 编辑器已清空」——「文字已输入但未发送」时编辑器不会被清空，
// 这条判据正是 #22 的假成功特征，比整页正文匹配更可靠。
function confirmDialogAccepted(input) {
  if (!input || !input.isConnected) return false;
  return !normalizeChatText(input.value || input.innerText || '');
}

async function sendDialogGreeting(input, dialog, greeting) {
  const fail = (reason, clicked = false, sent = clicked ? null : false) => {
    notify('apply-stage', { stage: 'log', message: `弹窗文字发送停止：${reason}`, sent });
    return { ok: false, reason, clicked, sent };
  };
  const expected = normalizeChatText(greeting);
  if (!expected || !dialog || !input?.isConnected) return fail('沟通弹窗已变化');
  const beforeNodes = new Set(ownMessageNodes());
  if (ownMessageEntriesIn(document).some(entry => entry.text === expected)) {
    return fail('历史消息已包含相同文字，请人工核对避免重复发送');
  }
  notify('apply-stage', { stage: 'fill_message', label: '填写招呼语' });
  input.scrollIntoView?.({ block: 'center' });
  await trustedHoverElement(input);
  if (!dialog.isConnected || !chatSendVisible(dialog) || !input.isConnected) return fail('输入前沟通弹窗已关闭');
  const editor = focusEditableScoped(input);
  const needle20 = expected.slice(0, 20);
  let ins = { ok: false };
  for (let i = 0; i < 3 && !ins.ok; i++) {
    if (i > 0) { focusEditableScoped(editor); await jitterDelay(400); }
    ins = await trustedInput('insertText', greeting);
    if (ins.ok) {
      const got = normalizeChatText(editor?.innerText || editor?.value || '');
      if (got && got.includes(needle20)) break;
      ins = { ok: false };
      await jitterDelay(300);
    }
  }
  if (!ins.ok) {
    notify('apply-stage', { stage: 'failed', error: '真实输入写入失败，已暂停' });
    return fail('真实输入写入失败');
  }
  notify('apply-stage', { stage: 'send_message', label: '发送招呼语' });
  // 弹窗发送按钮是 <div class="send-message disable">发送</div>，由页面按输入值切掉 disable。
  const candidates = textSendCandidates(dialog, input, null, null);
  if (candidates.length !== 1) return fail('未找到唯一的弹窗发送按钮，已停止');
  const btn = candidates[0];
  try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
  await waitFor(() => !isDisabledish(btn), 4000, '发送按钮启用');
  if (isDisabledish(btn)) return fail('弹窗发送按钮未启用，已停止');
  const clicked = await trustedClickElement(btn, { guard: () => {
    if (!dialog.isConnected || !chatSendVisible(dialog) || !input.isConnected) return false;
    const current = textSendCandidates(dialog, input, null, null);
    return current.length === 1 && current[0] === btn
      && normalizeChatText(input.value || input.innerText || '') === expected;
  } });
  if (!clicked) return fail('弹窗文字发送可信点击失败，已停止；请人工核对消息状态', false, null);
  // 气泡确认只在聊天页启用；岗位详情弹窗按「编辑框已清空」收口（见 confirmDialogAccepted）。
  const requireBubble = isChatPageUrl();
  notify('apply-stage', { stage: 'verify_message', label: requireBubble ? '确认新增完整己方文字气泡' : '确认点击后编辑框已清空', sent: null });
  const confirmed = await waitFor(
    () => (requireBubble ? confirmDialogGreeting(greeting, input, beforeNodes) : confirmDialogAccepted(input)),
    8000,
    requireBubble ? '新增完整文字气泡确认' : '编辑框已清空确认'
  );
  if (!confirmed) {
    return fail(requireBubble
      ? '未能确认新增完整己方文字气泡，请人工核对，禁止自动重发'
      : '发送后编辑框未清空，无法确认已发送，请人工核对', true);
  }
  return { ok: true, clicked: true, sent: true };
}

function confirmEditorCleared(context) {
  const input = currentChatSendInput(context);
  if (!input) return false;
  return !normalizeChatText(input.value || input.innerText || '');
}

// 队列岗位进入的必须是「对应会话」：会话头文本要能对上岗位的 HR 名或公司。
// 产品口径：只做判定，不点击左侧会话列表、不自行切换会话；对不上就停发（可重试，不转人工）。
const GENERIC_RECRUITER_NAME = /^(hr|hrbp|boss|招聘者|招聘专员|人事|人事专员|先生|女士)$/i;
function contextMatchesJob(context, job) {
  const header = normalizeChatText(textOf(context?.header));
  if (!header) return false;
  const name = normalizeChatText(job?.recruiterName);
  const company = normalizeChatText(job?.company);
  const usableName = name && !GENERIC_RECRUITER_NAME.test(name) ? name : '';
  // 没有任何可用于判定的身份字段时保持原行为（不额外拦截）。
  if (!usableName && !company) return true;
  return Boolean((company && header.includes(company)) || (usableName && header.includes(usableName)));
}

async function sendChatMessage(context, greeting, before) {
  const fail = (reason, clicked = false, sent = clicked ? null : false) => {
    // 直接触发发送时可能没有活跃队列任务；log 阶段仍会保留这条脱敏终态。
    notify('apply-stage', { stage: 'log', message: `文字发送停止：${reason}`, sent });
    return { ok: false, reason, clicked, sent };
  };
  const expected = normalizeChatText(greeting);
  if (!expected || !before || !currentChatSendInput(context)) return fail('聊天面板或会话已变化');
  if (before.entries.some(entry => entry.text === expected)) return fail('历史消息已包含相同文字，请人工核对避免重复发送');
  const btn = await waitFor(() => {
    const input = currentChatSendInput(context);
    if (!input || normalizeChatText(input.value || input.innerText || '') !== expected) return null;
    return sendButton(input, { context });
  }, 4000, '文字发送按钮启用');
  if (!btn) {
    notify('apply-stage', { stage: 'log', message: '文字发送前置检查失败：会话变化、按钮不唯一或启用超时', sent: false });
    return fail('未找到唯一且已启用的文字发送按钮，已停止');
  }
  notify('apply-stage', { stage: 'log', message: '文字发送按钮已启用', button: { tag: btn.tagName.toLowerCase(),
    label: '文字发送', enabled: true }, sent: null });
  const guard = () => {
    const input = currentChatSendInput(context);
    return Boolean(input && normalizeChatText(input.value || input.innerText || '') === expected
      && sendButton(input, { context }) === btn && !ownMessageEntries(context).some(entry => entry.text === expected));
  };
  // 不走 humanClickElement 的去重/合成兜底：仅一次可信文字发送，失败后不能再回车或重发。
  const clicked = await trustedClickElement(btn, { guard, report: (step, ok) => {
    // Workbench 只持久化 message；不能把回执状态只放在会被丢弃的元数据中。
    notify('apply-stage', { stage: 'log', message: `文字发送点击检查：${step}=${ok ? '通过' : '失败'}`, sent: null });
  } });
  notify('apply-stage', { stage: 'log', message: `文字发送可信点击回执：${clicked ? '成功' : '失败'}`, trustedClick: clicked, sent: null });
  if (!clicked) return fail('文字发送可信点击失败，已停止；请人工核对消息状态', false, null);
  // 气泡确认只在聊天页启用；非聊天页（岗位详情右侧会话等）按「编辑框已清空」或
  // 「新增己方气泡」任一证据收口 —— 两者都比整页正文匹配强，且不会把草稿当成功。
  const requireBubble = isChatPageUrl();
  notify('apply-stage', { stage: 'verify_message', label: requireBubble ? '确认新增完整己方文字气泡' : '确认点击后编辑框已清空', sent: null });
  const confirmed = await waitFor(
    () => (requireBubble
      ? confirmOwnMessage(greeting, context, before)
      : (confirmEditorCleared(context) || confirmOwnMessage(greeting, context, before))),
    8000,
    requireBubble ? '新增完整文字气泡确认' : '编辑框已清空确认'
  );
  if (!confirmed) {
    return fail(requireBubble
      ? '未能确认新增完整己方文字气泡，请人工核对，禁止自动重发'
      : '发送后编辑框未清空，无法确认已发送，请人工核对', true);
  }
  return { ok: true, clicked: true, sent: true };
}

// 真实鼠标点击（isTrusted:true，经主进程 sendInputEvent 产生）。
// 为什么必须有它：BOSS「立即沟通」是 <a href="javascript:;">，页面处理器**只认可信输入**——
// dispatchEvent 的合成点击会被完全忽略（线上实测：点击后按钮仍在、无弹窗、无输入框、无导航、无风控），
// 这与 BOSS 聊天输入框「只认真实输入」是同一套加固。坐标用视口坐标（getBoundingClientRect 即视口系）。
//
// 人类化轨迹：真人不「瞬移光标 + 立即点击」。这里先沿弧线走一小段（humanize.buildMousePath），
// 再落点按下抬起——整条轨迹仍只占 1 条信道消息（主进程 walkPathThen），不吃频率预算。
// 光标起点用上一次落点推算（lastCursor），避免每次都从固定坐标出发这一可统计特征。
let lastCursor = null;

function elementCenter(el) {
  try {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    // 视口外坐标不会命中目标（也会误伤页面其它元素）→ 直接放弃，交上层按失败处理
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    return { x, y };
  } catch { return null; }
}

function visibleClickPoint(el) {
  if (!el?.isConnected) return null;
  const rect = el.getBoundingClientRect();
  const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
  if (right - left < 4 || bottom - top < 4) return null;
  // 小尺寸内嵌视口会裁切页面，固定浮层也可能仅遮住按钮中心。
  // 只在此按钮与视口的交集中找点，并逐点检查真实顶层命中；不点击浮层或相邻控件。
  for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
    for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      const x = Math.round(left + (right - left) * fx), y = Math.round(top + (bottom - top) * fy);
      const hit = document.elementFromPoint(x, y);
      if (hit === el || (hit && el.contains(hit))) return { x, y };
    }
  }
  return null;
}

function observeTrustedClick(el) {
  let finish;
  let timer;
  const receipt = new Promise(resolve => { finish = resolve; });
  const done = (ok) => {
    clearTimeout(timer);
    document.removeEventListener('click', onClick, true);
    finish(ok);
  };
  const onClick = (event) => {
    // 派发 IPC 成功并不等于按钮收到点击。只接受此按钮/其子节点的原生 click。
    if (!event.isTrusted) return;
    done(Boolean(el.isConnected && (event.target === el || el.contains(event.target))));
  };
  document.addEventListener('click', onClick, true);
  timer = setTimeout(() => done(false), 1200);
  return { receipt, cancel: () => done(false) };
}

async function trustedClickElement(el, opts = {}) {
  if (!el) return false;
  try { el.scrollIntoView?.({ block: 'center', behavior: 'instant' }); } catch {}
  await jitterDelay(200);
  const to = opts.guard ? visibleClickPoint(el) : elementCenter(el);
  opts.report?.('按钮坐标', Boolean(to));
  if (!to) return false;
  const from = lastCursor || { x: Math.max(0, to.x - 70 - Math.round(Math.random() * 40)), y: Math.max(0, to.y - 50 - Math.round(Math.random() * 30)) };
  const path = humanize.buildMousePath(from, to);
  if (opts.settle !== false) await sleep(humanize.settleDelayMs());
  let click = { x: to.x, y: to.y, path };
  if (opts.guard) {
    // 受保护的文字发送先完成轨迹，再复核。最终 clickAt 不带异步轨迹，
    // 防止检查后等待鼠标移动期间切换会话，或等待前的坐标变成其他控件。
    const hovered = await trustedInput('hoverAt', '', { path });
    opts.report?.('悬停回执', Boolean(hovered?.ok));
    if (!hovered?.ok) return false;
    const guarded = Boolean(opts.guard());
    opts.report?.('会话与草稿守卫', guarded);
    if (!guarded) return false;
    const current = visibleClickPoint(el);
    const hit = current && document.elementFromPoint(current.x, current.y);
    const hitTarget = Boolean(current && (hit === el || el.contains(hit)));
    opts.report?.('按钮命中', hitTarget);
    if (!hitTarget) return false;
    click = { x: current.x, y: current.y };
  }
  const observed = opts.guard ? observeTrustedClick(el) : null;
  const r = await trustedInput('clickAt', '', click);
  opts.report?.('输入事件派发', Boolean(r?.ok));
  if (!r?.ok) observed?.cancel();
  const received = observed ? await observed.receipt : Boolean(r?.ok);
  if (observed) opts.report?.('按钮原生点击回执', received);
  if (r?.ok && received) lastCursor = { x: click.x, y: click.y };
  await jitterDelay(opts.afterMs || 160);
  return Boolean(r?.ok && received);
}

// 纯悬停：只移动光标到元素（可带轨迹），不按键。用于「输入前先把鼠标移过去」。
async function trustedHoverElement(el) {
  if (!el) return false;
  const to = elementCenter(el);
  if (!to) return false;
  const from = lastCursor || { x: Math.max(0, to.x - 60), y: Math.max(0, to.y - 40) };
  const path = humanize.buildMousePath(from, to);
  const r = await trustedInput('hoverAt', '', { path });
  if (r && r.ok) lastCursor = { x: to.x, y: to.y };
  return Boolean(r && r.ok);
}

// 同一元素短时间内的重复点击去重。
// 为什么需要：轮询等待（如等弹窗消失）里每 300ms 就点一次同一按钮——真人不会，
// 而且每次点都消耗一次信道频率预算。去重后只点一次，之后再等。
const recentClickAt = new WeakMap();

function clickedRecently(el, windowMs) {
  const t = recentClickAt.get(el);
  return Boolean(t) && (Date.now() - t) < windowMs;
}

// 统一点击入口：**真实点击优先，合成点击兜底**。
// 优先级依据：BOSS 交互按钮与受控输入框有线上实测证明只认 isTrusted；
// 兜底依据：真实点击要求元素在视口内且主进程通道可用，任一不满足时不能让业务空转。
// 注意：采集用的「卡片点击」**不能**走这里——它依赖 sanitizeUnsafeActivation +
// cancelable 合成事件阻止默认导航（真实点击无法 preventDefault），详见 clickElement 注释。
async function humanClickElement(el, opts = {}) {
  if (!el) return false;
  const dedupeMs = Number(opts.dedupeMs) || 1500;
  if (clickedRecently(el, dedupeMs)) return true; // 已处理过，视为成功，避免轮询里反复点
  recentClickAt.set(el, Date.now());
  const okTrusted = await trustedClickElement(el, opts);
  if (okTrusted) return true;
  try { await clickElement(el); return false; } catch { return false; }
}

async function enterChat() {
  const existing = chatInput();
  if (existing) return existing;
  const button = communicateButton();
  if (!button) return null;
  const anchor = button.matches('a') ? button : button.closest('a');
  const href = button.href || anchor?.href || '';
  // 必须让 BOSS 自己的点击处理器跑完整条链（先 friend/add.json 建会话，再跳聊天页）。
  // 这里的 href 在 BOSS 新版是空操作 `javascript:;`，属于「就地开窗/由处理器决定跳转」的情形，
  // 一律走点击；只有 href 本身就是同站地址（老版详情页）时才直接导航。
  // 禁止改成直接跳 redirect-url：那会跳过建会话，聊天页拿不到 id，投递必然失败。
  if (isNavigableChatHref(href)) {
    anchor?.removeAttribute?.('target');
    location.href = href; // 跨域导航到 app.zhipin.com，preload 会重新注入
    return null;
  }
  // 顺序说明（调整）：**真实点击优先**，不再是「先合成、失败再真实」。
  // 依据：BOSS 的交互按钮有线上实测证明只认 isTrusted（合成点击零反应），
  // 先合成等于必然多花一次 3s 等待 + 一次无效点击（无效点击本身也是行为层噪声）。
  // 合成点击保留为兜底：真实点击要求元素在视口内，滚出视口时有兜底才不会整链路空转。
  const clicked = await humanClickElement(button);
  if (!clicked) {
    notify('apply-stage', {
      stage: 'log',
      message: '真实鼠标点击不可用（元素不在视口内或通道受限），已回退合成点击，现场诊断：' + diagChatButton(button),
    });
  }
  let input = await waitFor(() => chatInput(), 3000, '聊天输入框(真实点击)');
  if (!input) {
    // 兜底路径下再给真实点击一次机会（元素可能刚刚滚入视口）
    const retried = await trustedClickElement(button);
    notify('apply-stage', {
      stage: 'log',
      message: retried
        ? '首次点击未生效，已改用真实鼠标点击（isTrusted）重试：' + diagChatButton(button)
        : '点击未生效且真实点击不可用，现场诊断：' + diagChatButton(button),
    });
  }
  // 点击后 BOSS 对新会话岗位常弹确认框（「继续沟通 / 确认沟通 / 留在此页 / 我知道了」等），
  // 弹窗挡在前面时聊天输入框永远不会出现。openChatOnly 一直有这个处理，而 domApply（工作台真正
  // 走的路径）曾经缺失 —— 表现为：已有会话的岗位能投递成功（ka=go_chat_done_*，不弹窗），
  // 新会话岗位（data-isfriend="false"）点完毫无反应、静默等到兜底超时。
  // 这里对齐 openChatOnly：轮询等待期间顺带点掉确认弹窗，再判断输入框。
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const dlg = dialogConfirmButton();
    // 弹窗确认同样走真实点击（BOSS 弹窗按钮与主按钮同一套加固）；
    // dedupe 必须给足：轮询 300ms 一轮，不去重会每轮点一次同一按钮（真人不会，且吃频率预算）。
    if (dlg) await humanClickElement(dlg, { dedupeMs: 2500 });
    input = chatInput();
    if (input) break;
    await jitterDelay(300);
  }
  return input;
}

// 「立即沟通」失败现场诊断：点击后既没出现输入框、也不报 failed（走静默的 navigating 分支）时，
// 现场事实全部丢失，只能靠猜。这里在有界范围内采集关键事实，经 apply-stage{stage:'log'} 打到工作台日志，
// 用于区分「按钮没找到 / 点击没生效 / 弹窗出现但选择器没匹配上 / 命中风控」这几种截然不同的失败。
function diagChatButton(button) {
  try {
    const pick = (el) => (el
      ? `${String(el.tagName || '').toLowerCase()}.${String(el.className || '').slice(0, 36)}「${textRaw(el).slice(0, 18)}」`
      : '无');
    // 弹窗容器选择器：绝不能含 [class*="startchat"] —— BOSS 的沟通按钮 class 就是
    // `btn btn-startchat`/`btn-startchat-wrap`，那种写法会把按钮自己误报成「可见弹窗」
    // （实际排障时就踩过：诊断显示「可见弹窗=btn btn-startchat」而页面上根本没有弹窗）。
    // 真正的弹窗容器用 dialog/modal/popup/popover + BOSS 自家的 dialog 类名。
    const btn = button || communicateButton();
    const dlgSel = '[class*="dialog"],[class*="modal"],[class*="popup"],[class*="popover"],[class*="layer"],[class*="confirm"]';
    const btnIsSelf = (d) => Boolean(btn && (d === btn || d.contains(btn) || btn.contains(d)));
    const dlgs = all(dlgSel)
      .filter((d) => visible(d) && !isClickableEl(d) && !btnIsSelf(d))
      .slice(0, 3)
      .map((d) => `${String(d.className || '').slice(0, 28)}「${textRaw(d).slice(0, 50)}」`);
    const ext = externalApplicationButton();
    const body = textRaw(document.body).slice(0, 4000);
    const risk = /安全验证|请完成验证|访问过于频繁|异常请求|验证码/.test(body) ? '命中风控文案' : '无';
    const parts = [
      `URL=${location.href.slice(0, 80)}`,
      `沟通按钮=${pick(btn)}`,
    ];
    if (btn) {
      parts.push(`href=${String(btn.getAttribute?.('href') || '').slice(0, 24)}`
        + ` dataUrl=${btn.getAttribute?.('data-url') ? '有' : '无'}`
        + ` redirect=${btn.getAttribute?.('redirect-url') ? '有' : '无'}`
        + ` isfriend=${btn.getAttribute?.('data-isfriend') || '-'}`
        + ` 禁用=${isDisabledish(btn) ? 'Y' : 'N'}`
        + ` 可见=${visible(btn) ? 'Y' : 'N'}`);
    }
    parts.push(`外部网申=${pick(ext)}`);
    parts.push(`可见弹窗=${dlgs.length ? dlgs.join(' | ') : '无'}`);
    parts.push(`输入框数量=#chat-input:${all('#chat-input').length}/contenteditable:${all('[contenteditable="true"]').length}/textarea:${all('textarea').length}`);
    parts.push(`发送按钮=${all('.send-message,[class*="send-message"],[class*="send-btn"]').length}`);
    parts.push(`风控=${risk}`);
    return parts.join('；');
  } catch (e) { return '诊断自身异常：' + String(e?.message || e); }
}
// 把诊断打到工作台日志（stage:'log' 由 handleApplyStage 直接 addLog，不影响投递状态机）。
// 去重：同一现场（诊断文本逐字相同）在窗口内只打一条 —— 排障时曾出现同一条诊断在同一秒刷 12 次
// （上游重复投递 / 重复 start-apply 的表现），直接把日志淹掉。首次照常打全量；命中重复只打一条
// 「已折叠」提示并附累计次数，既保住现场，又能从次数看出上游重复的严重程度。
let lastDiagSig = '';
let lastDiagAt = 0;
let lastDiagCount = 0;
function notifyDiag(prefix) {
  const detail = diagChatButton();
  const now = Date.now();
  if (detail === lastDiagSig && now - lastDiagAt < 8000) {
    lastDiagCount += 1;
    lastDiagAt = now;
    if (lastDiagCount === 2) {
      notify('apply-stage', { stage: 'log', message: `${prefix}同一现场已在 8s 内重复出现，后续相同诊断自动折叠（次数会累计在前一条）` });
    }
    return;
  }
  const repeatNote = lastDiagCount > 2 ? `（此前同一现场共重复 ${lastDiagCount} 次）` : '';
  lastDiagSig = detail;
  lastDiagAt = now;
  lastDiagCount = 1;
  notify('apply-stage', { stage: 'log', message: `${prefix}${detail}${repeatNote}` });
}

// 投递流程并发去重（同一文档内）。start-apply 可能被上层重复下发（重发 / 重试 / 事件风暴），
// 若并发执行，同一岗位会被重复填字并发送 —— 直接违反「未确认不计成功 / 不重复投递同一 HR」的不变量，
// 也会让日志成倍刷屏。这里只允许同一文档内有一个投递流程在跑。
// 注意：整页跳转（job_detail → 聊天页）会换文档、preload 重新注入，标志自然复位，
// 因此上层「检测到聊天页后重发 start-apply 补写招呼语」的既定链路不受影响。
let domApplyInFlight = false;
async function domApply(arg) {
  if (domApplyInFlight) {
    notify('apply-stage', { stage: 'log', message: '已有投递流程进行中，忽略本次重复下发的 start-apply' });
    return;
  }
  domApplyInFlight = true;
  try {
    await domApplyOnce(arg || {});
  } finally {
    domApplyInFlight = false;
  }
}

async function domApplyOnce({ job = {}, greeting = '' } = {}) {
  const gated = gateOutboundText(greeting);
  const safeGreeting = gated.ok ? gated.text : '';
  try {
    if (!gated.ok) {
      notify('apply-stage', { stage: 'failed', error: `招呼语未通过出站校验，已停止发送：${gated.reason}` });
      return;
    }
    if (safeGreeting.length < 8) {
      notify('apply-stage', { stage: 'failed', error: '求职招呼语为空或过短，已停止发送' });
      return;
    }
    // 判断是否为「继续沟通」入口：主沟通按钮是「继续沟通」而非「立即沟通」——
    // 说明该岗位已与 HR 建立过会话，需移入自动沟通队列不再由工作台直接投招呼语
    if (isContinueChatEntry()) {
      notify('apply-stage', { stage: 'continue_chat', label: '已检测到继续沟通入口，移入自动沟通队列' });
      return;
    }
    notify('apply-stage', { stage: 'open_chat', label: '打开沟通窗口' });
    let input = chatInput();
    // 已进入聊天页但输入框未就绪（渲染慢 / 正在进入对应会话）：给足等待，不立即失败。
    // 产品口径：不自行点击左侧会话列表切换会话，只等岗位自己的会话加载出来。
    if (!input && /(\/web\/geek\/chat|\/chat(?:\/|\?|$))/i.test(location.href)) {
      input = await waitFor(() => chatInput(), 30000, '聊天输入框就绪');
    }
    if (!input) input = await enterChat();
    if (!input) {
      // 仍有沟通按钮 → 属「立即沟通/继续沟通」整页跳聊天页（preload 将重注入、原 domApply 中断）：
      // 不在此立即判失败，交由上层检测到聊天页后重发 start-apply 续跑补写 AI 招呼语。
      // 注意：这条分支历史上是**静默**的（'navigating' 不在上层 TRACKED_STAGES 里、不产生日志），
      // 因此「点击没生效」时表现为长时间无任何输出、直到 55s 兜底超时才报错 —— 先打诊断日志。
      notifyDiag('「立即沟通」未打开聊天窗口，现场诊断：');
      if (communicateButton()) { notify('apply-stage', { stage: 'navigating', message: '沟通入口需要跳转聊天页，等待聊天窗口就绪…' }); return; }
      notify('apply-stage', { stage: 'failed', error: '未找到真实可编辑的聊天输入框，已暂停' });
      return;
    }

    // 首次沟通弹窗（.startchat-content）没有消息列表，走独立的弹窗通道；
    // 它的确认口径同样是「编辑器清空 + 新增完整己方气泡」，不退回整页正文兜底。
    const dialog = startChatDialog(input);
    if (dialog) {
      const result = await sendDialogGreeting(input, dialog, safeGreeting);
      if (!result.ok) {
        const needsReview = result.clicked === true && result.sent !== true;
        notify('apply-stage', { stage: 'failed', error: result.reason, sent: result.sent, needsReview });
        return;
      }
      notify('apply-stage', { stage: 'verify_result', label: '确认投递结果', ok: true, sent: true });
      return;
    }

    // 聊天面板/消息区可能比输入框晚挂载（issue #6）：这里等「唯一面板 + 基线快照」同时就绪，
    // 而不是看到输入框就立刻判失败；等不到唯一面板才 failed。
    const preflight = await waitFor(() => {
      const context = createChatSendContext(input);
      const before = context ? captureOwnMessages(context) : null;
      return context && before ? { context, before } : null;
    }, 10000, '聊天面板与消息基线就绪');
    if (!preflight) {
      notify('apply-stage', { stage: 'failed', error: '无法确定唯一的当前聊天面板，已停止输入和发送', sent: false });
      return;
    }
    const { context, before } = preflight;
    // 只判定、不自行点击/切换会话：当前面板对不上岗位的 HR 或公司时停发。
    if (!contextMatchesJob(context, job)) {
      notify('apply-stage', { stage: 'failed', error: '当前会话与岗位不匹配（未能对上 HR 或公司），已停止输入和发送', sent: false });
      return;
    }
    if (before.entries.some(entry => entry.text === normalizeChatText(safeGreeting))) {
      notify('apply-stage', { stage: 'failed', error: '历史消息已包含相同招呼语，请人工核对避免重复发送', sent: false });
      return;
    }
    notify('apply-stage', { stage: 'fill_message', label: '填写招呼语' });
    // 仅编辑区内清空/聚焦（严禁整页 selectAll）；随后可信 insertText 插入。
    input.scrollIntoView({ block: 'center' });
    // 先把光标真实移过去再输入：否则序列是「点按钮 → 鼠标不动 → 文字凭空出现」，
    // 这是行为层很显眼的一条（真人必然先移动鼠标）。纯移动、不按键，失败也不影响后续写入。
    await trustedHoverElement(input);
    if (currentChatSendInput(context) !== input) {
      notify('apply-stage', { stage: 'failed', error: '输入前聊天会话或输入框发生变化，已停止', sent: false });
      return;
    }
    const editor = focusEditableScoped(input);
    // 沟通窗口渲染慢时 Slate 编辑器可能未完全就绪，单次 insertText 易失权：带重试 + 落盘文本校验。
    const needle20 = normalizeChatText(safeGreeting).slice(0, 20);
    let ins = { ok: false };
    for (let i = 0; i < 3 && !ins.ok; i++) {
      if (currentChatSendInput(context) !== input) break;
      if (i > 0) { focusEditableScoped(editor); await jitterDelay(400); }
      if (currentChatSendInput(context) !== input) break;
      ins = await trustedInput('insertText', safeGreeting);
      if (ins.ok) {
        const got = normalizeChatText(editor?.innerText || editor?.value || '');
        if (got && got.includes(needle20)) break; // 已落盘 → 成功（发送前还会复核全文精确相等）
        ins = { ok: false }; // 被 Slate 渲染清掉 → 重试
        await jitterDelay(300);
      }
    }
    if (!ins.ok) {
      notify('apply-stage', { stage: 'failed', error: '真实输入写入失败，已暂停' });
      return;
    }
    await jitterDelay(120);

    notify('apply-stage', { stage: 'send_message', label: '发送招呼语' });
    // 兜底：通知框架输入框内容已变化。弹窗（.startchat-content）发送按钮是
    // <div class="send-message disable">发送</div>，由框架按输入值把 disable 类切掉；
    // 可信 insertText 有时只更新了 value 而未触发组件重渲染，这里补派发事件让按钮启用。
    try {
      const fire = () => {
        try { input.dispatchEvent(new Event('input', { bubbles: true, composed: true })); } catch {}
        try { input.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch {}
        try { input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: safeGreeting, inputType: 'insertText' })); } catch {}
      };
      fire();
      setTimeout(fire, 200);
    } catch {}
    // 唯一发送通道：可信点击 + 新增完整己方气泡确认；失败不再回车/重发。
    const result = await sendChatMessage(context, safeGreeting, before);
    if (!result.ok) {
      // 已点击但未能确认新增己方气泡：证据不足（不是确定的失败），保留页面交人工核对，
      // 由上层标记 needsReview 并暂停引擎；绝不自动重发。
      const needsReview = result.clicked === true && result.sent !== true;
      notify('apply-stage', { stage: 'failed', error: result.reason, sent: result.sent, needsReview });
      return;
    }
    notify('apply-stage', { stage: 'verify_result', label: '确认投递结果', ok: true, sent: true });
  } catch (error) {
    const errorText = String(error?.message || error);
    if (/安全验证|验证码|频繁|限速|登录|封禁|异常/.test(errorText)) {
      notify('apply-stage', { stage: 'risk', code: null, message: errorText });
    } else {
      notify('apply-stage', { stage: 'failed', error: errorText });
    }
  }
}

// ===== 工作台「点击立即沟通」：仅打开聊天窗口，不发送文字（发文字由「自动沟通」页负责）=====
// 对齐 job-claw-main enterChat + AI-BossJob-plus handleGreetingModal：
//   1. 文本匹配 + 打分选最佳沟通按钮（立即沟通/继续沟通/打招呼…）。
//   2. 外部网申按钮精确匹配 → 回传 external:true，由上层按安全规则跳过。
//   3. 「继续沟通」入口是 app.zhipin.com 链接：移除 target 后整页跳转，先回传 navigating 事件；
//      React 收到后等新页面 preload 就绪会重发 open-chat，新页面检测到聊天输入框即回传 opened（不挂起）。
//   4. 等待期间自动点掉「继续沟通/确定/留在此页」确认弹窗；命中安全验证立即上报 risk。
async function openChatOnly() {
  try {
    notify('apply-stage', { stage: 'open_chat', label: '点击立即沟通，打开聊天窗口' });
    // 已在聊天窗口（输入框已存在）直接成功（覆盖 navigating 后重发的场景）
    let input = chatInput();
    if (input) { notify('apply-stage', { stage: 'opened', ok: true }); return; }
    // 外部网申岗位：跳过（安全不变量：外部网申 -6000，不投递）
    if (externalApplicationButton() && !communicateButton()) {
      notify('apply-stage', { stage: 'failed', external: true, error: '该岗位为外部网申（站外申请），按安全规则自动跳过' });
      return;
    }
    const button = communicateButton();
    if (!button) {
      notify('apply-stage', { stage: 'failed', error: '未找到「立即沟通」按钮（岗位可能已下架或非招聘中）' });
      return;
    }
    const anchor = button.matches('a') ? button : button.closest('a');
    const href = String(button.href || anchor?.href || '');
    // 对齐 job-claw-main enterChat：移除 target=_blank，让沟通页在当前标签内打开（可跟踪结果）
    if (anchor) { try { anchor.removeAttribute('target'); } catch {} }
    // 需要整页跳转（app.zhipin.com 聊天页 / /web/geek/chat 链接）：
    // 先回传 navigating，让上层在新页面就绪后重发 open-chat；原文档就此销毁，不再回传
    if (href && /zhipin\.com/i.test(href) && !/job_detail|\/geek\/job/i.test(href)) {
      notify('apply-stage', { stage: 'navigating', message: '沟通入口需要跳转页面，正在打开…' });
      try { location.href = href; } catch {}
      return;
    }
    // 真实点击优先（同 enterChat：BOSS 交互按钮只认 isTrusted）
    await humanClickElement(button);
    // 等待聊天输入框出现；期间自动点确认弹窗、检测安全验证
    const deadline = Date.now() + 12000;
    let riskHit = false;
    while (Date.now() < deadline) {
      if (/安全验证|访问过于频繁|请完成验证|验证码|异常请求/.test(String(document.body?.innerText || '').slice(0, 3000)) || /security-check/i.test(location.href)) {
        riskHit = true;
        break;
      }
      const dlg = dialogConfirmButton();
      if (dlg) await humanClickElement(dlg, { dedupeMs: 2500 });
      input = chatInput();
      if (input) break;
      await jitterDelay(300); // 轮询等待聊天输入框出现（节奏人肉化）
    }
    if (riskHit) {
      notify('apply-stage', { stage: 'risk', code: 35, message: '检测到安全验证/访问受限，已暂停，请人工完成验证' });
      return;
    }
    if (!input) {
      notify('apply-stage', { stage: 'failed', error: '点击「立即沟通」后未出现聊天输入框，打开聊天窗口失败' });
      return;
    }
    notify('apply-stage', { stage: 'opened', ok: true });
  } catch (error) {
    const errorText = String(error?.message || error);
    if (/安全验证|验证码|频繁|限速|登录|封禁|异常/.test(errorText)) {
      notify('apply-stage', { stage: 'risk', code: null, message: errorText });
    } else {
      notify('apply-stage', { stage: 'failed', error: errorText });
    }
  }
}

// ===== 可视化采集（对齐 job-claw-main 的 cards → cardIdentity → openCard → extractJob）=====
// 逐岗位卡片平滑滚动 + 高亮动画 + 点击展开详情 + 提取完整信息。
// 关键口径：岗位详情链接从卡片 <a href*="job_detail"> 的真实 href 提取（job-claw-main 的
// cardIdentity / extractJob 口径），比 API 用 encryptJobId 拼 URL 更准确、含完整跳转参数。

function ensureCollectStyle() {
  if (document.getElementById('bossclaw-collect-style')) return;
  const style = document.createElement('style');
  style.id = 'bossclaw-collect-style';
  style.textContent = '.bossclaw-collect-hl{outline:2px solid #13b5ac!important;outline-offset:2px;box-shadow:0 0 0 4px rgba(19,181,172,.25)!important;border-radius:8px;transition:box-shadow .25s ease,outline .25s ease;}';
  (document.head || document.documentElement).appendChild(style);
}

function highlightElement(el, keepMs = 1200) {
  if (!el) return;
  ensureCollectStyle();
  try { el.classList.add('bossclaw-collect-hl'); } catch {}
  setTimeout(() => { try { el.classList.remove('bossclaw-collect-hl'); } catch {} }, keepMs);
}

async function smoothScrollIntoView(el) {
  if (!el) return;
  try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { el.scrollIntoView(); }
  await jitterDelay(600, 0.3); // 滚动停顿也要人肉化（采集逐卡滚动），避免固定 600ms 节奏
}

// ===== 安全点击（对齐 job-claw-main clickElement：sanitize 危险属性 + 阻止默认跳转）=====
// 关键：点击岗位卡片 / 立即沟通按钮时，临时移除 javascript: href 和内联 onclick，
// 派发可取消的 click 事件，让 BOSS 的 React/Vue 监听器收到事件但默认导航被阻止，
// 从而「内联更新详情面板」而不是「跳转页面」，实现连续采集多个岗位。
//
// ⚠️ 为什么这里**不能**改用真实点击（humanClickElement / sendInputEvent）：
//   本函数的核心不是「让页面收到事件」，而是「让页面收到事件但**阻止默认导航**」。
//   阻止导航靠的是 cancelable 合成事件 + capture 阶段 preventDefault —— 真实鼠标事件由浏览器
//   在页面外产生，preload 无法 preventDefault。而岗位卡片本身是 <a href="/job_detail/...">
//   （sanitizeUnsafeActivation 只摘 javascript: 形式，正常的相对/绝对 href 会保留），
//   真实点击会直接把列表页导航走 → 采集串台、断链。
//   **需要真事件的场景请走 humanClickElement（真实优先、合成兜底），不要改这里。**
const UNSAFE_NAV_ATTRS = ['href', 'xlink:href', 'formaction', 'action'];
const INLINE_ACT_ATTRS = ['onclick', 'onmousedown', 'onmouseup', 'onpointerdown', 'onpointerup', 'ontouchstart', 'ontouchend'];
const normalize = (value) => String(value || '').replace(/\s+/g, '').replace(/[·•｜|]/g, '').trim().toLowerCase();

function isJavascriptUrl(value) { return /^\s*javascript\s*:/i.test(String(value || '')); }

function resolveClickTarget(element) {
  let node = element;
  while (node && node !== document.documentElement) {
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'a' || tag === 'button' || tag === 'form' || node.getAttribute?.('role') === 'button') return node;
    node = node.parentElement;
  }
  return element;
}

function sanitizeUnsafeActivation(target) {
  const saved = [];
  const nodes = new Set([target]);
  const anc = target?.closest?.('a'); if (anc) nodes.add(anc);
  const form = target?.closest?.('form'); if (form) nodes.add(form);
  for (const node of nodes) {
    for (const name of UNSAFE_NAV_ATTRS) {
      const value = node?.getAttribute?.(name);
      if (!isJavascriptUrl(value)) continue;
      saved.push({ node, name, value });
      node.removeAttribute?.(name);
    }
    for (const name of INLINE_ACT_ATTRS) {
      const value = node?.getAttribute?.(name);
      if (value === null || value === undefined) continue;
      saved.push({ node, name, value });
      node.removeAttribute?.(name);
    }
  }
  return {
    unsafe: saved.length > 0,
    restore() { for (const { node, name, value } of saved.reverse()) node?.setAttribute?.(name, value); },
  };
}

async function clickElement(element) {
  const target = resolveClickTarget(element);
  if (!target) throw new Error('目标元素不存在');
  if (target.disabled || target.getAttribute?.('aria-disabled') === 'true') throw new Error('目标元素当前不可点击');
  try { target.scrollIntoView?.({ block: 'center', behavior: 'instant' }); } catch {}
  await jitterDelay(180);
  const sanitized = sanitizeUnsafeActivation(target);
  try {
    // 保持与参考实现一致的单一合成 click：不额外派发 pointerdown/mousedown。
    // （曾试过派发完整鼠标序列，实测对 BOSS「立即沟通」无增益，且多派发的 pointer/mouse 事件
    //   可能触发页面上其它监听器造成副作用 —— 已回退，勿再加回。）
    if (sanitized.unsafe && typeof target.dispatchEvent === 'function') {
      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 0 });
      const preventUnsafeDefault = (event) => event.preventDefault?.();
      target.addEventListener?.('click', preventUnsafeDefault, { capture: true, once: true });
      try { target.dispatchEvent(clickEvent); } finally { target.removeEventListener?.('click', preventUnsafeDefault, { capture: true }); }
    } else if (typeof target.click === 'function') {
      target.click();
    } else if (typeof target.dispatchEvent === 'function') {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 0 }));
    }
    await jitterDelay(140);
  } finally {
    sanitized.restore();
  }
  await jitterDelay(200);
}

// 岗位卡片提取（对齐 job-claw-main cards() + AI-BossJob-plus li.job-card-box）
// BOSS 新版列表 DOM 是 li.job-card-box（推荐/搜索页），旧版是 .job-card-wrapper，两者都收。
// quiet=true 时跳过诊断 notify（用于滚动加载期间的快速轮询，避免刷屏）。
function collectCards(quiet = false) {
  // 选择器来自适配表：BOSS = 真机验证过的 8 个候选（逐字未改）；其余平台 = 各自稳定选择器
  // （猎聘只用稳定属性，不用哈希类名——CSS Modules 每次发布会变）
  const selectors = PLATFORM_LIST_SELECTORS[PLATFORM] || PLATFORM_LIST_SELECTORS.boss;
  if (!quiet) {
    // 诊断：如果所有选择器都命中 0，就回传完整的 DOM 诊断信息帮助定位问题
    const diag = selectors.map((s) => {
      const hits = all(s);
      const sample = hits.slice(0, 2).map((el) => ({
        tag: el.tagName,
        className: el.className,
        id: el.id,
        innerText: String(el.innerText).slice(0, 100),
      }));
      return { selector: s, count: hits.length, sample };
    });
    if (diag.every((d) => d.count === 0)) {
      notify('collect-progress', { phase: 'collect-diag-fail', data: diag });
    } else {
      notify('collect-progress', { phase: 'collect-diag', data: diag });
    }
  }
  const candidates = selectors.flatMap((s) => all(s))
    .map((el) => el.closest(ADAPTERS.PLATFORM_CARD_CONTAINER_SELECTOR[PLATFORM] || 'li') || el)
    .filter(visible);
  // 诊断：再统计去重后的候选数
  if (!quiet) {
    notify('collect-progress', { phase: 'collect-candidates', count: candidates.length });
  }
  const uniq = [...new Set(candidates)];
  // 有效性过滤：内容长度合理 + 是真实岗位卡
  const valid = uniq.filter((el) => {
    const content = textOf(el);
    if (!content || content.length > 900) return false;
    // 必须是真实岗位卡：含 job_detail 链接（智联无锚点变体则认主进程标注的详情 URL）
    // 或薪资文本（含「元」后缀，如智联「9000-10000元」——排除筛选栏 / 无关 li）
    return Boolean(el.querySelector?.(LINK_SELECTOR))
      || Boolean(el.getAttribute?.('data-bossclaw-jobdetail'))
      || SALARY_TEXT_RE.test(content);
  });
  // 「像列表容器」的候选：内部装着 **≥2 个互不包含**的有效候选（即两张以上真卡）→ 它是列表/包装容器。
  // 这类元素**不允许吸收内层**，否则会把内层真卡并成一条、静默丢岗位（宁重复不遗漏）。
  // 它自身仍照旧作为候选（与修复前一致）；单卡不会命中本判定 —— 智联新版的标题行 / 薪资行彼此包含
  // （薪资行在标题行内），「最外层」只有 1 个。
  const containerLike = new Set(valid.filter((el) => {
    const inner = valid.filter((o) => o !== el && el.contains(o));
    const outerMost = inner.filter((o) => !inner.some((p) => p !== o && o.contains(p)));
    return outerMost.length > 1;
  }));
  // 嵌套归并：**同一岗位的嵌套命中只保留最外层卡**。
  // 为什么必须有它：`[class*="..."]` 这类前缀选择器会同时命中卡片**内层的子元素**，而
  // `closest()` 先匹配自身 → 子元素不被归一成外层卡。智联新版卡片结构
  // （`div.job-card` > `div.job-card__title-row` > `span.job-card__salary`）下，同一个岗位
  // 会被 `[class*="job-card"]` 命中 3 次，一次采集就产出 3 条：
  //   ① 整卡（标题+薪资+标签+公司+地点）② 标题行（标题+薪资）③ 仅薪资（如「6000-8000元」）
  // 其中 ②③ 既没有详情链接（投递时「岗位缺少详情链接」）又会重复走 AI 评分、占用投递队列名额
  // （实测日志：整卡 71~73 分入库，紧随其后「跳过/加入」同名短卡；队列按分排序时最高分那条
  //  恰恰是无链接的短卡，整批投递当即中止）。实测同一页 40 张卡 → 118 条候选。
  // 旧实现在这里把方向写反了：`other.contains(el) && textOf(other).length < content.length`
  // —— 包含关系下外层文本只会更长，该条件恒不成立 = 等于没有去重（`tsc`/探针都照过）。
  // 归并判据：内层没有岗位身份（标题行 / 薪资行这类纯文本片段），或内外层身份相同（同一岗位的重复渲染）。
  return valid.filter((el) => {
    const own = cardJobTokens(el);
    return !valid.some((other) => {
      if (other === el || containerLike.has(other) || !other.contains(el)) return false;
      if (own.size === 0) return true;
      const outer = cardJobTokens(other);
      for (const t of own) if (outer.has(t)) return true;
      return false;
    });
  });
}

// 元素承载的「岗位身份」集合（jobId / jobdetail 路径 / 主进程标注的详情 URL）。
// 用途：嵌套归并时判断内外层是否同一个岗位（智联新版卡片内层子元素无任何身份 → size=0）。
function cardJobTokens(el) {
  const out = new Set();
  const push = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    // 岗位号提取统一走适配表（新增链接形态只需改 jobIdFromUrl）
    const id = ADAPTERS.jobIdFromUrl(s);
    out.add(id || s.split('?')[0]);
  };
  if (el.matches?.(LINK_SELECTOR)) push(el.getAttribute('href'));
  push(el.getAttribute?.('data-bossclaw-jobdetail'));
  for (const a of (el.querySelectorAll?.(LINK_SELECTOR) || [])) push(a.getAttribute('href'));
  return out;
}

// 文本行启发式兜底（对齐 AI-BossJob-plus getCardLines / findCompanyFromLines）：
// 把卡片 innerText 按行拆开，用噪声词排除法找公司名
const CARD_LINE_NOISE = /立即沟通|继续沟通|打招呼|在线|刚刚活跃|今日活跃|昨日活跃|日内活跃|周内活跃|月内活跃|\d+\s*(?:分钟|小时|天|周|月)前?(?:活跃)?|[Kk]薪|薪[Kk]|元\/月|.BO.|应届|经验|学历|大专|本科|硕士|博士|全职|兼职|实习|招聘|急聘|猎头/i;
// 薪资形（行兜底排除用）：区间薪（15-25K / 6000-8000元 / 1.2-1.3万）、「20K以上」、日薪（140-150元/天）
const SALARY_LINE_RE = /\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*[Kk万]|\d+\s*[Kk]\s*以上|\d+\s*[-–~]\s*\d+\s*元/;

/**
 * 卡片文本里的薪资兜底提取正则（**浏览期唯一权威**，全部薪资兜底一律引用本常量）。
 *
 * 收口：这条正则在改造前被**内联复制 5 处**（详情页 scopeText 兜底 / 列表有效性
 * 判定 `hasSalaryText` / `cardFields` / `extractJobFromCardOnly` / 详情页 `salaryMatch`）。
 * 修复猎聘「薪资解析错误」时只改了其中一处，其余三处继续用旧形态 → 静默不一致。
 * 现集中为单一常量，新增薪资形态只改这里。
 *
 * 关键修复点（旧形态的两个缺陷，均已在真机 DOM 取证）：
 *   ① **`元` 分支缺少「/天·/月·/时·/年」单位后缀** —— 旧写法 `\d+[-–~]\d+元` 是**贪婪截断**，
 *      猎聘卡片「200-300元/天」被截成 `200-300元`。日期口径标签（`/天`）就此丢失，
 *      下游 `parseSalaryRange` 判不出 daily → 按月薪 K 值处理 200-300 → 触发 `high > 200`
 *      → ÷1000 → 月薪 0.2K → 等效日薪 9.1 元/天 → 被「最低日薪 100 元/天」硬拦截。
 *      界面表现为「页面上明明是 200-300 元/天，日志却报日薪约 9.1 元/天」。
 *   ② **不支持单值**（`500元/天` / `250元/天` / `20K以上` 的 `元` 形态）—— 旧写法要求
 *      必须有区间连字符，猎聘大量单值日薪卡因此完全取不到薪资。
 *   ③ **不支持「高段带单位、低段无单位」的混合单位区间**（`8千-1.2万` 旧写法只吃到 `8千`）——
 *      改为区间两段各自独立带单位（单位可选），与 jobMatch 的单位继承口径解耦。
 *   保留 K/k/万 两分支的原有形态（BOSS/智联/51job 既有行为，不得回归）。
 *
 * 设计约束：
 *   - 两个分支：**区间分支**（低段[单位可选] - 高段[单位必填]）优先，**单值分支**兜底。
 *     单位放在**区间之后**是关键 —— 若让单位先于区间（`数值 单位 [- 数值 单位]`），
 *     正则回溯时会从低段单位处收尾，把 `200-300元/天` 截成 `300元/天`（实测踩过）。
 *     区间分支要求高段**必须**带单位，低段单位可省，故 `8千-1.2万`、`200-300元/天`
 *     均整段命中，而 `1-49人`（高段无单位）不会误命中。
 *   - 单值分支同样要求带单位 —— 纯数字（`5000`）不视为薪资，避免「1-49人」类噪声。
 *   - `元` 单位后缀限定 天/日/月/时/年，避免「5000人」被截成「5000元」。
 *   - 单位后加 `(?![人项岁个年月日天款次])` 负向断言 —— 拦住「6千以下（筛选栏）」这类
 *     带比较词的数量描述；真实薪资串后面不会紧跟这些量词，故该断言只减噪声、不减能力。
 */
const SALARY_TEXT_RE = /(\d+(?:\.\d+)?)(?:\s*([Kk]|万|千|元(?:\s*\/\s*(?:天|日|月|时|年))?))?\s*[-–~至到]\s*(\d+(?:\.\d+)?)\s*([Kk]|万|千|元(?:\s*\/\s*(?:天|日|月|时|年))?)\s*(以上|以下)?(?![人项岁个款次])|(\d+(?:\.\d+)?)\s*([Kk]|万|千|元(?:\s*\/\s*(?:天|日|月|时|年))?)\s*(以上|以下)?(?![人项岁个款次])/;

/**
 * 从任意文本里提取薪资串（引用 {@link SALARY_TEXT_RE}）。取不到返回 ''。
 * @param {string} text
 * @returns {string}
 */
function matchSalaryText(text) {
  return String(text == null ? '' : text).match(SALARY_TEXT_RE)?.[0] || '';
}

// 地名识别（修复「公司 Top」把地点误当公司名）：
// BOSS 卡片地点字段形如「城市·区·街道」（如「深圳·南山区·科技园」），与部分公司名容器
// 共用 company 类前缀，导致宽泛选择器 / 行兜底把地点串当公司名写库。
const LOCATION_SEP = /[·・•]/;
const CITY_KEYWORDS = /北京|上海|广州|深圳|杭州|成都|西安|武汉|南京|苏州|天津|重庆|长沙|郑州|厦门|青岛|常州|宁波|无锡|佛山|东莞|合肥|济南|沈阳|大连|哈尔滨|石家庄|太原|昆明|贵阳|南宁|南昌|福州|海口|兰州|银川|西宁|乌鲁木齐|拉萨|呼和浩特|香港|澳门|台湾/;
const ORG_WORDS = /公司|集团|科技|技术|有限|工作室|研究所|研究院|厂|局|社|院|银行|大学|学院|医院|超市|酒店|传媒|网络|信息|软件|电子商务|股份|企业|中心|协会|事务所|律所|品牌/;
// 整串「城市·区·街道」（首段必须是城市名，避免「华为·杭州研究所」这类「组织·地点」被误删）
const LOCATION_ONLY_RE = new RegExp(`^(?:${CITY_KEYWORDS.source})(?:${LOCATION_SEP.source}[\\u4e00-\\u9fa5A-Za-z0-9]+){1,3}$`);
function looksLikeLocation(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  // 整串即地点（城市·区·街道，首段为城市名）
  if (LOCATION_ONLY_RE.test(t)) return true;
  // 含地点分隔符且全文不含任何组织词（公司/科技/集团…）→ 疑似纯地名，丢弃
  if (LOCATION_SEP.test(t) && !ORG_WORDS.test(t)) return true;
  return false;
}
// 清洗公司名：剔除地名型/保留字型脏值；有效时返回 trim 后的串（最长 80），否则返回 ''
function cleanCompanyName(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!s || s.length < 2 || s.length > 80) return '';
  if (/^(公司|企业|雇主|单位|招聘方|公司名)$/.test(s)) return '';
  // 含地点分隔符：BOSS 公司容器常写成「公司名·城市」「公司名·城市·规模」（如「马上消费金融·深圳」）。
  // 先按首段提取公司名，再判断整串是否纯地点——避免把「公司名·城市」整串当地名丢弃。
  let candidate = s;
  if (LOCATION_SEP.test(s)) {
    const firstSeg = s.split(LOCATION_SEP).shift().trim();
    if (CITY_KEYWORDS.test(firstSeg)) return ''; // 首段即城市（深圳·南山区·科技园）→ 纯地点
    // 含组织词（华为·杭州研究所）保留整串；否则取公司名首段（马上消费金融·深圳 → 马上消费金融）
    candidate = ORG_WORDS.test(s) ? s : (firstSeg || '');
  }
  if (looksLikeLocation(candidate)) return '';
  return candidate;
}
// 从页面标题兜底取公司名：BOSS 详情页标题固定为「职位名」_公司名招聘-BOSS直聘 / 职位名_公司名-BOSS直聘。
// 这是比 DOM 选择器更稳的来源，避免选择器漏抓时 company 落空（如皓翊星辰这类不含组织词的短名）。
function companyFromTitle() {
  const t = String(document && document.title ? document.title : '').trim();
  const m = t.match(/_(.+?)(?:招聘)?\s*-?\s*BOSS直聘\s*$/i) || t.match(/_(.+?)-BOSS直聘\s*$/i);
  if (m) {
    const c = m[1].replace(/招聘$/, '').trim();
    if (c && !looksLikeLocation(c)) return c;
  }
  return '';
}

function pickFromCard(card, selectorCandidates) {
  for (const sel of selectorCandidates) {
    const el = card.querySelector(sel);
    const t = textOf(el);
    if (t) return t;
  }
  return '';
}

// 卡片身份（对齐 job-claw-main cardIdentity，多选择器候选 + 行兜底）
function cardIdentity(card) {
  const anchor = card.querySelector(LINK_SELECTOR);
  // 智联无 jobdetail 锚点的渲染变体（标题为 span 而非 a）：主进程按 __INITIAL_STATE__
  // 匹配后标注的详情 URL 兜底（见 main.cjs ZP_DETAIL_NAV_SCRIPT 的 annotate）
  const href = anchor?.href || card.getAttribute?.('data-bossclaw-jobdetail') || '';
  // 行兜底必须取**原始行**（见 rawLines 注释）：压平后的 textOf 只会给出「整卡一行」
  const cardLines = rawLines(card);
  const title = pickFromCard(card, FIELD_SELECTORS.title)
    || textOf(anchor)
    || cardLines[0]
    || '';
  let company = pickFromCard(card, FIELD_SELECTORS.company);
  if (!company) {
    for (const line of cardLines.slice(1)) {
      // 跳过地点串（如「深圳·南山区·科技园」）、薪资串（如「15-25K」「6000-8000元」）与
      // 噪声行，避免把地名/薪资误判为公司名。
      // 注：本行兜底在「cardLines 用压平文本拆行」时是**死代码**（恒无第二行），现已随
      // rawLines 一起恢复生效 —— 因此必须补上薪资形排除（否则「15-25K」会被当成公司名）。
      if (CARD_LINE_NOISE.test(line) || SALARY_LINE_RE.test(line) || looksLikeLocation(line)) continue;
      if (line.length >= 3 && line.length <= 24) { company = line; break; }
    }
  }
  return { title: title.slice(0, 80), company: cleanCompanyName(company), href, raw: textOf(card).slice(0, 500) };
}

// ===== 平台专属「结构型」字段提取 =====
// 为什么不能只靠 CSS 选择器：猎聘薪资节点的类名是 CSS Modules 哈希（如 `_40108qjbMk`，每次发布都变），
// 而它与标题容器 `jobTitleBox` 是**兄弟关系**（没有语义类名可供 `[class*=...]` 命中）。
// 真机取证（用户提供的 /zhaopin/ 搜索页源码）：
//   <div class="_40108bQFNb">                     ← 行容器
//     <div class="_40108ZRrnt jobTitleBox">…</div> ← 标题+【城市】
//     <span class="_40108qjbMk">200-300元/天</span> ← 薪资（哈希类名，无稳定钩子）
//   </div>
// 因此猎聘的薪资只能按**结构**取：定位 `jobTitleBox` → 在其父节点下找首个
// 「非标题容器且文本整体符合薪资形态」的兄弟元素。该口径在真机 29/29 全命中。
// 注意：**不要**改用 `[class*="ellipsis-1"]` 兜底 —— 它在本卡内会先命中**标题**（同为 ellipsis-1），
// 把岗位名当成薪资返回（同卡片内已有 3 个 ellipsis-1：标题 / 城市 / 公司名）。
/**
 * 薪资串整体形态（用于兄弟节点筛选，必须整串匹配，避免把「16-20万」筛选栏等噪声纳入）。
 * 允许尾部「·13薪 / ×15薪 / 15薪」年终奖月数（猎聘常见「8-15k·15薪」）——
 * 下游 `parseSalaryRange` 会先剥掉 `1[2-8]薪` 再解析，故这里放行不会污染数字。
 */
const SALARY_WHOLE_RE = /^\s*\d+(?:\.\d+)?(?:\s*[-–~至到]\s*\d+(?:\.\d+)?)?\s*(?:[Kk]|万|千|元(?:\s*\/\s*(?:天|日|月|时|年))?)\s*(?:以上|以下)?\s*(?:[·*＊xX×]\s*1[2-8]\s*薪)?\s*$/;

/** 平台专属结构型薪资提取（当前仅猎聘需要；其余平台走选择器 + 文本兜底） */
function platformSalaryFromCard(card) {
  if (PLATFORM !== 'liepin') return '';
  const titleBox = card.querySelector('[class*="jobTitleBox"]');
  const row = titleBox?.parentElement;
  if (!row) return '';
  for (const child of Array.from(row.children)) {
    if (child === titleBox) continue;
    if (child.querySelector?.('[class*="jobTitleBox"]')) continue;
    const t = textOf(child);
    if (t && SALARY_WHOLE_RE.test(t)) return decodeSalaryDigits(t);
  }
  return '';
}

// 卡片结构化字段（对齐 AI-BossJob-plus recordApplication 的多选择器候选）：
// 薪资 / 地区 / 经验学历 / HR 职位 / HR 活跃度 / 猎头标记
function cardFields(card) {
  const cardText = textOf(card);
  // 薪资：① 平台专属结构提取（猎聘）→ ② 选择器命中值 → ③ 整卡文本正则兜底
  // 兜底正则在「还原混淆后的文本」上跑，否则 PUA 数字永远匹配不到
  const salary = platformSalaryFromCard(card)
    || decodeSalaryDigits(pickFromCard(card, FIELD_SELECTORS.salary))
    || matchSalaryText(decodeSalaryDigits(cardText))
    || '';
  // 地点：选择器 → 平台特有形态（猎聘卡片把城市写成「【北京】」）→ 城市名正则
  const location = pickFromCard(card, FIELD_SELECTORS.location)
    || (PLATFORM === 'liepin' ? cardText.match(/【\s*([^】]{2,20})\s*】/)?.[1] : '')
    || cardText.match(/北京|上海|广州|深圳|杭州|成都|西安|武汉|南京|苏州|天津|重庆|长沙|郑州|厦门|青岛|全国/)?.[0]
    || '';
  const hrActive = cardText.match(/在线|刚刚活跃|今日活跃|昨日活跃|\d+\s*日内活跃|\d+\s*周内活跃|\d+\s*月内活跃|\d+\s*(?:分钟|小时)前活跃/)?.[0] || '';
  const recruiterTitle = pickFromCard(card, FIELD_SELECTORS.recruiterTitle);
  const isHeadhunter = /猎头/.test(cardText);
  return { salary, location, hrActive, recruiterTitle, isHeadhunter };
}

// 去重 key（对齐 job-claw-main cardKey）
function collectCardKey(card) {
  const anchor = card.querySelector(LINK_SELECTOR);
  // 智联无锚点变体：认主进程标注的 data-bossclaw-jobdetail（保证 processed 去重与 URL 一致）
  return anchor?.href || card.getAttribute('data-bossclaw-jobdetail') || card.getAttribute('data-jobid') || card.getAttribute('data-tlg-ext') || textOf(card).slice(0, 220);
}

// jobId token（对齐 job-claw-main jobUrlToken）：优先 pathname /job_detail/{id}，回退 query 参数
function jobUrlToken(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''), location.href);
    const match = url.pathname.match(/\/job_detail\/([^/?#]+)/i);
    if (match?.[1]) return match[1].replace(/\.html$/i, '');
    for (const key of ['jobId', 'jobid', 'encryptJobId', 'securityId', 'lid']) {
      const value = url.searchParams.get(key);
      if (value) return `${key.toLowerCase()}=${value}`;
    }
    return '';
  } catch { return ''; }
}

// 详情根节点（对齐 job-claw-main detailRoot / detailReady）
function detailRoot() {
  const selectors = [
    '.job-detail-box', '.job-detail', '.job-detail-container', '.job-detail-content',
    '.job-detail-panel', '.job-detail-wrapper', '.job-detail-main',
    '[class*="job-detail"]', '[class*="jobDetail"]',
  ];
  const direct = selectors.flatMap((s) => all(s)).filter(visible)
    .sort((a, b) => textOf(b).length - textOf(a).length)
    .find((el) => detailReady(el));
  if (direct) return direct;
  return all('main,section,article,div').find((el) => {
    const rect = el.getBoundingClientRect();
    const content = textOf(el);
    return visible(el) && rect.left > innerWidth * 0.26 && rect.width > 280 && content.length > 100
      && /职位描述|职位要求|岗位职责|投递说明|公司文化|福利/.test(content);
  }) || null;
}

function detailReady(root) {
  if (!root || !visible(root)) return false;
  const content = textOf(root);
  if (content.length < 60) return false;
  return /职位描述|职位要求|岗位职责|投递说明|工作内容|任职要求|公司文化|福利|立即沟通|继续沟通|立即网申|去网申|立即申请/.test(content)
    || Boolean(root.querySelector('h1,h2,[class*="job-name"],[class*="job-title"],[class*="jobName"]'));
}

// 详情签名（对齐 job-claw-main detailSignature）：用于判断点击后详情是否变化
function detailSignature(root) {
  if (!root) return '';
  const title = textOf(root.querySelector('h1,h2,[class*="job-name"],[class*="job-title"],[class*="jobName"]'));
  const company = textOf(root.querySelector('[class*="company-name"],[class*="companyName"],[class*="company"]'));
  return normalize(`${title}|${company}|${textOf(root).slice(0, 700)}`);
}

// 卡片是否被选中（对齐 job-claw-main isSelectedCard）
function isSelectedCard(card) {
  if (!card) return false;
  const className = String(card.className || '');
  if (/(^|[-_\s])(active|selected|checked|current)([-_\s]|$)/i.test(className)) return true;
  if (card.getAttribute('aria-selected') === 'true') return true;
  return Boolean(card.querySelector('[class*="active"],[class*="selected"],[aria-selected="true"]'));
}

// 详情面板是否匹配卡片（对齐 job-claw-main detailMatchesCard）
function detailMatchesCard(root, card) {
  if (!detailReady(root) || !card) return false;
  const detail = normalize(textOf(root));
  const identity = cardIdentity(card);
  const title = normalize(identity.title);
  const company = normalize(identity.company);
  const titleMatch = title.length >= 3 && detail.includes(title);
  const companyMatch = company.length >= 2 && detail.includes(company);
  if (titleMatch && companyMatch) return true;
  if (titleMatch && (!company || isSelectedCard(card))) return true;
  if (companyMatch && (!title || isSelectedCard(card))) return true;
  return false;
}

// 点击展开详情（对齐 job-claw-main openCard：匹配 + 重试 + URL 变化检测）
async function openCardDetail(card) {
  if (!card) return null;
  const beforeRoot = detailRoot();
  const beforeSignature = detailSignature(beforeRoot);
  const beforeUrl = location.href;

  // 列表第一项常被默认选中，详情已存在：直接复用
  if (beforeRoot && detailMatchesCard(beforeRoot, card)) return beforeRoot;

  const anchor = card.querySelector('a[href*="job_detail"]');
  const targets = [...new Set([anchor, card].filter(Boolean))];
  // 关键修复：总超时收紧到 4.5s（之前 3*6500≈20s 是主循环卡死的元凶），
  // 仍走 sanitizeUnsafeActivation 让 BOSS 内联更新详情面板。
  const timeout = 3500;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const target = targets[Math.min(attempt, targets.length - 1)] || card;
    try { await clickElement(target); } catch { /* 虚拟列表滚动后节点可能失效，下一轮重试 */ }
    const root = await waitFor(() => {
      const current = detailRoot();
      if (!detailReady(current)) return null;
      const signature = detailSignature(current);
      const changed = Boolean(signature && signature !== beforeSignature);
      const urlChanged = location.href !== beforeUrl;
      const matches = detailMatchesCard(current, card);
      const selected = isSelectedCard(card);
      return (matches || changed || urlChanged || selected) ? current : null;
    }, timeout, '岗位详情').catch(() => null);
    if (root) return root;
    try { card.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
    await sleep(200);
  }
  // 兜底：返回当前 detailRoot（即使没匹配），extractJobDetail 仍能拿到 card 文本
  return detailRoot();
}

// 提取岗位信息（对齐 job-claw-main extractJob）：url/jobId 从 <a href*="job_detail"> 真实链接取
// 结构化字段（薪资/地区/HR活跃度/猎头）对齐 AI-BossJob-plus recordApplication 的多选择器候选
function extractJobDetail(card) {
  const root = detailRoot();
  const cardText = textOf(card);
  const detailText = textOf(root);
  const identity = cardIdentity(card);
  const fields = cardFields(card);
  // 优先卡片上真实的 job_detail 链接；其次详情面板内的 job_detail 链接；避免回退到列表页 URL
  const anchor =
    card.querySelector('a[href*="job_detail"]')
    || root?.querySelector('a[href*="job_detail"]')
    || document.querySelector('.job-detail-box a[href*="job_detail"], [class*="job-detail"] a[href*="job_detail"]');
  // 兜底：部分虚拟列表卡片不带真实 href，从 data 属性读取 encryptJobId
  const dataJobId =
    card.getAttribute('data-jobid') || card.getAttribute('data-encryptjobid')
    || root?.getAttribute('data-jobid') || root?.getAttribute('data-encryptjobid') || '';
  const title = textOf(root?.querySelector('h1,h2,[class*="job-name"],[class*="name"]'))
    || identity.title
    || '岗位';
  // 公司名：不用「详情根 querySelector(a,b,c)」——它的选择器并集会命中宽泛的
  // [class*="company"] 容器（如 .company-info，先于精确的 .company-name 出现），
  // 把「地点 · 公司规模」一并带出，导致「数据统计 · 公司 Top」把地点误当公司名。
  // 改为有序 pickText：优先精确的窄选择器（详情根 → 卡片 → 卡片身份）。
  // 卡片兜底也只用窄选择器，避免 [class*="company"] 命中 .company-info / .company-location；
  // 末了用 cleanCompanyName 兜掉仍漏网的地点串（如「深圳·南山区·科技园」）。
  const company = cleanCompanyName(
    pickText(['[class*="company-name"]', '[class*="companyName"]', '[class*="company-brand"]', 'a[href*="gongsi"]'], root)
      || pickText(['[class*="company-name"]', '[class*="companyName"]', 'a[href*="gongsi"]'], card)
      || identity.company
      || companyFromTitle()
      || ''
  );
  // HR 活跃度：卡片优先，详情面板兜底（对齐 AI-BossJob-plus boss-online-tag / boss-active-time）
  const hrActive = fields.hrActive
    || textOf($('.boss-online-tag') || $('.boss-active-time') || $('[class*="boss-active"]'))
    || detailText.match(/在线|刚刚活跃|今日活跃|\d+\s*日内活跃/)?.[0]
    || '';
  // 岗位发布时间/更新时间（僵尸岗位过滤 + 新鲜度排序的唯一数据源，与「加入任务」链路同函数）
  // 采集侧此前**从未提取**该字段（publishTime 恒为空）→ priority.ts 的 freshnessPriority
  // 永远返回 0，新鲜度维度实际失效。形态：卡片/详情面板的「刚刚更新」「今日更新」
  // 「N天前更新」「本周更新」「更新于 08-10」等，取首个命中。
  const publishTime = extractPublishTime(cardText, detailText);
  // 招聘方姓名（job-claw-main detailRecruiterIdentity 口径）
  const recruiterName = textOf(root?.querySelector('[class*="boss-name"],[class*="bossName"],[class*="recruiter-name"],[class*="job-boss"] [class*="name"],[class*="boss-info"] [class*="name"]'))
    || '';
  // 薪资兜底正则同样跑在「还原混淆后」的文本上；title/company 亦做还原，避免把 PUA 写进库
  const salaryMatch = matchSalaryText(decodeSalaryDigits(`${cardText} ${detailText}`));
  const token = jobUrlToken(anchor?.href || '');
  const jobId = token || dataJobId || '';
  const realUrl = anchor?.href
    || (dataJobId ? `https://www.zhipin.com/job_detail/${dataJobId}.html` : location.href);
  const chatBtn = communicateButton();
  const chatUrl = String(chatBtn?.href || chatBtn?.closest?.('a')?.href || '');
  const _welfare = extractWelfareTags(root || document);
  try { console.log('BOSS-CLAW-WELFARE list title=' + String(title || '').slice(0, 30) + ' descLen=' + String(detailText || '').length + ' metaLen=' + metaDescriptionText().length + ' welfare=' + JSON.stringify(_welfare)); } catch (e) {}
  return {
    title: decodeSalaryDigits(title),
    company,
    salary: fields.salary || salaryMatch || '',
    location: fields.location,
    description: cleanJobDescription(decodeSalaryDigits(detailText)).slice(0, 9000),
    cardText: decodeSalaryDigits(cardText).slice(0, 1000),
    url: realUrl,
    jobId,
    chatUrl,
    hrActive,
    publishTime,
    isHeadhunter: fields.isHeadhunter,
    recruiterName,
    recruiterTitle: fields.recruiterTitle,
    // 工作制度/福利标签（「周末双休」等）：日薪折算月薪的工作日基数识别来源
    welfare: _welfare,
  };
}

// 采集运行时控制
const collectCtl = { paused: false, stopped: false, settleMs: 1200 };
async function waitWhilePaused() {
  while (collectCtl.paused && !collectCtl.stopped) await sleep(200);
}

// ===== 列表滚动加载更多（对齐 AI-BossJob-plus scrollToLoadMoreJobs / autoScrollJobList）=====
// BOSS 无限加载必须「渐进式滚动」：从当前滚动位置（= 最后处理的岗位滑块位置）逐步向下滚
// 一屏的 80%，每步等待列表渲染后再滚下一步，直到触发加载或滚到物理底部。
// 一次性 scrollTop=scrollHeight 跳底不会持续触发加载（这是之前「下拉没有真正加载」的根因）。

// 滚动容器探测：BOSS 列表容器自身可滚动（scrollHeight > clientHeight）时优先滚容器，
// 否则回退 window 滚动。返回 null 表示用 window。
function findListScroller() {
  const candidates = all(SCROLLER_SELECTORS.join(', '));
  let hitCandidate = false;
  for (const el of candidates) {
    hitCandidate = true;
    if (el.scrollHeight > el.clientHeight + 20) return el;
  }
  // 兜底：扫描「非详情面板」中可滚动面积最大的容器（详情面板是独立滚动区，排除以免滚错）。
  // 原实现仅在「候选全未命中」（!hitCandidate）时才扫描；但智联新版拆分布局（jobs-split-page）
  // body `overflow:hidden`、window 不可滚，而 `[class*="job-list"]`（.job-list-panel）这类候选
  // 会命中却不是滚动容器 —— 直接回 window 会让「下拉加载更多」永远滚不动、只能采首屏。
  // 因此对 `PLATFORM_FORCE_OVERFLOW_SCAN` 声明的平台，候选命中但都不可滚时也强制再扫一遍。
  if (ADAPTERS.PLATFORM_FORCE_OVERFLOW_SCAN[PLATFORM] || !hitCandidate) {
    let best = null;
    let bestOverflow = 0;
    for (const el of all('div,main,section,ul,li')) {
      if (el.closest('.job-detail, .job-detail-box, [class*="job-detail"]')) continue;
      // 强制扫描平台再排除「包着详情面板」的容器（如智联 .job-split-layout__right 内含
      // .job-detail-panel，若按祖先选择器只看自身/祖先会被当成可滚容器选中、滚错列）
      if (ADAPTERS.PLATFORM_FORCE_OVERFLOW_SCAN[PLATFORM]
        && el.querySelector?.('.job-detail-panel, [class*="job-detail"], [class*="jobDetail"]')) continue;
      const overflow = el.scrollHeight - el.clientHeight;
      if (overflow > 40 && overflow > bestOverflow) { best = el; bestOverflow = overflow; }
    }
    if (best) return best;
  }
  return null; // 有候选但都不可滚 / 无候选 → 用 window（维持既有行为）
}

// 是否存在「未收集过」的新卡片。用 processed 去重判断而非卡片总数——
// BOSS 虚拟列表滚到底后上方卡片会被回收，总数可能不变甚至变少，不能据此判定「无增长」。
function hasUncollectedCards(processed) {
  try {
    return collectCards(true).some((card) => {
      const key = collectCardKey(card);
      return Boolean(key) && !processed.has(key);
    });
  } catch { return false; }
}

// 渐进式下拉加载更多：从当前滚动位置（= 上一个岗位的滑块位置）开始，每步向下滚一屏的 80%，
// 等待渲染后检查是否出现新卡；出现新卡即返回 grew=true。滚不动/滚完步数后做最终确认。
// 返回 { grew: 是否出现未收集新卡, atBottom: 是否已滚到列表物理底部 }（二者互斥）：
//   grew=true  → 有新卡待收集，主循环继续收集（atBottom=false）
//   atBottom=true → 确实到底且无新卡，主循环停止（grew=false）
async function scrollJobListLoadMore(processed, opts = {}) {
  const settleMs = Math.max(400, Number(opts.settleMs) || 1200);
  const scroller = findListScroller();
  const stepRatio = 0.8;
  const maxSteps = 6;
  let lastTop = scroller ? scroller.scrollTop : window.scrollY;
  for (let i = 0; i < maxSteps; i += 1) {
    if (collectCtl.stopped) return { grew: false, atBottom: true };
    const curTop = scroller ? scroller.scrollTop : window.scrollY;
    const client = scroller ? scroller.clientHeight : innerHeight;
    const total = scroller ? scroller.scrollHeight : document.documentElement.scrollHeight;
    const next = Math.min(curTop + Math.round(client * stepRatio), Math.max(0, total - client));
    if (next <= curTop + 5) break; // 已滚到物理底部，跳出做最终确认
    // 即时滚动（不用 smooth：smooth 是异步动画，会与下面的位置判定竞争）
    if (scroller) scroller.scrollTop = next;
    else window.scrollTo(0, next);
    await sleep(Math.max(500, Math.round(settleMs * 0.7)));
    if (hasUncollectedCards(processed)) return { grew: true, atBottom: false }; // 中途发现新卡
    const nowTop = scroller ? scroller.scrollTop : window.scrollY;
    if (nowTop <= lastTop + 5) break; // 滚不动了
    lastTop = nowTop;
  }
  // 到底 / 滚完步数后，多等一次渲染窗口做最终确认
  await sleep(settleMs);
  const grew = hasUncollectedCards(processed);
  return { grew, atBottom: !grew }; // 有新卡 → 继续收集；无新卡 → 确认为到底
}

// 可视化采集主循环：逐卡片 滚动 → 高亮 → 点击展开 → 提取，实时回传进度。
// 关键（对齐 job-claw-main）：BOSS 使用虚拟列表，点击后卡片节点会被替换，
// 每轮重新 collectCards()，用 cardKey 去重（processed Set），index 递增，避免持有失效 DOM。
// 当本批卡片处理完（index 越界）时，从最后岗位滑块位置渐进下拉加载更多，直到达到 maxJobs
// 兜底上限，或滚到列表物理底部则停止（对齐 AI-BossJob-plus autoScrollJobList 的 maxHistory=3 判定）。
async function visualCollect(opts = {}) {
  // 平台自检：宿主传入的 platform 与页面 hostname 判定不一致时回传诊断（以页面事实为准，不阻断）
  if (opts.platform && opts.platform !== PLATFORM) {
    notify('collect-progress', { phase: 'platform-mismatch', status: `宿主指定平台 ${opts.platform} 与页面判定 ${PLATFORM} 不一致，已按页面判定为准` });
  }
  // 非 BOSS 平台没有「列表内联详情面板」，走列表级采集（见 visualCollectListOnly 头注释）
  if (!ADAPTERS.supportsInlineDetail(PLATFORM)) return visualCollectListOnly(opts);
  collectCtl.paused = false;
  collectCtl.stopped = false;
  collectCtl.settleMs = Math.max(400, Number(opts.settleMs) || 1200);
  // 采集节奏（ms/步）必须**每步实时读取** —— collect-control 的 speed（加速/减速）
  // 写的是 collectCtl.settleMs，而原实现把它在采集开始时捕获为函数内局部常量，
  // 运行期没有任何读者改读 collectCtl.settleMs → 用户点「加速/减速」是**死控制**。
  // 现改为每次使用都取当前值（保留 400ms 下限，与 collect-control 的写入口径一致）。
  const settleMsNow = () => Math.max(400, Number(collectCtl.settleMs) || 1200);
  // 单次采集兜底上限（对齐 job-claw-main discoveryLimit:0 软上限；本机 1000 兜底防止失控）
  const maxJobs = Math.max(1, Number(opts.maxJobs) || 1000);
  // 设置约束（由宿主 Workbench 传入，见 Settings → 搜索采集范围控制）：
  //   autoScroll=false  → 只采首屏可见卡，不自动下拉加载更多；
  //   scrollRounds>0    → 每批「下拉加载更多」的轮数上限（每轮一次 scrollJobListLoadMore），
  //                       轮数计满即便未到物理底部也停止（与物理底部 / 连续空轮判定取先到者）。
  const autoScroll = opts.autoScroll !== false;
  const scrollRounds = Math.max(0, Number(opts.scrollRounds) || 0);
  let scrollRoundsUsed = 0;
  const processed = new Set();
  let index = 0;
  let processedCount = 0;
  let emptyRounds = 0;
  notify('collect-progress', { phase: 'start', index: 0, total: 0, maxJobs, status: '准备中' });

  // 一次性 DOM 诊断：把每个选择器命中数和前若干节点 className 发给 React（只发一次）
  // 诊断口径统一读适配表（与:2325 非 BOSS 分支同源），不在此处硬编码选择器
  try {
    const diagSelectors = PLATFORM_LIST_SELECTORS[PLATFORM] || PLATFORM_LIST_SELECTORS.boss;
    const diagLines = diagSelectors.map((s) => `${s}=${all(s).length}`);
    const diagRoot = $(LIST_ROOT_SELECTORS.join(', '));
    const diagUrl = location.href;
    notify('collect-progress', { phase: 'dom-diag', index: 0, total: 0, processed: 0, maxJobs, status: `[DOM] ${diagLines.join(' | ')} | root=${diagRoot ? diagRoot.className : 'none'} | url=${diagUrl.slice(0, 80)}` });
  } catch {}

  // 关键修复：先等 BOSS 列表出现，避免初次 collectCards() 拿到 0 卡就 emptyRounds=2 提前结束。
  // BOSS 列表通常在搜索 URL load 完后 ~2-4s 才渲染完成；页面较重（骨架屏 + 推荐接口 + 无限列表
  // 首屏）时会明显更久，因此超时改为由宿主传入（默认 30s），等待期间按秒回传进度便于用户判断。
  // 另：页面已 complete 且已有大量 li 但卡片命中 0 时，多半是列表选择器与新版 DOM 不匹配，
  // 不再空等到死——提前回传选择器诊断并交给主循环（主循环会滚动促加载并回传 no-cards-diag）。
  const listTimeoutMs = Math.max(5000, Number(opts.listTimeoutMs) || 30000);
  const listReadyDeadline = Date.now() + listTimeoutMs;
  const listWaitStartedAt = Date.now();
  const earlyBreakAfterMs = Math.max(8000, Math.round(listTimeoutMs * 0.4));
  let initialWaitCount = 0;
  while (Date.now() < listReadyDeadline && !collectCtl.stopped) {
    try {
      const initial = collectCards();
      if (initial.length > 0) {
        notify('collect-progress', { phase: 'list-ready', index: 0, total: initial.length, processed: 0, maxJobs, status: `列表就绪（${initial.length} 卡）` });
        break;
      }
    } catch (e) {
      notify('collect-progress', { phase: 'collect-error', index: 0, total: 0, processed: 0, maxJobs, status: `列表查询异常：${String(e?.message || e).slice(0, 80)}` });
      await sleep(settleMsNow());
    }
    // 登录墙优先于「选择器失效」判定：页面已加载完、等了足够久仍一张岗位卡都没有，
    // 且命中登录特征（URL 命中登录页 或「页面无任何岗位链接 + 正文命中登录文案」）
    // → 属未登录 / 登录态失效，不是选择器问题。
    // 回传 login-required 让宿主立即收口本平台（**不重试、不换组合**），避免两个误判：
    //   ① 被下游报成「列表选择器可能失效」——把用户引向排查选择器；
    //   ② 用户以为「真的没有岗位」——实际是登录态掉了。
    // 口径与 visualCollectListOnly 的 login-required 完全一致（全平台统一）。
    if (Date.now() - listWaitStartedAt > earlyBreakAfterMs
      && String(document.readyState) === 'complete'
      && loginWallDetected()) {
      notify('collect-progress', { phase: 'login-required', index: 0, total: 0, processed: 0, maxJobs, status: `${PLATFORM} 未登录或登录态已失效：请先在该平台标签页扫码登录后再采集` });
      break;
    }
    // 页面自身已加载完（readyState=complete）且 DOM 已有内容，却仍然一张卡都命中不到 →
    // 判定为选择器不匹配，提前结束等待并回传诊断（避免日志长时间停在「等待列表渲染」）。
    if (Date.now() - listWaitStartedAt > earlyBreakAfterMs && String(document.readyState) === 'complete' && all('li').length > 5) {
      const diag = {
        readyState: String(document.readyState),
        liCount: all('li').length,
        selectorHits: {
          '.job-list-box .job-card-wrapper': all('.job-list-box .job-card-wrapper').length,
          'li.job-card-wrapper': all('li.job-card-wrapper').length,
          'li.job-card-box': all('li.job-card-box').length,
          '.job-card-box': all('.job-card-box').length,
          '.job-list-box li': all('.job-list-box li').length,
          'a[href*="/job_detail/"]': all('a[href*="/job_detail/"]').length,
        },
        listRootCls: String(($('.job-list-box, .search-job-result, .job-list, [class*="job-list"]') || {}).className || '').slice(0, 100),
        bodySnippet: String(document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
      };
      notify('collect-progress', { phase: 'list-selector-warn', index: 0, total: 0, processed: 0, maxJobs, status: `页面已加载完但未命中岗位卡片（选择器可能失效）：${JSON.stringify(diag)}` });
      break;
    }
    initialWaitCount += 1;
    if (initialWaitCount === 1 || initialWaitCount % 4 === 0) {
      const waitedSec = Math.round((Date.now() - listWaitStartedAt) / 1000);
      const state = String(document.readyState);
      notify('collect-progress', { phase: 'waiting-list', index: 0, total: 0, processed: 0, maxJobs, status: `等待列表渲染（已 ${waitedSec}s / 上限 ${Math.round(listTimeoutMs / 1000)}s，页面 ${state}）` });
    }
    await sleep(settleMsNow() * 0.6);
  }

    while (!collectCtl.stopped) {
    await waitWhilePaused();
    if (collectCtl.stopped) break;
    if (processedCount >= maxJobs) break;
    let cards = [];
    try { cards = collectCards(); } catch (e) {
      notify('collect-progress', { phase: 'collect-error', index, total: 0, processed: processedCount, maxJobs, status: `卡片查询异常：${String(e?.message || e).slice(0, 80)}` });
      await sleep(settleMsNow());
      continue;
    }
    if (cards.length === 0 && processedCount === 0 && emptyRounds === 0) {
      // 首轮 cards 仍为空（列表还没出来）— 主动滚一次促加载（关闭自动下拉时仅等待列表渲染，不滚动）
      if (autoScroll) await scrollJobListLoadMore(processed, { settleMs: settleMsNow() });
      await sleep(settleMsNow() * 1.5);
      emptyRounds += 1;
      continue;
    }
    if (index >= cards.length) {
      // 诊断：本轮 cards 长度为 0 → 把当前页面可能相关的 li/a 标签统计回传，帮助定位选择器问题
      if (cards.length === 0) {
        const fallbackDiag = {
          bodyLength: String(document.body?.innerText || '').length,
          allLiCount: all('li').length,
          allJobDetailLinks: all('a[href*="job_detail"]').length,
          sampleAnchors: all('a[href*="job_detail"]').slice(0, 3).map((a) => ({ href: a.href.slice(0, 80), innerText: a.innerText.slice(0, 50) })),
        };
        notify('collect-progress', { phase: 'no-cards-diag', index, total: 0, processedCount, maxJobs, status: JSON.stringify(fallbackDiag) });
      }
      // 本批卡片已处理完：从当前滚动位置（= 最后处理的岗位滑块位置）渐进下拉加载更多。
      // 对齐 AI-BossJob-plus autoScrollJobList：滚到物理底部即停止；连续 3 轮无新卡也停止。
      // 设置约束：autoScroll=false → 只采首屏可见卡，到此结束；scrollRounds=N → 下拉轮数上限，
      // 轮数计满即便未到物理底部也停止（与物理底部 / 连续空轮判定取先到者）。
      // 增长判定基于「是否出现未收集的新 key」，不能用卡片总数——虚拟列表回收上方卡片
      // 后 cards.length 可能不变甚至变小，会误判「无增长」导致列表中间被截断。
      if (!autoScroll) {
        notify('collect-progress', { phase: 'list-bottom', index, total: cards.length, processed: processedCount, maxJobs, status: '已按「不自动下拉」设置采完首屏可见卡，停止加载' });
        break;
      }
      if (scrollRounds > 0 && scrollRoundsUsed >= scrollRounds) {
        notify('collect-progress', { phase: 'list-bottom', index, total: cards.length, processed: processedCount, maxJobs, status: `已达到下拉轮数上限（${scrollRounds} 轮），停止加载` });
        break;
      }
      scrollRoundsUsed += 1;
      const { grew, atBottom } = await scrollJobListLoadMore(processed, { settleMs: settleMsNow() });
      if (atBottom) {
        // 已滚到列表物理底部且无新卡 → 本搜索组合加载完毕，直接停止
        notify('collect-progress', { phase: 'list-bottom', index, total: cards.length, processed: processedCount, maxJobs, status: '已滚动到列表底部，加载完毕' });
        break;
      }
      if (!grew) emptyRounds += 1;
      else emptyRounds = 0;
      if (emptyRounds >= 3) {
        notify('collect-progress', { phase: 'list-bottom', index, total: cards.length, processed: processedCount, maxJobs, status: '连续 3 轮无新卡，停止加载' });
        break;
      }
      index = 0;
      continue;
    }
    const card = cards[index];
    index += 1;
    const key = collectCardKey(card);
    if (!key || processed.has(key)) continue;
    processed.add(key);
    const identity = cardIdentity(card);
    // 诊断：每张卡片的去重 key 与身份立即回传（让 React 能确认 select 命中且 key 提取成功）
    notify('collect-progress', { phase: 'card-found', index, total: cards.length, processed: processedCount, maxJobs, title: identity.title, company: identity.company, status: `命中卡片 key=${String(key).slice(0, 60)}` });
    // 诊断：每 10 轮回传一次「当前卡片数和索引」，确认循环在跑但可能只是找不到卡片
    if (index % 10 === 0) {
      notify('collect-progress', { phase: 'heartbeat', index, total: cards.length, processedCount, maxJobs });
    }
    // 1) 平滑滚动到卡片并高亮（可视化动画）
    await smoothScrollIntoView(card);
    highlightElement(card, settleMsNow());
    notify('collect-progress', { phase: 'scroll', index, total: cards.length, processed: processedCount, maxJobs, title: identity.title, company: identity.company, status: '滚动中' });
    await sleep(settleMsNow());
    if (collectCtl.stopped) break;
    await waitWhilePaused();
    if (processedCount >= maxJobs) break;
    // 2) 点击展开详情
    notify('collect-progress', { phase: 'click', index, total: cards.length, processed: processedCount, maxJobs, title: identity.title, company: identity.company, status: '点击中' });
    await openCardDetail(card);
    await sleep(Math.max(500, Math.round(settleMsNow() * 0.6)));
    if (collectCtl.stopped) break;
    // 3) 提取岗位信息并回传
    const job = extractJobDetail(card);
    // 采集路径福利兜底：列表页右侧面板/meta 是通用文案，往往拿不到该岗位详情福利；
    // 当福利缺「社保信号」（五险/六险/三险/公积金）时，走 card.json API（与「加入任务」同源）补全
    // welfareList（含 五险一金/年终奖 等），保证工作台绿标可显示；DOM 只命中双休/弹性这类非社保标签
    // 不算达标（五险一金只在 meta/_jobInfo/API 中）。
    try {
      let _jid = String(job.jobId || '').trim();
      // 归一化 jobId：jobUrlToken 对「路径无 job_detail、仅 query 携带 jobId/securityId/lid」的链接
      // 会返回 `jobid=xxx` 这类带前缀 token，直接拼进 ?encryptJobId= 会得到错误参数导致 card.json
      // 返回空壳/失败 → 五险一金补全静默失效（与「加入任务」extractEncryptJobId 同口径剥离前缀）。
      const _kv = _jid.match(/(?:encryptJobId|jobId|securityId|lid)=([^&?#]+)/i);
      if (_kv) _jid = _kv[1];
      _jid = _jid.replace(/\.html$/i, '').trim();
      const _hasIns = (job.welfare || []).some((w) => /五险|六险|三险|公积金/.test(String(w)));
      if (_jid && !_hasIns) {
        const c = await zpFetch(`/wapi/zpgeek/job/card.json?encryptJobId=${encodeURIComponent(_jid)}`, { timeoutMs: 8000 });
        if (c && c.code === 0 && c.zpData) {
          const wl = Array.isArray(c.zpData.welfareList) ? c.zpData.welfareList.map(String) : [];
          const pos = scanPositiveKeywords(c.zpData.jobDesc || c.zpData.postDescription || '');
          const risk = scanRiskKeywords(c.zpData.jobDesc || c.zpData.postDescription || '');
          job.welfare = [...new Set([...(job.welfare || []), ...wl, ...pos, ...risk])].slice(0, 16);
        }
      }
      // card.json 仍缺社保信号（API 风控/空壳/jobId 缺失）→ 直接从岗位详情页源码（meta description）补全，
      // 与「加入任务」解析详情页源码同口径，保证采集卡片也能显示五险一金等福利标签。
      if (!(job.welfare || []).some((w) => /五险|六险|三险|公积金/.test(String(w)))) {
        const src = await fetchDetailSourceWelfare(job.url);
        if (src.length) {
          job.welfare = [...new Set([...(job.welfare || []), ...src])].slice(0, 16);
        }
      }
    } catch (e) {}
    processedCount += 1;
    notify('collect-progress', { phase: 'done', index, total: cards.length, processed: processedCount, maxJobs, title: job.title, company: job.company, status: '完成', job });
    await sleep(settleMsNow());
  }
  notify('collect-done', { listUrl: location.href, processed: processedCount, total: processedCount, maxJobs });
}

// ===== DOM 诊断（右键菜单「BossClaw 诊断：Dump DOM」触发）=====
// 内置浏览器无 DevTools、无右键菜单，BOSS 改版后选择器失效只能靠 dump 真实 DOM 取证。
// 输出当前页面：元素统计 / 列表容器候选 / li·a 样本 / 详情面板 / 「查看更多信息」按钮候选，
// 供上层（Workbench 日志区）复制给开发者对齐新版选择器。
function domDump() {
  // 聊天诊断只报告布尔值/计数/缩放，不输出收件人、消息正文或账号信息。
  // 此检查不聚焦、不输入、不点击，便于真实页面验收前定位发送前置条件。
  try {
    const input = chatInput();
    const context = input && createChatSendContext(input);
    const button = context && sendButton(input, { context, allowDisabled: true });
    const center = button && elementCenter(button);
    const hit = center && document.elementFromPoint(center.x, center.y);
    const clickPoint = button && visibleClickPoint(button);
    notify('apply-stage', { stage: 'log', message: '文字发送只读检查：' + JSON.stringify({
      input: Boolean(input), panel: Boolean(context), session: Boolean(context && currentChatSendInput(context)),
      button: Boolean(button), enabled: Boolean(button && !isDisabledish(button)),
      hit: Boolean(button && hit && (hit === button || button.contains(hit))),
      clickablePoint: Boolean(clickPoint),
      zoom: webFrame.getZoomFactor(), focus: document.hasFocus(),
      ownMessages: context ? ownMessageEntries(context).length : 0,
    }) });
  } catch { notify('apply-stage', { stage: 'log', message: '文字发送只读检查失败（未执行任何输入或点击）' }); }
  const clamp = (v, n) => String(v || '').slice(0, n);
  const out = {
    time: Date.now(),
    url: location.href,
    title: document.title,
    stats: {
      li: all('li').length,
      ul: all('ul').length,
      a: all('a').length,
      aJobDetail: all('a[href*="job_detail"]').length,
      aJobLike: all('a[href*="/job/"], a[href*="job_detail"], a[href*="geek/job"]').length,
      button: all('button').length,
      textLen: String(document.body?.innerText || '').length,
    },
    containers: [
      '.job-list-box', '.search-job-result', '.job-list', '[class*="job-list"]', '[class*="jobList"]',
      '[class*="search-job"]', '[class*="job-card"]', '[class*="jobCard"]', 'ul', '[role="list"]',
    ].map((sel) => {
      const els = all(sel);
      return {
        sel,
        count: els.length,
        sample: els.slice(0, 2).map((el) => ({ tag: el.tagName, cls: clamp(el.className, 140), id: el.id })),
      };
    }),
    liSample: all('li').slice(0, 15).map((el) => ({
      cls: clamp(el.className, 140),
      text: textOf(el).slice(0, 80),
      anchor: (() => { const a = el.querySelector('a'); return a ? a.href.slice(0, 140) : ''; })(),
    })),
    aSample: all('a').slice(0, 15).map((a) => ({ href: a.href.slice(0, 150), cls: clamp(a.className, 100), text: textOf(a).slice(0, 50) })),
    detail: (() => {
      const root = detailRoot();
      if (!root) return { found: false };
      const btns = all('button,span,div,a', root)
        .filter((el) => {
          const t = textOf(el);
          if (!t || t.length > 8) return false;
          if (/^(查看更多|查看全部|展开|收起|更多|全部|阅读全文|显示更多)/.test(t)) return true;
          const cls = String(el.className || '');
          return /more|expand|unfold|see-all|see_more|text-more|show-more/.test(cls);
        })
        .slice(0, 15)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            cls: clamp(el.className, 120),
            text: textOf(el).slice(0, 20),
            onclick: clamp(el.getAttribute?.('onclick'), 80),
            disabled: Boolean(el.disabled || el.getAttribute?.('aria-disabled') === 'true'),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), vis: r.width > 0 && r.height > 0 },
            parentCls: clamp(el.parentElement?.className, 100),
          };
        });
      return {
        found: true,
        cls: clamp(root.className, 140),
        textLen: textOf(root).length,
        hasJobDesc: /职位描述|职位要求|岗位职责|任职要求|工作内容/.test(textOf(root)),
        buttons: btns,
      };
    })(),
  };
  notify('dom-dump', out);
}

// ===== 页面状态探测（page-status）：供宿主判定「搜索页是否真的加载完成」=====
// 背景：宿主原先靠自身的加载遮罩状态机（webview 导航事件 + 定时器）判断页面是否就绪，
// 一旦事件序列异常（重定向/子框架/被新导航顶掉的定时器）就会一直判定「加载中」，
// 而页面其实早已可用 —— 日志刷「页面加载中…」但用户看到的页面是好的。
// 这里直接读页面自身的事实：document.readyState / 正文长度 / 岗位卡片命中数 / 选择器逐一命中数 /
// 列表容器 / 骨架屏启发式；宿主以这些事实为权威，遮罩状态只作参考。
function pageStatusData() {
  // 选择器按平台取（BOSS 覆盖原 7 项，另多一项 .search-job-result li.job-card-box 诊断键）
  const selectors = [...new Set([...(PLATFORM_LIST_SELECTORS[PLATFORM] || []), LINK_SELECTOR])];
  const counts = {};
  for (const s of selectors) {
    try { counts[s] = all(s).length; } catch { counts[s] = -1; }
  }
  let cards = -1;
  try { cards = collectCards(true).length; } catch {}
  const bodyText = String(document.body?.innerText || '');
  const listRoot = $(LIST_ROOT_SELECTORS.join(', '));
  return {
    url: location.href,
    title: document.title,
    readyState: String(document.readyState || ''),
    bodyLen: bodyText.length,
    cards,
    counts,
    listRootCls: listRoot ? String(listRoot.className || '').slice(0, 120) : '',
    skeleton: all('[class*="skeleton"], [class*="loading"], [class*="spinner"], [class*="placeholder"]').length,
    // L-8：登录墙判定统一走 loginWallDetected()（URL 特征 或「正文命中登录文案 且 一条岗位链接都没有」）。
    // 原实现额外用「正文前 500 字含 请登录/扫码登录/安全验证/验证码」直接置位 ——
    // 风控类岗位 JD 里出现「验证码/安全验证」字样会被误报为登录墙。
    loginWall: loginWallDetected(),
  };
}

// ===== 只读页面抽取（page-read）：供外部 agent 探索当前页面 =====
// 返回 URL/标题/正文文本（截断）+ 列表卡摘要 + 正文链接（仅当前页面，不滚动、不点击）。
// links（新增，企业背调 B 层用）：搜索结果页的「来源」要靠锚文本与 href 对上，
// 正文文本里没有 href。只取可见锚点、限长、去重，且**不请求**任何地址 —— 纯 DOM 读。
function pageReadData() {
  let cards = [];
  let count = 0;
  try {
    const allCards = collectCards(true) || [];
    count = allCards.length;
    cards = allCards.slice(0, 30).map((card) => {
      try {
        const id = cardIdentity(card);
        const f = cardFields(card);
        return { title: id.title, company: id.company, salary: f.salary, url: id.href || '', location: f.location };
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {}
  return {
    url: location.href,
    title: document.title,
    bodyText: (() => { try { return String(document.body?.innerText || document.body?.textContent || '').slice(0, 12000); } catch { return ''; } })(),
    listCards: cards,
    listCount: count,
    links: (() => {
      try {
        const out = [];
        const seen = new Set();
        for (const a of document.querySelectorAll('a[href]')) {
          const href = String(a.href || '');
          if (!/^https?:\/\//i.test(href) || href.length > 400) continue;
          const text = String(a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          // 短文本（「更多」「首页」）与重复链接对「结果来源」没有价值，直接丢掉
          if (text.length < 6) continue;
          if (seen.has(href)) continue;
          seen.add(href);
          out.push({ text, href });
          if (out.length >= 80) break;
        }
        return out;
      } catch { return []; }
    })(),
  };
}

// ===== 半自动预填（prefill-greeting）：打开沟通 + 填入草稿，绝不自动发送 =====
// 对齐 domApply 的 fill_message 步，但删除 send_message / verify_message —— 发送交给用户点。
async function prefillGreetingText(rawText) {
  const gated = gateOutboundText(rawText);
  if (!gated.ok) return { ok: false, reason: `招呼语未通过出站校验：${gated.reason}` };
  const greeting = gated.text;
  try {
    if (greeting.length < 8) return { ok: false, reason: '招呼语为空或过短，无法预填' };
    let input = chatInput();
    if (!input) input = await enterChat();
    if (!input) {
      // enterChat 可能在需要跨域跳转时不返回输入框（新页面 preload 会重新注入）
      const btn = communicateButton();
      return { ok: false, reason: btn ? '沟通入口需要跳转页面，请在新页面重试' : '未找到聊天输入框，且无「立即沟通」入口（岗位可能已下架）' };
    }
    input.scrollIntoView({ block: 'center' });
    await trustedHoverElement(input); // 同 domApply：先真实移动光标再输入
    focusEditableScoped(input);
    const ins = await trustedInput('insertText', greeting);
    if (!ins.ok) return { ok: false, reason: '真实输入写入失败（无权限/输入框失焦），请人工发送' };
    // 兜底：触发 input 事件让「发送」按钮随内容启用（弹窗 send-message.disable 由框架按输入值切状态）
    try {
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    } catch {}
    notify('apply-stage', { stage: 'prefill', label: '已预填招呼语草稿（未发送，请人工核对后发送）' });
    return { ok: true, href: location.href };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

// ===== 非 BOSS 平台「列表级」可视化采集 =====
// 为什么只做列表级（重要设计口径，勿「顺手」加成详情级「逐卡点开」）：
//   猎聘 / 智联 / 前程无忧 的搜索页**没有可用的内联详情面板**（BOSS 独有的 master-detail 形态），
//   点卡片会导航到独立详情页或开新标签页。在内置浏览器里逐卡点开会把「可视化采集」变成
//   「逐页跳转」：既慢（每次导航都要重新等页面），又会把标签页带离搜索页（跨搜索组合串台）。
//   因此本通道采集**卡片 DOM 字段**（标题 / 公司 / 薪资 / 地点 / 标签 / 链接）——但不再用
//   「整卡文本」冒充 JD。
//
// 详情 JD 的来源（更正，原注释称「由 Camoufox 补齐」不准确：camoufox/platforms/
// {liepin,zhaopin,job51}.py 只做列表级，无详情段）：
//   · 智联 zhaopin → **本文件 `enrichJobDetail()`**：按卡片链接里的 number 调平台自己的
//     职位详情接口（`platform-adapters.cjs` 的 zhaopinJobDetailUrl，口径与出处见该处注释），
//     取回完整 JD / 技能 / 福利 / HR → 覆盖「整卡文本」兜底。接口不可用或熔断时保留卡片文本兜底，
//     **绝不因为补 JD 失败而丢岗位**。
//   · 猎聘 liepin → **本文件 `enrichJobDetail()`**：猎聘详情页是**服务端渲染**（JD 直接写在 HTML 里），
//     按卡片链接的 jobId 取同源详情页 `/job/<id>.shtml` 的 HTML，交给
//     `platform-adapters.cjs::parseLiepinJobDetailHtml()` 解析（口径与真机证据见该处注释）。
//     为什么不用 JSON 接口：猎聘详情页本身就是 SSR，JD/HR/薪资/属性全在同一份 HTML 里，
//     没有独立的匿名详情 JSON 接口可用（真机取证）；同源 fetch 与页面自身导航同权限。
//   · 前程无忧 → 目前只有列表字段（详情页形态需另行实测，勿照抄猎聘/智联参数）。
// 复用件：collectCtl（暂停/继续/停止/调速）/ smoothScrollIntoView / highlightElement /
//         scrollJobListLoadMore / collectCards / cardIdentity / cardFields / collectCardKey。

// 登录墙判定：URL 命中登录页特征，或「正文命中登录文案 且 页面内没有任何本平台岗位链接」。
// 后者是必须的守卫——页脚/导航常出现「登录」字样，只有「一条岗位链接都没有」时才能判定为登录墙。
function loginWallDetected() {
  try {
    const loc = String(location.pathname || '') + String(location.search || '');
    if (ADAPTERS.LOGIN_WALL_URL_RE.test(loc)) return true;
    if (all(LINK_SELECTOR).length > 0) return false;
    const head = String(document.body?.innerText || document.body?.textContent || '').slice(0, 2000);
    return ADAPTERS.LOGIN_WALL_TEXT_RE.test(head);
  } catch { return false; }
}

// 稳定兜底身份：无真实 URL / jobId 的卡片（智联无锚点变体且主进程注解未命中）
// 用「标题|公司|薪资|地点」生成确定性 FNV-1a 短哈希作为 jobId。
// 为什么必须有它：入库去重（Workbench ingestJob）以 normUrl / jobId 为查重键，两者都为空时
// seen key 为空、永不登记 —— 同一岗位在跨搜索组合 / 滚动重扫 / 重复回采时被反复分析入库，
// 表现为「已加入」/「跳过」同岗连刷（实测 16 连加入 + 同因跳过 ×62）。给残余卡一个稳定
// 身份后：同卡去重生效、不同卡（不同地点/薪资的真实多岗位）互不误并。
function stableFallbackJobId(fields, identity) {
  const s = [identity.title, identity.company, fields.salary, fields.location].join('\u0001');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'f' + (h >>> 0).toString(36);
}

// 列表级字段提取（不点开详情）：选择器优先 + 文本正则兜底，口径与「加入任务」(platformExtractJob) 一致
function extractJobFromCardOnly(card) {
  const identity = cardIdentity(card);
  const fields = cardFields(card);
  const url = String(identity.href || '');
  // jobId 统一走适配表唯一权威（猎聘 /job/xxx.shtml 与 SEO /a/xxx.shtml 都能取到并去后缀）
  let jobId = ADAPTERS.jobIdFromUrl(url);
  // 无真实 URL 也无平台 jobId（仅智联新增会出现）→ 用稳定哈希兜底，保证入库去重不失效
  if (!jobId && !url) jobId = stableFallbackJobId(fields, identity);
  return {
    platform: PLATFORM,
    title: identity.title || '岗位',
    company: identity.company || '',
    salary: fields.salary || '',
    location: fields.location || '',
    hrActive: fields.hrActive || '',
    isHeadhunter: Boolean(fields.isHeadhunter),
    // 列表级采集拿不到详情 JD：先用卡片文本占位（AI 评分至少不吃空），
    // 随后由 enrichJobDetail() 按平台详情通道覆盖为真实 JD
    // （智联 → JSON 详情接口；猎聘 → 同源详情页 HTML）。
    description: textOf(card).slice(0, 800),
    // 列表级采集拿不到真实详情 URL 时（智联无 jobdetail 锚点变体且主进程注解未命中），
    // 落空字符串、不回退搜索页 URL：搜索页 URL 会让同批不同岗位折叠成同一链接
    // （入库 dedupe 抽稀 + 队列链接指向错误页面，即「队列卡片的链接不是单个岗位详情」）。
    // 锚点型平台（猎聘/51job）anchor 恒有值，不受影响。
    url: url || '',
    jobId,
    labels: [],
    skills: [],
    welfare: [],
  };
}

// ===== 非 BOSS 平台 JD 补齐：列表卡不带 JD，按卡片链接取平台自己的详情（口径见 platform-adapters.cjs）=====
// 两档获取策略（`PLATFORM_DETAIL_API_FILL` 声明哪些平台走本通道）：
//   智联 zhaopin → 同源**JSON 详情接口**（跨域，需接口自身 CORS 放行）；
//   猎聘 liepin  → 同源**详情页 HTML**（SSR，无跨域问题，由 parseLiepinJobDetailHtml 解析）。
// 三档护栏（缺一不可）：
//   ① 单次采集总量上限 —— 防 maxJobsPerRun=1000 时打出上千请求；
//   ② 连续失败熔断 —— 接口/页面变更、需登录、被限流时立即停手并回传诊断，避免「每卡等满超时」把采集拖成假死；
//   ③ 单请求超时 + 请求间隔抖动 —— 不并发打接口、不瞬间连发。
// 失败一律**不改 job**：保留卡片文本兜底，岗位照常入库（宁缺 JD 不丢岗位）。
const JD_FILL_MAX_PER_RUN = 300;
const JD_FILL_TIMEOUT_MS = 12000;
const JD_FILL_FAIL_STREAK_LIMIT = 4;
const JD_FILL_GAP_MS = 180; // 请求间隔基准（另加 0~220ms 抖动）
// JD 入库长度上限：与 BOSS 详情级采集同量级（本文件详情提取 slice(0, 9000)），
// 避免长 JD × 大量岗位把 bossclaw-data 的 localStorage 配额撑爆（persistSafe 会降级丢写）。
const JD_FILL_DESCRIPTION_MAX = 9000;
const jdFillState = { attempted: 0, filled: 0, failed: 0, skipped: 0, streak: 0, stopped: '', lastError: '' };
/** 当前平台的补 JD 通道（'zhaopin-json' | 'liepin-html'）；能力表未声明的平台为 '' */
const JD_FILL_CHANNEL = PLATFORM === 'zhaopin' ? 'zhaopin-json' : (PLATFORM === 'liepin' ? 'liepin-html' : '');

function resetJdFillState() {
  jdFillState.attempted = 0;
  jdFillState.filled = 0;
  jdFillState.failed = 0;
  jdFillState.skipped = 0;
  jdFillState.streak = 0;
  jdFillState.stopped = '';
  jdFillState.lastError = '';
}

/** 平台显示名（诊断文案用；勿在正文里散写平台名） */
const PLATFORM_LABEL = { boss: 'BOSS直聘', liepin: '猎聘', zhaopin: '智联', job51: '前程无忧' }[PLATFORM] || PLATFORM;

/**
 * 单次请求（**绝不抛出**）：超时 / 网络异常 / 非 2xx 一律返回 {ok:false,error}。
 * @param {string} url
 * @param {'json'|'text'} as
 * @returns {Promise<{ok:boolean, data?:any, error?:string}>}
 */
async function fetchDetailSource(url, as) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, JD_FILL_TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      // 猎聘详情页 HTML：显式声明接受 HTML，且带 Referer 让平台按「站内跳转」处理（与点卡打开同源同权限）
      headers: as === 'text'
        ? { Accept: 'text/html,application/xhtml+xml' }
        : { Accept: 'application/json' },
      credentials: 'include', // 同源带 Cookie：未登录时平台会回登录页 → 我们按「解析无 JD」静默跳过，不绕登录
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: as === 'text' ? await res.text() : await res.json() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 熔断 / 达上限时的一次性诊断回传（带上当前岗位，避免实时面板标题被清空） */
function notifyJdFillStop(reason, job) {
  notify('collect-progress', {
    phase: 'jd-enrich-warn',
    index: jdFillState.attempted,
    title: String(job?.title || ''),
    company: String(job?.company || ''),
    status: `${PLATFORM_LABEL} JD 补齐已停止：${reason}（已补 ${jdFillState.filled} 条 / 尝试 ${jdFillState.attempted} 条，岗位仍按卡片文本入库）`,
  });
}

/**
 * 按岗位补齐 JD 与详情字段。返回是否补到 JD。
 * 只对能力表声明的平台生效（`ADAPTERS.PLATFORM_DETAIL_API_FILL`），调用点不硬编码平台名。
 * @param {object} job extractJobFromCardOnly 产出的卡片岗位对象（就地覆盖 description 等字段）
 * @returns {Promise<boolean>}
 */
async function enrichJobDetail(job) {
  if (!job || !ADAPTERS.PLATFORM_DETAIL_API_FILL[PLATFORM]) return false;
  if (jdFillState.stopped || collectCtl.stopped) return false;
  if (jdFillState.attempted >= JD_FILL_MAX_PER_RUN) {
    jdFillState.stopped = `本次已达单次补齐上限 ${JD_FILL_MAX_PER_RUN} 条`;
    notifyJdFillStop(jdFillState.stopped, job);
    return false;
  }

  // ① 按平台取「详情来源 URL」与解析器；取不到岗位号（哈希兜底身份）→ 保持卡片文本
  let url = '';
  if (JD_FILL_CHANNEL === 'zhaopin-json') {
    const number = ADAPTERS.zhaopinJobNumber(job.jobId || job.url);
    if (!number) { jdFillState.skipped += 1; return false; }
    url = ADAPTERS.zhaopinJobDetailUrl(number);
  } else if (JD_FILL_CHANNEL === 'liepin-html') {
    url = ADAPTERS.liepinJobDetailUrl(job.jobId || job.url);
    if (!url) { jdFillState.skipped += 1; return false; }
  } else {
    return false;
  }

  jdFillState.attempted += 1;
  const as = JD_FILL_CHANNEL === 'liepin-html' ? 'text' : 'json';
  const r = await fetchDetailSource(url, as);
  if (!r.ok) {
    jdFillState.failed += 1;
    jdFillState.streak += 1;
    jdFillState.lastError = r.error;
    if (jdFillState.streak >= JD_FILL_FAIL_STREAK_LIMIT) {
      jdFillState.stopped = `连续 ${jdFillState.streak} 次请求失败（最后错误：${jdFillState.lastError}）`;
      notifyJdFillStop(jdFillState.stopped, job);
    }
    return false;
  }
  // 注意：请求成功**不代表这批 JD 可用** —— 连续失败计数只在「载荷可解析」后才重置（见下方）。
  await sleep(JD_FILL_GAP_MS + Math.random() * 220);

  const parsed = JD_FILL_CHANNEL === 'liepin-html'
    ? ADAPTERS.parseLiepinJobDetailHtml(r.data)
    : ADAPTERS.parseZhaopinJobDetail(r.data);
  if (!parsed) {
    // 通道通了但载荷结构不符（平台改版 / 登录墙 HTML / 该岗位没写 JD）→ 计入失败，连续多次即熔断
    jdFillState.failed += 1;
    jdFillState.streak += 1;
    jdFillState.lastError = JD_FILL_CHANNEL === 'liepin-html'
      ? '详情页未解析出 JD 正文（页面结构变更或登录墙）'
      : '详情接口载荷结构不符（无 detailedPosition）';
    // 熔断判据必须是**连续**失败（streak），不能用累计 failed —— 否则一批岗位里零星几条
    // 「平台本就没写 JD / 载荷缺字段」就足以把整批补 JD 提前熔断，后续岗位 JD 全缺。
    if (jdFillState.streak >= JD_FILL_FAIL_STREAK_LIMIT && !jdFillState.stopped) {
      jdFillState.stopped = `连续 ${jdFillState.streak} 次载荷不可解析`;
      notifyJdFillStop(jdFillState.stopped, job);
    }
    return false;
  }
  jdFillState.streak = 0; // 载荷成功解析：重置连续失败计数
  const jd = String(parsed.description || '').trim().slice(0, JD_FILL_DESCRIPTION_MAX);
  if (jd) job.description = jd;
  // 技能 / 福利 / HR 只在详情确实给到时覆盖（DOM 侧这些字段本为空，不存在覆盖掉有效值的风险）
  // 标题 / 薪资 / 地点同理：只在详情页给到**非空**值时覆盖（列表卡这三项已由 DOM 稳定抓到，
  // 详情页是更权威的来源但缺值时不回吐空串，避免把卡片已抓到的好值打回空）。
  if (Array.isArray(parsed.skills) && parsed.skills.length) job.skills = parsed.skills;
  if (Array.isArray(parsed.welfare) && parsed.welfare.length) job.welfare = parsed.welfare;
  if (parsed.recruiterName) job.recruiterName = parsed.recruiterName;
  if (parsed.recruiterTitle) job.recruiterTitle = parsed.recruiterTitle;
  if (parsed.salary) job.salary = parsed.salary;
  if (parsed.location) job.location = parsed.location;
  if (parsed.company) job.company = parsed.company;
  if (!jd) { jdFillState.skipped += 1; return false; } // 该岗位本身没写 JD → 保留卡片文本兜底
  jdFillState.filled += 1;
  return true;
}

/** 采集收尾时汇总补 JD 结果（但凡有尝试或「无岗位号」都会回传，避免「这批岗位缺 JD」无解释） */
function reportJdFillSummary() {
  if (!jdFillState.attempted && !jdFillState.skipped) return;
  notify('collect-progress', {
    phase: 'jd-enrich-summary',
    index: jdFillState.attempted,
    status: `${PLATFORM_LABEL} JD 补齐：成功 ${jdFillState.filled} 条 / 尝试 ${jdFillState.attempted} 条`
      + (jdFillState.failed ? `，失败 ${jdFillState.failed} 条` : '')
      // skipped = 卡片拿不到岗位号（如主进程注解未覆盖的滚动加载卡）或该岗位本身没写 JD
      + (jdFillState.skipped ? `，未补 ${jdFillState.skipped} 条（卡片无岗位号或岗位无 JD，已按卡片文本入库）` : '')
      + (jdFillState.stopped ? `｜已提前停止：${jdFillState.stopped}` : ''),
  });
}

async function visualCollectListOnly(opts = {}) {
  collectCtl.paused = false;
  collectCtl.stopped = false;
  collectCtl.settleMs = Math.max(400, Number(opts.settleMs) || 1200);
  // 采集节奏（ms/步）必须**每步实时读取** —— collect-control 的 speed（加速/减速）
  // 写的是 collectCtl.settleMs，而原实现把它在采集开始时捕获为函数内局部常量，
  // 运行期没有任何读者改读 collectCtl.settleMs → 用户点「加速/减速」是**死控制**。
  // 现改为每次使用都取当前值（保留 400ms 下限，与 collect-control 的写入口径一致）。
  const settleMsNow = () => Math.max(400, Number(collectCtl.settleMs) || 1200);
  const maxJobs = Math.max(1, Number(opts.maxJobs) || 1000);
  const autoScroll = opts.autoScroll !== false;
  const scrollRounds = Math.max(0, Number(opts.scrollRounds) || 0);
  const listTimeoutMs = Math.max(5000, Number(opts.listTimeoutMs) || 30000);
  let scrollRoundsUsed = 0;
  const processed = new Set();
  let processedCount = 0;
  let emptyRounds = 0;
  resetJdFillState(); // 每轮采集重置 JD 补齐计数 / 熔断状态
  notify('collect-progress', { phase: 'start', index: 0, total: 0, maxJobs, platform: PLATFORM, status: `准备中（${PLATFORM} · 列表级采集）` });

  // 一次性 DOM 诊断（与 BOSS 同口径，选择器取自适配表）
  try {
    const diagLines = (PLATFORM_LIST_SELECTORS[PLATFORM] || []).map((s) => `${s}=${all(s).length}`);
    const diagRoot = $(LIST_ROOT_SELECTORS.join(', '));
    notify('collect-progress', { phase: 'dom-diag', index: 0, total: 0, processed: 0, maxJobs, platform: PLATFORM, status: `[DOM] ${diagLines.join(' | ')} | root=${diagRoot ? String(diagRoot.className || '').slice(0, 60) : 'none'} | url=${location.href.slice(0, 80)}` });
  } catch {}

  // 列表首屏等待（含登录墙判定）：拿到卡片即进入主循环
  const listWaitStartedAt = Date.now();
  const listReadyDeadline = listWaitStartedAt + listTimeoutMs;
  let initialWaitCount = 0;
  while (Date.now() < listReadyDeadline && !collectCtl.stopped) {
    let cards = [];
    try { cards = collectCards(true); } catch (e) {
      notify('collect-progress', { phase: 'collect-error', index: 0, total: 0, processed: 0, maxJobs, status: `列表查询异常：${String(e?.message || e).slice(0, 80)}` });
    }
    if (cards.length > 0) {
      notify('collect-progress', { phase: 'list-ready', index: 0, total: cards.length, processed: 0, maxJobs, status: `列表就绪（${cards.length} 卡）` });
      break;
    }
    // 未登录：明确回传 login-required，由宿主提示用户去该平台标签页扫码登录（不猜、不绕过）
    if (loginWallDetected()) {
      notify('collect-progress', { phase: 'login-required', index: 0, total: 0, processed: 0, maxJobs, status: `${PLATFORM} 未登录或登录态已失效：请先在该平台标签页扫码登录后再采集` });
      notify('collect-done', { listUrl: location.href, processed: 0, total: 0, maxJobs, loginRequired: true });
      return;
    }
    initialWaitCount += 1;
    if (initialWaitCount === 1 || initialWaitCount % 4 === 0) {
      notify('collect-progress', { phase: 'waiting-list', index: 0, total: 0, processed: 0, maxJobs, status: `等待列表渲染（已 ${Math.round((Date.now() - listWaitStartedAt) / 1000)}s / 上限 ${Math.round(listTimeoutMs / 1000)}s，页面 ${String(document.readyState)}）` });
    }
    await sleep(settleMsNow() * 0.6);
  }

  // 主循环：逐卡滚动 + 高亮 + 回传（**不点击卡片** —— 见函数头注释）
  // 智联额外一步：入库前按 number 调平台详情接口补齐 JD（失败保留卡片文本兜底）。
  while (!collectCtl.stopped) {
    await waitWhilePaused();
    if (collectCtl.stopped) break;
    if (processedCount >= maxJobs) break;
    let cards = [];
    try { cards = collectCards(); } catch (e) {
      notify('collect-progress', { phase: 'collect-error', index: 0, total: 0, processed: processedCount, maxJobs, status: `卡片查询异常：${String(e?.message || e).slice(0, 80)}` });
      await sleep(settleMsNow());
      continue;
    }
    const pending = cards.filter((c) => {
      const k = collectCardKey(c);
      return Boolean(k) && !processed.has(k);
    });
    if (pending.length === 0) {
      // 本屏已采完 → 按设置渐进下拉加载更多（复用 BOSS 同一套滚动判定）
      if (!autoScroll) {
        notify('collect-progress', { phase: 'list-bottom', index: 0, total: cards.length, processed: processedCount, maxJobs, status: '已按「不自动下拉」设置采完首屏可见卡，停止加载' });
        break;
      }
      if (scrollRounds > 0 && scrollRoundsUsed >= scrollRounds) {
        notify('collect-progress', { phase: 'list-bottom', index: 0, total: cards.length, processed: processedCount, maxJobs, status: `已达到下拉轮数上限（${scrollRounds} 轮），停止加载` });
        break;
      }
      scrollRoundsUsed += 1;
      const { grew, atBottom } = await scrollJobListLoadMore(processed, { settleMs: settleMsNow() });
      if (atBottom) {
        notify('collect-progress', { phase: 'list-bottom', index: 0, total: cards.length, processed: processedCount, maxJobs, status: '已滚动到列表底部，加载完毕' });
        break;
      }
      if (!grew) emptyRounds += 1;
      else emptyRounds = 0;
      if (emptyRounds >= 3) {
        notify('collect-progress', { phase: 'list-bottom', index: 0, total: cards.length, processed: processedCount, maxJobs, status: '连续 3 轮无新卡，停止加载' });
        break;
      }
      continue;
    }
    const card = pending[0];
    const key = collectCardKey(card);
    processed.add(key);
    const identity = cardIdentity(card);
    await smoothScrollIntoView(card);
    highlightElement(card, settleMsNow());
    notify('collect-progress', { phase: 'scroll', index: processedCount + 1, total: cards.length, processed: processedCount, maxJobs, title: identity.title, company: identity.company, status: '滚动中' });
    await sleep(settleMsNow());
    if (collectCtl.stopped) break;
    await waitWhilePaused();
    const job = extractJobFromCardOnly(card);
    // 补齐详情 JD / 技能 / 福利 / HR（智联经 JSON 详情接口、猎聘经同源详情页 HTML；
    // 其它平台能力表未声明 → 直接返回 false）
    await enrichJobDetail(job);
    processedCount += 1;
    notify('collect-progress', { phase: 'done', index: processedCount, total: cards.length, processed: processedCount, maxJobs, title: job.title, company: job.company, status: '完成', job });
    await sleep(settleMsNow());
  }
  reportJdFillSummary();
  notify('collect-done', { listUrl: location.href, processed: processedCount, total: processedCount, maxJobs });
}


// ===== IPC 通道注册 =====
// BOSS 专属通道（boss-api / start-apply / open-chat）仅在 BOSS 页面注册；
// 其余平台注册轻量提取（多平台适配）。visual-collect / collect-control 已改为**全平台注册**（见下）。
if (PLATFORM === 'boss') {
  // boss-api：BOSS 官方 API（joblist / jobCard / jobDetail / friendAdd），seq 用于上层 promise 化
  ipcRenderer.on('boss-api', async (_e, arg) => {
    const { seq, action, params } = (arg && typeof arg === 'object') ? arg : {};
    const result = await handleBossApi(action, params);
    notify('boss-api-result', { seq, ok: !result.error, code: result.code, data: result, error: result.error, riskCodeMessage: result.code ? riskCodeMessage(result.code) : '' });
  });

  // start-apply：DOM 兜底投递（API 失败时由上层调用）
  ipcRenderer.on('start-apply', (_e, arg) => { domApply(arg || {}); });

  // open-chat：工作台「点击立即沟通」——仅打开聊天窗口（不发送文字，发文字交给「自动沟通」页）
  ipcRenderer.on('open-chat', () => { openChatOnly(); });

}

// visual-collect：可视化采集（**全平台注册**）
//   BOSS：逐卡片滚动 + 高亮 + 点击展开内联详情 + 提取完整信息（原逻辑不变）
//   其余平台：列表级采集（滚动 + 高亮，不点击卡片 —— 无内联详情，见 visualCollectListOnly 头注释）
ipcRenderer.on('visual-collect', (_e, arg) => {
  const opts = (arg && typeof arg === 'object') ? arg : {};
  visualCollect(opts).catch((e) => notify('collect-done', { listUrl: location.href, processed: 0, total: 0, error: String(e?.message || e) }));
});
// collect-control：运行时控制（暂停 / 继续 / 停止 / 调速）—— **全平台注册**
ipcRenderer.on('collect-control', (_e, arg) => {
  const action = (arg && arg.action) || '';
  if (action === 'pause') collectCtl.paused = true;
  else if (action === 'resume') collectCtl.paused = false;
  else if (action === 'stop') { collectCtl.stopped = true; collectCtl.paused = false; }
  else if (action === 'speed') {
    const ms = Number((arg && arg.settleMs) || 0);
    if (ms >= 300) collectCtl.settleMs = Math.min(5000, ms);
  }
});

// extract-job：提取当前详情页岗位（BOSS=API 优先/DOM 兜底；其余平台=轻量通用提取）
ipcRenderer.on('extract-job', () => {
  if (PLATFORM === 'boss') extractJob();
  else platformExtractJob();
});

// page-read：只读抽取当前页面（URL/标题/正文文本/列表卡摘要），seq 供宿主 promise 化
ipcRenderer.on('page-read', (_e, arg) => {  const { seq } = (arg && typeof arg === 'object') ? arg : {};
  let data = { error: 'page-read 失败' };
  try { data = pageReadData(); } catch (e) { data = { error: String(e?.message || e), url: location.href }; }
  notify('page-read-result', { seq, ...data });
});

// prefill-greeting：半自动预填招呼语草稿（不发送），seq 供宿主 promise 化
ipcRenderer.on('prefill-greeting', (_e, arg) => {
  const { seq, greeting } = (arg && typeof arg === 'object') ? arg : {};
  prefillGreetingText(greeting).then((result) => notify('prefill-greeting-result', { seq, ...result }));
});

// page-status：页面自身的就绪事实（readyState / 卡片命中 / 选择器计数 / 骨架屏启发式），
// seq 供宿主 promise 化。宿主据此判定「搜索页是否真的加载完成」，不再只信加载遮罩状态机。
ipcRenderer.on('page-status', (_e, arg) => {
  const { seq } = (arg && typeof arg === 'object') ? arg : {};
  let data = { error: 'page-status 失败' };
  try { data = pageStatusData(); } catch (e) { data = { error: String(e?.message || e), url: location.href }; }
  notify('page-status-result', { seq, ...data });
});

// webview-command：主进程右键菜单触发的通用命令（dom-dump 等）
ipcRenderer.on('webview-command', (_e, arg) => {
  const action = (arg && arg.action) || '';
  if (action === 'dom-dump') {
    try { domDump(); } catch (e) { notify('dom-dump', { error: String(e?.message || e), url: location.href }); }
  }
});

// ===== 非 BOSS 平台投递（platform-apply）：猎聘/智联/51job 新标签页 DOM 投递 =====
// 口径对齐 get_jobs / Auto-JobHunter / AgentMesh-JobAgent（多项目交叉验证）：
//  - liepin chat：点「聊一聊」，输入并发送本岗位招呼语，确认新增本人文字消息后计成功。
//  - zhaopin resume：点「投递」，投递弹层文本含「申请成功」=成功；「达到上限」→停。
//  - job51 resume：点「投递」，成功弹层=成功；「需要到企业招聘平台单独申请」=站外网申→跳过。
// 安全不变量：外部网申跳过、未确认不计成功、找不到目标→failed 交人工、绝不猜成功。
const PLATFORM_NORM = (t) => String(t || '').replace(/\s+/g, '').trim();
function findPlatformAction(selectors, labels) {
  for (const sel of selectors) {
    for (const el of all(sel)) {
      if (!visible(el) || el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
      // 文案命中谓词走适配表（与离线回归同一实现，避免口径漂移）
      if (ADAPTERS.labelHit(textOf(el), labels)) return el;
    }
  }
  return null;
}
// 外部网申检测：扫描可见按钮/链接文本 + 页面正文（hints 由渲染层按平台传入，校准 platforms.ts）
function externalApplyDetected(hints) {
  const normHints = (hints || []).map((h) => PLATFORM_NORM(h));
  if (!normHints.length) return false;
  for (const el of all('button,a,[role="button"],span,div')) {
    if (!visible(el)) continue;
    const t = PLATFORM_NORM(textOf(el));
    if (t && t.length <= 16 && normHints.some((h) => t.includes(h))) return true;
  }
  const body = PLATFORM_NORM(document.body ? document.body.innerText : '');
  return normHints.some((h) => body.includes(h));
}
// 首个可见命中（阻断面板 / 成功面板定位用）
function firstVisible(selectors) {
  for (const sel of (selectors || [])) {
    for (const el of all(sel)) if (visible(el) && textOf(el).length > 0) return el;
  }
  return null;
}

// ===== 智联「继续沟通」入口：点击进入聊天（保留动作），招呼语发送移入「自动沟通」队列 =====
// 口径来源（真机详情页源码）：
//   · 已投递/已建会话岗位，详情页主操作按钮文案是「继续沟通」（`.summary-planes__action button`）；
//     投递成功还会弹「打招呼弹窗」（`.deliver-greeting-modal`，标题「已向对方发送简历和打招呼语」，
//     主按钮同为「继续沟通」）。
//   · 这里**只点击**「继续沟通」（让工作台/用户看到聊天窗口已打开），招呼语的填写与发送
//     由「自动沟通」引擎负责 —— 与 BOSS 的 continue_chat 收口口径一致（避免 platform-apply
//     里做整套填发确认导致 25s 超时）。
//   返回值：{ ok:true, clicked:true } 已点击；{ ok:false, error } 未找到入口/点击失败。
async function zhaopinContinueChat(spec) {
  const continueLabels = spec.continueChatLabels || ['继续沟通'];

  // 1) 定位「继续沟通」按钮：打招呼弹窗主按钮优先 → 详情页主操作按钮兜底
  const btn = findPlatformAction(spec.deliverGreetingSendSelectors || ['[class*="deliver-greeting-modal"] [class*="--primary"]'], continueLabels)
    || findPlatformAction(spec.continueChatSelectors || ['.summary-planes__action button', '.summary-planes__right button', '.job-apply-button button'], continueLabels);
  if (!btn) return { ok: false, error: '未找到「继续沟通」入口（聊天未建立或岗位已下架）' };

  notify('apply-stage', { stage: 'open_chat', label: '点击「继续沟通」，打开聊天窗口', platform: 'zhaopin' });
  await clickElement(btn);
  // 合成点击后给页面一点反应时间（聊天窗口渲染），但不在这里填/发招呼语 —— 交自动沟通。
  await jitterDelay(400);
  return { ok: true, clicked: true };
}

async function platformApply(args = {}) {
  if (platformApply.busy) {
    if (String(platformApply.activeSeq) === String(args.seq)) return; // 同一 IPC 重复到达，保留首个流程的终态。
    notify('platform-apply-result', { seq: args.seq, ok: false, stage: 'failed', needsReview: true, error: '本页面已有投递流程，已忽略重复请求，请人工核对' });
    return;
  }
  platformApply.busy = true;
  platformApply.activeSeq = args.seq;
  try { await platformApplyOnce(args); } finally { platformApply.busy = false; }
}

async function platformApplyOnce(args = {}) {
  const { seq, job = {}, externalApplyHints = [], greeting = '' } = args;
  const platform = String(args.platform || PLATFORM || 'boss');
  const fail = (stage, extra = {}) => notify('platform-apply-result', Object.assign({ seq, ok: false, stage }, extra));
  const ok = (extra = {}) => notify('platform-apply-result', Object.assign({ seq, ok: true, stage: 'success', method: 'dom' }, extra));
  try {
    // 非终态进度（沿用 platforms.ts stageLabels），终态只经 platform-apply-result 回传
    if (platform === 'liepin') {
      notify('apply-stage', { stage: 'open_chat', label: '打开沟通窗口', platform });
    } else {
      notify('apply-stage', { stage: 'open_job', label: '打开岗位', platform });
    }
    // 外部网申：安全不变量，命中直接跳过
    if (externalApplyHints && externalApplyDetected(externalApplyHints)) {
      return fail('external', { external: true, message: '该岗位为外部网申，按安全规则自动跳过' });
    }

    if (platform === 'liepin') {
      // ===== 猎聘详情页：打开目标会话 → 填写本岗位招呼语 → 发送 → 核对新增消息 =====
      //
      // 真机源码取证（用户提供的 `岗位.txt` 详情页 HTML），纠正三处旧口径：
      //   ① **「聊一聊」是 <a> 不是 <button>** —— 主操作区
      //      `section.job-apply-container .job-apply-operate .apply-box > a.btn-main[data-selector="chat-chat"]`；
      //      右侧招聘者卡片还有一处分身
      //      `div.chat-btn-box[data-nick="recruiter-info-box-chat-btn"] > button.ant-btn-round[data-selector="chat-chat"] > span`。
      //      旧写法靠 `labelHit(['聊一聊'])` 扫 `[class*="btn"]/button/a` —— 能命中但对 `a.btn-main`
      //      依赖泛化 `'a'` 兜底，且「已投递态」判断同样泛化 → 会把导航/页脚任意含这些词的链接误判。
      //   ② **IM 就绪信号命名不符**：真机是 `#im-c-entry` / `.im-ui-chat-modal-container` /
      //      `.im-ui-basic-entry`（侧栏「我的沟通」），**不存在** `.__im_basic__*`（旧写法是从
      //      别的项目抄来的命名，在本站恒不命中 ⇒ 点完必走 15s 超时判 failed）。
      //   ③ **风控判定不能只用行内正则**：旧写法 `/安全验证|验证码|请完成验证/` 对整页正文扫描，
      //      岗位描述里出现这些词（风控/反欺诈岗）会被误判成风控并暂停引擎 —— 与智联分支同一教训，
      //      这里对齐智联：**只在风控类容器内**判定。
      //
      // 窗口打开或按钮变「继续聊」只表示会话就绪，不能证明招呼语已发送。
      const liepinGated = gateOutboundText(greeting);
      if (!liepinGated.ok) return fail('failed', { error: `猎聘招呼语未通过出站校验：${liepinGated.reason}` });
      const safeGreeting = normalizeLiepinText(liepinGated.text);
      if (safeGreeting.length < 8) return fail('failed', { error: '猎聘招呼语为空或过短，已停止发送' });
      const btnSelectors = [
        // ① 主操作区「聊一聊」（真机 `<a class="btn-main" data-selector="chat-chat">`）
        'a.btn-main[data-selector="chat-chat"]',
        '.job-apply-operate .apply-box a.btn-main',
        '.job-apply-operate a[data-selector="chat-chat"]',
        // ② 招聘者卡片「聊一聊」（真机 `<button ... data-selector="chat-chat"><span>聊一聊</span></button>`）
        'div.chat-btn-box[data-nick="recruiter-info-box-chat-btn"] button',
        '.chat-btn-box button[data-selector="chat-chat"]',
        // ③ 语义兜底（data-selector 是站点埋点属性，跨模板稳定）
        '[data-selector="chat-chat"]',
        // ④ 历史兜底：文案命中（顺序最后，避免泛化选择器抢在专用选择器之前）
        '.ant-btn-round',
        '.chat-btn-box button',
      ];
      const chatLabels = ['聊一聊', '继续聊', '继续沟通'];

      // 已沟通/已投递态：**只认操作区自身的按钮态**（专用选择器 + 精确文案），
      // 不做全页链接扫描（页脚/导航含「已投递」等词的链接会误判整条跳过）。
      const appliedSelectors = [
        'a.btn-main[data-selector="chat-chat"]',
        '.job-apply-operate .apply-box a.btn-main',
        '.job-apply-operate a[data-selector="chat-chat"]',
        '.chat-btn-box button',
      ];
      const appliedLabels = ['已沟通', '已投递', '聊过了', '已招满', '继续沟通', '继续聊'];
      const readAppliedState = () =>
        all(appliedSelectors.join(', ')).find((el) => visible(el) && ADAPTERS.labelExactHit(textOf(el), appliedLabels))
        || null;
      const previousApplied = readAppliedState();
      if (previousApplied && !ADAPTERS.labelExactHit(textOf(previousApplied), ['继续聊', '继续沟通'])) {
        return fail('skip', { message: '该岗位已沟通/已投递过，跳过（不重复打扰同一 HR）' });
      }

      // 阻断面板归类（本地判定，不依赖适配表 —— `PLATFORM_APPLY_SPEC` 当前只有 zhaopin 条目，
      // 调 `classifyBlockedText('liepin', …)` 因取不到 riskTexts 恒返回 'blocked'）：
      //   risk  = 安全验证 / 人机校验 / 操作频繁（必须整体暂停交人工）
      //   login = 登录墙（立即收口本平台，不逐个白试）
      const LIEPIN_RISK_TEXTS = ['安全验证', '请完成验证', '验证码', '行为异常', '操作频繁', '访问受限'];
      const LIEPIN_LOGIN_TEXTS = ['请先登录', '登录后', '立即登录', '扫码登录', '账号登录', '登录/注册'];
      const classifyLiepinBlock = (t) => {
        if (LIEPIN_RISK_TEXTS.some((k) => t.includes(k))) return 'risk';
        if (LIEPIN_LOGIN_TEXTS.some((k) => t.includes(k)) || /登录|注册/.test(t)) return 'login';
        return 'blocked';
      };

      const btn = previousApplied || findPlatformAction(btnSelectors, chatLabels);
      if (!btn) {
        // 找不到入口时先看是不是被登录墙/风控拦了，给出可定位的原因而不是笼统「未找到」
        const blockEl = firstVisible([
          '[class*="login"]', '[class*="passport"]', '[class*="captcha"]',
          '[class*="geetest"]', '[class*="waf"]', '[class*="verify"]',
        ]);
        if (blockEl) {
          const t = PLATFORM_NORM(textOf(blockEl)).slice(0, 120);
          const kind = classifyLiepinBlock(t);
          if (kind === 'risk') return fail('risk', { code: 35, message: `检测到安全验证/风控提示：${t || '请人工完成'}，已暂停` });
          if (kind === 'login') return fail('login', { message: '猎聘未登录（详情页要求登录后才能沟通），请先在猎聘标签页完成登录' });
          return fail('failed', { error: `详情页被阻断：${t || '平台未渲染沟通入口'}，请人工核对` });
        }
        // 兜底：登录墙可能没有专用容器类名 —— 用与适配表同源的登录墙文案做一次页面级判定
        // （仅在**找不到沟通入口**时才做，正常详情页正文里不会出现这些词，避免误判）
        const pageText = PLATFORM_NORM(document.body ? document.body.innerText : '').slice(0, 4000);
        if (ADAPTERS.LOGIN_WALL_TEXT_RE && ADAPTERS.LOGIN_WALL_TEXT_RE.test(pageText)) {
          return fail('login', { message: '猎聘未登录（页面出现登录提示且无沟通入口），请先在猎聘标签页完成登录' });
        }
        return fail('failed', { error: '未找到「聊一聊」入口（岗位可能已下架/非招聘中/详情页未加载完成）' });
      }

      const imBefore = readLiepinImState(document);
      notify('apply-stage', { stage: 'open_chat', label: '打开目标沟通窗口', platform });
      await clickElement(btn);

      // 就绪 = 唯一的新会话且有真实可编辑输入框。
      // #im-c-entry 可能只是无尺寸挂载点；im-ui-basic-entry 是「我的沟通」入口。
      // 检查可见会话/输入区的点击前后变化，避免漏掉后面的窗口，也不把侧栏入口算成功。
      // 风控容器范围收窄：只在弹层/提示/校验类容器内查风控文案，不扫岗位描述正文。
      const RISK_SCOPE = [
        '.ant-modal', '.ant-drawer', '.ant-message', '.ant-notification',
        '[class*="dialog"]', '[class*="toast"]',
        '[class*="risk"]', '[class*="warning"]', '[class*="alert"]',
        '[class*="verify"]', '[class*="captcha"]', '[class*="waf"]', '[class*="geetest"]',
      ];
      const riskHit = () => {
        if (/pwaf_challenge|security-check|captcha/i.test(location.href)) return true;
        if (firstVisible(['[class*="geetest"]', '[class*="waf"]', '[id*="captcha"]', '[class*="captcha"]'])) return true;
        for (const el of all(RISK_SCOPE.join(', '))) {
          if (!visible(el)) continue;
          if (el.querySelector('textarea, [contenteditable]')) continue; // 编辑器/聊天正文里的业务词不是验证提示。
          const t = PLATFORM_NORM(textOf(el));
          if (t && ['安全验证', '请完成验证', '验证码', '行为异常', '操作频繁'].some((k) => t.includes(k))) return true;
        }
        return false;
      };
      const imReady = await waitFor(() => {
        if (riskHit()) return 'risk';
        return findNewLiepinConversation(imBefore, readLiepinImState(document));
      }, 15000, '猎聘 IM 会话窗口');
      if (imReady === 'risk') {
        return fail('risk', { code: 35, message: '点击「聊一聊」后检测到安全验证/风控提示，已暂停，请人工完成' });
      }
      if (!imReady) {
        const state = readLiepinImState(document);
        return fail('failed', {
          needsReview: true,
          imDiagnostic: { roots: state.rootsSeen, conversations: state.widgets.length, inaccessibleFrames: state.inaccessibleFrames },
          error: '点击「聊一聊」后未能确认目标会话，已保留页面并暂停投递，请人工核对聊天窗口及按钮状态',
        });
      }
      const target = imReady;
      const currentTarget = () => readLiepinImState(document).widgets.find((widget) => widget.element === target.element && widget.heading === target.heading && widget.editor);
      const beforeSend = readLiepinDeliveryState(target, safeGreeting);
      if (beforeSend.matching.length) return fail('skip', { message: '目标会话已发送与当前工作台文案相同的消息，已跳过重复发送' });
      if (beforeSend.incoming.length) return fail('skip', { message: '目标会话已有招聘方回复，请在聊天中继续沟通，已跳过首次招呼语' });
      if (beforeSend.nonDefaultOutgoing.length) return fail('skip', { message: '目标会话已有平台默认句以外的本人消息，已跳过重复发送' });
      if (beforeSend.editorText) {
        return fail('failed', { needsReview: true, error: '猎聘输入框已有未发送草稿，已保留，请人工核对后发送' });
      }
      const input = target.editor;
      input.scrollIntoView({ block: 'center' });
      input.focus();
      // 使用编辑器自身的 document/window，支持同源 iframe 与开放 shadow root。
      if (input.matches('[contenteditable]')) {
        const doc = input.ownerDocument, selection = doc.defaultView.getSelection();
        const range = doc.createRange(); range.selectNodeContents(input); range.collapse(false);
        selection.removeAllRanges(); selection.addRange(range);
      }
      notify('apply-stage', { stage: 'fill_message', label: '填写猎聘招呼语', platform });
      if (riskHit()) return fail('risk', { code: 35, message: '猎聘输入前出现安全验证，已暂停' });
      if (!currentTarget()) return fail('failed', { needsReview: true, error: '猎聘目标会话已变化，已停止发送，请人工核对' });
      const inserted = await trustedInput('insertText', safeGreeting);
      if (!inserted.ok) return fail('failed', { needsReview: true, error: '猎聘招呼语真实输入失败，已保留窗口，请人工核对' });
      try {
        input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
        input.dispatchEvent(new input.ownerDocument.defaultView.Event('change', { bubbles: true }));
      } catch {}
      let lastWritten = null;
      let readinessReadError = false;
      const written = await waitFor(() => {
        if (riskHit()) return 'risk';
        const current = currentTarget();
        if (!current) return 'changed';
        try {
          const state = readLiepinDeliveryState(current, safeGreeting);
          lastWritten = state;
          return state.editorText === safeGreeting && state.sendButton ? state : null;
        } catch { readinessReadError = true; return null; }
      }, 5000, '猎聘招呼语和发送按钮就绪');
      if (written === 'risk') return fail('risk', { code: 35, message: '猎聘输入后出现安全验证，已暂停' });
      if (written === 'changed') return fail('failed', { needsReview: true, error: '猎聘目标会话已变化，已保留草稿并停止发送，请人工核对' });
      if (!written) {
        const expectedChars = safeGreeting.length;
        const editorChars = lastWritten?.editorText.length ?? 0;
        const textMatches = lastWritten?.editorText === safeGreeting;
        const readiness = lastWritten?.readiness || {};
        const details = `官方按钮 ${readiness.officialSendButtons || 0}，禁用 ${readiness.disabledOfficialSendButtons || 0}，可用 ${readiness.sendCandidates || 0}`;
        const error = !lastWritten ? '猎聘读取输入框或发送按钮失败，已保留草稿，请人工核对'
          : !textMatches ? `猎聘输入文字核对失败（应为 ${expectedChars} 字，读到 ${editorChars} 字），已保留草稿，请人工核对`
            : `猎聘文案已填入，但未找到唯一可用的发送按钮（${details}），已保留草稿，请人工核对`;
        return fail('failed', { needsReview: true, error,
          imDiagnostic: { expectedChars, editorChars, textMatches, readinessReadError, ...readiness } });
      }
      if (written.matching.length || written.incoming.length || written.nonDefaultOutgoing.length) {
        return fail('failed', { needsReview: true, error: '填写期间会话出现当前文案或实际沟通消息，已保留草稿，请人工核对' });
      }
      const messageBefore = new Set(written.matching);
      notify('apply-stage', { stage: 'send_message', label: '发送猎聘招呼语', platform });
      await clickElement(written.sendButton);
      notify('apply-stage', { stage: 'verify_message', label: '确认猎聘文字消息', platform });
      const sent = await waitFor(() => {
        if (riskHit()) return 'risk';
        const current = currentTarget();
        if (!current) return 'changed';
        const state = readLiepinDeliveryState(current, safeGreeting);
        return !state.editorText && state.matching.some((el) => !messageBefore.has(el)) ? 'sent' : null;
      }, 10000, '猎聘招呼语文字确认');
      if (sent === 'risk') return fail('risk', { code: 35, message: '猎聘发送后出现安全验证，已暂停，请人工核对' });
      if (sent !== 'sent') return fail('failed', { needsReview: true, error: '猎聘招呼语发送结果未确认，已保留窗口并暂停，请人工核对；程序不会自动重发' });
      return ok({ method: 'dom', greetingConfirmed: true });
    }

    if (platform === 'zhaopin') {
      // 选择器 / 文案口径集中在适配表（PLATFORM_APPLY_SPEC.zhaopin，真机详情页源码 + 投递组件 bundle）
      const spec = (ADAPTERS.PLATFORM_APPLY_SPEC || {}).zhaopin || {};
      const btnSelectors = spec.buttonSelectors || ['button', 'a'];
      const bodyText = () => PLATFORM_NORM(document.body ? document.body.innerText : '');
      const applyLabels = spec.applyLabels || ['投递'];
      const appliedLabels = spec.appliedLabels || ['已投递'];
      const successTexts = spec.successTexts || ['投递成功'];
      const limitTexts = spec.limitTexts || ['达到上限'];
      const riskTexts = spec.riskTexts || ['安全验证'];

      // 1) 已投递短路：主按钮态已是「已投递/已申请」→ 不重复点击（避免重复打扰同一 HR）
      //    只认投递入口自身的按钮态（appliedSelectors）+ 精确文案兜底，
      //    避免把导航里的「已申请职位」等链接误判成本岗位已投递而整条跳过。
      const readAppliedState = () => findPlatformAction(spec.appliedSelectors || btnSelectors, appliedLabels)
        || all('button, a, [role="button"]').find((el) => visible(el) && ADAPTERS.labelExactHit(textOf(el), appliedLabels))
        || null;
      if (readAppliedState()) {
        return fail('skip', { message: '该岗位在智联已是「已投递」状态，跳过（不重复打扰同一 HR）' });
      }
      // 2) 「继续沟通」入口（已投递/已建会话岗位，详情页主按钮是「继续沟通」而非「立即投递」）：
      //    命中即点击进入聊天窗口（保留动作），但不在这里填/发招呼语 —— 岗位移交「自动沟通」
      //    队列（continue_chat），与 BOSS 收口口径一致（platform-apply 已取消发送信息职责）。
      const continueEntry = findPlatformAction(spec.continueChatSelectors || ['.summary-planes__action button'], spec.continueChatLabels || ['继续沟通']);
      if (continueEntry) {
        const chat = await zhaopinContinueChat(spec);
        if (!chat.ok) return fail('failed', { error: chat.error || '点击「继续沟通」失败，请人工核对' });
        return fail('continue_chat', { message: '已点击「继续沟通」，岗位移入自动沟通队列' });
      }
      // 3) 主按钮：优先详情页真机结构（.summary-planes__action / .job-apply-button__btn），再退回文案
      const btn = findPlatformAction(btnSelectors, applyLabels);
      if (!btn) return fail('failed', { error: '未找到「立即投递」按钮（岗位可能已下架或已转为外部网申）' });
      notify('apply-stage', { stage: 'send_message', label: '投递简历', platform });
      await clickElement(btn);

      // 4) 结果判定：智联投递是「组件工作流」，点击后可能先弹「选择简历」面板需要二次确认，
      //    因此这里在等待期间若命中确认按钮就点一次（按文案签名去重，绝不重复点击同一按钮）。
      //    安全优先级：风控 > 上限 > 成功 > 阻断/未登录 > 继续等。
      //
      //    风控只在「风控类容器」内判定（URL 特征 + 验证码控件 + 弹层/横幅/提示容器文案），
      //    **不做全页正文扫描**——岗位描述里出现「验证码」「行为异常」等词是常见业务诉求
      //    （如反欺诈/风控开发岗），全页扫描会把正常岗位误判成风控并暂停引擎。
      const RISK_SCOPE = (spec.riskScopeSelectors || ['.a-job-apply-workflow', '[class*="dialog"]']).join(', ');
      const riskHit = () => {
        if (/pwaf_challenge|security-check|captcha/i.test(location.href)) return true;
        if (firstVisible(['[class*="geetest"]', '[class*="waf"]', '[id*="captcha"]'])) return true;
        for (const el of all(RISK_SCOPE)) {
          if (!visible(el)) continue;
          const t = PLATFORM_NORM(textOf(el));
          if (t && riskTexts.some((k) => t.includes(k))) return true;
        }
        return false;
      };
      let confirmedSig = '';
      const judged = await waitFor(async () => {
        const body = bodyText();
        // 风控/账号阻断：立即停止本页任何点击动作，交人工
        if (riskHit()) return 'risk';
        if (limitTexts.some((t) => body.includes(t))) return 'stop';
        // 成功信号：成功面板 / 成功文案 / 主按钮态翻转为「已投递」/ 打招呼弹窗（deliver-greeting-modal）
        if (firstVisible(spec.successSelectors)) return 'success';
        if (successTexts.some((t) => body.includes(t))) return 'success';
        if (readAppliedState()) return 'success';
        // 阻断态面板：读面板原文归类（risk / login / blocked 由适配表纯函数裁决——
        // .a-job-apply-block-panel 一个面板承载多种原因，按文案分级才能区分
        // 「账号异常禁投」与「已屏蔽这家公司」）
        const blockEl = firstVisible(spec.blockedSelectors);
        if (blockEl) {
          const t = textOf(blockEl).replace(/\s+/g, ' ').trim().slice(0, 140);
          const kind = ADAPTERS.classifyBlockedText('zhaopin', t);
          if (kind === 'risk') return 'risk';
          if (kind === 'login') return 'login';
          return 'blocked:' + (t || '平台投递工作流阻断');
        }
        // 二次确认：命中「确定投递 / 同意并投递 / 投递简历」等按钮时点一次（同文案只点一次，防重复提交）
        const confirmBtn = findPlatformAction(spec.confirmSelectors, spec.confirmLabels || ['确定']);
        if (confirmBtn) {
          const sig = PLATFORM_NORM(textOf(confirmBtn));
          if (sig && sig !== confirmedSig) {
            confirmedSig = sig;
            await clickElement(confirmBtn);
          }
        }
        return null;
      }, 15000, '智联投递结果');

      // 5) 成功收口：简历已投递。招呼语发送已移交「自动沟通」队列（platform-apply 不再发送信息），
      //    这里直接 ok —— 不在此补点「继续沟通」（避免弹窗/聊天链路在 platform-apply 内整体超时）。
      if (judged === 'success') {
        return ok({ method: 'dom' });
      }
      if (judged === 'stop') return fail('stop', { message: '智联今日投递已达到上限，已停止该岗位' });
      if (judged === 'risk') return fail('risk', { code: 35, message: '检测到安全验证/账号风控提示，已暂停，请人工处理' });
      if (judged === 'login') return fail('login', { message: '智联未登录（投递工作流要求登录），请先在智联标签页完成登录' });
      if (judged && judged.indexOf('blocked:') === 0) {
        return fail('stop', { message: '智联投递被平台阻断：' + judged.slice(8) });
      }
      return fail('failed', { error: '未确认「投递成功」：按钮已点击但页面无任何成功信号，请人工核对' });
    }

    if (platform === 'job51') {
      const btn = findPlatformAction(['[class*="apply"]', '[class*="job-apply"]', 'button', 'a'], ['投递']);
      if (!btn) return fail('failed', { error: '未找到「投递」按钮（岗位可能已下架/非招聘中）' });
      notify('apply-stage', { stage: 'send_message', label: '投递简历', platform });
      await clickElement(btn);
      const judge = await waitFor(() => {
        const body = PLATFORM_NORM(document.body ? document.body.innerText : '');
        const sc = $('.successContent, [class*="successContent"], [class*="success-content"]');
        // 站外网申：独立申请信号（安全不变量：外部网申跳过）
        if (body.includes('需要到企业招聘平台单独申请') || body.includes('需要单独申请')) return 'external';
        if ((sc && textOf(sc).length > 0) || body.includes('投递成功') || body.includes('投递申请已提交') || body.includes('申请已投递')) return 'success';
        if (body.includes('安全验证') || body.includes('请完成验证') || body.includes('请输入验证码') || document.querySelector('.waf-nc-title, [class*="waf-nc"]')) return 'risk';
        return null;
      }, 15000, '51job 投递结果');
      if (judge === 'external') return fail('external', { external: true, message: '需要到企业招聘平台单独申请（外部网申），按安全规则跳过' });
      if (judge === 'success') return ok({ method: 'dom' });
      if (judge === 'risk') return fail('risk', { code: 35, message: '检测到安全验证，已暂停，请人工完成' });
      // 关闭常见的「扫码下载 App」弹层，避免残留影响下一岗位
      const closeBtn = $('[class*="van-popup__close"], [class*="van-icon-cross"], [class*="popup__close"]');
      if (closeBtn) { try { await clickElement(closeBtn); } catch {} }
      return fail('failed', { error: '未确认投递成功，请人工核对' });
    }

    return fail('failed', { error: `暂不支持的平台：${platform}` });
  } catch (e) {
    return fail('failed', { error: String((e && e.message) || e) });
  }
}

// platform-apply：非 BOSS 平台在自身标签页内 DOM 投递（终态经 platform-apply-result 回传）
ipcRenderer.on('platform-apply', (_e, arg) => {
  const a = (arg && typeof arg === 'object') ? arg : {};
  platformApply(a).catch((e) => notify('platform-apply-result', { seq: a.seq, ok: false, stage: 'failed', error: String((e && e.message) || e) }));
});

// ===== 通用 UI 接管（ui-eval）：仅 query/click/type/scroll 白名单，禁止任意脚本执行 / 跳转 =====
const UV_TEXT_MAX = 120;
function uvVisibleCheck(el) { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } }
function uvText(el) { return String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, UV_TEXT_MAX); }
function uvPick(sel, label, index) {
  let nodes;
  if (typeof sel === 'string' && sel.trim()) {
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch { nodes = []; }
  } else {
    nodes = Array.from(document.querySelectorAll(
      'button,input,textarea,select,a[href],[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[data-testid]'
    ));
  }
  const visible = nodes.filter(uvVisibleCheck);
  let out = visible;
  if (typeof label === 'string' && label) {
    out = visible.filter((el) => uvText(el).includes(label) || (el.getAttribute('aria-label') || '').includes(label) || (el.placeholder || '').includes(label));
  }
  if (!out.length) return null;
  return out[Math.min(Math.max(Number(index) || 0, 0), out.length - 1)];
}
function uvSnapshot(sel, limit) {
  let nodes;
  if (typeof sel === 'string' && sel.trim()) {
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch { nodes = []; }
  } else {
    nodes = Array.from(document.querySelectorAll(
      'button,input,textarea,select,a[href],[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[data-testid]'
    ));
  }
  const cap = Math.min(Math.max(Number(limit) || 60, 1), 200);
  return nodes.filter(uvVisibleCheck).slice(0, cap).map((el) => {
    const tag = el.tagName.toLowerCase();
    return {
      role: el.getAttribute('role') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      text: uvText(el),
      placeholder: el.placeholder || undefined,
      tag,
      type: el.type || undefined,
      id: el.id || undefined,
      visible: true,
    };
  });
}
ipcRenderer.on('ui-eval', (_e, arg) => {
  const { seq, op, selector, label, index } = (arg && typeof arg === 'object') ? arg : {};
  let res = { error: '未知操作' };
  try {
    if (op === 'query') {
      // 旧实现把 uvSnapshot 调了两次（两次全 DOM 扫描），
      // 且 count 取的是「截断后」的数量。这里只扫一次：count 明确表示「本次返回的条数」
      // （受 limit 上限约束，不是页面上的元素总数）。
      const elements = uvSnapshot(selector, arg.limit);
      res = { elements, count: elements.length };
    } else if (op === 'click') {
      const el = uvPick(selector, label, index);
      if (!el) res = { error: '未命中元素' };
      else {
        // L-6：原实现把 `res = { ok: true }` 写在 catch 之后，点击抛错也会被覆盖成成功 →
        // 失败被静默上报为成功。成功路径才置 ok。
        try {
          (typeof el.click === 'function') ? el.click() : el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          res = { ok: true };
        } catch (e) { res = { error: '点击失败: ' + (e && e.message) }; }
      }
    } else if (op === 'type') {
      const el = uvPick(selector, label, index);
      if (!el) res = { error: '未命中输入框' };
      else if (el.matches && el.matches('[contenteditable]')) res = { error: 'contenteditable 聊天框请用 deliveryDraft' };
      else if (!(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') || el.disabled) res = { error: '目标不是可输入的 input/textarea' };
      else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
        el.focus();
        if (setter) setter.call(el, String(arg.value == null ? '' : arg.value)); else el.value = String(arg.value || '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        res = { ok: true };
      }
    } else if (op === 'scroll') {
      const el = selector && typeof selector === 'string' ? uvPick(selector) : null;
      const target = el || document.scrollingElement || document.documentElement;
      if (arg.to === 'top' || arg.to === 'bottom') target.scrollIntoView({ block: arg.to === 'top' ? 'start' : 'end', behavior: 'smooth' });
      else if (Number(arg.dy)) target.scrollBy(0, Number(arg.dy));
      res = { ok: true };
    }
  } catch (e) { res = { error: String((e && e.message) || e) }; }
  notify('ui-eval-result', { seq, ok: !res.error, result: res });
});

// ===== 页面监听 =====
// MutationObserver 在跨域导航 / 文档撕裂时偶发抛错（document 状态切换的瞬间），
// 这里把回调包一层 try/catch，避免一条 MutationObserver 抛错后整个 preload 监听链路失效。
function safeReport(kind) {
  try { kind === 'nav' ? reportNav() : reportLogin(); } catch (e) {
    try { notify('preload-error', { kind, message: String(e?.message || e) }); } catch {}
  }
}
spaRecord(); // 种子：把初始页面加入历史栈
reportNav();
reportLogin();
// 横向滚动兜底：修复 PC 站页面被截断、无法左右滑动（全平台生效，含 BOSS）
injectHorizontalScrollFix();
// 节流：连续 mutation 合并到节流窗口（150ms）。相比 rAF 逐帧执行——
// BOSS 直聘首页 DOM 高频变动（骨架屏/懒加载/动画）时每帧都会触发上报，
// 而 URL/标题/登录态绝大多数帧并无变化；150ms 节流 + 变化去重后，
// 只有真正变化才产生 IPC，消除 guest → 宿主渲染层的持续消息与重渲染开销。
let obsTick = 0;
const obs = new MutationObserver(() => {
  if (obsTick) return;
  obsTick = 1;
  setTimeout(() => { obsTick = 0; safeReport('nav'); safeReport('login'); }, 150);
});
try { obs.observe(document.documentElement, { childList: true, subtree: true }); } catch {}
document.addEventListener('DOMContentLoaded', () => { spaRecord(); safeReport('nav'); safeReport('login'); });
setTimeout(() => { safeReport('nav'); safeReport('login'); }, 1200);
setTimeout(() => { safeReport('nav'); safeReport('login'); }, 4000);

// 自身 IPC 监听兜底：底层事件回调抛错会污染 ipcRenderer 的事件循环，把每个 listener 包一层
const ipcChannels = PLATFORM === 'boss'
  ? ['boss-api', 'extract-job', 'start-apply', 'open-chat', 'visual-collect', 'collect-control', 'webview-command', 'page-read', 'page-status', 'prefill-greeting', 'ui-eval',
     'spa-back', 'spa-forward', 'force-resize']
  // 非 BOSS 平台自也支持「可视化采集（列表级）」→ 这两个通道必须注册，
  // 否则宿主 sendInTab('visual-collect') 无监听器、collect-done 永不回传，界面会静默卡到兜底超时（最长 15min）。
  : ['extract-job', 'platform-apply', 'visual-collect', 'collect-control', 'webview-command', 'page-read', 'page-status', 'prefill-greeting', 'ui-eval',
     'spa-back', 'spa-forward', 'force-resize'];
ipcChannels.forEach((channel) => {
  const orig = ipcRenderer.listeners(channel).slice();
  ipcRenderer.removeAllListeners(channel);
  ipcRenderer.on(channel, async (...args) => {
    for (const fn of orig) {
      try { await fn(...args); } catch (e) {
        try { notify('preload-error', { channel, message: String(e?.message || e) }); } catch {}
      }
    }
  });
});

// preload 启动握手：主进程 / 渲染层可借此探测 preload 是否就绪
notify('preload-ready', { url: location.href, ts: Date.now() });
})();
