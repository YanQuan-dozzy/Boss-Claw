// 投后跟进面板（P1-2）
//
// 职责边界（重要）：
//   · 只**展示**「哪些岗位该跟进了」并生成**草稿**；
//   · **不发送任何消息** —— 本组件不引入任何投递 / 发送接口，也没有发送按钮。
//     追问要不要发、发什么，仍由用户到对应会话里人工确认（项目红线：不替用户决定）。
//
// 口径来源：`lib/bossclaw/followup.ts`（工作日节奏、出队条件、草稿模板都在那里，本组件不复制逻辑）。
import { useMemo, useState } from 'react';
import { Button, Card, Space, Tag, Tooltip, Typography, message } from 'antd';
import { ClockCircleOutlined, CopyOutlined, CheckOutlined, StopOutlined } from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import {
  FOLLOWUP_STAGE_META,
  appendDraft,
  buildFollowupDraft,
  collectFollowups,
  markFollowupDone,
  muteFollowup,
} from '@/lib/bossclaw/followup';
import { platformLabel, type JobPlatform } from '@/lib/bossclaw/platforms';

const { Text } = Typography;

export default function FollowupPanel({ limit = 5 }: { limit?: number }) {
  const pending = useDataStore((s) => s.pending);
  const updatePending = useDataStore((s) => s.updatePending);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const [busyId, setBusyId] = useState<string | null>(null);

  const rows = useMemo(() => collectFollowups(pending), [pending]);

  // 没有待跟进岗位时整块隐藏：工作台卡片已经很多，空态卡片只是噪音
  // （功能入口由「待跟进 N」数字体现，用户不需要为「暂无」占一屏）
  if (rows.length === 0) return null;

  const onCopyDraft = async (id: string) => {
    const item = pending.find((p) => p.id === id);
    if (!item) return;
    setBusyId(id);
    try {
      const row = rows.find((r) => r.id === id);
      const text = row?.draft || buildFollowupDraft({
        jobTitle: item.job?.title,
        company: item.job?.company,
        hrName: item.job?.recruiterName,
      });
      // 生成过就存下来：用户可能改完再复制，不能每次渲染都覆盖
      if (!row?.draft) updatePending(id, { followup: appendDraft(item, 7, text) });
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板');
      await navigator.clipboard.writeText(text);
      addLog('info', `已复制追问草稿：${item.job?.title || '岗位'}（请自行确认后发送，应用不会自动发）`);
      message.success('追问草稿已复制，请自行确认后发送');
    } catch (e) {
      message.warning(String((e as Error)?.message || e));
    } finally {
      setBusyId(null);
    }
  };

  const onMarkDone = (id: string) => {
    const item = pending.find((p) => p.id === id);
    if (!item) return;
    updatePending(id, { followup: markFollowupDone(item) });
    addLog('info', `已标记跟进：${item.job?.title || '岗位'}（节奏从今天重新起算）`);
  };

  const onMute = (id: string) => {
    const item = pending.find((p) => p.id === id);
    if (!item) return;
    updatePending(id, { followup: muteFollowup(item) });
    addLog('info', `已标记「不再跟进」：${item.job?.title || '岗位'}`);
  };

  const shown = rows.slice(0, limit);

  return (
    <Card
      size="small"
      title={<><ClockCircleOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />待跟进</>}
      extra={<Text type="secondary" style={{ fontSize: 12 }}>按工作日计算 · 只出草稿，不自动发送</Text>}
    >
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        {shown.map((r) => {
          const meta = FOLLOWUP_STAGE_META[r.stage as keyof typeof FOLLOWUP_STAGE_META];
          return (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Tag color={meta.color} style={{ margin: 0, flex: '0 0 auto' }}>{meta.label}</Tag>
              <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 }}>
                {r.jobTitle}
              </span>
              <span style={{ fontSize: 12, color: 'var(--fg-subtle)', flex: '0 0 auto' }}>
                {r.company || '未知公司'} · {platformLabel(r.platform as JobPlatform)} · 已投 {r.businessDays} 个工作日
              </span>
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                {r.stage === 'draft' && (
                  <Tooltip title={meta.hint}>
                    <Button size="small" icon={<CopyOutlined />} loading={busyId === r.id} onClick={() => void onCopyDraft(r.id)}>
                      复制草稿
                    </Button>
                  </Tooltip>
                )}
                <Tooltip title="标记为「我已经跟进过」：节奏从今天重新起算">
                  <Button size="small" icon={<CheckOutlined />} onClick={() => onMarkDone(r.id)}>已跟进</Button>
                </Tooltip>
                <Tooltip title="不再提醒这个岗位（删除该记录后重新加入即可恢复）">
                  <Button size="small" type="text" icon={<StopOutlined />} onClick={() => onMute(r.id)} />
                </Tooltip>
              </span>
            </div>
          );
        })}
        {rows.length > shown.length && (
          <Text type="secondary" style={{ fontSize: 12 }}>还有 {rows.length - shown.length} 个岗位待跟进</Text>
        )}
        <Text type="secondary" style={{ fontSize: 12 }}>
          3 / 7 / 14 个工作日分别对应「轻提醒 / 可发追问 / 疑似沉默」；已回复、已约面、已拒绝、已关闭的岗位不会出现在这里。
        </Text>
      </Space>
    </Card>
  );
}
