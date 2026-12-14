// desktop-app/web/browser.test.mjs —— Web 模式受约束浏览器的离线回归
//
// 运行：cd desktop-app && node --test web/browser.test.mjs
//
// 不启动 Chromium、不访问任何招聘网站：
//   · 策略函数与 Playwright 解耦，直接断言导航/网络/动作白名单；
//   · 岗位抽取用 web/fixtures 下的离线页面样本；
//   · 状态/未启动路径证明「不自动启动」；
//   · 静态检查前端入口与 API 接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WEB_BROWSER_CAPABILITIES,
  buildReadResult,
  browserAction,
  checkNetworkTarget,
  closeBrowser,
  normalizeBrowserAction,
  platformIdFromUrl,
  validateNavigationUrl,
} from './browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = async (name) => JSON.parse(await readFile(path.join(here, 'fixtures', name), 'utf8'));

test('导航白名单：只允许四个官方平台的 HTTPS 页面', () => {
  const accepted = [
    'https://www.zhipin.com',
    'https://www.zhipin.com/job_detail/8f3c2a1b9d.html?securityId=demo',
    'https://m.zhipin.com/web/geek/job?query=frontend',
    'https://www.liepin.com/job/1984773863.shtml',
    'https://passport.zhaopin.com/login',
    'https://jobs.51job.com/all/12345678.html',
    'https://www.zhipin.com:443/',
  ];
  for (const url of accepted) {
    const result = validateNavigationUrl(url);
    assert.equal(result.ok, true, `${url} 应允许`);
    assert.ok(result.platform, `${url} 应识别平台`);
  }

  const rejected = [
    ['http://www.zhipin.com/', 'invalid_protocol'],
    ['ftp://www.zhipin.com/', 'invalid_protocol'],
    ['file:///etc/passwd', 'invalid_protocol'],
    ['javascript:alert(1)', 'invalid_protocol'],
    ['data:text/html,hello', 'invalid_protocol'],
    ['https://localhost/', 'blocked_host'],
    ['https://127.0.0.1/', 'blocked_host'],
    ['https://10.1.2.3/', 'blocked_host'],
    ['https://169.254.169.254/latest/meta-data', 'blocked_host'],
    ['https://[::1]/', 'blocked_host'],
    ['https://evil.example/', 'blocked_host'],
    ['https://www.zhipin.com.evil.example/', 'blocked_host'],
    ['https://evilzhipin.com/', 'blocked_host'],
    ['https://user:secret@www.zhipin.com/', 'invalid_target'],
    ['https://www.zhipin.com:8443/', 'invalid_port'],
    [`https://www.zhipin.com/${'a'.repeat(3000)}`, 'invalid_target'],
  ];
  for (const [url, code] of rejected) {
    const result = validateNavigationUrl(url);
    assert.equal(result.ok, false, `${url} 应拒绝`);
    assert.equal(result.code, code, `${url} 应返回 ${code}`);
  }
});

test('子资源网络范围：只允许公网 HTTPS / WSS', () => {
  for (const url of [
    'https://static.zhipin.com/assets/app.js',
    'https://cdn.example.com/logo.png',
    'wss://ws.example.com/socket',
    'https://8.8.8.8/',
  ]) {
    assert.equal(checkNetworkTarget(url).ok, true, `${url} 应允许`);
  }

  for (const url of [
    'http://static.zhipin.com/assets/app.js',
    'ws://ws.example.com/socket',
    'file:///etc/passwd',
    'https://localhost/',
    'https://192.168.1.1/',
    'https://169.254.169.254/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://[::ffff:127.0.0.1]/',
    'https://[fe80::1]/',
    'https://metadata.google.internal/',
  ]) {
    const result = checkNetworkTarget(url);
    assert.equal(result.ok, false, `${url} 应拦截`);
  }
});

test('动作白名单：拒绝自动投递/发送/脚本/文件/Cookie', () => {
  for (const action of ['status', 'open', 'navigate', 'back', 'forward', 'reload', 'snapshot', 'click', 'type', 'key', 'scroll', 'read', 'close']) {
    const result = normalizeBrowserAction(action === 'navigate' || action === 'open'
      ? { action, url: 'https://www.zhipin.com/' }
      : action === 'click' ? { action, x: 10, y: 10 }
        : action === 'type' ? { action, text: 'hello' }
          : action === 'key' ? { action, key: 'Enter' }
            : action === 'scroll' ? { action, dy: 200 }
              : { action });
    assert.equal(result.ok, true, `${action} 应允许`);
  }

  for (const action of ['apply', 'send', 'message', 'chat', 'login', 'captcha', 'verify', 'script', 'eval', 'execute', 'file', 'upload', 'download', 'readfile', 'writefile', 'cookie', 'cookies', 'api', 'fetch']) {
    const result = normalizeBrowserAction({ action });
    assert.equal(result.ok, false, `${action} 应拒绝`);
    assert.equal(result.code, 'unsupported_action', `${action} 应返回 unsupported_action`);
  }

  assert.equal(normalizeBrowserAction({ action: 'do-something' }).code, 'unknown_action');
});

test('参数校验：未知字段、坐标、文本、按键、滚动', () => {
  const cases = [
    [{ action: 'click', x: 1, y: 1, selector: 'button' }, 'unsupported_field'],
    [{ action: 'read', path: '/etc/passwd' }, 'unsupported_field'],
    [{ action: 'open', executablePath: '/bin/sh' }, 'unsupported_field'],
    [{ action: 'navigate', url: 'https://www.zhipin.com/', script: 'alert(1)' }, 'unsupported_field'],
    [{ action: 'status', dataDir: '/tmp/x' }, 'unsupported_field'],
    [{ action: 'type', text: 'hello', html: '<b>x</b>' }, 'unsupported_field'],
    [{ action: 'click', x: -1, y: 1 }, 'invalid_coordinates'],
    [{ action: 'click', x: Number.NaN, y: 1 }, 'invalid_coordinates'],
    [{ action: 'click', x: null, y: 1 }, 'invalid_coordinates'],
    [{ action: 'click', x: '10', y: 1 }, 'invalid_coordinates'],
    [{ action: 'click', x: 99999, y: 1 }, 'invalid_coordinates'],
    [{ action: 'type', text: '' }, 'invalid_text'],
    [{ action: 'type', text: 'a'.repeat(2001) }, 'invalid_text'],
    [{ action: 'type', text: 'a\nb' }, 'invalid_text'],
    [{ action: 'type', text: 'a\u0007b' }, 'invalid_text'],
    [{ action: 'key', key: 'Control+L' }, 'invalid_key'],
    [{ action: 'key', key: 'F12' }, 'invalid_key'],
    [{ action: 'scroll', dx: 0, dy: 0 }, 'invalid_scroll'],
    [{ action: 'scroll', dy: '200' }, 'invalid_scroll'],
    [{ action: 'scroll', dy: 99999 }, 'invalid_scroll'],
    [{ action: 'scroll', dy: Number.NaN }, 'invalid_scroll'],
    [null, 'invalid_body'],
    [[], 'invalid_body'],
    ['status', 'invalid_body'],
  ];
  for (const [body, code] of cases) {
    const result = normalizeBrowserAction(body);
    assert.equal(result.ok, false, JSON.stringify(body));
    assert.equal(result.code, code, JSON.stringify(body));
  }

  const open = normalizeBrowserAction({ action: 'open' });
  assert.equal(open.ok, true);
  assert.equal(open.url, 'https://www.zhipin.com/');
});

test('离线夹具：BOSS 详情页字段与正文', async () => {
  const raw = await fixture('boss-job.json');
  const result = buildReadResult(raw);

  assert.equal(result.job.platform, 'boss');
  assert.equal(result.job.title, '高级前端工程师');
  assert.equal(result.job.company, '星海科技有限公司');
  assert.equal(result.job.salary, '25-40K·16薪');
  assert.equal(result.job.location, '北京·朝阳区');
  assert.equal(result.job.jobId, '8f3c2a1b9d');
  assert.equal(result.job.hrActive, '在线');
  assert.deepEqual(result.job.welfare, ['五险一金', '周末双休', '年终奖']);
  assert.match(result.job.description, /TypeScript/);
  assert.equal(result.isListPage, false);
  assert.equal(result.listCount, 0, '详情页不应把相关推荐当成列表卡');
  assert.equal(result.loginWall, false);
  assert.equal(result.links.every((link) => link.href.startsWith('https://')), true, '只回传 HTTPS 链接');
  assert.equal(result.links.some((link) => link.href.startsWith('javascript:')), false);
  assert.equal(result.links.some((link) => link.href.includes('127.0.0.1')), false, '内网链接不进入可点击链接列表');
});

test('离线夹具：猎聘列表页识别与官方链接过滤', async () => {
  const raw = await fixture('liepin-list.json');
  const result = buildReadResult(raw);

  assert.equal(result.job.platform, 'liepin');
  assert.equal(result.isListPage, true);
  assert.equal(result.listCount, 3);
  assert.equal(result.listCards.length, 3);
  assert.ok(result.listCards.every((card) => card.url.startsWith('https://www.liepin.com/')));
  assert.equal(result.listCards.some((card) => card.url.includes('/help/')), false);
  assert.equal(result.job.listCardCount, 3);
});

test('离线夹具：登录墙识别', async () => {
  const raw = await fixture('login-wall.json');
  const result = buildReadResult(raw);
  assert.equal(result.loginWall, true);
});

test('jobId 解析：四个平台的常见 URL 形态', () => {
  assert.equal(buildReadResult({ url: 'https://www.zhipin.com/job_detail/abc123.html' }).job.jobId, 'abc123');
  assert.equal(buildReadResult({ url: 'https://www.liepin.com/job/1984773863.shtml' }).job.jobId, '1984773863');
  assert.equal(buildReadResult({ url: 'https://www.liepin.com/a/80379415.shtml' }).job.jobId, '80379415');
  assert.equal(buildReadResult({ url: 'https://www.zhaopin.com/jobdetail/CC123456789J.htm' }).job.jobId, 'CC123456789J');
  assert.equal(buildReadResult({ url: 'https://jobs.51job.com/all/12345678.html' }).job.jobId, '12345678');
  assert.equal(platformIdFromUrl('https://jobs.51job.com/all/12345678.html'), 'job51');
});

test('不自动启动：status/read 不创建 profile，也不加载 Playwright', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bossclaw-web-'));
  try {
    const status = await browserAction({ action: 'status' }, { dataDir: dir });
    assert.equal(status.ok, true);
    assert.equal(status.running, false);
    assert.equal(status.launched, false);
    assert.equal(status.capabilities.autoLaunch, false);
    assert.equal(status.capabilities.autoApply, false);
    assert.equal(status.capabilities.autoMessage, false);
    assert.equal(status.capabilities.captchaBypass, false);
    assert.equal(Object.prototype.hasOwnProperty.call(status, 'data'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(status, 'result'), false);

    const read = await browserAction({ action: 'read' }, { dataDir: dir });
    assert.equal(read.ok, false);
    assert.equal(read.code, 'not_started');

    let profileExists = true;
    try {
      await stat(path.join(dir, 'chromium-profile'));
    } catch {
      profileExists = false;
    }
    assert.equal(profileExists, false, '未点击启动时不得创建 Chromium profile');
  } finally {
    await closeBrowser();
    await rm(dir, { recursive: true, force: true });
  }
});

test('dataDir 只来自HTTP 服务参数，缺失或根目录直接拒绝', async () => {
  const missing = await browserAction({ action: 'status' }, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'missing_data_dir');

  const root = await browserAction({ action: 'status' }, { dataDir: path.parse(process.cwd()).root });
  assert.equal(root.ok, false);
  assert.equal(root.code, 'invalid_data_dir');
});

test('前端入口与 API 接线静态检查', async () => {
  const browserView = await readFile(path.join(here, '..', 'src', 'components', 'BrowserView.tsx'), 'utf8');
  const webView = await readFile(path.join(here, '..', 'src', 'components', 'WebBrowserView.tsx'), 'utf8');
  const server = await readFile(path.join(here, 'browser.mjs'), 'utf8');

  assert.match(browserView, /import\.meta\.env\.MODE === 'web'/);
  assert.match(browserView, /WebBrowserView/);
  assert.ok(
    browserView.indexOf("import.meta.env.MODE === 'web'") < browserView.indexOf("engineMode === 'cloak'"),
    'Web 分支必须先于 cloak 分支',
  );

  assert.match(webView, /\/api\/browser/);
  assert.match(webView, /X-BossClaw/);
  assert.match(webView, /Web 模式不支持自动投递/);
  assert.doesNotMatch(webView, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(webView, /executeJavaScript/);
  assert.doesNotMatch(webView, /action:\s*'(?:apply|send|message|script|eval|upload)'/);

  assert.match(server, /export async function browserAction/);
  assert.match(server, /export async function closeBrowser/);
  assert.match(server, /BOSSCLAW_CHROMIUM/);
  assert.match(server, /X-BossClaw/);
  assert.doesNotMatch(server, /child_process/);
  assert.doesNotMatch(server, /\.readFile\(|\.writeFile\(|\.readdir\(|\.unlink\(/);
  assert.equal(WEB_BROWSER_CAPABILITIES.autoApply, false);
  assert.equal(WEB_BROWSER_CAPABILITIES.autoMessage, false);
  assert.equal(WEB_BROWSER_CAPABILITIES.arbitraryScript, false);
  assert.equal(WEB_BROWSER_CAPABILITIES.arbitraryFileAccess, false);
});
