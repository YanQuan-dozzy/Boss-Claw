// 全局定时任务调度器（模块级单例）
// ---------------------------------------------------------
// 判据「什么时候该触发」在主进程（electron/scheduleTimer.cjs，15s 心跳 + 窗口/星期判据 +
// 错过补触发）：窗口隐藏到托盘、系统休眠、渲染层被节流都不再让目标时刻丢失。
// 本文件只做两件事：①把任务快照同步给主进程；②收到 jc:schedule-fire 后**执行动作**，
// 并把结果回执给主进程（fired=false 时主进程撤销记账，窗口内允许重试）。
// 没有主进程通道时（旧 preload / 单测）退回下面的本地 tick，行为与改造前一致。
//
// 动作语义（两种模式共用）：
//   deliver → useAutoChatStore.start(scope)（按条目平台范围/单轮上限，内部保留冷却/每日上限/
//             首条验收/风控等安全守卫；引擎已在运行则跳过本次触发）
//   collect → useScheduleStore.setCollectRequest({platforms})（由常驻工作台组件按平台消费触发采集）
//   backup  → 调本地备份写盘（无备份目录则跳过并记日志）
import { useAutoChatStore } from '@/store/useAutoChatStore';
import { useScheduleStore } from '@/store/useScheduleStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useDataStore } from '@/store/useDataStore';
import { checkDeliveryGuards } from './bossclaw/safety';
import { getBackupDir, writeLocalBackup } from './localBackup';
import { platformLabel } from './bossclaw/platforms';
import type { ScheduleEntry } from '@/store/useScheduleStore';
import type { JobPlatform } from '@/lib/bossclaw/types';
import { notifyScheduleEvent } from '@/lib/notify';

const TICK_MS = 15_000;
const GRACE_MS = 90_000; // 目标时刻后的容差窗口（应对节流/半分延迟）
let started = false;
// 保存 interval 句柄，支持 stop（此前 setInterval 返回值被丢弃，测试/重置场景定时器持续累积）
let tickTimer: ReturnType<typeof setInterval> | null = null;
/** M-33：正在执行中的定时任务 id（防止异步动作进行期间重复进入同一目标时刻） */
const pendingRun = new Set<string>();
/**
 * 缺陷 D-4：守卫拦截是**确定性**结论（冷却期 / 非活跃时段 / 日上限 / 首条验收未完成），
 * 15s 心跳在 90s 容差窗口内会重试 6 次，每次都必然被同样拦下 → 同一触发刷 6 条 warn。
 * 给被守卫拦下的条目加 10 分钟退避：退避期内 tick 直接跳过、不再写日志。
 * 瞬态原因（已有批量沟通在运行）**不退避**，仍需在窗口内重试。
 */
const GUARD_BACKOFF_MS = 10 * 60_000;
const guardBlockedUntil = new Map<string, number>();

function parseMinute(t: string): number {
  const m = String(t || '').match(/^(\d{1,2}):(\d{1,2})/);
  if (!m) return -1;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return -1;
  return h * 60 + min;
}

/** 某日 0 点 epoch + 指定当日分钟 → 目标时刻绝对毫秒 */
function targetMsForMinute(day: Date, minuteOfDay: number): number {
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  return dayStart + minuteOfDay * 60_000;
}

function weekdayMatches(entry: ScheduleEntry, day: Date): boolean {
  if (!entry.daysOfWeek || entry.daysOfWeek.length === 0) return true; // 空=每天
  const todayW = day.getDay(); // 0=周日…6=周六
  return entry.daysOfWeek.includes(todayW);
}

/** 条目的目标平台：空/缺省 = undefined（引擎按全部已启用平台处理） */
function targetPlatforms(entry: ScheduleEntry): JobPlatform[] | undefined {
  return Array.isArray(entry.platforms) && entry.platforms.length > 0 ? entry.platforms : undefined;
}

function platformText(platforms?: JobPlatform[]): string {
  if (!platforms || platforms.length === 0) return '全部启用平台';
  return platforms.map((p) => platformLabel(p)).join('/');
}

/**
 * 执行一条定时任务动作。
 * 返回 true = **本次真的触发了动作**（用于决定是否记账 lastRunStamp）；false = 本次被跳过。
 * M-33：原实现无返回值，调用方无条件先写 lastRunStamp —— 被跳过（如已有批量沟通在跑）的当日定时投递
 * 会因「本目标时刻已记账」而不再重触发，日志却称「将于下一个触发时刻再次尝试」，属静默丢单。
 */
async function fireAction(entry: ScheduleEntry): Promise<boolean> {
  const store = useScheduleStore.getState();
  switch (entry.action) {
    case 'deliver': {
      // 引擎为模块级单例，跨页后台运行；若已有批量沟通（含手动启动）在运行则跳过本次触发，
      // 避免两条 run 争抢岗位（start() 内部 busy 互斥也会静默丢弃，这里显式留痕）。
      if (useAutoChatStore.getState().chatRunning) {
        useRuntimeLogsStore.getState().addChatLog({
          level: 'warn',
          stage: 'system',
          msg: `⏰ 定时任务「${entry.name}」触发但已有批量沟通在运行，本次触发已跳过（将于本触发窗口内再次尝试）。`,
        });
        return false;
      }
      // ── 缺陷 D5：定时投递是**第 5 条**投递路径，此前绕过了唯一的 checkDeliveryGuards ──
      // 后果：executionMode=auto 但没有 autoConsentAt、或处在冷却期 / 活跃时段外时，定时任务照常
      // start() —— 用户睡觉时批量发给真人。守卫统一收口在此：被拦下只记 warn 并跳过本次
      // （不记账 lastRunStamp，下一个触发窗口才会再试，避免 15s 心跳反复重试）。
      const gate = checkDeliveryGuards(
        useSettingsStore.getState().config,
        (targetPlatforms(entry) ?? [])[0] ?? 'boss',
        useDataStore.getState().pending,
      );
      if (!gate.ok) {
        guardBlockedUntil.set(entry.id, Date.now() + GUARD_BACKOFF_MS);
        useRuntimeLogsStore.getState().addChatLog({
          level: 'warn',
          stage: 'system',
          msg: `⏰ 定时任务「${entry.name}」触发被投递守卫拦下（${gate.kind}）：${gate.msg}（${Math.round(GUARD_BACKOFF_MS / 60000)} 分钟内不再重试）`,
        });
        return false;
      }
      guardBlockedUntil.delete(entry.id);
      const maxCount = Math.max(0, Number(entry.limitPerRun) || 0);
      useAutoChatStore.getState().start({
        platforms: targetPlatforms(entry),
        maxCount: maxCount > 0 ? maxCount : undefined,
      });
      useRuntimeLogsStore.getState().addChatLog({
        level: 'info',
        stage: 'system',
        msg: `⏰ 定时任务「${entry.name}」触发：已启动批量自动投递（平台：${platformText(targetPlatforms(entry))}${maxCount > 0 ? `；本次上限 ${maxCount} 条` : ''}）。`,
      });
      notifyScheduleEvent('定时任务已触发：自动投递', `「${entry.name}」已开始批量投递（平台：${platformText(targetPlatforms(entry))}）。`);
      return true;
    }
    case 'collect': {
      // 置位采集请求（携带目标平台），由常驻工作台组件消费（跨页可触发）
      store.setCollectRequest({ platforms: targetPlatforms(entry) });
      useRuntimeLogsStore.getState().addChatLog({
        level: 'info',
        stage: 'system',
        msg: `⏰ 定时任务「${entry.name}」触发：已请求搜索采集（平台：${platformText(targetPlatforms(entry))}）。`,
      });
      notifyScheduleEvent('定时任务已触发：搜索采集', `「${entry.name}」已请求采集（平台：${platformText(targetPlatforms(entry))}）。`);
      return true;
    }
    case 'backup': {
      const dir = await getBackupDir();
      if (!dir) {
        useRuntimeLogsStore.getState().addLog('warn', `定时备份「${entry.name}」触发但未设置本地备份目录，已跳过`);
        return false;
      }
      const r = await writeLocalBackup();
      if (r.wrote) {
        useRuntimeLogsStore.getState().addLog('success', `定时备份「${entry.name}」已写入本地备份（${dir}）`);
        notifyScheduleEvent('定时任务已完成：本地备份', `「${entry.name}」已写入 ${dir}`);
      } else {
        useRuntimeLogsStore.getState().addLog('info', `定时备份「${entry.name}」：内容未变化，未重写文件`);
      }
      return true;
    }
    default:
      return false;
  }
}

function tick(): void {
  try {
    const s = useScheduleStore.getState();
    if (!s.entries) return;
    const now = new Date();
    for (const entry of s.entries) {
      try {
        if (!entry.enabled) continue;
        const targetMinute = parseMinute(entry.time);
        if (targetMinute < 0) continue;
        if (!weekdayMatches(entry, now)) continue;
        const targetMs = targetMsForMinute(now, targetMinute);
        // 落在容差窗口内即触发（不再额外要求「当前分钟 == 设定分钟」，见文件头注释）；
        // 窗口之外（含应用启动时的历史目标时刻）一律跳过，不做补触发。
        if (now.getTime() < targetMs || now.getTime() >= targetMs + GRACE_MS) continue;
        if (entry.lastRunStamp === targetMs) continue; // 已在本目标时刻触发过 → 去重
        // M-33：改为「真正触发后才记账 lastRunStamp」。
        // 用模块级 pendingRun 防止异步动作进行期间重复进入（替代原「先记账」的互斥作用）。
        if (pendingRun.has(entry.id)) continue;
        // 处于守卫退避期 → 直接跳过（不写日志、不记账），避免同一触发每 15s 重复刷屏。
        if ((guardBlockedUntil.get(entry.id) ?? 0) > Date.now()) continue;
        pendingRun.add(entry.id);
        // 单条触发异常不得影响其余条目与整个间隔循环（网络/备份失败等）
        void fireAction(entry)
          .then((fired) => {
            if (fired) useScheduleStore.getState().markRun(entry.id, targetMs);
          })
          .catch((e: unknown) => {
            useRuntimeLogsStore.getState().addLog('error', `定时任务「${entry.name}」执行异常：${e instanceof Error ? e.message : String(e)}`);
          })
          .finally(() => pendingRun.delete(entry.id));
      } catch (e: unknown) {
        useRuntimeLogsStore.getState().addLog('error', `定时任务「${entry.name}」处理异常：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e: unknown) {
    useRuntimeLogsStore.getState().addLog('error', `定时任务调度心跳异常：${e instanceof Error ? e.message : String(e)}`);
  }
}

/* ============================ 判据来源：主进程优先 ============================ */
// 判据已下沉主进程（electron/scheduleTimer.cjs）：窗口隐藏到托盘、系统休眠、渲染层被节流
// 都不影响「到点」这件事；主进程只发事件，动作仍在这里执行（需要 webview / 引擎 / 队列）。
// 没有主进程通道时（旧版本 preload / 浏览器直开 / 单测）退回本地 tick，行为与改造前一致。
type ScheduleBridge = {
  scheduleSync?: (entries: Array<{ id: string; enabled: boolean; time: string; daysOfWeek?: number[] }>) => void;
  scheduleFired?: (payload: { entryId: string; targetMs: number; fired: boolean }) => void;
  onScheduleFire?: (cb: (payload: { entryId?: string; targetMs?: number; catchUp?: boolean }) => void) => (() => void);
};

function bridge(): ScheduleBridge | undefined {
  return (typeof window !== 'undefined' ? (window.electron as unknown as ScheduleBridge | undefined) : undefined);
}

let unsubscribeStore: (() => void) | null = null;
let offFire: (() => void) | null = null;
let lastSyncKey = '';

/** 同步任务快照（只带判据字段；动作参数留在渲染层） */
function syncSnapshot(): void {
  const api = bridge();
  if (!api?.scheduleSync) return;
  const entries = useScheduleStore.getState().entries || [];
  const snapshot = entries.map((e) => ({
    id: e.id,
    enabled: Boolean(e.enabled),
    time: String(e.time || ''),
    daysOfWeek: Array.isArray(e.daysOfWeek) ? e.daysOfWeek : [],
  }));
  const key = JSON.stringify(snapshot);
  if (key === lastSyncKey) return; // 只有判据字段变了才发，避免每次 store 变动都打 IPC
  lastSyncKey = key;
  try { api.scheduleSync(snapshot); } catch { /* 主进程未就绪时忽略，下次变更再同步 */ }
}

/** 主进程派发到点事件 → 走原有 fireAction → 回执（fired=false 让主进程撤销记账） */
async function handleRemoteFire(payload: { entryId?: string; targetMs?: number; catchUp?: boolean }): Promise<void> {
  const id = String(payload?.entryId || '');
  const targetMs = Number(payload?.targetMs) || 0;
  if (!id || !targetMs) return;
  const ack = (fired: boolean) => {
    try { bridge()?.scheduleFired?.({ entryId: id, targetMs, fired }); } catch { /* 回执失败不重试 */ }
  };
  const entries = useScheduleStore.getState().entries || [];
  const entry = entries.find((e) => e.id === id);
  // 任务已被删除 / 停用：按「已处理」记账，避免主进程反复派发
  if (!entry || !entry.enabled) { ack(true); return; }
  if (entry.lastRunStamp === targetMs) { ack(true); return; }
  // 上一次触发还在执行中：让主进程撤销记账，窗口内自然重试
  if (pendingRun.has(id)) { ack(false); return; }
  // 守卫退避期（被拦过）：本轮不再试，按已处理记账（退避 10 分钟后再由新窗口触发）
  if ((guardBlockedUntil.get(id) ?? 0) > Date.now()) { ack(true); return; }

  if (payload.catchUp) {
    const late = Math.max(0, Math.round((Date.now() - targetMs) / 60_000));
    useRuntimeLogsStore.getState().addChatLog({
      level: 'warn',
      stage: 'system',
      msg: `⏰ 定时任务「${entry.name}」补触发：应用上次在线时错过了该目标时刻（已过 ${late} 分钟），现补跑一次。`,
    });
  }

  pendingRun.add(id);
  try {
    const fired = await fireAction(entry);
    if (fired) useScheduleStore.getState().markRun(id, targetMs);
    ack(fired);
  } catch (e: unknown) {
    useRuntimeLogsStore.getState().addLog('error', `定时任务「${entry.name}」执行异常：${e instanceof Error ? e.message : String(e)}`);
    ack(false);
  } finally {
    pendingRun.delete(id);
  }
}

/** 启动定时任务调度器（幂等）；应用启动时调用一次。返回 stop 函数（测试/重置用；重复调用返回空函数）。 */
export function startScheduler(): () => void {
  if (started) return () => {};
  started = true;
  const api = bridge();
  if (api?.scheduleSync && api?.onScheduleFire) {
    // 主进程判据模式：不再本地 setInterval（避免两套判据各触发一次）
    syncSnapshot();
    unsubscribeStore = useScheduleStore.subscribe(() => syncSnapshot());
    offFire = api.onScheduleFire((payload) => { void handleRemoteFire(payload); });
    return stopScheduler;
  }
  // 降级：没有主进程通道时用本地 tick（行为与改造前一致）
  tick();
  tickTimer = setInterval(tick, TICK_MS);
  return stopScheduler;
}

/** 停止定时任务调度器（幂等）。 */
export function stopScheduler(): void {
  if (!started) return;
  started = false;
  if (unsubscribeStore) { unsubscribeStore(); unsubscribeStore = null; }
  if (offFire) { offFire(); offFire = null; }
  lastSyncKey = '';
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}
