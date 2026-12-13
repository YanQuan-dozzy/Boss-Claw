// 平台登录态检测（渲染进程侧）。
// 以主进程读取 webview 持久化会话（persist:bossclaw）中的各平台鉴权 cookie 为准。
// 候选 cookie 名权威源 = main.cjs `WEBVIEW_AUTH_COOKIE_HINTS`（与 camoufox_server.py
// `PLATFORM_AUTH_COOKIE_HINTS` 双源同步），本文件不再重复枚举。
// 未登录（cookie 缺失/异常）时返回 false / null，供启动自动辅助 / 搜索采集前拦截，
// 以及底部状态栏展示各平台整体登录情况。
import type { JobPlatform } from './bossclaw/platforms';
import { PLATFORM_IDS } from './bossclaw/platforms';

export type PlatformLogins = Record<JobPlatform, boolean | null>;

function emptyLogins(): PlatformLogins {
  return Object.fromEntries(PLATFORM_IDS.map((p) => [p, null])) as PlatformLogins;
}

/**
 * 探测全部平台登录态：返回 BOSS 主登录（loggedIn，供既有拦截逻辑使用）
 * 与逐平台登录表（platforms）。
 * 主进程异常时不抛错，platforms 全为 null（等价「检测中」，与 BOSS 旧口径一致）。
 */
export async function checkAllPlatformsLogin(): Promise<{ loggedIn: boolean; platforms: PlatformLogins }> {
  const platforms = emptyLogins();
  try {
    const fn = window.electron?.bossLogin;
    if (typeof fn !== 'function') return { loggedIn: false, platforms };
    const res = (await fn()) as
      | { loggedIn?: boolean; platforms?: Record<string, boolean> }
      | null
      | undefined;
    if (res?.platforms) {
      for (const id of PLATFORM_IDS) {
        if (typeof res.platforms[id] === 'boolean') platforms[id] = res.platforms[id];
      }
    }
    return { loggedIn: Boolean(res && res.loggedIn), platforms };
  } catch {
    return { loggedIn: false, platforms };
  }
}

/** BOSS 直聘单独登录态（兼容既有调用方：工作台投递前拦截 / 现场复核） */
export async function checkBossLogin(): Promise<boolean> {
  return (await checkAllPlatformsLogin()).loggedIn;
}

/**
 * 登录「可用性」三态（缺陷 D3 / 问题 A3）。
 *
 * `loggedIn` 只说明「本地有凭证」，不说明「服务端还认这个账号、也没把这次会话判成风险环境」。
 * 主进程返回的证据强度分级：
 *   - `logged_in`：cookie 存在 + 未过期 + 近期无 code=31 记录 + （节流后的）只读探针通过
 *   - `login_expired`：cookie 过期 / 最近一次操作被判未登录 → 需要重新扫码
 *   - `risk_control`：服务端明确回风控码（37/38）→ 重扫解决不了，先处理环境（关代理/VPN）
 *   - `logged_out`：没有 wt2
 *   - `unknown`：主进程异常，无法判定（调用方按未登录处理，但不要把原因说成「没登录」）
 */
export interface BossLoginDetail {
  loggedIn: boolean;
  state: 'logged_in' | 'login_expired' | 'risk_control' | 'logged_out' | 'unknown';
  riskCode?: string | number | null;
  riskMessage?: string | null;
  at?: number;
  platforms?: PlatformLogins;
  error?: string;
}

export async function checkBossLoginDetail(): Promise<BossLoginDetail> {
  const fallback: BossLoginDetail = { loggedIn: false, state: 'unknown' };
  try {
    const fn = window.electron?.bossLogin;
    if (typeof fn !== 'function') return fallback;
    const res = (await fn()) as (BossLoginDetail & { platforms?: Record<string, boolean> }) | null | undefined;
    if (!res) return fallback;
    const state = res.state || (res.loggedIn ? 'logged_in' : 'logged_out');
    const platforms = emptyLogins();
    if (res.platforms) {
      for (const id of PLATFORM_IDS) if (typeof res.platforms[id] === 'boolean') platforms[id] = res.platforms[id];
    }
    return {
      loggedIn: Boolean(res.loggedIn),
      state,
      riskCode: res.riskCode ?? null,
      riskMessage: res.riskMessage ?? null,
      at: res.at,
      platforms,
      error: res.error,
    };
  } catch {
    return fallback;
  }
}