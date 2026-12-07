// 渲染端通用 hooks 集合。
// 仅做无副作用、可在任意组件复用的工具函数；不包含与 BOSS/业务强耦合的逻辑。
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  getPersistHealthVersion,
  listPersistFailures,
  subscribePersistHealth,
  type PersistFailureInfo,
} from './persistSafe';
import {
  LIST_WINDOW_INITIAL,
  LIST_WINDOW_STEP,
  hasMore as windowHasMore,
  initialCount,
  nextCount,
} from './listWindow';

/**
 * 浅比较两个值是否相等。
 * 用于 useEffect/useMemo 依赖比较，避免对象/数组引用每次都重建造成的多余触发。
 */
export function shallowEqualArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 间隔轮询 hook：返回当前可取消函数与立即触发方法。
 * 用法：
 *   useInterval(async () => { ... }, 15000);
 */
export function useInterval(fn: () => void | Promise<void>, delayMs: number | null, opts?: { immediate?: boolean }): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const immediate = Boolean(opts?.immediate);

  useEffect(() => {
    if (delayMs == null || delayMs <= 0) return undefined;
    let cancelled = false;
    // P30：in-flight 守卫——上一轮回调尚未结束（如网络慢导致心跳请求挂起）时跳过本轮，
    // 避免慢网络下心跳逐次重叠堆积（请求积压 → 卡顿/内存增长）。
    let busy = false;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      if (cancelled || busy) return;
      busy = true;
      // 审查 #31：**必须**有看门狗。原实现只在 `finally` 里解锁 busy，只要有一次回调永不 settle
      // （IPC 无响应、Promise 被吞、await 了一个不会 resolve 的握手），busy 就永久为真 →
      // 该轮询**永久停摆且无任何日志**（表现：心跳/登录态/桥状态再也不刷新）。
      // 看门狗按「3×间隔、下限 10s」超时解锁，并留一条 warn 便于定位。
      const limitMs = Math.max(10_000, delayMs * 3);
      watchdog = setTimeout(() => {
        watchdog = null;
        if (cancelled) return;
        busy = false;
        console.warn(`[useInterval] 回调超过 ${Math.round(limitMs / 1000)}s 未结束，已解锁等待下一轮（防永久停摆）`);
      }, limitMs);
      Promise.resolve(fnRef.current())
        .catch(() => {})
        .finally(() => {
          if (watchdog) {
            clearTimeout(watchdog);
            watchdog = null;
          }
          busy = false;
        });
    };
    if (immediate) run();
    const t = setInterval(run, delayMs);
    return () => {
      cancelled = true;
      clearInterval(t);
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    };
  }, [delayMs, immediate]);
}

/**
 * 通用防抖值：value 在最后一次变化后 delayMs 才更新。
 * 用于把高频变化的 store 字段（logs / pending）降低渲染频率。
 */
export function useDebouncedValue<T>(value: T, delayMs = 100): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

/**
 * 安全的 setTimeout 包装：组件卸载时自动 clearTimeout。
 */
export function useTimeout(fn: () => void, delayMs: number | null): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    if (delayMs == null || delayMs < 0) return undefined;
    const t = setTimeout(() => fnRef.current(), delayMs);
    return () => clearTimeout(t);
  }, [delayMs]);
}

/**
 * 固定化的回调：fn 不会随每次渲染重新创建，但始终能拿到最新的 closure。
 * 适用于需要把回调传给未 useMemo 的子组件、又不想每次 render 都触发的场景。
 */
export function useLatestCallback<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: any[]) => ref.current(...args), []) as unknown as T;
}

/**
 * 简易媒体查询订阅：用于主题跟随等场景。
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mql = window.matchMedia(query);
    const apply = () => setMatches(mql.matches);
    apply();
    mql.addEventListener('change', apply);
    return () => mql.removeEventListener('change', apply);
  }, [query]);
  return matches;
}

/**
 * 单一空对象：用于 useEffect 依赖是对象/函数时的稳定占位。
 */
export const EMPTY: Readonly<Record<string, never>> = Object.freeze({});

/** 无持久化写失败时的稳定空数组（避免订阅方每轮渲染拿到新引用） */
const NO_FAILURES: PersistFailureInfo[] = [];

/**
 * 订阅「本地存储写入失败」状态（issue #10）。
 * 返回当前仍处于失败态的键；成功写入后自动清除（界面告警随之消失）。
 * 用 useSyncExternalStore 而非 zustand：失败状态来自 persist 存储层，不属于任何业务 store。
 */
export function usePersistFailures(): PersistFailureInfo[] {
  const version = useSyncExternalStore(subscribePersistHealth, getPersistHealthVersion, getPersistHealthVersion);
  return useMemo(() => {
    // version 是「外部存储变过」的信号：回调内容不读它，但必须留在依赖里 ——
    // 否则写入失败态更新后列表永远不刷新。显式 void 一下，既满足 exhaustive-deps 也不改行为。
    void version;
    const list = listPersistFailures();
    return list.length > 0 ? list : NO_FAILURES;
  }, [version]);
}

/**
 * 同步执行但防抖的「调用一次」函数：连点按钮只触发最后一次。
 */
export function useDebouncedCallback<T extends (...args: any[]) => any>(fn: T, delayMs = 200): (...args: Parameters<T>) => void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return useCallback((...args: Parameters<T>) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => fnRef.current(...args), delayMs);
  }, [delayMs]);
}

/**
 * 长列表窗口化（P2-4）：首屏只渲染 `initial` 条，滚到底部哨兵处自动追加 `step` 条。
 *
 * @param total    列表总条数
 * @param resetKey 筛选 / 排序 / 展开态等「应该回到第一屏」的键；变化即重置窗口
 *
 * 环境没有 `IntersectionObserver`（老内核 / 测试环境）时不做自动增量，
 * 由调用方渲染的「显示更多」按钮走 `grow()` 兜底 —— 功能不依赖某个 API 是否存在。
 */
export function useListWindow(
  total: number,
  resetKey: string | number,
  initial: number = LIST_WINDOW_INITIAL,
  step: number = LIST_WINDOW_STEP
) {
  const [count, setCount] = useState(() => initialCount(total, initial));
  // 筛选 / 排序 / 展开态变化 → 回到第一屏（否则筛完只剩 3 条却仍记着 200 的窗口）
  useEffect(() => {
    setCount(initialCount(total, initial));
    // total 不进依赖：新增岗位不该把用户正在滚的位置打回顶部
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, initial]);

  const grow = useCallback(() => setCount((c) => nextCount(c, total, step)), [total, step]);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !windowHasMore(count, total)) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setCount((c) => nextCount(c, total, step));
      },
      // 预加载边距：离底部还有 600px 就开始追加，滚动手感上没有「等待」
      { rootMargin: '600px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [count, total, step]);

  return {
    shown: Math.min(count, Math.max(0, total)),
    total: Math.max(0, total),
    hasMore: windowHasMore(count, total),
    grow,
    sentinelRef,
  };
}
