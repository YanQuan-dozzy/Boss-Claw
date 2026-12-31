// 工作台「搜索 / 组合筛选 / 排序」的纯逻辑层。
//
// 为什么单独成模块：这层直接决定「用户看到的岗位变少了」是不是自己造成的，
// 一旦写进 3500 行的 Workbench.tsx，就只能靠手点验证 —— 而筛选最容易出的是
// **静默丢数据**（多词查询里一个词不匹配就全灭、城市名带「市」就筛不到）。
// 所以这里只放纯函数，回归脚本 `workbench-filter-regression.mjs` 逐条断言。
//
// 口径（与页面上 Tab 的语义保持一致）：
//   · 搜索：空格分隔多关键词，全部命中才算匹配。可跨岗位信息、JD、福利和备注命中。
//     不做正则、不查全库 —— 只对当前 Tab 已加载的数组做内存过滤。
//   · 排序：'smart' = 保持入参顺序（reorder 由 priority.rerankPending 决定，本层不重排）；
//     其余三种都是**稳定排序**（同值时保留智能顺序），避免同一分数下卡片乱跳。
//   · 星标 / 备注只影响本地展示，不参与任何 AI 判定，也不进统计。

import type { JobPlatform, PendingItem } from './types';
import { jobMonthlySalaryFloor } from './jobMatch';
import { isExternalPending } from './extensionCapture';
import { today } from './defaults';

export interface WbFilter {
  /** 搜索词（空格分隔多关键词，AND 关系） */
  query?: string;
  /** 平台筛选；'all' 或省略 = 不限 */
  platform?: JobPlatform | 'extension' | 'extension-applied' | 'extension-due' | 'all';
  calendarDay?: string;
  /** 城市筛选；'' / 省略 = 不限 */
  city?: string;
  /** 只看星标 */
  onlyStarred?: boolean;
  /** 最低匹配分（0 / 省略 = 不限） */
  minScore?: number;
}

export type WbSortKey = 'smart' | 'newest' | 'salary' | 'score';

export const WB_SORT_OPTIONS: { value: WbSortKey; label: string }[] = [
  { value: 'smart', label: '智能排序' },
  { value: 'newest', label: '最新采集' },
  { value: 'salary', label: '薪资从高到低' },
  { value: 'score', label: '匹配分从高到低' },
];

/** 拆分搜索词：去空白、去重、统一小写（大小写不敏感匹配）。 */
export function parseQuery(query?: string | null): string[] {
  const raw = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return [...new Set(raw)];
}

/** 只使用岗位本身和用户备注，不搜索匹配结论和简历。 */
function searchCorpus(p: PendingItem): string {
  return [
    p.job?.title,
    p.job?.company,
    p.job?.recruiterName,
    p.job?.location,
    p.job?.salary,
    p.job?.welfare,
    p.job?.description,
    p.userNote,
    p.externalHistory?.map(e => e.text).join(' '),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

export function matchesQuery(p: PendingItem, tokens: string[]): boolean {
  if (!tokens.length) return true;
  const corpus = searchCorpus(p);
  return tokens.every((t) => corpus.includes(t));
}

/**
 * 从岗位地点里取「城市」用于归组：「北京·朝阳区」→ 北京、「上海-浦东新区」→ 上海、
 * 「深圳市南山区」→ 深圳。只做展示归组，不参与过滤判定（过滤仍用整串匹配）。
 */
export function cityOf(location?: string | null): string {
  const s = String(location || '').trim();
  if (!s) return '';
  const head = s.split(/[·•|/,，\-—\s（(]/).filter(Boolean)[0] || '';
  if (!head) return '';
  // 「深圳市南山区」「北京市海淀区」这类没有分隔符的写法：截到第一个「市」为止
  const cityMatch = head.match(/^(.{2,4}?)市/);
  if (cityMatch) return cityMatch[1];
  return head;
}

/** 城市下拉选项（按出现次数降序，同次数按名称），空城市归入「其他」。 */
export function cityOptions(list: PendingItem[]): { value: string; label: string; count: number }[] {
  const map = new Map<string, number>();
  for (const p of list) {
    const c = cityOf(p.job?.location);
    if (!c) continue;
    map.set(c, (map.get(c) || 0) + 1);
  }
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .map(([value, count]) => ({ value, label: value, count }));
}

function scoreOf(p: PendingItem): number {
  const s = Number(p.analysis?.score);
  return Number.isFinite(s) ? s : -1;
}

/** 组合筛选：所有条件是 AND 关系；未设置的条件下不参与判定。 */
export function filterJobs(list: PendingItem[], f: WbFilter = {}): PendingItem[] {
  const tokens = parseQuery(f.query);
  const platform = f.platform && f.platform !== 'all' ? f.platform : '';
  const city = String(f.city || '').trim();
  const minScore = Number(f.minScore) || 0;
  if (!tokens.length && !platform && !city && !f.onlyStarred && minScore <= 0) return list;
  return list.filter((p) => {
    if (platform === 'extension' || platform === 'extension-applied' || platform === 'extension-due') {
      if (!isExternalPending(p)) return false;
      if (platform === 'extension-applied' && (!p.externalAppliedAt || p.status === 'ignored')) return false;
      if (platform === 'extension-due' && (p.status === 'ignored' || !p.externalFollowUp ||
          p.externalFollowUp > (f.calendarDay || today()))) return false;
    } else if (platform && (p.job?.platform || (isExternalPending(p) ? '' : 'boss')) !== platform) return false;
    if (city && cityOf(p.job?.location) !== city) return false;
    if (f.onlyStarred && !p.starred) return false;
    if (minScore > 0 && scoreOf(p) < minScore) return false;
    return matchesQuery(p, tokens);
  });
}

/**
 * 排序：稳定排序（JS 的 Array#sort 自 ES2019 起保证稳定），
 * 'smart' 原样返回，其它键按「键降序 → 原顺序」排列。
 * 薪资取月薪下限（`jobMonthlySalaryFloor`），解析不出的岗位排到最后 —— 不假装它们是 0 元。
 */
export function sortJobs(list: PendingItem[], key: WbSortKey = 'smart'): PendingItem[] {
  if (key === 'smart') return list;
  const at = (p: PendingItem): number => {
    if (key === 'newest') return Number(p.createdAt) || 0;
    if (key === 'score') return scoreOf(p);
    const s = jobMonthlySalaryFloor(p.job);
    return Number.isFinite(s as number) && (s as number) > 0 ? (s as number) : -1;
  };
  return [...list].sort((a, b) => at(b) - at(a));
}

/** 批量操作：过滤掉不在当前列表里的 id，避免把已删除/已换 Tab 的选择带过去。 */
export function pickExistingIds(list: PendingItem[], ids: Iterable<string>): string[] {
  const alive = new Set(list.map((p) => p.id));
  return [...ids].filter((id) => alive.has(id));
}
