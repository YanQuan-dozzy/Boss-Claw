// skipSummary.ts —— 「本次跳过 / 被过滤岗位」的可解释汇总（纯函数，唯一权威）
//
// 背景：过滤器的跳过原因此前只 `addLog`（500 条环形、重启即清空、不可导出）。用户打开
// 外包 / 单休 / 城市反选等过滤后，只会看到「岗位变少了」，既不知道少了多少，也不知道
// 能不能把某一条捞回来。这里把已入库的 `status === 'skipped'` 记录按依据归类，供工作台
// 出「跳过 N：外包 3 · 单休 5 · 城市 2 …」的汇总并支持单条放行。
//
// 口径：
//   · 只读本地记录，不重新解析页面；分类靠 `error` 文案里的**固定短语**（各过滤器写死的），
//     文案改了会落到「其它」，不会误分类；
//   · 顺序固定（与用户日常关注度一致），空类目不出现在结果里；
//   · 前端只做内存过滤，不查全库、不加新字段。
import type { PendingItem } from './types';

export type SkipKind =
  | 'jobNature'
  | 'hrActivity'
  | 'city'
  | 'headhunter'
  | 'interviewMode'
  | 'expired'
  | 'blacklist'
  | 'closed'
  | 'scoring'
  | 'other';

export interface SkipBucket {
  kind: SkipKind;
  label: string;
  count: number;
  items: PendingItem[];
}

/** 分类规则（有序：先匹配更具体的文案，避免「外包岗在武汉」被城市规则先吃掉）。 */
const RULES: Array<{ kind: SkipKind; label: string; test: RegExp }> = [
  // 岗位性质：`岗位疑似外包 / 驻场（命中「...」）` / `工作制度为${kind}（...）`
  { kind: 'jobNature', label: '外包 / 单休', test: /外包\s*\/\s*驻场|工作制度为/ },
  // HR 活跃度：`HR 活跃度「...」不满足设定阈值「...」`
  { kind: 'hrActivity', label: 'HR 不活跃', test: /HR\s*活跃度/ },
  // 城市反选：`岗位所在地「...」命中「城市反选」排除规则`
  { kind: 'city', label: '城市不符', test: /城市反选/ },
  // 猎头：`该岗位为猎头发布`
  { kind: 'headhunter', label: '猎头岗位', test: /猎头/ },
  // 面试方式：`岗位要求...面试，与设定的「仅...」冲突`
  { kind: 'interviewMode', label: '面试方式不符', test: /面试，与设定|要求.{0,6}面试/ },
  // 截止过期：`岗位 JD 标注截止日期 ...，已过期`
  { kind: 'expired', label: '已截止', test: /截止日期|已过期/ },
  // 黑名单：`命中公司黑名单` / `命中招聘方黑名单`
  { kind: 'blacklist', label: '黑名单', test: /黑名单/ },
  // 关闭 / 下架：liveness 的 reason（`岗位已被平台下线` / `页面已不存在` / `页面提示「...」`）
  { kind: 'closed', label: '已关闭', test: /平台下线|页面已不存在|页面提示/ },
  // 评分未达门槛（通常不入库，兼容旧数据）
  { kind: 'scoring', label: '评分未达标', test: /未达入队门槛|不推荐/ },
];

/** 单条跳过原因 → 类目。未知文案归 `other`，不猜。 */
export function classifySkipReason(reason?: string | null): SkipKind {
  const text = String(reason || '');
  if (!text) return 'other';
  for (const rule of RULES) {
    if (rule.test.test(text)) return rule.kind;
  }
  return 'other';
}

const OTHER_LABEL = '其它原因';

function labelOf(kind: SkipKind): string {
  return RULES.find((r) => r.kind === kind)?.label || OTHER_LABEL;
}

/** 汇总被跳过的岗位（只统计 `status === 'skipped'`）。空数组 / 空输入返回 []。 */
export function summarizeSkipped(items: PendingItem[] | null | undefined): SkipBucket[] {
  const list = Array.isArray(items) ? items : [];
  const buckets = new Map<SkipKind, PendingItem[]>();
  for (const p of list) {
    if (!p || p.status !== 'skipped') continue;
    const kind = classifySkipReason(p.error);
    const arr = buckets.get(kind);
    if (arr) arr.push(p);
    else buckets.set(kind, [p]);
  }
  // 固定顺序：先业务过滤（岗位性质 / 活跃度 / 城市 / 猎头），再时效与收口类，最后其它
  const order: SkipKind[] = [...RULES.map((r) => r.kind), 'other'];
  const out: SkipBucket[] = [];
  for (const kind of order) {
    const arr = buckets.get(kind);
    if (!arr || !arr.length) continue;
    out.push({ kind, label: labelOf(kind), count: arr.length, items: arr });
  }
  return out;
}

/** 被跳过的总条数（按钮角标用）。 */
export function skippedTotal(buckets: SkipBucket[]): number {
  return (Array.isArray(buckets) ? buckets : []).reduce((n, b) => n + (Number(b.count) || 0), 0);
}
