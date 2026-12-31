// extension-bridge-regression.mjs —— 浏览器扩展本地桥（A1 采集通道）离线回归
//
// 覆盖：
//   1) 默认状态与显式开启（127.0.0.1 随机高位端口起服务）
//   2) 配对码流程：一次性 / 过期 / 试错次数 / 换令牌 / 撤销
//   3) /capture：鉴权、Content-Type、字段校验、清洗、URL 与 标题+公司 去重、采集箱持久化
//   4) 采集箱 ack / remove / clear
//   5) 扩展源码静态红线：只读采集、无提交/写入、权限最小化（无 cookies / <all_urls>）
//
// 运行：node scripts/extension-bridge-regression.mjs

import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { createExtensionBridge, sanitizeCapture, normalizeUrl } = require(join(root, 'electron', 'extensionBridge.cjs'));

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) pass += 1;
  else failures.push(`${name}${detail ? `\n      ${detail}` : ''}`);
}
function eq(a, b, name) {
  check(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'bossclaw-ext-'));
const capturedEvents = [];
const events = [];
let clock = 1_800_000_000_000;
const now = () => clock;

function makeBridge() {
  return createExtensionBridge({
    dir: tmp,
    version: '2.6.5-test',
    now,
    onEvent: (name, payload) => {
      events.push(name);
      if (name === 'captured') capturedEvents.push(payload);
    },
    log: () => {},
  });
}

let bridge = makeBridge();
let status = await bridge.bootstrap();
check('默认关闭', status.enabled === false && status.running === false, JSON.stringify(status));
check('默认无令牌', status.hasToken === false);
check('默认端口 17651', status.configuredPort === 17651);

// ===== 开启 + 端口探测 =====
status = await bridge.setEnabled(true);
check('开启后监听', status.running === true, JSON.stringify(status));
const port = status.port;
const base = `http://127.0.0.1:${port}/ext/v1`;
check('端口合理', port >= 17651 && port <= 17660, `port=${port}`);

async function call(method, path, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h['x-bossclaw-token'] = token;
  let payload;
  if (body !== undefined) {
    if (!h['content-type']) h['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + path, { method, headers: { ...h, connection: 'close' }, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* 204 */ }
  return { code: res.status, json, res };
}

// ===== ping（无需鉴权） =====
{
  const r = await call('GET', '/ping');
  check('ping 200', r.code === 200, `code=${r.code}`);
  check('ping 回 app 名与版本', r.json?.app === 'BossClaw' && r.json?.version === '2.6.5-test', JSON.stringify(r.json));
}

// ===== 未配对时采集必须 401 =====
const sample = {
  url: 'https://www.zhipin.com/job_detail/abc123.html?ka=search_list_1&utm_source=x',
  pageTitle: '高级前端工程师 - BOSS直聘',
  job: {
    title: '高级前端工程师',
    company: '示例科技',
    location: '北京·朝阳区',
    salary: '30-50K·14薪',
    description: '负责 React 组件库与工程化建设，要求熟悉 TypeScript、数据可视化与前端性能优化。',
    platform: 'boss',
  },
  extract: { method: 'heuristic', confidence: 0.82 },
};
{
  const r = await call('POST', '/capture', { body: sample });
  check('无令牌采集被拒 401', r.code === 401 && r.json?.error === 'unauthorized', `${r.code} ${JSON.stringify(r.json)}`);
}

// ===== 配对 =====
const codeInfo = bridge.createPairCode();
check('配对码 8 位', /^[A-Z2-9]{8}$/.test(codeInfo.code), codeInfo.code);
{
  const r = await call('POST', '/pair', { body: { code: 'WRONGXXX' } });
  check('错误配对码 400', r.code === 400 && r.json?.error === 'code_invalid', `${r.code} ${JSON.stringify(r.json)}`);
}
{
  const r = await call('POST', '/pair', { body: { code: codeInfo.code.toLowerCase() } });
  check('正确配对码换令牌（大小写不敏感）', r.code === 200 && typeof r.json?.token === 'string' && r.json.token.length >= 24, `${r.code} ${JSON.stringify(r.json)}`);
  var token = r.json?.token;
}
{
  const r = await call('POST', '/pair', { body: { code: codeInfo.code } });
  check('配对码一次性：复用即失败', r.code === 400 && r.json?.error === 'code_missing', `${r.code} ${JSON.stringify(r.json)}`);
}
{
  // 过期
  const c2 = bridge.createPairCode();
  clock += 5 * 60 * 1000 + 1;
  const r = await call('POST', '/pair', { body: { code: c2.code } });
  check('过期配对码被拒', r.code === 400 && r.json?.error === 'code_expired', `${r.code} ${JSON.stringify(r.json)}`);
  // 试错次数
  const c3 = bridge.createPairCode();
  let last = null;
  for (let i = 0; i < 5; i += 1) last = await call('POST', '/pair', { body: { code: 'BADCODE1' } });
  const c4 = await call('POST', '/pair', { body: { code: c3.code } });
  check('试错 5 次后配对码作废', c4.code === 400 && c4.json?.error === 'code_missing', `${c4.code} ${JSON.stringify(c4.json)} / last=${last?.code}`);
}

// ===== 校验与清洗 =====
{
  const r = await call('POST', '/capture', { token, body: '{}', headers: { 'content-type': 'text/plain' } });
  check('非 JSON Content-Type 415', r.code === 415, `${r.code} ${JSON.stringify(r.json)}`);
}
{
  const r = await call('POST', '/capture', { token, body: { job: { title: '', description: 'x'.repeat(50) }, url: 'https://a.com/1' } });
  check('缺标题 400', r.code === 400 && r.json?.error === 'missing_title', `${r.code} ${JSON.stringify(r.json)}`);
}
{
  const r = await call('POST', '/capture', { token, body: { job: { title: '岗位', description: '太短' }, url: 'https://a.com/1' } });
  check('描述过短 400', r.code === 400 && r.json?.error === 'description_too_short', `${r.code} ${JSON.stringify(r.json)}`);
}
{
  const r = await call('POST', '/capture', { token, body: { job: { title: '岗位', description: 'x'.repeat(30) }, url: 'javascript:alert(1)' } });
  check('非法 URL 400', r.code === 400 && r.json?.error === 'bad_url', `${r.code} ${JSON.stringify(r.json)}`);
}
{
  const bad = sanitizeCapture({ url: 'not a url', job: { title: 'x', description: 'x'.repeat(40) } });
  check('sanitize 拒绝非法 URL', bad.ok === false);
  const longTitle = sanitizeCapture({ url: 'https://a.com/1', job: { title: '标'.repeat(300), description: '描述'.repeat(30), platform: 'weird' } });
  check('标题截断 200', longTitle.ok && longTitle.job.title.length === 200);
  check('非法平台归一为空串', longTitle.ok && longTitle.job.platform === '');
  const injected = sanitizeCapture({ url: 'https://a.com/1', job: { title: '前\u0000端\n工程师', description: '岗位职责：'.repeat(20), platform: 'liepin' } });
  check('控制字符清洗', injected.ok && !injected.job.title.includes('\u0000'));
  check('合法平台保留', injected.ok && injected.job.platform === 'liepin');
}
{
  const n1 = normalizeUrl('HTTPS://WWW.Zhipin.com/job_detail/abc.html?ka=1&utm_source=feed#frag');
  const n2 = normalizeUrl('https://www.zhipin.com/job_detail/abc.html');
  check('URL 归一化去跟踪参数', n1 === n2, `${n1} vs ${n2}`);
}

// ===== 正常采集 + 去重 =====
let capturedId = '';
{
  capturedEvents.length = 0;
  const r = await call('POST', '/capture', { token, body: sample });
  check('正常采集 200', r.code === 200 && r.json?.ok === true && r.json?.duplicate === false, `${r.code} ${JSON.stringify(r.json)}`);
  check('返回 ext- 前缀 id', typeof r.json?.id === 'string' && r.json.id.startsWith('ext-'), r.json?.id);
  check('推送 captured 事件', capturedEvents.length === 1 && capturedEvents[0].job.title === '高级前端工程师');
  capturedId = r.json.id;
}
{
  const variant = JSON.parse(JSON.stringify(sample));
  variant.url = 'https://www.zhipin.com/job_detail/abc123.html?utm_campaign=other';
  const r = await call('POST', '/capture', { token, body: variant });
  check('同 URL（不同跟踪参数）判重', r.code === 200 && r.json?.duplicate === true && r.json?.id === capturedId, JSON.stringify(r.json));
}
{
  const variant = JSON.parse(JSON.stringify(sample));
  variant.url = 'https://www.zhipin.com/job_detail/other.html';
  const r = await call('POST', '/capture', { token, body: variant });
  check('同名同公司但链接不同的岗位独立保存', r.code === 200 && r.json?.duplicate === false && r.json?.id !== capturedId, JSON.stringify(r.json));
  check('独立岗位可单独确认入库', bridge.ackInbox([r.json?.id]).removed === 1);
}
{
  const r = await call('GET', '/status', { token });
  check('status 鉴权后可见 inboxCount=1', r.code === 200 && r.json?.inboxCount === 1, `${r.code} ${JSON.stringify(r.json)}`);
  const r2 = await call('GET', '/status');
  check('status 无令牌 401', r2.code === 401);
}

// ===== 持久化与跨实例恢复 =====
await bridge.stop();
{
  bridge = makeBridge();
  const st = await bridge.bootstrap();
  check('enabled 持久化后自动启动', st.enabled === true && st.running === true, JSON.stringify(st));
  check('令牌持久化', st.hasToken === true && st.tokenPrefix === token.slice(0, 6));
  const inbox = bridge.listInbox();
  check('采集箱持久化', inbox.count === 1 && inbox.items[0].id === capturedId && inbox.items[0].job.company === '示例科技');
  const r = await call('POST', '/capture', { token, body: sample });
  check('重启后旧令牌仍有效（判重）', r.code === 200 && r.json?.duplicate === true, `${r.code} ${JSON.stringify(r.json)}`);
}

// ===== 白名单归一化 =====
{
  const st = bridge.setWhitelist(['https://Jobs.Example.com/campus/apply', 'ZHIPIN.com', 'zhipin.com', '', '  ']);
  eq(st.whitelist, ['jobs.example.com', 'zhipin.com'], '白名单归一化去重（去协议/路径/小写）');
}

// ===== ack / remove / clear =====
{
  const sample2 = JSON.parse(JSON.stringify(sample));
  sample2.job.title = '后端工程师';
  sample2.url = 'https://www.liepin.com/job/999.shtml';
  sample2.job.platform = 'liepin';
  const r = await call('POST', '/capture', { token, body: sample2 });
  check('第二条采集成功', r.code === 200 && r.json?.duplicate === false, `${r.code} ${JSON.stringify(r.json)}`);
  const id2 = r.json.id;
  check('ack 移除已导入条目', bridge.ackInbox([capturedId]).removed === 1 && bridge.listInbox().count === 1);
  check('remove 移除单条', bridge.removeInbox(id2).removed === 1 && bridge.listInbox().count === 0);
  const r3 = await call('POST', '/capture', { token, body: sample });
  check('清空后同岗位可再次采集', r3.code === 200 && r3.json?.duplicate === false);
  check('clear 清空', bridge.clearInbox().removed >= 1 && bridge.listInbox().count === 0);
}

// ===== 撤销令牌 =====
{
  bridge.revokeToken();
  const r = await call('POST', '/capture', { token, body: sample });
  check('撤销后旧令牌 401', r.code === 401, `${r.code} ${JSON.stringify(r.json)}`);
  const st = bridge.status();
  check('撤销后 hasToken=false', st.hasToken === false);
  // 重新配对后恢复
  const c = bridge.createPairCode();
  const pr = await call('POST', '/pair', { body: { code: c.code } });
  check('撤销后可重新配对', pr.code === 200 && pr.json?.token && pr.json.token !== token);
  token = pr.json.token;
  const ok = await call('POST', '/capture', { token, body: sample });
  check('新令牌可用', ok.code === 200 && ok.json?.ok === true);
}

// ===== 匹配参考 /match（只读计算，经 analyze 回调转给渲染层） =====
{
  const r = await call('POST', '/match', { body: { job: { title: '前端', description: '负责 React 开发与性能优化工作，要求三年以上经验。' } } });
  check('无令牌 /match 401', r.code === 401 && r.json?.error === 'unauthorized', `${r.code} ${JSON.stringify(r.json)}`);
  const r2 = await call('POST', '/match', { token, body: { job: { title: '前端', description: '负责 React 开发与性能优化工作，要求三年以上经验。' } } });
  check('未注入 analyze 时 /match 503', r2.code === 503 && r2.json?.error === 'matcher_unavailable', `${r2.code} ${JSON.stringify(r2.json)}`);
}
{
  const dir2 = mkdtempSync(join(tmpdir(), 'bossclaw-extm-'));
  const seen = [];
  const b2 = createExtensionBridge({
    dir: dir2,
    version: 'test',
    now,
    analyze: async (job) => {
      seen.push(job);
      return { ok: true, fitLevel: 'match', fitLabel: '匹配', score: 72 };
    },
    log: () => {},
  });
  const st2 = await b2.setEnabled(true);
  const base2 = `http://127.0.0.1:${st2.port}/ext/v1`;
  const call2 = async (method, path, { tk, body } = {}) => {
    const h = {};
    if (tk) h['x-bossclaw-token'] = tk;
    let payload;
    if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base2 + path, { method, headers: { ...h, connection: 'close' }, body: payload });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    return { code: res.status, json };
  };
  const c = b2.createPairCode();
  const pr = await call2('POST', '/pair', { body: { code: c.code } });
  const tk2 = pr.json?.token;
  check('/match 测试桥配对成功', Boolean(tk2));
  {
    const r = await call2('POST', '/match', { tk: tk2, body: { job: { title: '', description: 'x'.repeat(30) } } });
    check('/match 缺标题 400', r.code === 400 && r.json?.error === 'missing_title', `${r.code} ${JSON.stringify(r.json)}`);
  }
  {
    const r = await call2('POST', '/match', { tk: tk2, body: { job: { title: '前端', description: '太短' } } });
    check('/match 描述过短 400', r.code === 400 && r.json?.error === 'description_too_short', `${r.code} ${JSON.stringify(r.json)}`);
  }
  {
    const r = await call2('POST', '/match', {
      tk: tk2,
      body: {
        job: {
          title: ' 后端工程师 ',
          company: '示例科技',
          location: '上海',
          salary: '25-35K',
          description: '负责服务端开发，要求熟悉 Node.js、PostgreSQL 与分布式系统设计，三年以上经验。',
          platform: 'evil',
          url: 'https://jobs.example.com/1',
        },
      },
    });
    check('/match 200 并回传匹配结果', r.code === 200 && r.json?.ok === true && r.json?.match?.fitLabel === '匹配', `${r.code} ${JSON.stringify(r.json)}`);
    const job = seen[0] || {};
    check('/match 清洗后交给 analyze', job.title === '后端工程师' && job.platform === '' && job.url === 'https://jobs.example.com/1', JSON.stringify(job));
    check('/match 不写入采集箱', b2.listInbox().count === 0);
  }
  {
    const b3 = createExtensionBridge({
      dir: dir2,
      version: 'test',
      now,
      analyze: async () => { throw new Error('boom'); },
      log: () => {},
    });
    const st3 = await b3.bootstrap();
    const r = await fetch(`http://127.0.0.1:${st3.port}/ext/v1/match`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bossclaw-token': tk2, connection: 'close' },
      body: JSON.stringify({ job: { title: '前端', description: '负责 React 开发与性能优化工作，要求三年以上经验。' } }),
    });
    const j = await r.json().catch(() => null);
    check('/match analyze 抛错 500', r.status === 500 && j?.error === 'matcher_failed', `${r.status} ${JSON.stringify(j)}`);
    await b3.stop();
  }
  await b2.stop();
  rmSync(dir2, { recursive: true, force: true });
}

// ===== 关闭 =====
{
  const st = await bridge.setEnabled(false);
  check('关闭后停止监听', st.enabled === false && st.running === false, JSON.stringify(st));
  let failed = false;
  try { await fetch(base + '/ping'); } catch { failed = true; }
  check('关闭后端口不可达', failed === true);
}

// ===== 扩展源码静态红线（存在 extension/ 时检查） =====
const extDir = join(root, 'extension');
if (existsSync(extDir)) {
  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
  check('manifest_version=3', manifest.manifest_version === 3);
  const perms = manifest.permissions || [];
  check('权限不含 cookies', !perms.includes('cookies'), JSON.stringify(perms));
  check('权限不含 webRequest', !perms.includes('webRequest'), JSON.stringify(perms));
  check('权限最小集（storage/activeTab/sidePanel/scripting）', perms.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)), JSON.stringify(perms));
  const hosts = (manifest.host_permissions || []).join(' ');
  check('host_permissions 不含 <all_urls>', !/all_urls|\*:\/\/\*\/\*/.test(hosts), hosts);
  check('host_permissions 只含本机桥', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(h)), hosts);
  const content = readFileSync(join(extDir, 'content.js'), 'utf8');
  check('content.js 不含 form.submit()', !/\.\s*submit\s*\(/.test(content) && !/requestSubmit\s*\(/.test(content));
  check('content.js 不含向页面写入值', !/\.value\s*=(?!=)/.test(content) && !/dispatchEvent\s*\(/.test(content));
  check('content.js 不含 click() 模拟', !/\.click\s*\(/.test(content));
  const bg = readFileSync(join(extDir, 'background.js'), 'utf8');
  check('background 不含自动点击/提交', !/\.submit\s*\(/.test(bg) && !/\.click\s*\(/.test(bg));
  // A2 网申辅助脚本：允许写入字段（仅用户勾选），但绝不提交表单 / 不点击按钮 / 不写受保护字段
  const af = readFileSync(join(extDir, 'autofill.js'), 'utf8');
  check('autofill.js 不含 form.submit / requestSubmit', !/\.\s*submit\s*\(/.test(af) && !/requestSubmit\s*\(/.test(af));
  check('autofill.js 不含模拟点击', !/\.click\s*\(/.test(af));
  check('autofill.js 拦截受保护字段', /protected_field/.test(af) && /'password'/.test(af) && /'file'/.test(af));
  const side2 = readFileSync(join(extDir, 'sidepanel.js'), 'utf8');
  check('侧栏无提交表单调用', !/\.\s*submit\s*\(/.test(side2) && !/requestSubmit\s*\(/.test(side2));
  const files = readdirSync(extDir).filter((f) => f.endsWith('.js'));
  // ai.js 仅允许内置的 AI 服务商预设基址（用户可改）；其余脚本不得出现任何外部地址（无 CDN / 无遥测）
  const aiHosts = /^https?:\/\/(api\.deepseek\.com|api\.openai\.com|dashscope\.aliyuncs\.com|open\.bigmodel\.cn|api\.moonshot\.cn|127\.0\.0\.1|localhost)(\/|:|$)/;
  check('扩展源码无外部 CDN / 遥测地址（ai.js 仅允许内置服务商预设）', files.every((f) => {
    const t = readFileSync(join(extDir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const urls = t.match(/https?:\/\/[^\s'"`)]+/g) || [];
    if (!urls.length) return true;
    if (f !== 'ai.js') return urls.every((u) => /^https?:\/\/(127\.0\.0\.1|localhost)(\/|:|$)/.test(u));
    return urls.every((u) => aiHosts.test(u));
  }));
  check('optional_host_permissions 仅为 http/https 通配（用户按域名授权，无 <all_urls>）',
    Array.isArray(manifest.optional_host_permissions) &&
    manifest.optional_host_permissions.length > 0 &&
    manifest.optional_host_permissions.every((h) => /^https?:\/\/\*\/\*$/.test(h)) &&
    !JSON.stringify(manifest).includes('<all_urls>'));
}

// ===== 收尾 =====
try { await bridge.stop(); } catch {}
rmSync(tmp, { recursive: true, force: true });

console.log(`\n[扩展本地桥回归] 通过 ${pass} 项，失败 ${failures.length} 项`);
if (failures.length) {
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：扩展桥配对/采集/去重/持久化/权限红线');
