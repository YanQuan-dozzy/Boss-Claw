/**
 * 模型条目编辑弹窗（「模型管理」的新增 / 编辑）。
 *
 * 形态对齐参考设计：先选服务商（7 个预设），再进表单；表单内可「测试连接」——
 * **测的是弹窗里的草稿**，不写库也能验证 Key 与端点是否可用（这是老实现做不到的点：
 * 以前必须先覆盖唯一配置才能测，测失败就等于把可用配置弄坏了）。
 *
 * 与权威模块的边界（禁止在此另写一套判断）：
 *   · 思考能力 / 档位 —— thinkingCapability.ts
 *   · 窗口预算 / token 可读化 —— contextBudget.ts
 *   · 条目字段归一 / 投影 —— modelProfiles.ts
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AutoComplete,
  Button,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Switch,
  Tooltip,
  message,
} from 'antd';
import { CheckCircleOutlined, ExperimentOutlined, InfoCircleOutlined, LeftOutlined } from '@ant-design/icons';
import { useSettingsStore, PROVIDER_DEFAULTS, defaultProfileName } from '@/store/useSettingsStore';
import type { LLMProvider } from '@/store/useSettingsStore';
import type { ModelProfile } from '@/lib/bossclaw/types';
import { normalizeModelProfile, modelFromProfile, hostOf } from '@/lib/bossclaw/modelProfiles';
import { resolveThinkingProfile, isThinkingActive, thinkingEffortLabel } from '@/lib/bossclaw/thinkingCapability';
// 公开线特有：网关能力探测。弹窗里只读**缓存**（不发请求）——探测由设置页对当前激活模型做，
// 这里拿缓存结果补上「自定义 / 本地网关端点」的思考能力判定，避免开关按未验证处理。
import { getCachedCapability } from '@/lib/bossclaw/capabilitiesStore';
import {
  CONTEXT_USAGE_LABELS,
  CONTEXT_WINDOW_MIN,
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_PRESETS,
  CONTEXT_OUTPUT_WINDOW_PRESETS,
  OUTPUT_WINDOW_MIN,
  OUTPUT_WINDOW_MAX,
  resolveContextBudget,
  formatTokenCount,
  type ContextUsage,
} from '@/lib/bossclaw/contextBudget';
import { callModel } from '@/lib/bossclaw/llm';

interface Props {
  open: boolean;
  /** 编辑的条目 id；null / 不传 = 新增 */
  profileId?: string | null;
  /**
   * 网关探测到的模型 id 列表（设置页对**当前激活模型**的 baseUrl 拉 /v1/models 得到）。
   * 只在草稿的 Base URL 与激活条目一致时并入「模型 ID」下拉 —— 否则会把 A 端点的模型名
   * 建议给 B 端点，点一下就 400。
   */
  gatewayModels?: string[];
  onClose: () => void;
}

/** 新增时的空白草稿（以 DeepSeek 为默认服务商，与 DEFAULT_CONFIG 口径一致）。 */
function emptyDraft(): ModelProfile {
  const p = PROVIDER_DEFAULTS.deepseek;
  return normalizeModelProfile({
    provider: 'deepseek',
    baseUrl: p.baseUrl,
    model: p.model,
    apiKey: '',
    temperature: 0.1,
    thinking: { enabled: false, effort: 'high' },
    contextUsage: 'full',
    supportsImageInput: false,
  });
}

export default function ModelProfileModal({ open, profileId, gatewayModels, onClose }: Props) {
  const updateProfile = useSettingsStore((s) => s.updateProfile);
  const addProfile = useSettingsStore((s) => s.addProfile);
  // 探测对应的端点（= 当前激活条目的 baseUrl），用于判断网关模型列表是否适用于本次草稿
  const activeBaseUrl = useSettingsStore((s) => s.config.model.baseUrl);
  const editing = Boolean(profileId);

  const [step, setStep] = useState<'provider' | 'form'>('provider');
  const [draft, setDraft] = useState<ModelProfile>(emptyDraft);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  // 上下文窗口 / 输出预留的「自定义」态（值不落在任何预设档上时自动进入）
  const [ctxCustom, setCtxCustom] = useState(false);
  const [outCustom, setOutCustom] = useState(false);

  // 打开时重置：编辑 → 直接进表单并载入条目；新增 → 先选服务商。
  // ⚠️ 依赖里**不能**放 modelProfiles：测试连接成功后会把 lastTestedAt 写回 store，
  // 列表引用一变就会重跑本 effect、把用户还没保存的表单内容冲掉（改名后点测试 → 名字变回去）。
  // 因此这里只在「打开 / 换条目」时用 getState() 取一次快照。
  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setTesting(false);
    const profiles = useSettingsStore.getState().config.modelProfiles;
    if (profileId) {
      const found = profiles.find((p) => p.id === profileId);
      if (found) {
        setDraft({ ...normalizeModelProfile(found) });
        setStep('form');
        setCtxCustom(!CONTEXT_WINDOW_PRESETS.some((p) => p.value === Number(found.contextWindow)));
        setOutCustom(!CONTEXT_OUTPUT_WINDOW_PRESETS.some((p) => p.value === Number(found.outputWindow)));
        return;
      }
    }
    const nd = emptyDraft();
    setDraft(nd);
    setStep('provider');
    setCtxCustom(false);
    setOutCustom(false);
  }, [open, profileId]);

  const patch = (p: Partial<ModelProfile>) => {
    setDraft((d) => ({ ...d, ...p }));
    setTestResult(null);
  };

  // ===== 模型 ID 候选：服务商预设 ∪ 网关探测列表 =====
  // 网关列表只对应「探测时的那个端点」，所以先比 baseUrl 再并入 —— 否则会把 A 端点的模型名
  // 建议给 B 端点，点一下就是 400。
  const modelOptions = useMemo(() => {
    const norm = (u: string) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
    const preset = PROVIDER_DEFAULTS[draft.provider]?.models || [];
    const gateway = norm(draft.baseUrl) === norm(activeBaseUrl) ? gatewayModels || [] : [];
    return Array.from(new Set([...preset, ...gateway]));
  }, [draft.provider, draft.baseUrl, activeBaseUrl, gatewayModels]);

  // ===== 思考强度（判据唯一来源：thinkingCapability.ts）=====
  // 自定义 / 本地网关端点无法离线判定能力，优先用设置页探测出的**缓存**（getCachedCapability 只读内存，
  // 不发请求）；没有缓存时回落到静态前缀判定，与改造前行为一致。
  const cachedCap = getCachedCapability(draft.baseUrl, draft.model);
  const discoveredCapability = cachedCap
    ? {
      reasoning: cachedCap.reasoning,
      reasoningLevels: cachedCap.reasoningLevels,
      thinkingFormat: cachedCap.thinkingFormat,
      thinkingCanDisable: cachedCap.thinkingCanDisable,
    }
    : undefined;
  const thinkingProfile = resolveThinkingProfile(
    draft.provider,
    draft.model,
    draft.baseUrl,
    discoveredCapability,
  );
  const thinkingSupported = thinkingProfile.mode !== 'unsupported';
  const thinkingLocked = thinkingProfile.mode === 'always-on';
  const thinkingOn = isThinkingActive(thinkingProfile, draft.thinking);
  const thinkingEffort = String(draft.thinking?.effort || thinkingProfile.defaultEffort || '');
  const thinkingCanAdjustEffort = thinkingOn && thinkingProfile.efforts.length > 0;

  // ===== 预算预览（口径唯一来源：contextBudget.ts）=====
  const budget = useMemo(() => resolveContextBudget(modelFromProfile(draft)), [draft]);

  const pickProvider = (p: LLMProvider) => {
    const preset = PROVIDER_DEFAULTS[p];
    setDraft((d) => ({
      ...d,
      provider: p,
      baseUrl: preset.baseUrl,
      // 自定义服务商没有预设模型名，保留用户已填的（也可能是空）
      model: p === 'custom' ? d.model : preset.model,
      name: d.name && d.name !== defaultProfileName(d.provider, d.model) ? d.name : '',
    }));
    setTestResult(null);
    setStep('form');
  };

  const doTest = async () => {
    if (!draft.baseUrl.trim() || !draft.model.trim()) {
      message.warning('请先填写请求地址与模型 ID');
      return;
    }
    if (!draft.apiKey.trim()) {
      message.warning('未填 API Key，无法测试连接');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const r = await callModel(
        [{ role: 'user', content: 'ping' }],
        modelFromProfile(draft),
        { jsonMode: false, maxTokens: 64, temperature: 0 },
      );
      const msg = typeof r === 'string' ? r.slice(0, 60) : JSON.stringify(r).slice(0, 60);
      setTestResult({ ok: true, msg });
      message.success('连接成功');
      // 编辑态：测试通过立刻把时间戳写回条目（列表上会显示「已测通」）
      if (profileId) updateProfile(profileId, { lastTestedAt: Date.now() });
    } catch (e: any) {
      setTestResult({ ok: false, msg: e?.message || String(e) });
      message.error('连接失败');
    } finally {
      setTesting(false);
    }
  };

  const onSave = () => {
    const baseUrl = draft.baseUrl.trim();
    const model = draft.model.trim();
    if (!baseUrl) {
      message.warning('请填写请求地址（Base URL）');
      return;
    }
    if (!model) {
      message.warning('请填写模型 ID');
      return;
    }
    const finalProfile = normalizeModelProfile({
      ...draft,
      baseUrl,
      model,
      name: draft.name.trim() || defaultProfileName(draft.provider, model),
      id: profileId || undefined,
      lastTestedAt: testResult?.ok ? Date.now() : draft.lastTestedAt,
    });
    if (profileId) {
      updateProfile(profileId, finalProfile);
      message.success('已保存修改');
    } else {
      addProfile(finalProfile);
      message.success('已添加并设为当前模型');
    }
    onClose();
  };

  const providerKeys = Object.keys(PROVIDER_DEFAULTS) as LLMProvider[];

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={620}
      destroyOnHidden
      maskClosable={false}
      title={
        step === 'provider' ? (
          '添加模型'
        ) : (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {!editing && (
              <Button type="text" size="small" icon={<LeftOutlined />} onClick={() => setStep('provider')} />
            )}
            {editing ? '编辑模型' : '配置模型'}
          </span>
        )
      }
      footer={
        step === 'provider'
          ? null
          : [
              <Button key="test" icon={<ExperimentOutlined />} loading={testing} onClick={doTest}>
                测试连接
              </Button>,
              <Button key="cancel" onClick={onClose}>
                取消
              </Button>,
              <Button key="ok" type="primary" onClick={onSave}>
                {editing ? '保存' : '添加'}
              </Button>,
            ]
      }
    >
      {step === 'provider' ? (
        <div className="mp-provider-grid">
          {providerKeys.map((p) => (
            <button key={p} type="button" className="mp-provider-card" onClick={() => pickProvider(p)}>
              <span className="mp-provider-card__name">{PROVIDER_DEFAULTS[p].label}</span>
              <span className="mp-provider-card__host">
                {p === 'custom' ? 'OpenAI 兼容' : hostOf(PROVIDER_DEFAULTS[p].baseUrl)}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="mp-form">
          <div className="mp-row">
            <span className="field-label">模型名称（展示用）</span>
            <Input
              value={draft.name}
              maxLength={64}
              onChange={(e) => patch({ name: e.target.value })}
              placeholder={defaultProfileName(draft.provider, draft.model)}
            />
          </div>

          <div className="mp-grid2">
            <div className="mp-row">
              <span className="field-label">服务商</span>
              <Select
                style={{ width: '100%' }}
                value={draft.provider}
                onChange={(p) => pickProvider(p as LLMProvider)}
                options={providerKeys.map((p) => ({ value: p, label: PROVIDER_DEFAULTS[p].label }))}
              />
            </div>
            <div className="mp-row">
              <span className="field-label">模型 ID</span>
              <AutoComplete
                style={{ width: '100%' }}
                value={draft.model}
                onChange={(v) => patch({ model: v })}
                options={modelOptions.map((m) => ({ value: m, label: m }))}
                placeholder="如 deepseek-flash"
                filterOption={(input, option) =>
                  String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())
                }
              />
            </div>
          </div>

          <div className="mp-row">
            <span className="field-label">请求地址（Base URL）</span>
            <Input
              value={draft.baseUrl}
              onChange={(e) => patch({ baseUrl: e.target.value })}
              placeholder="https://api.deepseek.com"
            />
            <span className="mp-hint">
              填到 <code>/chat/completions</code> 之前即可，程序会自动补全该路径。
            </span>
          </div>

          <div className="mp-row">
            <span className="field-label">API Key</span>
            <Input.Password
              value={draft.apiKey}
              onChange={(e) => patch({ apiKey: e.target.value })}
              placeholder="sk-..."
            />
            <span className="mp-hint">明文保存在本机 localStorage，请避免在共用设备上使用。</span>
          </div>

          <div className="mp-grid2">
            <div className="mp-row">
              <span className="field-label">上下文窗口（输入侧上限）</span>
              <Select
                style={{ width: '100%' }}
                value={ctxCustom ? 'custom' : draft.contextWindow}
                onChange={(v) => {
                  if (v === 'custom') {
                    setCtxCustom(true);
                    return;
                  }
                  setCtxCustom(false);
                  patch({ contextWindow: Number(v) });
                }}
                options={[
                  ...CONTEXT_WINDOW_PRESETS.map((p) => ({ value: p.value, label: p.label })),
                  { value: 'custom', label: '自定义…' },
                ]}
              />
              {ctxCustom && (
                <InputNumber
                  style={{ width: '100%', marginTop: 6 }}
                  min={CONTEXT_WINDOW_MIN}
                  max={CONTEXT_WINDOW_MAX}
                  step={1000}
                  value={draft.contextWindow}
                  onChange={(v) => patch({ contextWindow: Number(v) || CONTEXT_WINDOW_MIN })}
                  addonAfter="tokens"
                />
              )}
            </div>
            <div className="mp-row">
              <span className="field-label">输出预留（留给回复）</span>
              <Select
                style={{ width: '100%' }}
                value={outCustom ? 'custom' : draft.outputWindow}
                onChange={(v) => {
                  if (v === 'custom') {
                    setOutCustom(true);
                    return;
                  }
                  setOutCustom(false);
                  patch({ outputWindow: Number(v) });
                }}
                options={[
                  ...CONTEXT_OUTPUT_WINDOW_PRESETS.map((p) => ({ value: p.value, label: p.label })),
                  { value: 'custom', label: '自定义…' },
                ]}
              />
              {outCustom && (
                <InputNumber
                  style={{ width: '100%', marginTop: 6 }}
                  min={OUTPUT_WINDOW_MIN}
                  max={OUTPUT_WINDOW_MAX}
                  step={512}
                  value={draft.outputWindow}
                  onChange={(v) => patch({ outputWindow: Number(v) || OUTPUT_WINDOW_MIN })}
                  addonAfter="tokens"
                />
              )}
            </div>
          </div>

          <div className="mp-row">
            <span className="field-label">上下文用量</span>
            <Segmented
              block
              value={draft.contextUsage}
              onChange={(v) => patch({ contextUsage: v as ContextUsage })}
              options={[
                { value: 'full', label: CONTEXT_USAGE_LABELS.full },
                { value: 'compact', label: CONTEXT_USAGE_LABELS.compact },
              ]}
            />
            <span className="mp-hint">
              本次可投喂约 {formatTokenCount(budget.inputBudgetTokens)} tokens
              （已扣输出预留 {formatTokenCount(budget.outputReserveTokens)} 与安全边际）。
            </span>
          </div>

          <div className="mp-grid2">
            <div className="mp-row">
              <span className="field-label">思考强度</span>
              <div className="llm-thinkingrow">
                <Switch
                  checked={thinkingOn}
                  disabled={!thinkingSupported || thinkingLocked}
                  onChange={(v) => patch({ thinking: { ...draft.thinking, enabled: v } })}
                />
                {!thinkingSupported ? (
                  <span className="llm-thinkingrow__hint">该模型不支持思考</span>
                ) : thinkingProfile.efforts.length > 0 ? (
                  <Select
                    popupMatchSelectWidth={false}
                    value={
                      thinkingProfile.efforts.includes(thinkingEffort)
                        ? thinkingEffort
                        : thinkingProfile.defaultEffort || thinkingProfile.efforts[0]
                    }
                    disabled={!thinkingCanAdjustEffort}
                    onChange={(v) => patch({ thinking: { ...draft.thinking, effort: v } })}
                    options={thinkingProfile.efforts.map((e) => ({
                      value: e,
                      label: thinkingEffortLabel(thinkingProfile, e),
                    }))}
                  />
                ) : (
                  <span className="llm-thinkingrow__hint">
                    {thinkingLocked ? '固定开启' : thinkingOn ? '已开启' : '未开启'}
                  </span>
                )}
              </div>
            </div>
            <div className="mp-row">
              <span className="field-label">Temperature</span>
              <InputNumber
                style={{ width: '100%' }}
                min={0}
                max={2}
                step={0.1}
                value={draft.temperature}
                onChange={(v) => patch({ temperature: Number(v) })}
              />
              <span className="mp-hint">推理模型可能不接受自定义温度，请求侧会自动省略该字段。</span>
            </div>
          </div>

          <div className="mp-row">
            <span className="field-label">
              支持图片输入{' '}
              <Tooltip title="当前版本的 AI 链路尚未向模型发送任何图片（图片只作为聊天附件直发 BOSS），此开关仅作记录，不会改变请求。">
                <InfoCircleOutlined className="mp-hint" style={{ cursor: 'help' }} />
              </Tooltip>
            </span>
            <Switch
              checked={draft.supportsImageInput}
              onChange={(v) => patch({ supportsImageInput: v })}
            />
          </div>

          {testResult && (
            <Alert
              style={{ borderRadius: 8 }}
              type={testResult.ok ? 'success' : 'error'}
              showIcon
              message={testResult.ok ? '接口连接成功' : '接口连接失败'}
              description={testResult.msg}
            />
          )}
          {!testResult && (
            <div className="mp-hint">
              <CheckCircleOutlined style={{ marginRight: 6 }} />
              保存前可先点「测试连接」：会用上面的地址与 Key 发一次真实请求（消耗少量 Token）。
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
