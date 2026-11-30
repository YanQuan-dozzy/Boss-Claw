import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createSafePersistStorage } from '@/lib/persistSafe';
import type { AppConfig, ModelProfile } from '@/lib/bossclaw/types';
import { DEFAULT_CONFIG } from '@/lib/bossclaw/defaults';
import { PROVIDER_DEFAULTS, type LLMProvider } from '@/lib/bossclaw/providerPresets';
import {
  modelFromProfile,
  profileFieldsFromModel,
  normalizeModelProfile,
  newModelProfileId,
  DEFAULT_MODEL_PROFILE_ID,
} from '@/lib/bossclaw/modelProfiles';
import {
  applyMigrations,
  extractLegacyBatchDelivery,
  RETIRED_DEEPSEEK_MODEL_MAP,
  type LegacyBatchDelivery,
} from './migrations/settingsMigrations';

// P1-10：模型提供商预设已收敛到 providerPresets.ts 单一来源，此处只 re-export 供设置页等
// 既有 import（`import { PROVIDER_DEFAULTS } from '@/store/useSettingsStore'`）兼容使用。
export { PROVIDER_DEFAULTS, type ProviderPreset, type LLMProvider } from '@/lib/bossclaw/providerPresets';
// 模型条目的工具函数（映射 / 归一 / id）集中在 lib/bossclaw/modelProfiles.ts，此处 re-export 方便 UI 单点引用。
export { modelFromProfile, profileFieldsFromModel, normalizeModelProfile, newModelProfileId, maskApiKey, hostOf, defaultProfileName } from '@/lib/bossclaw/modelProfiles';

export interface LLMConfig {
  provider: LLMProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type { LegacyBatchDelivery };

/** merge 时剥离到的旧分批配置（仅老用户升级后的首次启动存在，消费后置空） */
export let legacyBatchDelivery: LegacyBatchDelivery | null = null;

/** App 启动调用：取走一次性的旧分批配置（幂等；已消费后返回 null）。 */
export function consumeLegacyBatchDelivery(): LegacyBatchDelivery | null {
  const v = legacyBatchDelivery;
  legacyBatchDelivery = null;
  return v;
}

interface SettingsState {
  config: AppConfig;
  setConfig: (patch: Partial<AppConfig>) => void;
  /** 改「当前激活模型」。会同时回写激活条目，保证列表与实际请求一致。 */
  setModel: (patch: Partial<AppConfig['model']>) => void;
  applyProviderDefaults: (p: LLMProvider) => void;
  isLLMConfigured: () => boolean;
  // ===== 模型管理（多套已保存配置）=====
  /** 新增一条模型配置；返回新条目 id。默认直接设为当前（符合「加完就想用」的直觉）。 */
  addProfile: (seed: Partial<ModelProfile>, opts?: { activate?: boolean }) => string;
  updateProfile: (id: string, patch: Partial<ModelProfile>) => void;
  /** 删除一条；返回是否删除成功（最后一条不允许删，避免「一个模型都没有」的空态）。 */
  removeProfile: (id: string) => boolean;
  activateProfile: (id: string) => boolean;
  getActiveProfile: () => ModelProfile | null;
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      config: DEFAULT_CONFIG,
      setConfig: (patch) => set((s) => ({ config: { ...s.config, ...patch } })),
      setModel: (patch) =>
        set((s) => {
          const model = { ...s.config.model, ...patch };
          // 双向一致：config.model 变了，激活条目也要跟着变（否则切走再切回来会丢改动）
          const profiles = s.config.modelProfiles.map((p) =>
            p.id === s.config.activeProfileId
              ? { ...p, ...profileFieldsFromModel(model), updatedAt: Date.now() }
              : p,
          );
          return { config: { ...s.config, model, modelProfiles: profiles } };
        }),
      applyProviderDefaults: (p) =>
        set((s) => {
          const model: AppConfig['model'] = {
            ...s.config.model,
            provider: p,
            baseUrl: PROVIDER_DEFAULTS[p].baseUrl,
            model: PROVIDER_DEFAULTS[p].model,
          };
          const profiles = s.config.modelProfiles.map((it) =>
            it.id === s.config.activeProfileId
              ? { ...it, ...profileFieldsFromModel(model), updatedAt: Date.now() }
              : it,
          );
          return { config: { ...s.config, model, modelProfiles: profiles } };
        }),
      isLLMConfigured: () => {
        const { model } = get().config;
        return Boolean(model.apiKey && model.baseUrl && model.model);
      },
      addProfile: (seed, opts) => {
        const profile = normalizeModelProfile({ ...seed, id: seed.id || newModelProfileId(), createdAt: Date.now(), updatedAt: Date.now() });
        set((s) => {
          const profiles = [...s.config.modelProfiles, profile];
          const activate = opts?.activate !== false;
          return {
            config: {
              ...s.config,
              modelProfiles: profiles,
              ...(activate ? { activeProfileId: profile.id, model: modelFromProfile(profile) } : {}),
            },
          };
        });
        return profile.id;
      },
      updateProfile: (id, patch) =>
        set((s) => {
          const profiles = s.config.modelProfiles.map((p) =>
            p.id === id ? normalizeModelProfile({ ...p, ...patch, id: p.id, createdAt: p.createdAt, updatedAt: Date.now() }) : p,
          );
          const active = profiles.find((p) => p.id === s.config.activeProfileId);
          return {
            config: {
              ...s.config,
              modelProfiles: profiles,
              // 改的是当前激活条目 → 同步快照，下一次 AI 调用立刻生效
              ...(active ? { model: modelFromProfile(active) } : {}),
            },
          };
        }),
      removeProfile: (id) => {
        const s = get().config;
        if (s.modelProfiles.length <= 1) return false;
        const left = s.modelProfiles.filter((p) => p.id !== id);
        if (left.length === 0) return false;
        // 删的正是当前激活项 → 顺位切到剩下的第一条，不让 UI 停在「没有当前模型」的错位状态
        const nextActive = s.activeProfileId === id ? left[0] : null;
        set((st) => ({
          config: {
            ...st.config,
            modelProfiles: left,
            ...(nextActive ? { activeProfileId: nextActive.id, model: modelFromProfile(nextActive) } : {}),
          },
        }));
        return true;
      },
      activateProfile: (id) => {
        const p = get().config.modelProfiles.find((x) => x.id === id);
        if (!p) return false;
        set((s) => ({ config: { ...s.config, activeProfileId: p.id, model: modelFromProfile(p) } }));
        return true;
      },
      getActiveProfile: () => {
        const { modelProfiles, activeProfileId } = get().config;
        return modelProfiles.find((p) => p.id === activeProfileId) || modelProfiles[0] || null;
      },
    }),
    {
      // v2 命名空间：本次回滚强制重置旧 bossclaw-settings（含已被删除的 engineMode:'cloak' 持久化值）
      name: 'bossclaw-settings-v2',
      // P30：安全持久化——config 变更（含暂停冷却 pausedUntil 等安全字段）不得因 localStorage
      // 配额异常向上抛错中断引擎/UI；防抖合批也避免高频 setConfig 触发全量序列化
      storage: createSafePersistStorage(),
      // 浅合并持久化配置到最新 DEFAULT_CONFIG，自动补齐新增的安全字段
      // （老用户 localStorage 中缺少 maxDailySent 等字段时回退到安全默认值）。
      // P2-06：历史迁移收敛到 migrations/settingsMigrations.ts 注册表；
      // 本函数回归「纯合并」——batchDelivery 剥离走 extractLegacyBatchDelivery（不改写入参），
      // 其余迁移走 applyMigrations（只读入参、不改写）。
      merge: (persisted, current) => {
        const p = (persisted || {}) as Partial<SettingsState>;
        const pc = (p.config || {}) as Partial<AppConfig>;
        // 一次性剥离退役字段 batchDelivery：转存到模块级变量，由 App 启动迁移为定时任务（幂等）
        const legacy = extractLegacyBatchDelivery(pc);
        if (legacy.artifact) legacyBatchDelivery = legacy.artifact;
        // 剩余历史迁移（纯函数，只读入参）：每日目标/平台归一/模型名义/看门狗时长/模型条目化
        const migrated = applyMigrations(legacy.cleaned, {
          current: (current as SettingsState).config,
          deepseekMap: RETIRED_DEEPSEEK_MODEL_MAP,
        });
        return {
          ...current,
          ...p,
          config: {
            ...(current as SettingsState).config,
            ...legacy.cleaned,
            ...migrated,
          },
        };
      },
    }
  )
);

export const getLLMConfig = (): LLMConfig & AppConfig['model'] => {
  const { model } = useSettingsStore.getState().config;
  return model;
};

/** 当前激活的模型条目（含展示名称 / 测试时间等只在列表里用到的字段）。 */
export function getActiveModelProfile(): ModelProfile | null {
  return useSettingsStore.getState().getActiveProfile();
}

/** 兜底用的预置条目 id（迁移与「最后一条不可删」判断共用）。 */
export const FALLBACK_PROFILE_ID = DEFAULT_MODEL_PROFILE_ID;
