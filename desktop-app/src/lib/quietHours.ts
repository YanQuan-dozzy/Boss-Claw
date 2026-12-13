// 免打扰时段的纯判定（不依赖 store / window，便于离线回归）。
//
// 为什么单独成模块：跨零点窗口（22:00–08:00）用「小时比大小」写必然出错，
// 而它的失效方式是**静默的** —— 要么半夜照弹、要么白天全静音。放纯函数里用分钟数比较，
// 再由回归脚本把边界（22:00 / 00:00 / 07:59 / 08:00）逐条钉住。
//
// 约定：start === end 视为「未配置」（不可能是 24 小时静音，那等于关掉所有通知）。

/** 'HH:mm' → 当天分钟数；非法输入返回 null（不猜）。 */
export function parseHm(value: unknown): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
}

export interface QuietConfig {
  quietHours?: { enabled?: boolean; start?: string; end?: string };
}

/**
 * 当前时刻是否处于免打扰窗口；endAt = 本次静默期结束时间戳（未静默时为 null）。
 * 跨零点窗口（start > end）按「cur ≥ start 或 cur < end」判定。
 */
export function quietWindow(cfg: QuietConfig | null | undefined, now: number = Date.now()): { active: boolean; endAt: number | null } {
  const q = cfg?.quietHours;
  if (!q?.enabled) return { active: false, endAt: null };
  const start = parseHm(q.start);
  const end = parseHm(q.end);
  if (start === null || end === null || start === end) return { active: false, endAt: null };
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const active = start < end ? cur >= start && cur < end : cur >= start || cur < end;
  if (!active) return { active: false, endAt: null };
  const endToday = new Date(now);
  endToday.setHours(Math.floor(end / 60), end % 60, 0, 0);
  const endAt = cur < end ? endToday.getTime() : endToday.getTime() + 24 * 60 * 60 * 1000;
  return { active: true, endAt };
}
