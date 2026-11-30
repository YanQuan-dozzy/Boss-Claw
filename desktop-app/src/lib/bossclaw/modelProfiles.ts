// 模型条目（多套已保存的模型配置）—— **单一真源工具层**
// ---------------------------------------------------------
// 背景：早期只有一个 `config.model`，换模型 = 覆盖唯一配置，想切回来得重填 API Key。
// 改造后 `config.modelProfiles[]` 是数据的真源，`config.model` 只是当前激活条目的**快照**。
//
// 为什么单独一个模块而不是塞进 store：settingsMigrations.ts 需要用它把老配置「条目化」，
// 而 store 又会 import 迁移注册表 —— 放在 store 里就成了循环依赖。本模块只依赖
// types / providerPresets / contextBudget，无运行时副作用，迁移与 store 都能安全引用。
//
// 硬约定：`config.model` 与条目之间**只允许**经由 modelFromProfile / profileFieldsFromModel 投影，
// 别处不得各自拼字段。两处字段一旦分叉，症状是「列表显示 A 模型、请求实际打 B 端点」——
// 这类问题不会报错，只会安静地烧错 Key。

import type { AppConfig, ModelProfile } from './types';
import { PROVIDER_DEFAULTS, type LLMProvider } from './providerPresets';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_OUTPUT_RESERVE_TOKENS } from './contextBudget';

/** 预置条目的稳定 id（新用户默认条目 + 老用户迁移生成的首条共用，保证「激活指向」可复现）。 */
export const DEFAULT_MODEL_PROFILE_ID = 'default';

/** 生成模型条目 id（不用模型名做 id：同名模型可以有多套 Key / 多个端点）。 */
export function newModelProfileId(): string {
  return `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** 条目 → `config.model` 快照（唯一映射点）。 */
export function modelFromProfile(p: ModelProfile): AppConfig['model'] {
  return {
    provider: p.provider,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model,
    temperature: p.temperature,
    thinking: { enabled: p.thinking?.enabled === true, effort: String(p.thinking?.effort || 'high') },
    contextWindow: p.contextWindow,
    contextUsage: p.contextUsage,
    outputWindow: p.outputWindow,
    supportsImageInput: p.supportsImageInput,
  };
}

/** `config.model` → 条目的可编辑字段（反向投影，供 setModel 回写激活条目）。 */
export function profileFieldsFromModel(m: AppConfig['model']): Partial<ModelProfile> {
  return {
    provider: m.provider,
    baseUrl: m.baseUrl,
    apiKey: m.apiKey,
    model: m.model,
    temperature: m.temperature,
    thinking: { enabled: m.thinking?.enabled === true, effort: String(m.thinking?.effort || 'high') },
    contextWindow: m.contextWindow,
    contextUsage: m.contextUsage,
    outputWindow: m.outputWindow,
    supportsImageInput: m.supportsImageInput,
  };
}

/** 「服务商 · 模型名」——列表默认展示名。 */
export function defaultProfileName(provider: LLMProvider | string, model: string): string {
  const label = PROVIDER_DEFAULTS[provider as LLMProvider]?.label || '自定义';
  const m = String(model || '').trim();
  return m ? `${label} · ${m}` : label;
}

/**
 * 用默认值补齐一个条目的缺失字段。
 * 三处都调它：迁移（老配置条目化）、store 写入、UI 读列表 —— 保证任何来源的数据形态一致。
 */
export function normalizeModelProfile(p: Partial<ModelProfile>): ModelProfile {
  const provider = (p.provider || 'deepseek') as LLMProvider;
  const preset = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.deepseek;
  const now = Date.now();
  const model = String(p.model || preset.model);
  return {
    id: String(p.id || newModelProfileId()),
    name: String(p.name || defaultProfileName(provider, model)),
    provider,
    baseUrl: String(p.baseUrl ?? preset.baseUrl),
    apiKey: String(p.apiKey ?? ''),
    model,
    temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.1,
    thinking: {
      enabled: p.thinking?.enabled === true,
      effort: String(p.thinking?.effort || 'high'),
    },
    contextWindow:
      Number(p.contextWindow) > 0 ? Math.floor(Number(p.contextWindow)) : DEFAULT_CONTEXT_WINDOW,
    outputWindow:
      Number(p.outputWindow) > 0 ? Math.floor(Number(p.outputWindow)) : DEFAULT_OUTPUT_RESERVE_TOKENS,
    contextUsage: p.contextUsage === 'compact' ? 'compact' : 'full',
    supportsImageInput: p.supportsImageInput === true,
    lastTestedAt: Number(p.lastTestedAt) > 0 ? Number(p.lastTestedAt) : 0,
    createdAt: Number(p.createdAt) > 0 ? Number(p.createdAt) : now,
    updatedAt: Number(p.updatedAt) > 0 ? Number(p.updatedAt) : now,
  };
}

/** Key 掩码（列表里只露头尾，避免整屏明文 Key 被人瞄到）。空 Key 返回空串。 */
export function maskApiKey(key: string): string {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 3)}••••${s.slice(-4)}`;
}

/** 从 URL 里取 host（列表副标题用，比整串 URL 更省一列宽度）。 */
export function hostOf(baseUrl: string): string {
  const s = String(baseUrl || '').trim();
  if (!s) return '';
  return s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
}
