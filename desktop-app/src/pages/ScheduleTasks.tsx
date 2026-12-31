/**
 * 【主模块：定时任务】导航 key = 'schedule'
 * 子模块：
 * - 任务列表（定时任务卡：开启/时段/周期/平台/每轮上限/上次触发，编辑与删除）
 * - 动作类型三选：定时投递（deliver）/ 定时采集（collect）/ 定时备份（backup）——见 ACTION_META
 * - 一键生成分批模板（BATCH_TEMPLATES：早/午/晚三条「限量投递」；上限 BATCH_TEMPLATE_LIMIT=40）
 * - 新建/编辑任务弹窗（DraftTask 表单：名称/动作/时间/周几/平台/每轮上限）
 */
import PageHeader from '@/components/PageHeader';
import { useState } from 'react';
import {
  Button, Card, Input, InputNumber, Modal, Select, Space, Switch, Tag, TimePicker, Typography, message,
} from 'antd';
import {
  ClockCircleOutlined,
  PlusOutlined,
  DeleteOutlined,
  EditOutlined,
  RocketOutlined,
  SearchOutlined,
  SaveOutlined,
  ScheduleOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useScheduleStore, type ScheduleAction, type ScheduleEntry } from '@/store/useScheduleStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { PLATFORM_IDS, platformEnabled, platformLabel, type JobPlatform } from '@/lib/bossclaw/platforms';
import { EmptyState } from '@/components/feedback';
import dayjs from 'dayjs';

const { Text, Paragraph } = Typography;

const ACTION_META: Record<ScheduleAction, { label: string; color: string; icon: React.ReactNode; desc: string }> = {
  deliver: {
    label: '定时投递',
    color: 'green',
    icon: <RocketOutlined />,
    desc: '按平台和单轮上限自动投递',
  },
  collect: { label: '定时采集', color: 'blue', icon: <SearchOutlined />, desc: '自动搜索并保存岗位，需登录目标平台' },
  backup: { label: '定时备份', color: 'orange', icon: <SaveOutlined />, desc: '将变更的数据写入本地备份目录' },
};

/** 「一键生成」分批模板：早 / 午 / 晚 三条限量投递任务 */
const BATCH_TEMPLATES: { name: string; time: string }[] = [
  { name: '早间限量投递', time: '09:00' },
  { name: '午间限量投递', time: '13:00' },
  { name: '晚间限量投递', time: '18:00' },
];
const BATCH_TEMPLATE_LIMIT = 40;

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAY_OPTIONS = WEEKDAY_LABELS.map((label, value) => ({ label, value }));

function formatLastRun(stamp: number): string {
  if (!stamp) return '未触发';
  return dayjs(stamp).format('MM-DD HH:mm');
}

function weekdayText(days: number[]): string {
  if (!days || days.length === 0) return '每天';
  // 必须复制后再排序：`days` 直接来自 store 的持久化数据（ScheduleEntry.daysOfWeek），
  // 原地 sort 会在**渲染期静默重排持久化数组**。
  return [...days].sort((a, b) => a - b).map((d) => WEEKDAY_LABELS[d]).join('/');
}

interface DraftTask {
  name: string;
  action: ScheduleAction;
  time: string;
  daysOfWeek: number[];
  platforms: JobPlatform[];
  limitPerRun: number;
  enabled: boolean;
}

const EMPTY_DRAFT: DraftTask = {
  name: '',
  action: 'deliver',
  time: '09:00',
  daysOfWeek: [],
  platforms: [],
  limitPerRun: 0,
  enabled: true,
};

export default function ScheduleTasks() {
  const entries = useScheduleStore((s) => s.entries);
  const addEntry = useScheduleStore((s) => s.addEntry);
  const updateEntry = useScheduleStore((s) => s.updateEntry);
  const removeEntry = useScheduleStore((s) => s.removeEntry);
  const toggleEntry = useScheduleStore((s) => s.toggleEntry);
  const config = useSettingsStore((s) => s.config);

  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftTask>(EMPTY_DRAFT);
  const patchDraft = (p: Partial<DraftTask>) => setDraft((d) => ({ ...d, ...p }));

  const showPlatformScope = draft.action === 'deliver' || draft.action === 'collect';

  // 页头「新建定时任务」打开时重置草稿
  const onOpenNew = () => {
    setEditingId(null);
    setDraft(EMPTY_DRAFT);
    setOpen(true);
  };

  const onOpenEdit = (e: ScheduleEntry) => {
    setEditingId(e.id);
    setDraft({
      name: e.name,
      action: e.action,
      time: e.time || '09:00',
      daysOfWeek: e.daysOfWeek || [],
      platforms: e.platforms || [],
      limitPerRun: Math.max(0, Number(e.limitPerRun) || 0),
      enabled: e.enabled,
    });
    setOpen(true);
  };

  const onSave = () => {
    const name = draft.name.trim();
    if (!name) { message.warning('请填写任务名称'); return; }
    if (!/^\d{1,2}:\d{2}$/.test(draft.time) || !dayjs(draft.time, 'HH:mm').isValid()) {
      message.warning('请选择有效的触发时刻'); return;
    }
    const body = {
      name,
      action: draft.action,
      time: draft.time,
      daysOfWeek: draft.daysOfWeek,
      platforms: showPlatformScope ? draft.platforms : [],
      limitPerRun: draft.action === 'deliver' ? draft.limitPerRun : 0,
      enabled: draft.enabled,
    };
    if (editingId) {
      updateEntry(editingId, body);
      message.success(`已保存定时任务「${name}」`);
    } else {
      addEntry(body);
      message.success(`已创建定时任务「${name}」`);
    }
    setOpen(false);
  };

  const onDelete = (e: { id: string; name: string }) => {
    Modal.confirm({
      title: `删除定时任务「${e.name}」？`,
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removeEntry(e.id);
        message.success('已删除');
      },
    });
  };

  /** 一键生成早/午/晚三条限量投递任务（已存在同名任务时先确认） */
  const onGenerateBatch = () => {
    const existing = entries.filter(
      (e) => e.action === 'deliver' && BATCH_TEMPLATES.some((t) => t.name === e.name)
    );
    const create = () => {
      BATCH_TEMPLATES.forEach((t) => {
        addEntry({
          name: t.name,
          action: 'deliver',
          time: t.time,
          daysOfWeek: [],
          enabled: true,
          platforms: [],
          limitPerRun: BATCH_TEMPLATE_LIMIT,
        });
      });
      message.success('已创建 早/午/晚 三条限量投递任务，可在列表中调整时刻与上限');
    };
    if (existing.length > 0) {
      Modal.confirm({
        title: '分批投递模板任务已存在',
        content: `列表已有 ${existing.length} 条同名模板任务（如「早间限量投递」）。仍要再创建一份吗？可在列表中先删除旧任务。`,
        okText: '再创建一份',
        cancelText: '取消',
        onOk: create,
      });
      return;
    }
    create();
  };

  // 平台范围文本（空 = 全部已启用平台）
  const scopeText = (e: ScheduleEntry) => {
    if (e.action === 'backup') return '备份本地数据目录';
    const pf = e.platforms?.length ? e.platforms.map((p) => platformLabel(p)).join('、') : '全部启用平台';
    if (e.action === 'deliver') {
      const limit = Math.max(0, Number(e.limitPerRun) || 0);
      return `${pf} · ${limit > 0 ? `单轮上限 ${limit} 条` : '不限量'}`;
    }
    return pf;
  };

  const platformOptions = PLATFORM_IDS.map((id) => ({
    value: id,
    label: platformEnabled(config, id) ? platformLabel(id) : `${platformLabel(id)}（未启用）`,
  }));

  return (
    <div className="page">
      <PageHeader icon={<ScheduleOutlined />} title="定时任务">
        <span className="page-hint">请保持应用运行，可最小化</span>
        <Button type="primary" className="btn-uniform" icon={<PlusOutlined />} onClick={onOpenNew}>
          新建定时任务
        </Button>
      </PageHeader>

      <Card
        size="small"
        style={{ marginBottom: 16 }}
        extra={<span className="page-hint">仍受每日上限、冷却及首条验收限制</span>}
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ThunderboltOutlined style={{ color: 'var(--brand)' }} />
            <span>分批投递模板</span>
          </div>
        }
      >
        <div className="schedule-template">
          <Space size={8} wrap>
            {BATCH_TEMPLATES.map(({ time }) => <Tag key={time}>{time}</Tag>)}
            <span>每天 {BATCH_TEMPLATES.length} 轮，每轮最多 {BATCH_TEMPLATE_LIMIT} 条，覆盖全部已启用平台</span>
          </Space>
          <Button icon={<RocketOutlined />} onClick={onGenerateBatch}>创建并启用 {BATCH_TEMPLATES.length} 个任务</Button>
        </div>
      </Card>

      <Card
        size="small"
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ClockCircleOutlined style={{ color: 'var(--brand)' }} />
            <span>定时任务列表</span>
          </div>
        }
        extra={<Text type="secondary" style={{ fontSize: 12 }}>{entries.length} 项</Text>}
      >
        {entries.length === 0 ? (
          <EmptyState title="暂无定时任务" description="可定时投递、采集岗位或备份数据。" />
        ) : (
          <div>
            {entries.map((e) => {
              const meta = ACTION_META[e.action];
              return (
                <div key={e.id} className="task-row">
                  <div style={{ minWidth: 220 }}>
                    <Space size={6} wrap>
                      <Text strong style={{ fontSize: 14 }}>{e.name}</Text>
                      <Tag color={meta.color} icon={meta.icon} style={{ margin: 0, padding: '1px 8px', borderRadius: 999 }}>{meta.label}</Tag>
                      {(e.action === 'deliver' || e.action === 'collect') && (
                        <Tag color={e.platforms?.length ? 'cyan' : 'default'} style={{ margin: 0, padding: '1px 8px', borderRadius: 999 }}>
                          {e.platforms?.length ? e.platforms.map((p) => platformLabel(p)).join('/') : '全部平台'}
                        </Tag>
                      )}
                      {e.action === 'deliver' && (Number(e.limitPerRun) || 0) > 0 && (
                        <Tag color="purple" style={{ margin: 0, padding: '1px 8px', borderRadius: 999 }}>
                          ≤{Number(e.limitPerRun)}/轮
                        </Tag>
                      )}
                    </Space>
                    <div style={{ fontSize: 12, color: 'var(--fg-muted)', marginTop: 2 }}>
                      {e.time} · {weekdayText(e.daysOfWeek)}
                    </div>
                  </div>
                  <div style={{ flex: 1, fontSize: 12, color: 'var(--fg-muted)' }}>
                    {scopeText(e)}
                    <div style={{ marginTop: 4 }}>
                      上次触发：{formatLastRun(e.lastRunStamp)}
                    </div>
                  </div>
                  <Space size={4}>
                    <Button size="small" type="text" icon={<EditOutlined />} title="编辑" onClick={() => onOpenEdit(e)} />
                    <Switch
                      size="small"
                      checked={e.enabled}
                      onChange={(v) => { toggleEntry(e.id, v); message.success(v ? '已启用' : '已停用'); }}
                    />
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => onDelete({ id: e.id, name: e.name })} />
                  </Space>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Modal
        title={editingId ? '编辑定时任务' : '新建定时任务'}
        open={open}
        onOk={onSave}
        onCancel={() => setOpen(false)}
        okText={editingId ? '保存修改' : '创建任务'}
        cancelText="取消"
        width={540}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
          <div>
            <span className="field-label">任务名称</span>
            <Input
              style={{ width: '100%' }}
              placeholder="如：每日早晨投递"
              value={draft.name}
              onChange={(e) => patchDraft({ name: e.target.value })}
            />
          </div>
          <div>
            <span className="field-label">动作类型</span>
            <Select
              style={{ width: '100%' }}
              value={draft.action}
              onChange={(v) => patchDraft({ action: v as ScheduleAction })}
              options={(Object.keys(ACTION_META) as ScheduleAction[]).map((a) => ({
                label: `${ACTION_META[a].label} - ${ACTION_META[a].desc}`,
                value: a,
              }))}
            />
          </div>
          {showPlatformScope && (
            <div>
              <span className="field-label">目标平台</span>
              <Select
                mode="multiple"
                allowClear
                style={{ width: '100%' }}
                placeholder="默认全部已启用平台"
                value={draft.platforms}
                onChange={(v) => patchDraft({ platforms: v as JobPlatform[] })}
                options={platformOptions}
                maxTagCount="responsive"
              />
            </div>
          )}
          {draft.action === 'deliver' && (
            <div>
              <span className="field-label">本次投递上限（单轮）</span>
              <InputNumber
                min={0}
                style={{ width: '100%' }}
                placeholder="0 = 不限"
                addonAfter="条 / 轮"
                value={draft.limitPerRun}
                onChange={(v) => patchDraft({ limitPerRun: Math.max(0, Number(v) || 0) })}
              />
              <Paragraph type="secondary" style={{ marginTop: 6, marginBottom: 0, fontSize: 12 }}>
                按成功沟通次数计，0 表示单轮不限。仍受每日上限、冷却和首条验收限制。
              </Paragraph>
            </div>
          )}
          <div>
            <span className="field-label">触发时刻</span>
            <TimePicker
              format="HH:mm"
              style={{ width: '100%' }}
              minuteStep={5}
              value={dayjs(draft.time, 'HH:mm')}
              onChange={(t) => patchDraft({ time: t ? t.format('HH:mm') : '09:00' })}
            />
          </div>
          <div>
            <span className="field-label">执行星期（默认每天）</span>
            <Select
              mode="multiple"
              allowClear
              style={{ width: '100%' }}
              placeholder="留空 = 每天"
              value={draft.daysOfWeek}
              onChange={(v) => patchDraft({ daysOfWeek: v })}
              options={WEEKDAY_OPTIONS}
              maxTagCount="responsive"
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span className="field-label" style={{ marginBottom: 0 }}>{editingId ? '启用该任务' : '创建后启用'}</span>
            <Switch checked={draft.enabled} onChange={(v) => patchDraft({ enabled: v })} />
          </div>
          <Paragraph type="secondary" style={{ marginBottom: 0, fontSize: 12 }}>
            请保持应用运行，最小化后任务仍会执行。
          </Paragraph>
        </div>
      </Modal>
    </div>
  );
}
