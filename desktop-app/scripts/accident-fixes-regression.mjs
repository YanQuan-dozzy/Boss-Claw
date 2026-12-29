// accident-fixes-regression.mjs —— A1~A7 事故级修复的回归断言
//
// 为什么需要它：这七项都来自**真实发生过的事故**（不是风格偏好），而且每一处的失效方式都很安静：
//   A1 出站闸门漏了 → 20+ HR 收到 `[object Object]`（复盘 A2）；
//   A2 相关性闸门漏了 → 拿用户账号给贷款/刷单/陌生会话自动回复（复盘 C1）；
//   A3/A4 登录只看 cookie → 风控态显示「已登录」，投递全失败（复盘 A3，真机 code 37）；
//   A5 点击成功当采集成功 → `{clicked:true}` 但 0 条新增、日志空白（缺陷 D4）；
//   A6 定时投递绕过守卫 → 睡觉时全自动批量发真人（缺陷 D5）；
//   A7 高危控件无确认 → agent 可无痕点「一键投递」并越过 executionMode 护栏。
// 所以本脚本两头都测：①纯判定的正反例；②这些判定**真的接在代码路径上**（只看文件里有没有接线）。
//
// 用法：node scripts/accident-fixes-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

// ===== A1 出站文本闸门（主进程 cjs，可直接 require）=====
const outbound = require(join(root, 'electron/lib/outbound-text.cjs'));
const V = (v) => outbound.validateOutboundText(v);

ok('A1 正常中文回复放行', V('您好，我对贵司的前端岗位很感兴趣，方便沟通下技术栈吗？').ok, JSON.stringify(V('您好，我对贵司的前端岗位很感兴趣，方便沟通下技术栈吗？')));
ok('A1 [object Object] 必须拒', !V('[object Object]').ok && V('[object Object]').code === 'OBJECT_STRINGIFIED');
ok('A1 JSON 文本必须拒', !V('{"text":"您好"}').ok && V('{"text":"您好"}').code === 'JSON_TEXT');
ok('A1 含 undefined 字面量必须拒', !V('您好 undefined 欢迎投递').ok);
ok('A1 未替换模板必须拒', !V('您好 {{name}}，看到您的岗位').ok);
ok('A1 空串必须拒', !V('   ').ok && V('   ').code === 'EMPTY');
ok('A1 超长必须拒', !V('好'.repeat(outbound.MAX_TEXT + 1)).ok);
ok('A1 对象里能取到 text 字段时放行并回写正确文本',
  V({ text: '您好，方便聊下岗位吗？' }).ok && V({ text: '您好，方便聊下岗位吗？' }).text === '您好，方便聊下岗位吗？');
ok('A1 嵌套 { message: { text } } 也能取到（IPC 套壳很常见）',
  V({ message: { text: '您好，想了解下团队规模' } }).ok);
ok('A1 对象里取不到任何文本 → NOT_TEXT，绝不 stringify',
  !V({ foo: 1 }).ok && V({ foo: 1 }).code === 'NOT_TEXT');

// ===== A3/A4 登录探针三态判定 =====
const probe = require(join(root, 'electron/lib/login-probe.cjs'));
ok('A3 code 37 → risk_control', probe.classifyProbe(200, '{"code":37,"message":"您的环境存在异常"}').state === 'risk_control');
ok('A3 code 38 → risk_control', probe.classifyProbe(200, '{"code":38}').state === 'risk_control');
ok('A3 code 31 → login_expired', probe.classifyProbe(200, '{"code":31}').state === 'login_expired');
ok('A3 code 17 → login_expired', probe.classifyProbe(200, '{"code":17}').state === 'login_expired');
ok('A3 HTTP 401 → login_expired', probe.classifyProbe(401, '').state === 'login_expired');
ok('A3 HTTP 200 + code 0 → ok', probe.classifyProbe(200, '{"code":0}').state === 'ok');
ok('A3 无法归类的码 → unknown（宁可不判，不可误判）', probe.classifyProbe(200, '{"code":5}').state === 'unknown');
ok('A4 首次必探', probe.shouldProbe(null) === true);
ok('A4 10 分钟内不重复探（默认 floor）', probe.shouldProbe({ at: Date.now() - 60_000 }) === false);
ok('A4 风控态按 6 小时 floor 节流', probe.shouldProbe({ at: Date.now() - 11 * 60_000 }, probe.RISK_PROBE_FLOOR_MS) === false);
ok('A4 风控原因串可往返（risk_control:37:环境异常）',
  (() => { const r = probe.parseRiskReason(probe.riskStaleReason({ code: 37, message: '环境异常' })); return r && r.code === 37 && r.message === '环境异常'; })());
ok('A4 非风控原因不误判成风控', probe.parseRiskReason('登录 cookie 已过期') === null);

// ===== issue #37：失效标记必须归属到写下它时的那份会话（wt2 指纹）=====
ok('A3 会话指纹：同一 wt2 → 相同且为 16 位', probe.sessionKey('abc') === probe.sessionKey('abc') && probe.sessionKey('abc').length === 16);
ok('A3 会话指纹：换号 / 重登（wt2 变）→ 不同', probe.sessionKey('account-A') !== probe.sessionKey('account-B'));
ok('A3 会话指纹不落明文（不含原 cookie 值）', !probe.sessionKey('wt2-secret-value').includes('wt2-secret-value'));
ok('A3 会话指纹：无 wt2 → 空串', probe.sessionKey('') === '' && probe.sessionKey(null) === '' && probe.sessionKey(undefined) === '');
const sKeyA = probe.sessionKey('account-A-wt2');
const sKeyB = probe.sessionKey('account-B-wt2');
ok('A3 同会话的标记仍然生效', probe.staleApplies({ at: 1, reason: '探针判定登录失效', key: sKeyA }, sKeyA) === true);
ok('A3 换号 / 重登后旧标记不适用（issue #37 根因）', probe.staleApplies({ at: 1, reason: '扫码登录超时，请重试', key: sKeyA }, sKeyB) === false);
ok('A3 旧版无指纹标记不适用（升级后自动作废）', probe.staleApplies({ at: 1, reason: '扫码登录超时，请重试' }, sKeyA) === false);
ok('A3 无当前会话 / 无标记时一律不认', probe.staleApplies({ at: 1, reason: 'x', key: sKeyA }, '') === false && probe.staleApplies(null, sKeyA) === false);

// ===== 纯 TS 逻辑（esbuild 打包后 require）=====
const dir = mkdtempSync(join(tmpdir(), 'bossclaw-accident-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { relevanceGate } from './src/lib/bossclaw/relevance.ts';",
        "export { judgeCollect, collectFingerprintOf, sameFingerprint } from './src/lib/bossclaw/collectWatch.ts';",
        "export { confirmedReason, pushAudit, sliceRecent, AUDIT_KEEP, AUDIT_EXPOSE, MIN_REASON_LEN } from './src/lib/bossclaw/controlConfirm.ts';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const M = require(outfile);

  // A2 相关性闸门
  ok('A2 命中已投递岗位 → 放行', M.relevanceGate({ matched: true, hrMessage: '方便聊聊吗' }).allow === true);
  ok('A2 未匹配默认不放行', M.relevanceGate({ matched: false, hrMessage: '在吗' }).allow === false);
  ok('A2 未匹配 + 用户显式放行 → 允许', M.relevanceGate({ matched: false, hrMessage: '在吗', allowUnmatched: true }).allow === true);
  ok('A2 已匹配但命中刷单话术 → 仍拒（黑产不看是否匹配）',
    M.relevanceGate({ matched: true, hrMessage: '诚招刷单，日结300' }).allow === false);
  ok('A2 已匹配但命中贷款话术 → 仍拒', M.relevanceGate({ matched: true, hrMessage: '无抵押贷款了解一下' }).allow === false);
  ok('A2 空消息不回复', M.relevanceGate({ matched: true, hrMessage: '   ' }).allow === false);

  // A5 采集核验
  const fp1 = M.collectFingerprintOf({ discovered: 956 }, { a: 2, b: 3 }, 70);
  ok('A5 指纹取三个维度', fp1.discovered === 956 && fp1.tasks === 5 && fp1.pending === 70);
  ok('A5 指纹无变化 → 判定未生效', M.judgeCollect({ before: fp1, after: fp1, waitedMs: 60_000 }).effective === false);
  ok('A5 任一维度变化 → 生效',
    M.judgeCollect({ before: fp1, after: { ...fp1, pending: 71 }, waitedMs: 2000 }).effective === true);
  ok('A5 未生效时从日志读出风控原因',
    /风控/.test(M.judgeCollect({ before: fp1, after: fp1, logs: [{ msg: '环境存在异常 code 37' }], waitedMs: 60_000 }).reason));
  ok('A5 未生效且无日志 → 给中性结论，不编造',
    /原因未知/.test(M.judgeCollect({ before: fp1, after: fp1, logs: [], waitedMs: 60_000 }).reason));

  // A7 显式确认 + 审计
  ok('A7 confirm 必须为 true', M.confirmedReason({ confirm: true, reason: '用户在场确认' }) === '用户在场确认');
  ok('A7 字符串 "true" 也接受（命令行/JSON 传参常见）', M.confirmedReason({ confirm: 'true', reason: '用户在场确认' }) === '用户在场确认');
  ok('A7 理由过短视为未确认', M.confirmedReason({ confirm: true, reason: '点' }) === null);
  ok('A7 缺 confirm 直接拒', M.confirmedReason({ reason: '用户在场确认' }) === null);
  let audit = [];
  for (let i = 0; i < M.AUDIT_KEEP + 10; i += 1) audit = M.pushAudit(audit, { at: i, action: 'uiClick', reason: 'r' + i });
  ok('A7 审计环形裁剪到 50 条', audit.length === M.AUDIT_KEEP);
  ok('A7 审计保留最新一条', audit[audit.length - 1].reason === 'r' + (M.AUDIT_KEEP + 9));
  ok('A7 state 只暴露最近 20 条', M.sliceRecent(audit, 20).length === M.AUDIT_EXPOSE);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ===== 接线断言：判定必须真的在路径上（只看文件，不执行）=====
const read = (p) => readFileSync(join(root, p), 'utf8');
const mainSrc = read('electron/main.cjs');
const wvSrc = read('electron/preload/webview.cjs');
ok('A1 内置浏览器投递也接同一闸门（friendAdd / domApply / 预填 / 猎聘）',
  (wvSrc.match(/gateOutboundText\(/g) || []).length >= 4 && /require\('\.\.\/lib\/outbound-text\.cjs'\)/.test(wvSrc));
ok('A1 主进程发送入口接闸门', /validateOutboundText\(/.test(mainSrc) && /outbound text rejected/.test(mainSrc));
ok('A1 按动作取正确的文本字段（send=greeting / chat=replyText / chatWatch=text）',
  /action === 'send' \? 'greeting'/.test(mainSrc) && /payload\.mode === 'reply' \? 'replyText'/.test(mainSrc));
ok('A1 不会把所有招呼语误判成 NOT_TEXT（字段映射存在即证明不是只看 payload.text）',
  !/validateOutboundText\(payload && payload\.text\)/.test(mainSrc));
ok('A3 主进程接入三态与探针', /probeBossAvailability\(/.test(mainSrc) && /state === 'risk_control'/.test(mainSrc));
ok('A3 风控态重探按 6 小时节流', /RISK_PROBE_FLOOR_MS/.test(mainSrc));
// issue #37：标记按会话指纹归属；写入必须带指纹，读取必须校验，不符即清；探针缓存同样绑定会话
ok('A3 失效标记读取时校验会话指纹（不符即清）', /staleApplies\(stale, sessKey\)/.test(mainSrc) && /clearLoginStale\(\);/.test(mainSrc));
ok('A3 失效标记写入全部带会话指纹', (mainSrc.match(/writeLoginStale\([^\n]*sessKey\)/g) || []).length === 3);
ok('A3 探针缓存绑定会话（换号后旧风控节流不沿用）',
  /lastBossProbe && lastBossProbe\.key !== sessKey/.test(mainSrc) && /lastBossProbe = \{ at: Date\.now\(\), result: probe, key: sessKey \}/.test(mainSrc));
const bridgeSecSrc = (() => {
  const a = mainSrc.indexOf("safeHandle('jc:camoufox-call'");
  const b = mainSrc.indexOf('// ===== 托盘常驻', a);
  return a >= 0 && b > a ? mainSrc.slice(a, b) : '';
})();
ok('A3 隐身桥（Camoufox）不再写 / 清内置浏览器的失效标记（issue #37）',
  bridgeSecSrc.length > 0 && !/writeLoginStale\(/.test(bridgeSecSrc) && !/clearLoginStale\(/.test(bridgeSecSrc));
const logoutSecSrc = (() => {
  const a = mainSrc.indexOf("safeHandle('jc:boss-logout'");
  const b = mainSrc.indexOf('// ===== 可信输入通道', a);
  return a >= 0 && b > a ? mainSrc.slice(a, b) : '';
})();
ok('A3 退出 BOSS 登录同时清掉失效标记与探针缓存', logoutSecSrc.length > 0 && /clearLoginStale\(\)/.test(logoutSecSrc) && /lastBossProbe = null/.test(logoutSecSrc));

const storeSrc = read('src/store/useAutoChatStore.ts');
ok('A1 跟聊发送前取真实文本（不再直接透传对象）', /text: watchReplyText/.test(storeSrc) && /asText\(/.test(storeSrc));
ok('A2 跟聊监听接入相关性闸门', /relevanceGate\(/.test(storeSrc) && /chatWatch\?\.replyUnmatched/.test(storeSrc));
ok('A2 默认配置为「只回已投递岗位」', /chatWatch: \{ replyUnmatched: false \}/.test(read('src/lib/bossclaw/defaults.ts')));

const schedSrc = read('src/lib/scheduler.ts');
ok('A6 定时投递先过 checkDeliveryGuards', /checkDeliveryGuards\(/.test(schedSrc));
ok('A6 被守卫拦下后 10 分钟退避（不再每 15s 重试）', /GUARD_BACKOFF_MS/.test(schedSrc) && /guardBlockedUntil/.test(schedSrc));

const rtSrc = read('src/lib/controlRuntime.ts');
ok('A7 uiClick/uiType/uiSubmit 走确认函数', (rtSrc.match(/confirmedReason\(\{ confirm, reason \}\)/g) || []).length >= 3);
ok('A7 放行后写审计', /auditControl\('uiClick'/.test(rtSrc) && /auditControl\('uiType'/.test(rtSrc) && /auditControl\('uiSubmit'/.test(rtSrc));
ok('A7 state 暴露 controlAudit', /controlAudit: sliceRecent\(controlAudit, 20\)/.test(rtSrc));
ok('A5 控制桥新增 collect 动作并核验指纹', /collect: async \(\{ label, waitMs \}\)/.test(rtSrc) && /judgeCollect\(/.test(rtSrc));
ok('A5 schema 与 handler 同步（collect 有 spec）', /collect: \{ action: 'collect'/.test(read('src/lib/controlSchema.ts')));

const wbSrc = read('src/pages/Workbench.tsx');
ok('A3 工作台登录门禁使用三态详情', /checkBossLoginDetail\(/.test(wbSrc) && /setBossRisk\(/.test(wbSrc));
ok('A3 风控态不再提示「重扫码」而是处理环境', /重扫码解决不了 IP 异常/.test(wbSrc));

if (fails.length) {
  console.error(`\n✗ accident-fixes-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ accident-fixes-regression: ${pass} 项全部通过`);
