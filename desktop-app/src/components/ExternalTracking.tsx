import { useState } from 'react';
import { Button, Input, Select, Tag } from 'antd';
import { CalendarOutlined } from '@ant-design/icons';
import { addTrackingEntry, externalStatus } from '@/lib/bossclaw/extensionTracking';
import type { PendingItem } from '@/lib/bossclaw/types';
import './ExternalTracking.css';

type Props = {
  item: PendingItem;
  today: string;
  onChange: (patch: Partial<PendingItem>) => void;
};

export function ExternalTracking({ item, today, onChange }: Props) {
  const [entry, setEntry] = useState('');
  const history = item.externalHistory || [];
  const date = item.externalFollowUp || '';
  const status = externalStatus(item);
  const due = date && date <= today && status !== 'ignored';
  return (
    <section className="ext-tracking" aria-label="外部申请与跟进">
      <div className="ext-tracking-row">
        <strong>申请状态</strong>
        <Select
          size="small" aria-label="外部申请状态" value={status}
          options={[{ value: 'new', label: '未投递' }, { value: 'applied', label: '已投递' }, { value: 'ignored', label: '已忽略' }]}
          onChange={value => onChange({
            status: value === 'ignored' ? 'ignored' : 'pending',
            externalAppliedAt: value === 'applied' ? Date.now() : undefined,
            externalAppliedBy: undefined,
          })}
        />
        {item.externalAppliedAt && (
          <small>{item.externalAppliedBy === 'page_signal' ? '网页提示' : '手动标记'} · {new Date(item.externalAppliedAt).toLocaleString('zh-CN')}</small>
        )}
      </div>
      <div className="ext-tracking-row">
        <strong>下次跟进</strong>
        <Input
          type="date" size="small" aria-label="下次跟进" min="1000-01-01" max="9999-12-31"
          value={date} onChange={e => {
            if (e.target.validity.valid) onChange({ externalFollowUp: e.target.value });
          }}
        />
        {due && <Tag color="orange">{date === today ? '今天' : '逾期'}</Tag>}
        {date && <Button size="small" type="link" onClick={() => onChange({ externalFollowUp: '' })}>清除日期</Button>}
      </div>
      <div className="ext-tracking-row">
        <Input.TextArea
          aria-label="本次跟进" placeholder="记录本次沟通结果或下一步行动"
          autoSize={{ minRows: 1, maxRows: 4 }} maxLength={200} value={entry}
          onChange={e => setEntry(e.target.value)}
        />
        <Button size="small" disabled={!entry.trim()} onClick={() => {
          onChange({ externalHistory: addTrackingEntry(item, entry) });
          setEntry('');
        }}>添加记录</Button>
      </div>
      {!!history.length && (
        <details>
          <summary><CalendarOutlined /> 跟进记录（{history.length}）</summary>
          <ol>
            {history.map(e => (
              <li key={e.origin + e.at}>
                <small>{new Date(e.at).toLocaleString('zh-CN')} · {e.origin === 'desktop' ? '桌面端' : '浏览器'}</small>
                <div>{e.text}</div>
              </li>
            ))}
          </ol>
        </details>
      )}
      <small>与已关联的浏览器记录双向同步，保留最近 20 条跟进。标记已投不会提交申请。</small>
    </section>
  );
}
