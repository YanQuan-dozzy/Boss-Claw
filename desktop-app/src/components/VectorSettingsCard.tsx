// 设置页「本地能力」分区：本地向量包（bge-small-zh-v1.5 量化）安装 / 状态 / 索引管理。
//
// 定位（方案 §3）：可选资源包 + 薄语义层。未安装时所有入口静默回落关键词/BM25；
// 装完后工作台可开「语义搜索 / 找相似」，岗位卡按本地向量给出「大致匹配度」三档（不打分），
// 面试题库召回升级为 BM25 + 向量 RRF 混合。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Popconfirm, Progress, Space, Tag, Tooltip, message } from 'antd';
import {
  ApartmentOutlined,
  CloudDownloadOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { electronApi } from '@/lib/electronApi';
import {
  formatVectorBytes,
  vectorReady,
  type VectorProgress,
  type VectorStatus,
} from '@/lib/bossclaw/localVector';
import SettingsNote from './SettingsNote';

const PHASE_LABEL: Record<string, string> = {
  prepare: '准备中…',
  download: '正在下载向量包',
  copy: '正在复制本地文件…',
  verify: '校验文件（sha256）…',
  done: '安装完成',
};

export default function VectorSettingsCard({ active }: { active: boolean }) {
  const [status, setStatus] = useState<VectorStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<VectorProgress | null>(null);
  const [indexProgress, setIndexProgress] = useState<VectorProgress | null>(null);
  const [error, setError] = useState('');
  const [resetting, setResetting] = useState(false);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    const r = await electronApi.vector.status();
    if (!mounted.current) return;
    setStatus(r);
    if (!r.ok && r.error) setError(r.error);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (active) {
      setLoading(true);
      void refresh().finally(() => { if (mounted.current) setLoading(false); });
    }
  }, [active, refresh]);

  // 下载/建索引进度事件：安装 scope 与索引 scope 分开显示
  useEffect(() => {
    const off = electronApi.vector.onProgress((p) => {
      if (!p || typeof p !== 'object') return;
      if (p.scope === 'index') {
        setIndexProgress(p);
        if (p.phase === 'done') {
          void refresh();
          // 索引完成后稍等一拍清掉进度条
          window.setTimeout(() => { if (mounted.current) setIndexProgress(null); }, 1500);
        }
      } else {
        setProgress(p);
      }
    });
    return off;
  }, [refresh]);

  const onInstall = async (opts?: { local?: boolean }) => {
    setInstalling(true);
    setError('');
    setProgress({ phase: 'prepare', percent: 0 });
    try {
      const r = await electronApi.vector.install(opts);
      if (!r.ok) {
        if (r.canceled || /取消/.test(r.error || '')) message.info('已取消安装');
        else {
          setError(r.error || '安装失败');
          message.error(r.error || '安装失败');
        }
      } else {
        message.success('向量包已安装，可在工作台开启「语义搜索」与「找相似」');
      }
    } finally {
      if (mounted.current) {
        setInstalling(false);
        setProgress(null);
      }
      await refresh();
    }
  };

  const onCancel = async () => {
    await electronApi.vector.cancel();
    message.info('已取消安装');
  };

  const onRemove = async () => {
    const r = await electronApi.vector.remove();
    if (!r.ok) { message.error(r.error || '删除失败'); return; }
    message.success('向量包与索引已删除，语义功能回到关键词模式');
    await refresh();
  };

  const onResetIndex = async () => {
    setResetting(true);
    try {
      const r = await electronApi.vector.resetIndex();
      if (!r.ok) { message.error(r.error || '清理失败'); return; }
      message.success('索引已清空，下次使用语义搜索时会按需重建');
      await refresh();
    } finally {
      if (mounted.current) setResetting(false);
    }
  };

  const model = status?.model;
  const installed = Boolean(status?.installed);
  const runtimeOk = vectorReady(status);
  const installingNow = installing || Boolean(status?.installing);
  const jobs = status?.collections?.jobs;
  const bank = status?.collections?.bank;
  const downloadPercent = Math.max(0, Math.min(100, Number(progress?.percent) || 0));
  const indexPercent = indexProgress && indexProgress.total
    ? Math.round(((indexProgress.done || 0) / indexProgress.total) * 100)
    : 0;

  return (
    <div className="settings-stack">
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="settings-section-header__title">
            <div className="section-icon-box">
              <ApartmentOutlined />
            </div>
            本地向量模型
          </div>
          <Space size={8}>
            {installed && runtimeOk ? <Tag color="green">已就绪</Tag> : installed ? <Tag color="orange">运行时异常</Tag> : installingNow ? <Tag color="processing">安装中</Tag> : <Tag>未安装</Tag>}
          </Space>
        </div>

        <SettingsNote
          text="支持岗位语义搜索和题库检索。仅在本机计算，不上传数据。"
          detail="模型 bge-small-zh-v1.5（512 维、MIT，量化 ONNX 约 23 MB），运行时 onnxruntime-node（CPU）。仅用于语义召回与排序辅助：不参与匹配分、不改变 fitLevel 与入队阈值，也不影响投递；未安装或运行时异常时所有入口自动回落到关键词 / BM25 召回。"
        />

        {!installed && !installingNow && (
          <div className="setting-actions">
            <Space wrap>
              <Button
                type="primary"
                icon={<CloudDownloadOutlined />}
                loading={loading}
                onClick={() => void onInstall()}
              >
                下载并启用（约 {formatVectorBytes(model?.archiveBytes || 23 * 1024 * 1024)}）
              </Button>
              <Button icon={<FolderOpenOutlined />} onClick={() => void onInstall({ local: true })}>
                从本地目录安装…
              </Button>
            </Space>
          </div>
        )}

        {installingNow && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
              <span style={{ fontSize: 13 }}>
                {PHASE_LABEL[progress?.phase || 'prepare'] || '安装中…'}
                {progress?.phase === 'download' && progress.total
                  ? `（${formatVectorBytes(progress.received || 0)} / ${formatVectorBytes(progress.total)}）`
                  : ''}
                {progress?.phase === 'verify' && progress.file ? `：${progress.file}` : ''}
              </span>
              <Space size={8}>
                {progress?.phase === 'download' && <span style={{ fontSize: 12 }}>{progress.percent}%</span>}
                <Button size="small" onClick={() => void onCancel()}>取消</Button>
              </Space>
            </div>
            <Progress
              percent={progress?.phase === 'download' || progress?.phase === 'verify' ? downloadPercent : 100}
              status="active"
              showInfo={false}
              strokeColor="var(--brand)"
            />
          </div>
        )}

        {installed && (
          <>
            <div className="setting-actions">
              <Space wrap>
                <Tag color={runtimeOk ? 'green' : 'red'}>
                  运行时：{runtimeOk ? `${status?.runtime?.runtime || 'onnxruntime-node'}${status?.runtime?.version ? ` ${status.runtime.version}` : ''}` : (status?.runtime?.error || '不可用')}
                </Tag>
                <Tag>维度 {model?.dim || 512}</Tag>
                <Tag>模型占用 {formatVectorBytes(model?.bytes || 0)}</Tag>
                <Tag>索引占用 {formatVectorBytes(status?.indexBytes || 0)}</Tag>
                <Tooltip title={`许可：${model?.license || 'MIT'}。${model?.licenseNote || ''}`}>
                  <Tag>{model?.license || 'MIT'}</Tag>
                </Tooltip>
              </Space>
            </div>
            {!runtimeOk && (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 10, borderRadius: 8 }}
                message="向量运行时不可用，语义功能会自动回退到关键词 / BM25"
                description={status?.runtime?.error || '请确认应用安装完整（node_modules/onnxruntime-node 缺失或损坏）。'}
              />
            )}
            <div className="setting-actions" style={{ marginTop: 10 }}>
              <Space wrap>
                <Popconfirm
                  title="清空全部向量索引？"
                  description="模型包保留；下次在工作台开启语义搜索或题库召回时会按需重建（题库全量约 1–2 分钟）。"
                  okText="清空"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void onResetIndex()}
                >
                  <Button icon={<ReloadOutlined />} loading={resetting} size="middle">清空索引</Button>
                </Popconfirm>
                <Popconfirm
                  title="删除向量模型包？"
                  description="删除后语义搜索 / 找相似 / 题库混合召回会回到关键词模式；岗位、题库与面试记录不受影响。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void onRemove()}
                >
                  <Button danger icon={<DeleteOutlined />} size="middle">删除模型包</Button>
                </Popconfirm>
                <Button icon={<FolderOpenOutlined />} size="middle" onClick={() => void onInstall({ local: true })}>
                  从本地目录重装…
                </Button>
              </Space>
            </div>
          </>
        )}

        {installed && (
          <div style={{ marginTop: 14 }}>
            <div className="settings-section-header" style={{ marginBottom: 6 }}>
              <div className="settings-section-header__title" style={{ fontSize: 13 }}>
                语义索引（按需构建，增量更新）
              </div>
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.9 }}>
              <div>
                岗位索引：<b>{jobs?.count || 0}</b> 条
                {jobs?.bytes ? ` · ${formatVectorBytes(jobs.bytes)}` : ''}
                <span style={{ opacity: 0.65 }}>（工作台「语义搜索 / 找相似 / 大致匹配度」按需增量同步）</span>
              </div>
              <div>
                面试题库索引：<b>{bank?.count || 0}</b> 条
                {bank?.bytes ? ` · ${formatVectorBytes(bank.bytes)}` : ''}
                <span style={{ opacity: 0.65 }}>（发起模拟面试时自动在后台同步，全量内置题库约 1–2 分钟）</span>
              </div>
            </div>
            {indexProgress && indexProgress.phase !== 'done' && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 12, marginBottom: 4 }}>
                  正在构建{indexProgress.collection === 'bank' ? '面试题库' : '岗位'}语义索引：{indexProgress.done || 0} / {indexProgress.total || 0}
                </div>
                <Progress percent={indexPercent} size="small" status="active" showInfo={false} strokeColor="var(--brand)" />
              </div>
            )}
          </div>
        )}

        {error ? (
          <Alert type="error" showIcon style={{ marginTop: 12, borderRadius: 8 }} message={error} />
        ) : null}
      </div>
    </div>
  );
}
