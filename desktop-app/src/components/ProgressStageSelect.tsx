// 求职进展手动标记（P1-6 / P0-2）
// 与投递状态正交：只写 progressStage / progressUpdatedAt（+ outcome 时间线），不改 status、不影响投递成功率。
// 「已约面 / HR 已拒绝」由 AI 跟聊自动写入，这里用于人工修正与「已回复 / 已面试 / 已获 Offer」。
//
// P0-2 起改写走 `manualOutcomePatch`：除了快照，还会往 `outcome` 追加一条 `manual` 事件 ——
// 这样「什么时候标的这一步」有据可查，归因分析不必再从快照里猜。
import { Select } from 'antd';
import { PROGRESS_STAGE_META, normalizeProgressStage } from '@/lib/bossclaw/progressStage';
import { manualOutcomePatch } from '@/lib/bossclaw/outcome';
import type { PendingItem } from '@/lib/bossclaw/types';

export default function ProgressStageSelect({
  item,
  onChange,
  width = 132,
}: {
  /** 当前岗位条目（需要 progressStage 判断现值、outcome 追加事件） */
  item: Pick<PendingItem, 'progressStage' | 'outcome'>;
  onChange: (patch: Partial<PendingItem>) => void;
  width?: number;
}) {
  const current = normalizeProgressStage(item.progressStage);
  return (
    <span title="记录 HR 侧进展：不改投递状态、不影响投递成功率，只用于流程跟踪、统计「进展分布」与投递归因">
      <Select
        size="small"
        value={current ?? undefined}
        placeholder="求职进展"
        allowClear
        style={{ width }}
        popupMatchSelectWidth={false}
        options={PROGRESS_STAGE_META.map((m) => ({ value: m.key, label: m.label }))}
        onChange={(v) => onChange(manualOutcomePatch(item, normalizeProgressStage(v)))}
      />
    </span>
  );
}
