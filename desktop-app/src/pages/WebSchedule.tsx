import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Space, Switch, Tag, message } from 'antd';
import { ClockCircleOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';

type Kind = 'backup' | 'profile';
type Entry = { enabled: boolean; time: string; lastRun?: string; result?: string };
type Plan = Record<Kind, Entry> & { revision: number; zone: string };
const labels: Record<string,string> = {
  running:'执行中', done:'已完成', failed:'执行失败', busy:'已有任务，已跳过', empty:'没有简历',
  stale:'数据有更新，已取消写回', interrupted:'服务重启，任务中断', preserved:'生成失败，原画像已保留',
};
async function request<T>(path: string, data: object = {}): Promise<T> {
  const res = await fetch('/api/' + path, {method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json', 'X-BossClaw':'1'}, body:JSON.stringify(data)});
  if (res.status === 409) throw Error('计划已更新，请刷新后重新设置。');
  if (res.status === 401) throw Error('登录已过期，请重新登录。');
  if (!res.ok) throw Error('操作失败，请检查服务状态。');
  return res.json();
}

export default function WebSchedule({ visible }: { visible: boolean }) {
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setBusy(true);
    try { setPlan(await request<Plan>('schedule')); setError(''); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { if (visible) void load(); }, [visible,load]);
  async function save(kind: Kind) {
    if (!plan) return;
    setBusy(true);
    try {
      const {time,enabled} = plan[kind];
      const result = await request<Plan>('schedule', { kind,time,enabled,revision:plan.revision });
      setPlan({ ...plan, revision:result.revision, [kind]:result[kind] });
      setError(''); message.success('计划已保存');
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function backup() {
    setBusy(true);
    try {
      if (!await window.saveWebState?.()) throw Error('当前编辑尚未保存。');
      await request('backup'); setError(''); message.success('已备份到服务器私有目录');
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <div className="page-head">
      <div><h1 className="page-title"><ClockCircleOutlined className="page-title-icon" />定时任务</h1>
        <p className="page-sub">按服务器时区 {plan?.zone} 每天运行一次。关闭网页不影响已启用的计划，错过的时刻不补跑。</p>
      </div>
      <Button icon={<ReloadOutlined />} disabled={busy} onClick={load}>刷新</Button>
    </div>
    <Space direction="vertical" size={16} style={{width:'100%'}}>
      {error && <Alert type="error" message={error} showIcon />}
      {plan && (['backup','profile'] as const).map(kind => {
        const spec = plan[kind];
        const label = kind === 'backup' ? '工作区备份' : '重建职业画像';
        const change = (fields: Partial<Entry>) => setPlan({...plan,[kind]:{...spec,...fields}});
        return <Card key={kind} title={label} extra={<Tag>{spec.result ? labels[spec.result] || '未完成' : '尚未执行'}</Tag>}>
          <p>{kind === 'backup' ? '仅保存工作区数据，保留最近 14 份快照。备份不含招聘账号和浏览器资料。' : '按计划将当前简历交给已配置的模型。成功时会更新职业画像，失败保留原画像。不会联系招聘方。'}</p>
          <Space wrap>
            <Switch checked={spec.enabled} disabled={busy} onChange={enabled=>change({enabled})} checkedChildren="开" unCheckedChildren="关" aria-label={label+'开关'} />
            <Input type="time" aria-label={label+'时间'} value={spec.time} onChange={event=>change({time:event.target.value})} disabled={busy} />
            <Button type="primary" icon={<SaveOutlined />} disabled={busy || !spec.time} onClick={()=>save(kind)}>保存计划</Button>
            {kind === 'backup' && <Button disabled={busy} onClick={backup}>立即备份</Button>}
          </Space>
          {spec.lastRun && <p>最近触发 {new Date(spec.lastRun).toLocaleString('zh-CN',{timeZone:plan.zone})}</p>}
        </Card>;
      })}
    </Space>
  </>;
}
