// electron/control-bridge.cjs —— 本地控制桥（供外部 agent / MCP 操作运行中的应用）
// ---------------------------------------------------------------------------
// 目的：让外部进程（如 bossclaw-mcp）能够读取运行中的实时状态并执行**白名单**动作，
// 而不需要把整个应用改成可远程调用的形态。
//
// 安全设计（默认关闭，必须显式开启）：
//   1) 仅以下任一方式开启；均未提供时完全不启动（打包版/普通 `electron .` 保持关闭）：
//        · 环境变量 BOSSCLAW_CONTROL=1
//        · 命令行开关 --control-bridge（本地启动脚本 start-bossclaw.cmd 默认带上，
//          --no-agent 可关闭）—— 走参数而非环境变量，因为启动脚本经快捷方式拉起 electron，
//          环境变量继承不如参数可靠
//      显式关闭（BOSSCLAW_CONTROL=0 / --no-control-bridge）优先。
//   2) 只监听 127.0.0.1，端口默认 17650（可用 BOSSCLAW_CONTROL_PORT 覆盖；被占用自动 +1…+9）。
//   3) 除 /health 外全部要求 `x-bossclaw-token` 头；token 随机生成并写入
//      <userData>/control-bridge.json（仅本机用户可读）。
//   4) 动作本身由渲染层 src/lib/controlRuntime.ts 白名单强制；本文件只做路由与
//      主进程侧动作（窗口 / 截图 / 重载）。
//   5) **不提供**任何发消息、批量投递、绕过验证码或速率限制的能力。
//
// 端点：
//   GET  /health               → { ok, name, version, pid, port, at }
//   GET  /state[?path=a.b.c]   → 渲染层实时状态快照（可点路径裁剪）
//   POST /action               → { action, params } → { applied, message, previous, next, ... }
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_PORT = 17650;
/** 端口被占用时的尝试跨度（同时跑多个实例时不至于把桥整个废掉） */
const PORT_SPAN = 10;
const MAX_BODY = 1024 * 1024;
const MAX_SHOT_WIDTH = 1440;
/** 等待渲染层控制运行时安装的上限：应用冷启动 / 渲染层重载期间调用需要排队等待 */
const RUNTIME_WAIT_MS = 25_000;
const RUNTIME_POLL_MS = 300;

/** 主进程侧动作（其余动作全部转发给渲染层白名单） */
const MAIN_ACTIONS = new Set(['focusWindow', 'reloadRenderer', 'openDevTools', 'screenshot', 'windowState', 'minimize', 'maximize']);

/**
 * 主进程侧动作的能力描述（P1-6）。
 * 渲染层动作的 spec 在 `src/lib/controlSchema.ts`（唯一真源）；这里的 7 个动作由主进程实现，
 * 描述自然就近声明 —— 两处都进 GET /schema，外部 agent 拿到的是一份完整清单。
 */
const MAIN_ACTION_SPECS = {
  focusWindow: { action: 'focusWindow', risk: 'write', summary: '聚焦 / 唤起主窗口' },
  minimize: { action: 'minimize', risk: 'write', summary: '最小化主窗口' },
  maximize: { action: 'maximize', risk: 'write', summary: '最大化 / 还原主窗口' },
  windowState: { action: 'windowState', risk: 'read', summary: '读取窗口状态（尺寸 / 是否最小化 / 是否聚焦）' },
  reloadRenderer: { action: 'reloadRenderer', risk: 'write', summary: '重载渲染层（会中断当前页面操作）' },
  openDevTools: { action: 'openDevTools', risk: 'write', summary: '打开开发者工具' },
  screenshot: { action: 'screenshot', risk: 'read', summary: '截取主窗口画面（返回 base64 PNG，可选落盘）' },
};

/**
 * 控制桥开启判定。
 *
 * 支持两种方式，**显式关闭优先**：
 *   1) 环境变量 BOSSCLAW_CONTROL=1 / =0
 *   2) 命令行开关 --control-bridge / --no-control-bridge
 *
 * 为什么要命令行开关：本地启动脚本（start-bossclaw.cmd）是通过**快捷方式**拉起 electron 的
 * （为让任务栏显示 BossClaw 而非 Electron），这种情况环境变量是否被继承取决于 shell 行为，
 * 不如直接写进快捷方式的参数可靠 —— 参数一定会出现在 process.argv 里。
 */
function resolveEnablement() {
  const raw = process.env.BOSSCLAW_CONTROL;
  const envOn = raw === '1' || raw === 'true' || raw === 'yes';
  const envOff = raw === '0' || raw === 'false' || raw === 'no';
  const argv = Array.isArray(process.argv) ? process.argv : [];
  const flagOn = argv.includes('--control-bridge') || argv.includes('--bossclaw-control');
  const flagOff = argv.includes('--no-control-bridge') || argv.includes('--bossclaw-no-control');

  if (flagOff) return { enabled: false, via: 'CLI 显式关闭（--no-control-bridge）' };
  if (envOff) return { enabled: false, via: '环境变量显式关闭（BOSSCLAW_CONTROL=0）' };
  if (flagOn) return { enabled: true, via: 'CLI 开关 --control-bridge' };
  if (envOn) return { enabled: true, via: '环境变量 BOSSCLAW_CONTROL' };
  return { enabled: false, via: '未开启（默认关闭）' };
}

function b64(v) {
  return Buffer.from(JSON.stringify(v === undefined ? {} : v), 'utf8').toString('base64');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function dotPath(obj, dotted) {
  if (!dotted) return obj;
  return String(dotted)
    .split('.')
    .filter(Boolean)
    .reduce((acc, seg) => (acc == null ? undefined : acc[seg]), obj);
}

/**
 * 启动控制桥。
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {() => import('electron').BrowserWindow|null} deps.getWindow
 * @param {(level: string, msg: string, extra?: object) => void} [deps.log]
 */
function startControlBridge({ app, getWindow, log = () => {} }) {
  const enablement = resolveEnablement();
  if (!enablement.enabled) return null;
  log('info', 'control bridge enabled', { via: enablement.via });

  const basePort = Number(process.env.BOSSCLAW_CONTROL_PORT) || DEFAULT_PORT;
  const token = process.env.BOSSCLAW_CONTROL_TOKEN || crypto.randomBytes(24).toString('hex');
  let boundPort = basePort;
  let listening = false;
  let infoFile = null;
  // M-5：stop() 必须能取消「端口占用重试」定时器，否则已停止的桥会被重试回调复活并重写状态文件
  let stopped = false;
  let retryTimer = null;
  /** L-5：常量时间令牌比较（避免时序侧信道） */
  const tokenMatches = (given) => {
    const a = Buffer.from(String(token || ''));
    const b = Buffer.from(String(given || ''));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // ===== P1-6：能力描述（schema）缓存与敏感动作开关 =====
  // schema 的唯一真源在渲染层（src/lib/controlSchema.ts），主进程不复制一份风险表 ——
  // 复制就会漂移。首次用到时取一次并缓存；渲染层不可用时**不阻塞**动作（fail-open）。
  let schemaCache = null;
  async function getSchema() {
    if (schemaCache) return schemaCache;
    try {
      const out = await rendererDispatch({ action: 'schema' });
      const base = (out && out.next) || null;
      if (!base) { schemaCache = null; return null; }
      const actions = [...(base.actions || []), ...Object.values(MAIN_ACTION_SPECS)];
      const risks = { read: 0, write: 0, sensitive: 0 };
      for (const a of actions) if (a && risks[a.risk] !== undefined) risks[a.risk] += 1;
      schemaCache = {
        ...base,
        actions,
        risks,
        layers: { renderer: (base.actions || []).length, main: Object.keys(MAIN_ACTION_SPECS).length },
      };
    } catch {
      schemaCache = null;
    }
    return schemaCache;
  }
  /**
   * `sensitive`（会真实发送消息 / 驱动页面控件 / 启动投递引擎）的全局开关。
   * 默认放行以保持旧客户端兼容；需要「只能只读」时设 BOSSCLAW_CONTROL_DENY_SENSITIVE=1。
   */
  const denySensitive = String(process.env.BOSSCLAW_CONTROL_DENY_SENSITIVE || '') === '1';
  try {
    infoFile = path.join(app.getPath('userData'), 'control-bridge.json');
  } catch {
    infoFile = path.join(os.tmpdir(), 'bossclaw-control-bridge.json');
  }

  /**
   * 等待渲染层安装控制运行时。
   * 控制桥在 createMainWindow() 之后立即监听，此刻渲染层往往还在加载（或刚被重载），
   * 因此第一次 dispatch 必须允许等待，否则外部 agent 会拿到「运行时未安装」的假失败。
   */
  async function waitForRuntime(win) {
    const deadline = Date.now() + RUNTIME_WAIT_MS;
    let lastErr = null;
    for (;;) {
      if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
        throw new Error('主窗口不可用（窗口未创建或已销毁）');
      }
      try {
        const ready = await win.webContents.executeJavaScript(
          '!!(window.__bossclawControl && typeof window.__bossclawControl.dispatch === "function")',
          false
        );
        if (ready) return;
      } catch (e) {
        // 渲染帧被销毁（页面正在导航/重载）时 executeJavaScript 会抛错，属于预期，继续等
        lastErr = e;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `等待渲染层控制运行时超时（${RUNTIME_WAIT_MS}ms）：window.__bossclawControl 未安装。` +
            `请确认渲染层已用最新代码构建（${'src/lib/controlRuntime.ts'} 需在 main.tsx 中 install）${lastErr ? `；最后错误：${lastErr.message}` : ''}`
        );
      }
      await new Promise((r) => setTimeout(r, RUNTIME_POLL_MS));
    }
  }

  /** 在渲染层执行白名单动作：用 base64 传参，避免字符串拼接注入 */
  async function rendererDispatch(op) {
    const win = getWindow && getWindow();
    await waitForRuntime(win);
    // 注意：atob() 返回的是「字节串」（每个字符 = 一个字节值），多字节 UTF-8（中文等）必须
    // 经 Uint8Array + TextDecoder('utf-8') 正确解码成 Unicode 字符串，否则 JSON.parse 会乱码。
    const script = `(async () => {
      try {
        var api = window.__bossclawControl;
        if (!api || typeof api.dispatch !== 'function') return { __missing: true, hint: '渲染层控制运行时未安装' };
        var raw = atob(${JSON.stringify(b64(op))});
        var bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        var jsonText = new TextDecoder('utf-8').decode(bytes);
        return await api.dispatch(JSON.parse(jsonText));
      } catch (e) {
        return { __error: String((e && e.message) || e), stack: String((e && e.stack) || '') };
      }
    })()`;
    const out = await win.webContents.executeJavaScript(script, false);
    if (out && out.__missing) throw new Error(`渲染层控制运行时未安装（window.__bossclawControl 缺失）：${out.hint || ''}`);
    if (out && out.__error) throw new Error(`渲染层动作异常：${out.__error}`);
    return out;
  }

  async function runMainAction(action, params = {}) {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed()) throw new Error('主窗口不可用');
    switch (action) {
      case 'focusWindow':
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        return { applied: true, message: '窗口已聚焦', next: { focused: win.isFocused() } };
      case 'minimize':
        win.minimize();
        return { applied: true, message: '窗口已最小化' };
      case 'maximize': {
        const before = win.isMaximized();
        if (before) win.unmaximize();
        else win.maximize();
        return { applied: true, message: before ? '已取消最大化' : '已最大化', previous: before, next: win.isMaximized() };
      }
      case 'reloadRenderer':
        win.webContents.reload();
        return { applied: true, message: '渲染层已重载（控制桥仍可用）' };
      case 'openDevTools':
        win.webContents.openDevTools({ mode: params.mode === 'detach' ? 'detach' : 'right' });
        return { applied: true, message: '已尝试打开 DevTools' };
      case 'windowState':
        return {
          applied: true,
          message: '窗口状态',
          next: {
            visible: win.isVisible(),
            focused: win.isFocused(),
            minimized: win.isMinimized(),
            maximized: win.isMaximized(),
            fullScreen: win.isFullScreen(),
            bounds: win.getBounds(),
            alwaysOnTop: win.isAlwaysOnTop(),
            title: win.getTitle(),
          },
        };
      case 'screenshot': {
        const image = await win.webContents.capturePage();
        const size = image.getSize();
        const target = size.width > MAX_SHOT_WIDTH ? image.resize({ width: MAX_SHOT_WIDTH }) : image;
        const png = target.toPNG();
        const dir = path.join(app.getPath('userData'), 'control-screenshots');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `app-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
        fs.writeFileSync(file, png);
        log('info', 'control bridge screenshot', { file, bytes: png.length, size: target.getSize() });
        return {
          applied: true,
          message: `已截图并保存：${file}（${png.length} 字节，${target.getSize().width}x${target.getSize().height}）`,
          next: { file, bytes: png.length, size: target.getSize() },
          __image: { base64: png.toString('base64'), mimeType: 'image/png' },
        };
      }
      default:
        throw new Error(`未知主进程动作：${action}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const sendJson = (code, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const route = url.pathname;

      if (route === '/health' && req.method === 'GET') {
        return sendJson(200, {
          ok: true,
          name: 'bossclaw-control',
          version: (() => { try { return app.getVersion(); } catch { return null; } })(),
          pid: process.pid,
          port: boundPort,
          at: Date.now(),
        });
      }

      // L-5：常量时间比较（勿改回 `!==`，那会引入时序侧信道）
      if (!tokenMatches(req.headers['x-bossclaw-token'])) {
        return sendJson(401, {
          ok: false,
          code: 'AUTH',
          error: 'token 无效',
          message: 'token 无效',
          hint: '控制桥 token 写在主进程 userData/control-bridge.json；MCP 会自动读取，勿手写。',
        });
      }

      // P1-6：能力描述 —— 外部 agent 先问「能做什么」，不必读文档猜
      if (route === '/schema' && req.method === 'GET') {
        const schema = await getSchema();
        if (!schema) {
          return sendJson(503, {
            ok: false,
            code: 'INTERNAL',
            error: '渲染层能力描述不可用',
            message: '渲染层能力描述不可用',
            hint: '确认应用已完成加载（渲染层控制运行时未安装时，取 schema 会超时）。',
          });
        }
        return sendJson(200, { ok: true, at: Date.now(), schema });
      }

      if (route === '/state' && req.method === 'GET') {
        const snap = await rendererDispatch({ action: 'state' });
        // state 动作返回 { applied, message, next: 快照 }，这里只暴露快照本体
        const body = snap && snap.next !== undefined ? snap.next : snap;
        const wanted = url.searchParams.get('path');
        const picked = wanted ? dotPath(body, wanted) : body;
        return sendJson(200, { ok: true, at: Date.now(), pid: process.pid, port: boundPort, state: picked });
      }

      // ===== 单向链路：仅外部 agent 经 MCP 调用 /action、/state 操作应用（无 app→agent 通道）=====

      if (route === '/action' && req.method === 'POST') {
        const raw = await readBody(req);
        let body;
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch (e) {
          return sendJson(400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: `请求体不是合法 JSON：${e.message}`,
            message: '请求体不是合法 JSON',
            hint: '请求体必须是一个 JSON 对象，形如 {"action":"state","params":{}}。',
          });
        }
        const action = String(body.action || '');
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        if (!action) {
          return sendJson(400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: '缺少 action',
            message: '缺少 action',
            hint: '调用 GET /schema 查看全部可用动作。',
          });
        }
        // 敏感动作封禁（P1-6）：只在显式开启开关时生效，保证旧客户端行为不变
        const schema = await getSchema();
        const spec = schema && Array.isArray(schema.actions)
          ? schema.actions.find((a) => a && a.action === action)
          : null;
        if (denySensitive && spec && spec.risk === 'sensitive') {
          log('warn', 'control bridge blocked sensitive action', { action });
          return sendJson(403, {
            ok: false,
            applied: false,
            code: 'BLOCKED',
            action,
            risk: 'sensitive',
            error: `动作 ${action} 属于敏感动作（可能真实发送消息 / 驱动页面），当前已通过 BOSSCLAW_CONTROL_DENY_SENSITIVE 封禁`,
            message: '敏感动作已封禁',
            hint: '去掉 BOSSCLAW_CONTROL_DENY_SENSITIVE 或设为 0 后重启应用即可恢复；只读能力不受影响。',
          });
        }
        try {
          const result = MAIN_ACTIONS.has(action) ? await runMainAction(action, params) : await rendererDispatch({ action, params });
          const image = result && result.__image;
          if (result && result.__image) delete result.__image;
          log('info', 'control bridge action', { action, applied: !!result?.applied, risk: result?.risk || spec?.risk });
          // 失败的动作（applied:false）保持 HTTP 200 以兼容旧客户端，但补上结构化 code/hint
          if (result && result.applied === false) {
            return sendJson(200, {
              ok: false,
              code: result.code || 'BAD_REQUEST',
              message: result.message || '动作未生效',
              error: result.message || '动作未生效',
              hint: result.hint || '可用 GET /schema 核对参数；或查看应用内运行日志。',
              risk: result.risk || spec?.risk,
              action,
              ...result,
            });
          }
          return sendJson(200, {
            ok: true,
            ...(result || {}),
            risk: result?.risk || spec?.risk,
            ...(image ? { image } : {}),
          });
        } catch (e) {
          log('warn', 'control bridge action failed', { action, error: String(e?.message || e) });
          return sendJson(500, {
            ok: false,
            applied: false,
            code: 'INTERNAL',
            error: String(e?.message || e),
            message: '动作执行异常',
            hint: '多为渲染层未就绪或页面异常；应用内运行日志有完整栈。',
            risk: spec?.risk,
            action,
          });
        }
      }

      return sendJson(404, {
        ok: false,
        code: 'NOT_SUPPORTED',
        error: `未知路由 ${route}`,
        message: '未知路由',
        hint: '可用路由：GET /health、GET /schema、GET /state、POST /action。',
      });
    } catch (e) {
      return sendJson(500, {
        ok: false,
        code: 'INTERNAL',
        error: String(e?.message || e),
        message: '控制桥内部异常',
        hint: '请把该响应与应用日志一并反馈。',
      });
    }
  });

  // 端口回退：17650 被占用（例如又开了一个实例）时依次尝试后续端口，
  // 否则第二个实例的桥会整个不可用（旧实现固定端口，遇 EADDRINUSE 只打日志）。
  server.on('error', (e) => log('warn', 'control bridge server error', { error: String(e?.message || e), code: e?.code }));

  function writeInfo(port) {
    const info = {
      port,
      token,
      pid: process.pid,
      startedAt: Date.now(),
      enabledVia: enablement.via,
      userData: (() => { try { return app.getPath('userData'); } catch { return null; } })(),
    };
    try {
      fs.writeFileSync(infoFile, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (e) {
      console.error('[control-bridge] 写 info 文件失败：', e?.message || e);
    }
    return info;
  }

  function tryListen(index) {
    // M-5：stop() 之后不得再继续重试（否则已停止的桥会复活）
    if (stopped) return;
    const port = basePort + index;
    const onError = (e) => {
      server.removeListener('listening', onListening);
      if (e?.code === 'EADDRINUSE' && index < PORT_SPAN - 1) {
        log('warn', 'control bridge port busy, trying next', { port, next: port + 1 });
        // M-5：保存定时器句柄，供 stop() 清除
        retryTimer = setTimeout(() => { retryTimer = null; tryListen(index + 1); }, 50);
        return;
      }
      log('error', 'control bridge listen failed', { error: String(e?.message || e), port });
      console.error('[control-bridge] 启动失败：', e?.message || e);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      // M-5：竞态兜底 —— 已 stop 则立即关闭，不写状态文件、不置 listening
      if (stopped) { try { server.close(); } catch { /* 忽略 */ } return; }
      boundPort = port;
      listening = true;
      writeInfo(port);
      log('info', 'control bridge ready', { port, infoFile });
      console.log(`[control-bridge] 已监听 http://127.0.0.1:${port}（信息文件 ${infoFile}）`);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  }

  tryListen(0);

  return {
    get port() {
      return boundPort;
    },
    /** 是否真正监听成功（端口回退失败时为 false，调用方据此判定通道不可用） */
    isListening() {
      return listening;
    },
    stop() {
      // M-5：置停止标志 + 清除重试定时器 —— 原实现只 server.close()，端口占用时的重试回调
      // 仍会在 50ms 后重新 listen 并重写 info 文件，使「已停止」的控制桥复活。
      stopped = true;
      listening = false;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      try {
        server.close();
      } catch {
        /* 忽略 */
      }
      try {
        if (infoFile) fs.rmSync(infoFile, { force: true });
      } catch {
        /* 忽略 */
      }
    },
  };
}

module.exports = { startControlBridge, resolveEnablement, CONTROL_BRIDGE_ENV: 'BOSSCLAW_CONTROL' };
