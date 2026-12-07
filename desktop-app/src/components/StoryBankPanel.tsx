// 个人故事库面板（P1-5）
//
// 职责边界：
//   · 只做「抽取候选 → 人工勾选 → 入库 → 查看 / 删除」；
//   · 抽取是**确定性重组**（`storyBank.ts`）：action / result 原样搬自简历，不生成任何新事实；
//   · 素材**不参与投递判定**，也不自动进入定制简历（要引用必须用户确认，本轮未接）。
import { useMemo, useState } from 'react';
import { Button, Card, Checkbox, Empty, Modal, Popconfirm, Space, Tag, Tooltip, Typography, message } from 'antd';
import { BookOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import {
  addStory,
  buildStoryFromCandidate,
  extractStoryCandidates,
  isStoryStale,
  removeStory,
  storyBankSummary,
} from '@/lib/bossclaw/storyBank';

const { Text } = Typography;

export default function StoryBankPanel() {
  const resumeText = useDataStore((s) => s.resumeText);
  const bank = useDataStore((s) => s.storyBank);
  const setStoryBank = useDataStore((s) => s.setStoryBank);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Record<number, boolean>>({});

  const candidates = useMemo(() => extractStoryCandidates(resumeText), [resumeText]);
  const summary = useMemo(() => storyBankSummary(bank, resumeText), [bank, resumeText]);

  const openPicker = () => {
    if (!String(resumeText || '').trim()) {
      message.warning('请先导入或填写简历原文，再抽取素材');
      return;
    }
    if (candidates.length === 0) {
      message.info('没有抽取到可沉淀的经历（需要「带动作词」或「带量化结果」的行）');
      return;
    }
    // 默认全选：用户点「抽取」就是想要这些候选
    setPicked(Object.fromEntries(candidates.map((_, i) => [i, true])));
    setOpen(true);
  };

  const onConfirm = () => {
    let next = bank;
    let added = 0;
    let skipped = 0;
    candidates.forEach((c, i) => {
      if (!picked[i]) return;
      const r = addStory(next, buildStoryFromCandidate(c), resumeText);
      next = r.bank;
      if (r.added) added += 1;
      else skipped += 1;
    });
    if (added > 0) {
      setStoryBank(next);
      addLog('info', `故事库新增 ${added} 条素材（均来自简历原文，可在简历中心查看）`);
      message.success(`已入库 ${added} 条${skipped ? `，跳过 ${skipped} 条（重复或来源校验未过）` : ''}`);
    } else {
      message.info(skipped ? '所选条目都已在库中，未重复添加' : '没有勾选任何条目');
    }
    setOpen(false);
  };

  const onRemove = (id: string, title: string) => {
    setStoryBank(removeStory(bank, id));
    addLog('info', `已从故事库删除：${title}`);
  };

  return (
    <Card
      size="small"
      className="resume-card"
      title={<><BookOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />个人故事库</>}
      extra={
        <Text type="secondary" style={{ fontSize: 12 }}>
          已入库 {summary.total} 条{summary.stale > 0 ? ` · 来源已失效 ${summary.stale} 条` : ''}
        </Text>
      }
    >
      <Space size={8} style={{ marginBottom: 8 }} wrap>
        <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openPicker}>
          从简历抽取候选
        </Button>
        <Text type="secondary" style={{ fontSize: 12 }}>
          只原样摘录简历里「带动作 / 带结果」的行，不改写、不补事实；入库后请自己补上情境与任务。
        </Text>
      </Space>

      {bank.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary" style={{ fontSize: 12 }}>还没有素材。抽取后人工确认才会入库。</Text>}
        />
      ) : (
        <Space direction="vertical" size={6} style={{ width: '100%' }}>
          {bank.slice(0, 8).map((s) => {
            const stale = isStoryStale(s, resumeText);
            return (
              <div key={s.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <Tag color={stale ? 'default' : 'green'} style={{ margin: 0, flex: '0 0 auto' }}>
                  {stale ? '来源已失效' : '可复用'}
                </Tag>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ fontSize: 13 }}>{s.title}</span>
                  <Tooltip title={`来源：${s.source?.ref || '简历'}${stale ? '（当前简历已找不到这段原文）' : ''}`}>
                    <div
                      style={{
                        fontSize: 12, color: 'var(--fg-subtle)', overflow: 'hidden',
                        textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}
                    >
                      {s.source?.excerpt}
                    </div>
                  </Tooltip>
                </span>
                <Popconfirm title="从故事库删除这条素材？" okText="删除" cancelText="取消" onConfirm={() => onRemove(s.id, s.title)}>
                  <Button size="small" type="text" icon={<DeleteOutlined />} />
                </Popconfirm>
              </div>
            );
          })}
          {bank.length > 8 && (
            <Text type="secondary" style={{ fontSize: 12 }}>还有 {bank.length - 8} 条（列表最多显示 8 条）</Text>
          )}
        </Space>
      )}

      <Modal
        open={open}
        title="确认入库（只收录你勾选的条目）"
        okText="确认入库"
        cancelText="取消"
        onOk={onConfirm}
        onCancel={() => setOpen(false)}
        width={680}
      >
        <Text type="secondary" style={{ fontSize: 12 }}>
          下面每条都是简历原文摘录，勾选后入库；入库内容不含任何改写。
        </Text>
        <div style={{ marginTop: 10, maxHeight: 380, overflowY: 'auto' }}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {candidates.map((c, i) => (
              <label key={`${c.line}-${i}`} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                <Checkbox checked={!!picked[i]} onChange={(e) => setPicked((p) => ({ ...p, [i]: e.target.checked }))} />
                <span>
                  <span style={{ fontSize: 13 }}>{c.title}</span>
                  <div style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>{`第 ${c.line} 行：${c.excerpt}`}</div>
                </span>
              </label>
            ))}
          </Space>
        </div>
      </Modal>
    </Card>
  );
}
