// Offer 对比面板（P2-1）
//
// 职责边界：
//   · 只管「录入 → 算矩阵 → 展示」；不做任何推荐话术（推荐 = 综合分最高的那一行，用户自己判断）；
//   · 薪资表述核对只做数字对照，**差异必须能引用双方原文**，缺原文就判「无法核对」；
//   · 不参与投递 / 排序 / 统计口径，纯决策辅助。
import { useMemo, useState, type ReactNode } from 'react';
import { Button, Card, Empty, Input, InputNumber, Modal, Popconfirm, Select, Space, Tag, Tooltip, Typography, message } from 'antd';
import { DeleteOutlined, PlusOutlined, TrophyOutlined } from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import {
  DEFAULT_OFFER_WEIGHTS,
  OFFER_WEIGHT_META,
  checkAllClaims,
  compareOffers,
  countClaimDiffs,
} from '@/lib/bossclaw/offerCompare';
import type { OfferEntry, OfferWeights } from '@/lib/bossclaw/types';

const { Text } = Typography;

type Draft = {
  company: string;
  title: string;
  baseMonthlyK: number;
  bonusMonths: number;
  equityYearlyK: number;
  signOnK: number;
  commuteMin: number;
  overtimeLevel: number;
  growth: number;
  stability: number;
  claimText: string;
  claimK: number | null;
  writtenText: string;
  writtenK: number | null;
};

const EMPTY_DRAFT: Draft = {
  company: '', title: '', baseMonthlyK: 20, bonusMonths: 3, equityYearlyK: 0, signOnK: 0,
  commuteMin: 45, overtimeLevel: 3, growth: 3, stability: 3,
  claimText: '', claimK: null, writtenText: '', writtenK: null,
};

const LEVEL_OPTIONS = [1, 2, 3, 4, 5].map((n) => ({ value: n, label: `${n}` }));

const CLAIM_TAG: Record<string, { color: string; label: string }> = {
  match: { color: 'green', label: '口头=书面' },
  diff: { color: 'red', label: '有差异' },
  unverifiable: { color: 'default', label: '无法核对' },
};

export default function OfferComparePanel() {
  const offers = useDataStore((s) => s.offers);
  const setOffers = useDataStore((s) => s.setOffers);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [weights, setWeights] = useState<OfferWeights>({ ...DEFAULT_OFFER_WEIGHTS });

  const result = useMemo(() => compareOffers(offers, weights), [offers, weights]);
  const checks = useMemo(() => checkAllClaims(offers), [offers]);
  const diffCount = countClaimDiffs(checks);

  const patch = (k: keyof Draft, v: unknown) => setDraft((d) => ({ ...d, [k]: v }));

  const onAdd = () => {
    if (!draft.company.trim()) { message.warning('请填写公司名'); return; }
    const now = Date.now();
    const entry: OfferEntry = {
      id: `of_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      company: draft.company.trim(),
      title: draft.title.trim(),
      baseMonthlyK: Number(draft.baseMonthlyK) || 0,
      bonusMonths: Number(draft.bonusMonths) || 0,
      equityYearlyK: Number(draft.equityYearlyK) || 0,
      signOnK: Number(draft.signOnK) || 0,
      commuteMin: Number(draft.commuteMin) || 0,
      overtimeLevel: Number(draft.overtimeLevel) || 3,
      growth: Number(draft.growth) || 3,
      stability: Number(draft.stability) || 3,
      claim: draft.claimText.trim() || draft.claimK
        ? { text: draft.claimText.trim(), monthlyK: draft.claimK }
        : undefined,
      written: draft.writtenText.trim() || draft.writtenK
        ? { text: draft.writtenText.trim(), monthlyK: draft.writtenK }
        : undefined,
      createdAt: now,
      updatedAt: now,
    };
    setOffers([...offers, entry]);
    addLog('info', `已录入 offer：${entry.company}（年总包按录入值计算，仅用于本地对比）`);
    setDraft(EMPTY_DRAFT);
    setOpen(false);
    message.success('已加入对比');
  };

  const onRemove = (id: string, company: string) => {
    setOffers(offers.filter((o) => o.id !== id));
    addLog('info', `已移除 offer：${company}`);
  };

  const field = (label: string, node: ReactNode) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 120 }}>
      <span style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>{label}</span>
      {node}
    </label>
  );

  return (
    <Card
      size="small"
      title={<><TrophyOutlined style={{ color: 'var(--brand)', marginRight: 6 }} />Offer 对比</>}
      extra={
        <Space size={8}>
          {diffCount > 0 && <Tag color="red">{diffCount} 份存在表述差异</Tag>}
          <Text type="secondary" style={{ fontSize: 12 }}>仅本地计算 · 不预测涨薪与期权价值</Text>
        </Space>
      }
    >
      <Space size={8} wrap style={{ marginBottom: 10 }}>
        <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setOpen(true)}>录入 offer</Button>
        {OFFER_WEIGHT_META.map((m) => (
          <label key={m.key} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <Tooltip title={m.hint}><span style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>{m.label}</span></Tooltip>
            <InputNumber
              size="small"
              min={0}
              max={100}
              value={Math.round(weights[m.key] * 100)}
              onChange={(v) => setWeights((w) => ({ ...w, [m.key]: (Number(v) || 0) / 100 }))}
              style={{ width: 58 }}
            />
          </label>
        ))}
        <Button size="small" type="link" onClick={() => setWeights({ ...DEFAULT_OFFER_WEIGHTS })}>恢复默认权重</Button>
      </Space>

      {result.rows.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<Text type="secondary" style={{ fontSize: 12 }}>还没有 offer。录入后可对比年总包、通勤、加班与成长性。</Text>}
        />
      ) : (
        <div className="stats-table-wrap">
          <table className="stats-table">
            <thead>
              <tr>
                <th>公司 / 岗位</th>
                <th className="num">年现金(K)</th>
                <th className="num">年总包(K)</th>
                <th className="num">月均(K)</th>
                <th className="num">年通勤(h)</th>
                <th className="num">综合分</th>
                <th>薪资表述</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {result.rows.map((r) => {
                const check = checks.find((c) => c.offerId === r.id);
                const tag = check ? CLAIM_TAG[check.status] : null;
                return (
                  <tr key={r.id}>
                    <td className="name">
                      {r.company}
                      {r.title ? ` · ${r.title}` : ''}
                      {result.bestId === r.id && <Tag color="green" style={{ marginLeft: 6 }}>综合最高</Tag>}
                    </td>
                    <td className="num">{r.annualCashK}</td>
                    <td className="num">{r.annualTotalK}</td>
                    <td className="num">{r.monthlyAvgK}</td>
                    <td className="num">{r.commuteHoursPerYear}</td>
                    <td className="num">{r.total}</td>
                    <td>
                      {tag && (
                        <Tooltip title={check?.message}>
                          <Tag color={tag.color} style={{ margin: 0 }}>{tag.label}</Tag>
                        </Tooltip>
                      )}
                    </td>
                    <td>
                      <Popconfirm title="移除这份 offer？" okText="移除" cancelText="取消" onConfirm={() => onRemove(r.id, r.company)}>
                        <Button size="small" type="text" icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {diffCount > 0 && (
        <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12 }}>
          {checks.filter((c) => c.status === 'diff').map((c) => (
            <li key={c.offerId} style={{ color: 'var(--fg-subtle)' }}>{c.message}</li>
          ))}
        </ul>
      )}

      <p style={{ fontSize: 12, color: 'var(--fg-subtle)', margin: '8px 0 0', textWrap: 'initial' }}>
        综合分是**相对分**：各维度只在当前这几份 offer 之间做归一化（薪资按年总包、通勤按单程分钟反向、加班/成长/稳定按 1-5）。
        跨批次比较没有意义；权重会按比例归一，填 40/15/15/20/10 即可。
      </p>

      <Modal
        open={open}
        title="录入 offer"
        okText="加入对比"
        cancelText="取消"
        onOk={onAdd}
        onCancel={() => setOpen(false)}
        width={720}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {field('公司 *', <Input size="small" value={draft.company} onChange={(e) => patch('company', e.target.value)} placeholder="如 某某科技" />)}
          {field('岗位', <Input size="small" value={draft.title} onChange={(e) => patch('title', e.target.value)} placeholder="如 前端开发" />)}
          {field('月 base(K)', <InputNumber size="small" min={0} step={1} value={draft.baseMonthlyK} onChange={(v) => patch('baseMonthlyK', v ?? 0)} style={{ width: '100%' }} />)}
          {field('年终奖月数', <InputNumber size="small" min={0} step={0.5} value={draft.bonusMonths} onChange={(v) => patch('bonusMonths', v ?? 0)} style={{ width: '100%' }} />)}
          {field('股权年折算(K)', <InputNumber size="small" min={0} value={draft.equityYearlyK} onChange={(v) => patch('equityYearlyK', v ?? 0)} style={{ width: '100%' }} />)}
          {field('签字费(K)', <InputNumber size="small" min={0} value={draft.signOnK} onChange={(v) => patch('signOnK', v ?? 0)} style={{ width: '100%' }} />)}
          {field('单程通勤(分钟)', <InputNumber size="small" min={0} value={draft.commuteMin} onChange={(v) => patch('commuteMin', v ?? 0)} style={{ width: '100%' }} />)}
          {field('加班强度 1-5', <Select size="small" value={draft.overtimeLevel} onChange={(v) => patch('overtimeLevel', v)} options={LEVEL_OPTIONS} style={{ width: '100%' }} />)}
          {field('成长性 1-5', <Select size="small" value={draft.growth} onChange={(v) => patch('growth', v)} options={LEVEL_OPTIONS} style={{ width: '100%' }} />)}
          {field('稳定性 1-5', <Select size="small" value={draft.stability} onChange={(v) => patch('stability', v)} options={LEVEL_OPTIONS} style={{ width: '100%' }} />)}
        </div>
        <div style={{ marginTop: 12, fontSize: 12, color: 'var(--fg-subtle)' }}>
          薪资表述核对（可选）：粘贴**原话**并填对应月薪。缺任一侧原文即判「无法核对」—— 不做推断。
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 6 }}>
          {field('口头承诺原话', <Input size="small" value={draft.claimText} onChange={(e) => patch('claimText', e.target.value)} placeholder="如「转正后 25K，年底 4 个月」" />)}
          {field('口头月薪(K)', <InputNumber size="small" min={0} step={0.5} value={draft.claimK ?? undefined} onChange={(v) => patch('claimK', v ?? null)} style={{ width: '100%' }} />)}
          {field('书面 offer 原话', <Input size="small" value={draft.writtenText} onChange={(e) => patch('writtenText', e.target.value)} placeholder="如「月基本工资 22000 元」" />)}
          {field('书面月薪(K)', <InputNumber size="small" min={0} step={0.5} value={draft.writtenK ?? undefined} onChange={(v) => patch('writtenK', v ?? null)} style={{ width: '100%' }} />)}
        </div>
      </Modal>
    </Card>
  );
}
