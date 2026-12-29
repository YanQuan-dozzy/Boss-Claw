// electron/lib/login-probe.cjs —— 登录「可用性」探针的纯判定（缺陷 D3）
//
// 为什么需要它：wt2 cookie 存在且未过期，只说明「本地有凭证」，不说明「服务端还认这个账号、
// 也没有把这次会话判成风险环境」。真机验收里就出现了这种状态：
//   cookie 齐全（wt2 89B / zp_at 44B / __zp_stoken__ 467B）→ 三态判定 logged_in=true，
//   而 BOSS 官方接口一律返回 code 37「您的环境存在异常」，采集 0 条、投递不可能成功。
// 状态栏说「已登录」而实际不可用，等于把「需要人工处理风控」误报成「你已经准备好了」。
//
// 本模块只做纯判定（不联网、不读文件），联网与落盘在 main.cjs；这样判定逻辑可被 node 直接单测。

/** 探针走哪条接口：与采集同一族（joblist），风控码才会在该接口上暴露 */
const BOSS_PROBE_URL =
  'https://www.zhipin.com/wapi/zpgeek/search/joblist.json?scene=1&query=&city=101280600&page=1&pageSize=1';

/** 多久探一次（避免每次登录检测都打接口，风控环境下频繁请求会加重风险） */
const PROBE_FLOOR_MS = 10 * 60 * 1000;

/**
 * 命中风控后的重探间隔：6 小时。
 * 用户明确要求：风控状态下每 10 分钟再打一次 BOSS 接口，等于被警告了还在敲门，
 * 会把「环境异常」继续推向「账户异常行为」。风控期间只允许低频确认是否解封。
 */
const RISK_PROBE_FLOOR_MS = 6 * 60 * 60 * 1000;

/** 只认证据强的风控码；其它码归类 unknown，不改状态（宁可不判，不可误判） */
function classifyProbe(httpStatus, bodyText) {
  const s = Number(httpStatus) || 0;
  let parsed = null;
  try { parsed = typeof bodyText === 'string' ? JSON.parse(bodyText) : bodyText; } catch { parsed = null; }
  const code = parsed && typeof parsed === 'object' ? Number(parsed.code) : NaN;
  const message = parsed && typeof parsed === 'object' ? String(parsed.message || '') : '';
  if (code === 37 || code === 38) {
    return { state: 'risk_control', code, message: message || '环境存在异常', evidence: 'body.code' };
  }
  if (code === 17 || code === 31) {
    return { state: 'login_expired', code, message: message || '登录态失效', evidence: 'body.code' };
  }
  if (s === 401 || s === 403) {
    return { state: 'login_expired', code: s, message: message || `HTTP ${s}`, evidence: 'http.status' };
  }
  if (s >= 200 && s < 300 && code === 0) {
    return { state: 'ok', code, message, evidence: 'body.code' };
  }
  return { state: 'unknown', code: Number.isFinite(code) ? code : null, message, evidence: 'unclassified' };
}

/** 是否该发起探针：首次必探；之后按 floor 节流（风控态传 RISK_PROBE_FLOOR_MS，拉长到 6 小时） */
function shouldProbe(lastProbe, floorMs) {
  const at = Number(lastProbe && lastProbe.at) || 0;
  if (!at) return true;
  const floor = Number(floorMs) > 0 ? Number(floorMs) : PROBE_FLOOR_MS;
  return Date.now() - at >= floor;
}

/** stale 文件里的原因串：`risk_control:37:环境存在异常` */
function riskStaleReason(result) {
  return `risk_control:${result && result.code != null ? result.code : ''}:${(result && result.message) || ''}`;
}

/** 从 stale 文件原因串里读回风控码；非风控原因返回 null */
function parseRiskReason(reason) {
  const s = String(reason || '');
  if (!s.startsWith('risk_control:')) return null;
  const rest = s.slice('risk_control:'.length);
  const i = rest.indexOf(':');
  const code = i >= 0 ? Number(rest.slice(0, i)) : NaN;
  return { code: Number.isFinite(code) ? code : null, message: i >= 0 ? rest.slice(i + 1) : rest };
}

// ===== 失效标记的会话归属（issue #37）=====
// login-stale.json 记的是「某一次登录态失效/风控」的结论，它只对**写下结论时的那份会话**有效。
// 旧实现只存 { at, reason }，是全局单例：换号 / 重新登录（wt2 已换新值）后旧标记仍在，
// 于是刚登录的新账号永远被判 login_expired，按提示重登也恢复不了。
// 现在给标记绑定「会话指纹」（当前 wt2 的哈希，不落明文），读取时指纹对不上就作废。
const crypto = require('node:crypto');

/** 会话指纹：wt2 的 sha256 前 16 位；无 wt2 返回 '' */
function sessionKey(wt2Value) {
  const v = String(wt2Value || '');
  if (!v) return '';
  return crypto.createHash('sha256').update(v).digest('hex').slice(0, 16);
}

/**
 * 标记是否仍适用于当前会话：
 *   - 有指纹且与当前一致 → 适用（同一账号同一会话）；
 *   - 指纹不一致 → 不适用（已换号 / 已重新登录）；
 *   - 缺指纹（旧版落盘的标记）或当前无会话 → 不适用（无法归属，一律不认）。
 */
function staleApplies(stale, key) {
  if (!stale) return false;
  const recorded = String(stale.key || '');
  const current = String(key || '');
  if (!recorded || !current) return false;
  return recorded === current;
}

module.exports = {
  BOSS_PROBE_URL, PROBE_FLOOR_MS, RISK_PROBE_FLOOR_MS,
  classifyProbe, shouldProbe, riskStaleReason, parseRiskReason,
  sessionKey, staleApplies,
};
