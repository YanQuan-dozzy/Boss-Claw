// 设置 → 浏览器扩展：本地接收开关 / 配对码 / 白名单 / 采集箱
//
// 定位（见 docs/升级方案-扩展与本地向量-2026-12-30.md）：
//   · 扩展运行在用户**真实浏览器**（Chrome / Edge，MV3），不在应用内置 webview 里；
//   · 桌面端只提供本机只读接收桥（127.0.0.1），只收扩展采集的岗位，不提供任何发送/投递接口；
//   · 采集到的岗位进工作台「待确认」并以「外部」标记隔离：可匹配 / 定制简历 / 面试，但永不进投递队列。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Popconfirm, Space, Switch, Tag, Typography, message } from 'antd';
import {
  CheckCircleOutlined, DesktopOutlined,
  GlobalOutlined, InboxOutlined, ReloadOutlined, SafetyCertificateOutlined,
} from '@ant-design/icons';
import icon from '@/assets/bossclaw-icon.png';
import './ExtensionSettingsCard.css';
import { electronApi } from '@/lib/electronApi';
import {
  EXTERNAL_PLATFORM_LABEL,
  type CapturedJob,
  type ExtensionStatus,
} from '@/lib/bossclaw/extensionCapture';

const { Text } = Typography;

export default function ExtensionSettingsCard({ active }: { active: boolean }) {
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [available, setAvailable] = useState(false);
  const [inbox, setInbox] = useState<CapturedJob[]>([]);
  const [busy, setBusy] = useState<'' | 'toggle' | 'pair' | 'revoke' | 'save' | 'inbox'>('');
  const [pair, setPair] = useState<{ code: string; expiresAt: number; pairedAt: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [whitelistDraft, setWhitelistDraft] = useState<string | null>(null);
  const whitelistText = whitelistDraft ?? status?.whitelist.join('\n') ?? '';
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    const st = await electronApi.ext.status();
    const items = st ? await electronApi.ext.inbox() : [];
    if (id !== requestId.current) return;
    setAvailable(Boolean(st));
    setStatus(st);
    setInbox(items);
    setPair(current => st?.running && current?.pairedAt === (st.pairedAt || 0) ? current : null);
  }, []);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  useEffect(() => {
    if (!active) return undefined;
    const off = electronApi.ext.onCaptured(() => { void refresh(); });
    const offSt = electronApi.ext.onStatus(() => { void refresh(); });
    return () => { off(); offSt(); };
  }, [active, refresh]);

  // 配对码倒计时（仅展示，过期由桌面端判定）
  useEffect(() => {
    if (!pair) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pair]);

  const pairRemain = pair ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : 0;
  useEffect(() => {
    if (pair && pairRemain <= 0) setPair(null);
  }, [pair, pairRemain]);

  const onToggle = async (checked: boolean) => {
    setBusy('toggle');
    try {
      const r = await electronApi.ext.setEnabled(checked);
      if (!r.ok) message.error(r.error || '操作失败');
      else message.success(checked ? '已开启本机接收（仅 127.0.0.1）' : '已关闭本机接收');
      await refresh();
    } finally { setBusy(''); }
  };

  const onPair = async () => {
    setBusy('pair');
    try {
      const r = await electronApi.ext.pairCode();
      if (!r.ok || !r.code || !r.expiresAt) { message.warning(r.error || '生成配对码失败'); return; }
      setPair({ code: r.code, expiresAt: r.expiresAt, pairedAt: status?.pairedAt || 0 });
      setNow(Date.now());
    } finally { setBusy(''); }
  };

  const onRevoke = async () => {
    setBusy('revoke');
    try {
      const r = await electronApi.ext.revoke();
      if (!r.ok) message.error(r.error || '解除失败');
      else message.success('已解除配对，扩展可继续独立使用');
      await refresh();
    } finally { setBusy(''); }
  };

  const onSaveWhitelist = async () => {
    setBusy('save');
    try {
      const list = whitelistText.split(/[\n,，\s]+/).map((x) => x.trim()).filter(Boolean);
      const r = await electronApi.ext.setWhitelist(list);
      if (!r.ok) message.error(r.error || '保存失败');
      else {
        setWhitelistDraft(null);
        message.success('白名单已保存');
      }
      await refresh();
    } finally { setBusy(''); }
  };

  const onRemoveInbox = async (id: string) => {
    setBusy('inbox');
    try {
      if (!await electronApi.ext.removeInbox(id)) message.error('移除失败，请重试');
      await refresh();
    } finally { setBusy(''); }
  };

  const onClearInbox = async () => {
    setBusy('inbox');
    try {
      if (!await electronApi.ext.clearInbox()) message.error('清空失败，请重试');
      await refresh();
    } finally { setBusy(''); }
  };

  const running = Boolean(status?.running);
  const enabled = Boolean(status?.enabled);
  const hasToken = Boolean(status?.hasToken);
  const port = status?.port || 17651;
  const locked = !available || Boolean(busy);

  return (
    <div className="extension-settings">
      <section className="settings-section-card">
        <div className="ext-row">
          <img src={icon} width="40" height="40" alt="" />
          <div className="ext-grow">
            <strong>BossClaw 求职助手</strong>
            <p>Chrome / Edge 侧栏扩展，支持岗位采集、匹配与网申辅助。</p>
          </div>
          <Tag color="cyan">可独立使用</Tag>
        </div>
        <p className="ext-note">
          <SafetyCertificateOutlined /> 扩展不会自动投递、发送消息或提交表单。AI 分析需单独配置，调用时会向所选接口发送岗位、相关资料和简历。
        </p>
        <details className="ext-guide" open={!hasToken}>
          <summary>安装浏览器扩展</summary>
          <ol>
            <li>解压 <code>bossclaw-extension-*.zip</code>，找到包含 <code>manifest.json</code> 的目录。</li>
            <li>在对应浏览器打开扩展页，开启开发者模式。
              <Space wrap className="ext-addresses">
                <Text code copyable>chrome://extensions</Text>
                <Text code copyable>edge://extensions</Text>
              </Space>
            </li>
            <li>点击「加载已解压的扩展程序」，选择上述目录。</li>
          </ol>
          <details>
            <summary>从源码打包</summary>
            <p>在 <code>desktop-app</code> 运行 <Text code copyable>npm run build:extension</Text>，安装包位于 <code>release/extension/</code>。</p>
          </details>
        </details>
      </section>

      <section className="settings-section-card">
        <div className="settings-section-header">
          <div className="settings-section-header__title">
            <div className="section-icon-box"><DesktopOutlined /></div>
            同步到桌面端
            <Tag color={running ? 'green' : 'default'}>{running ? `127.0.0.1:${port}` : enabled ? '未连接' : '未开启'}</Tag>
          </div>
          <Button size="small" type="text" icon={<ReloadOutlined />} onClick={refresh} disabled={Boolean(busy)}>刷新</Button>
        </div>
        {!available && <Alert type="info" showIcon message="本机接收服务不可用" />}
        {status?.lastError && <Alert type="error" showIcon message={status.lastError} />}
        <div className="ext-row">
          <div className="ext-grow">
            <strong>开启本机接收</strong>
            <p>仅监听本机。配对后双向同步关联岗位的收藏、备注、申请状态、跟进日期和最近 20 条记录。</p>
          </div>
          <Switch
            aria-label="开启本机接收"
            checked={enabled}
            loading={busy === 'toggle'}
            disabled={locked}
            onChange={onToggle}
          />
        </div>
        <div className="ext-row ext-pair">
          <div className="ext-grow">
            <strong>扩展配对 <Tag color={hasToken ? 'green' : 'default'}>{hasToken ? '已配对' : '未配对'}</Tag></strong>
            <p>{hasToken
              ? '重新配对成功后，原浏览器将不能再同步。'
              : running ? '在扩展侧栏打开「设置 → 连接桌面端」，输入 8 位配对码。' : '先开启本机接收，再生成配对码。'}</p>
          </div>
          <Space wrap>
            <Button type="primary" loading={busy === 'pair'} disabled={!running || locked} onClick={onPair}>
              {pair ? '重新生成配对码' : '生成配对码'}
            </Button>
            {hasToken && (
              <Popconfirm title="解除配对？" description="此浏览器将停止同步，已采集的岗位仍会保留。" okText="解除" cancelText="取消" onConfirm={onRevoke}>
                <Button danger loading={busy === 'revoke'} disabled={locked}>解除配对</Button>
              </Popconfirm>
            )}
          </Space>
        </div>
        {pair && running && (
          <div className="ext-code ext-row">
            <Text className="ext-digits" copyable={{ text: pair.code }}>{pair.code}</Text>
            <Text>仅限一次 · {Math.floor(pairRemain / 60)}:{String(pairRemain % 60).padStart(2, '0')} 后失效</Text>
            <p>将配对码粘贴到扩展侧栏「设置 → 连接桌面端」。</p>
          </div>
        )}
      </section>

      <section className="settings-section-card">
        <div className="settings-section-header">
          <div className="settings-section-header__title">
            <div className="section-icon-box"><InboxOutlined /></div>
            待导入采集箱 <Tag>{inbox.length} 条</Tag>
          </div>
          {!!inbox.length && (
            <Popconfirm title={`清空采集箱（${inbox.length} 条）？`} description="只删除待导入记录，不影响工作台和浏览器中的岗位。" okText="清空" cancelText="取消" onConfirm={onClearInbox}>
              <Button size="small" danger disabled={locked}>清空采集箱</Button>
            </Popconfirm>
          )}
        </div>
        <p>在工作台筛选「扩展采集」可查看「{EXTERNAL_PLATFORM_LABEL}」岗位。请到原网站申请，外部岗位不会自动投递或沟通。</p>
        {inbox.length ? (
          <div className="ext-inbox">
            {inbox.map(it => (
              <div key={it.id} className="ext-row">
                <Text className="ext-grow" ellipsis={{ tooltip: true }}>
                  {it.job?.company ? `${it.job.company} · ` : ''}{it.job?.title || '未命名岗位'}
                </Text>
                <Popconfirm title="从待导入采集箱移除这条岗位？" okText="移除" cancelText="取消" onConfirm={() => onRemoveInbox(it.id)}>
                  <Button size="small" type="link" danger disabled={locked}>移除</Button>
                </Popconfirm>
              </div>
            ))}
          </div>
        ) : (
          <p className="ext-empty"><CheckCircleOutlined /> 暂无待导入的岗位</p>
        )}
        <details className="ext-guide">
          <summary><GlobalOutlined /> 采集域名白名单 · {status?.whitelist.length || 0} 个</summary>
          <p>仅供记录，不限制网页访问或拦截采集。每行填写一个域名。</p>
          <Input.TextArea
            aria-label="采集域名白名单"
            value={whitelistText}
            onChange={e => setWhitelistDraft(e.target.value)}
            autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder="zhipin.com&#10;liepin.com&#10;moka.com"
            disabled={locked}
          />
          <Button size="small" loading={busy === 'save'} disabled={locked || whitelistDraft === null} onClick={onSaveWhitelist}>保存白名单</Button>
        </details>
      </section>
    </div>
  );
}
