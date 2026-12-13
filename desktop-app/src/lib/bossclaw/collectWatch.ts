// src/lib/bossclaw/collectWatch.ts —— 采集动作的「结果核验」（缺陷 D4）
//
// 为什么需要它：真机验收里 `bossclaw collect` 返回 {applied:true, clicked:true}，
// 但 stats.discovered 仍是 956、0 条新增、日志一片空白。点击成功 ≠ 采集发生。
// 这与事故 A5「接口 ok 当发送成功」是同一类错误：只报「动作已发出」，不报「动作产生了什么」。
//
// 判定放在纯函数里：动作发出后等一段窗口，只有指纹（已发现 / 采集任务 / 队列）真的变化才算生效；
// 没变化时把原因从日志里读出来（37 风控 / 登录墙 / 冷却 / 未命中按钮），让失败可归因。

export type CollectFingerprint = { discovered: number; tasks: number; pending: number };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 采集指纹：任一维度变化都说明这一轮确实动了 */
export function collectFingerprintOf(stats: any, taskRunCounts: any, pendingTotal: unknown): CollectFingerprint {
  const discovered = num(stats && (stats as any).discovered);
  const counts = taskRunCounts && typeof taskRunCounts === 'object' ? Object.values(taskRunCounts).reduce<number>((a, b) => a + num(b), 0) : 0;
  return { discovered, tasks: counts, pending: num(pendingTotal) };
}

export function sameFingerprint(a: CollectFingerprint, b: CollectFingerprint): boolean {
  return a.discovered === b.discovered && a.tasks === b.tasks && a.pending === b.pending;
}

const REASON_RULES: Array<{ re: RegExp; reason: string }> = [
  // 37/38 必须带前缀词才算：裸的 3 位数字会和时间戳/编号撞（12:38、id 3812）
  { re: /环境存在异常|风控|(?:code|码|返回|状态)[^0-9]{0,4}3[78]\b/i, reason: '平台风控拦截（code 37/38 环境异常）' },
  { re: /登录|登录墙|扫码|login/i, reason: '未登录 / 登录墙拦截' },
  { re: /验证码|滑块|captcha/i, reason: '验证码 / 人机校验拦截' },
  { re: /冷却|暂停|paused|cooldown/i, reason: '投递冷却期 / 引擎暂停中' },
  { re: /未命中|找不到|no element|按钮/i, reason: '未命中「采集」按钮（当前不在可采集页面）' },
];

/** 从最近的运行日志里读失败原因；读不到就给中性结论（不编造） */
export function reasonFromLogs(logs: Array<{ msg?: string }> | undefined): string {
  const text = (logs || []).map((l) => String((l && l.msg) || '')).join('\n');
  for (const rule of REASON_RULES) if (rule.re.test(text)) return rule.reason;
  return '点击已发出但窗口内无任何采集进展（原因未知：既无新增也无报错日志）';
}

export type CollectVerdict = { effective: boolean; reason: string };

/** before/after 指纹 + 期间日志 → 结论 */
export function judgeCollect(args: {
  before: CollectFingerprint;
  after: CollectFingerprint;
  logs?: Array<{ msg?: string }>;
  waitedMs: number;
}): CollectVerdict {
  if (!sameFingerprint(args.before, args.after)) return { effective: true, reason: '采集已产生进展' };
  return { effective: false, reason: reasonFromLogs(args.logs) + `（等待 ${Math.round(args.waitedMs / 1000)}s）` };
}
