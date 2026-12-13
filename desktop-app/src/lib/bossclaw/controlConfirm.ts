// src/lib/bossclaw/controlConfirm.ts —— 控制桥「显式确认」与审计痕迹的纯逻辑
// ---------------------------------------------------------------------------
// 背景（第23轮用户要求放开）：
//   控制桥原本对所有高危控件（文本含投递/发送/批量/清空/登录…）和 executionMode 一律拒绝，
//   理由是 agent 不该无痕地「自己开全自动再自己发」。用户明确要求把全部功能开给 MCP/CLI 后，
//   折中方案是「显式确认即放行 + 审计留痕」：默认仍拦，带 confirm:true + 非空理由才放行，
//   放行同时写一条审计（随 state.controlAudit 暴露），事后可追溯是谁、为什么越过了默认值。
export type AuditEntry = { at: number; action: string; reason: string; target?: string };

/** 审计环长度上限（state 只暴露最近 20 条，内存最多留 50 条） */
export const AUDIT_KEEP = 50;
export const AUDIT_EXPOSE = 20;
/** 理由最短长度：短于这个值视为「空手套话」，不算显式确认 */
export const MIN_REASON_LEN = 4;

/** confirm 必须为 true（也接受字符串 'true'），且 reason 去空白后不短于 MIN_REASON_LEN。 */
export function confirmedReason(params: any): string | null {
  const ok = params?.confirm === true || params?.confirm === 'true';
  const reason = String(params?.reason ?? '').trim();
  if (!ok || reason.length < MIN_REASON_LEN) return null;
  return reason;
}

/** 追加一条审计并裁剪到 AUDIT_KEEP（返回新数组，便于测试；调用方用返回值覆盖原数组）。 */
export function pushAudit(list: AuditEntry[], entry: AuditEntry): AuditEntry[] {
  const next = list.concat([
    { at: entry.at, action: String(entry.action).slice(0, 60), reason: String(entry.reason).slice(0, 200), target: entry.target ? String(entry.target).slice(0, 120) : undefined },
  ]);
  return next.length > AUDIT_KEEP ? next.slice(next.length - AUDIT_KEEP) : next;
}

/** state 暴露的最近 n 条（默认 20） */
export function sliceRecent(list: AuditEntry[], n = AUDIT_EXPOSE): AuditEntry[] {
  const k = Math.max(0, Math.min(AUDIT_KEEP, Math.floor(n) || AUDIT_EXPOSE));
  return list.slice(Math.max(0, list.length - k));
}
