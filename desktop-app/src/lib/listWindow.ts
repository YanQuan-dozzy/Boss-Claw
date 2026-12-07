// 长列表窗口化（P2-4）—— 让「千级岗位卡片」的首屏只渲染前 N 张
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P2-4）：
//   岗位队列上限可到 1000（`maxJobs` 默认），列表此前是全量 `.map` 直出 ——
//   千张卡片（每张含评分、标签、按钮、Tooltip）一次性挂载，首屏与筛选切换都会明显卡顿。
//
// 为什么是「窗口化 + 自动增量」而不是经典虚拟滚动（**这个取舍必须保留，改之前先读**）：
//   1. 岗位卡片**高度可变**：展开态、错误行、背调标签都会改变高度。虚拟滚动要靠固定/预估行高，
//      高度一变就出现滚动跳动；而 `Workbench` 的卡片高度依赖 AI 分析结果与用户展开状态，不可能稳定；
//   2. **不引入新依赖**：`react-window` / `react-virtuoso` 需要联网安装（本机 registry 需代理），
//      且会把「列表行为」交给第三方版本升级；
//   3. 本项要解决的是「首屏与筛选切换卡」，不是「DOM 永久恒定」：先渲染 20 张，滚到底再增量 20 张，
//      用户不滚就永远只有 20 张 DOM —— 目标达成，且滚动行为与原生一致（不会跳）。
//   若将来真要虚拟滚动，必须先解决「展开态高度测量」，否则不要动这里。
//
// 回归：scripts/list-window-regression.mjs
import type { RefObject } from 'react';

/** 首屏渲染的卡片数（20 张 ≈ 3600px，已超过常见视口 3 屏） */
export const LIST_WINDOW_INITIAL = 20;
/** 每次滚动到底追加的卡片数 */
export const LIST_WINDOW_STEP = 20;

/** 初始窗口大小（不超过总数） */
export function initialCount(total: number, initial: number = LIST_WINDOW_INITIAL): number {
  const t = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const n = Number.isFinite(initial) ? Math.max(0, Math.floor(initial)) : LIST_WINDOW_INITIAL;
  return Math.min(t, n);
}

/** 下一次窗口大小（步进增长，封顶总数；脏输入不会返回负数 / 超过总数） */
export function nextCount(current: number, total: number, step: number = LIST_WINDOW_STEP): number {
  const t = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const c = Number.isFinite(current) ? Math.max(0, Math.floor(current)) : 0;
  const s = Number.isFinite(step) ? Math.max(1, Math.floor(step)) : LIST_WINDOW_STEP;
  return Math.min(t, c + s);
}

/** 取窗口内的元素（不复制整表，浅切已足够：列表项本身是不可变对象） */
export function sliceWindow<T>(items: readonly T[] | null | undefined, count: number): T[] {
  const list = Array.isArray(items) ? items : [];
  const c = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return list.slice(0, Math.min(list.length, c));
}

/** 是否还有未渲染的条目（决定哨兵是否挂载） */
export function hasMore(shown: number, total: number): boolean {
  const t = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const s = Number.isFinite(shown) ? Math.max(0, Math.floor(shown)) : 0;
  return s < t;
}

/** 展示文案：已显示 X / Y */
export function windowLabel(shown: number, total: number): string {
  const t = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const s = Math.min(t, Number.isFinite(shown) ? Math.max(0, Math.floor(shown)) : 0);
  return `已显示 ${s} / ${t}`;
}

/** 窗口化列表的返回值（`useListWindow` 用；单独声明便于测试与复用） */
export interface ListWindowHandle {
  shown: number;
  total: number;
  hasMore: boolean;
  grow: () => void;
  /** 挂在列表末尾：进入可视区（含预加载边距）即自动增量 */
  sentinelRef: RefObject<HTMLDivElement>;
}
