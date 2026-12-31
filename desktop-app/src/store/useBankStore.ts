// 题库状态：注册表 / 题目 / BM25 索引 / 导入
//
// 索引只在需要时构建（进题库 Tab 或发起面试），构建结果：
//   · 进程内缓存（模块级，切页不重建）；
//   · 落盘缓存 <userData>/mock-interview/bank/index.cache.json（键 = 题库指纹，可删）。
// 缓存只存 postings/lens/df/ids，不存题干与答案——题干从已加载的题库里按 id 回填，
// 避免把 11MB 的内置库在缓存里再抄一份。

import { create } from 'zustand';
import { electronApi } from '@/lib/electronApi';
import {
  BANK_DIRECTION_LABELS,
  bankFingerprint,
  buildIndex,
  buildRecallQuery,
  recall as runRecall,
  type BankMeta,
  type BankQuestion,
  type BankDirection,
  type BankCandidate,
  type Bm25Index,
  type IndexInput,
  type RecallResult,
} from '@/lib/bossclaw/mockInterviewBank';
import { bankQuestionVectorText, hashText, rrfFuse, vectorReady } from '@/lib/bossclaw/localVector';

interface SerializedIndex {
  v: 1;
  fingerprint: string;
  ids: string[];
  bankIds: string[];
  lens: number[];
  df: Array<[string, number]>;
  postings: Array<[string, Array<[number, number]>]>;
}

export interface BankIndexInfo {
  fingerprint: string;
  count: number;
  buildMs: number;
  /** 本次索引来源：命中磁盘缓存 / 现场重建 */
  source: 'cache' | 'built' | 'none';
  builtAt: number;
}

interface BankState {
  banks: BankMeta[];
  activeBankId: string | null;
  questions: Record<string, BankQuestion[]>;
  indexInfo: BankIndexInfo;
  /**
   * 向量召回状态：off = 未装包/不可用；syncing = 题库向量索引后台同步中；ready = 混合召回可用。
   * 诚实标注：off / syncing 时召回就是纯 BM25（关键词），不写「语义」。
   */
  vectorMode: 'off' | 'syncing' | 'ready';
  loading: boolean;
  busy: string;
  error: string;
  notice: string;

  refreshBanks: () => Promise<void>;
  selectBank: (bankId: string) => Promise<void>;
  ensureIndex: (opts?: { force?: boolean }) => Promise<BankIndexInfo>;
  /** 确保题库向量索引跟上当前启用的题库（后台增量；未装向量包时置 off，不报错） */
  ensureVectors: () => Promise<void>;
  clearCache: () => Promise<void>;

  createBank: (name: string) => Promise<BankMeta | null>;
  renameBank: (bankId: string, name: string) => Promise<boolean>;
  deleteBank: (bankId: string) => Promise<boolean>;
  toggleBank: (bankId: string, enabled: boolean) => Promise<void>;
  restoreBuiltin: () => Promise<void>;

  addQuestion: (bankId: string, q: Partial<BankQuestion>) => Promise<boolean>;
  updateQuestion: (bankId: string, questionId: string, patch: Partial<BankQuestion>) => Promise<boolean>;
  deleteQuestion: (bankId: string, questionId: string) => Promise<void>;

  /** 写入已准备好的导入题目（校验与去重在 UI 层完成） */
  writeImport: (bankId: string, questions: BankQuestion[], mode: 'append' | 'replace') => Promise<boolean>;

  recall: (opts: {
    jobTitle?: string;
    roleLabel?: string;
    difficultyLabel?: string;
    jdText?: string;
    skills?: string[];
    directions?: BankDirection[];
    difficulty?: 'basic' | 'standard' | 'stress' | null;
    excludeIds?: Set<string>;
    topK?: number;
  }) => Promise<RecallResult | null>;

  reset: () => void;
}

let indexCache: Bm25Index | null = null;
let indexDocs = new Map<string, BankQuestion>();
let building: Promise<BankIndexInfo> | null = null;
// 向量索引侧的单飞状态：同名签名在途时复用同一个 Promise，避免重复建索引
let bankVectorSyncing: Promise<void> | null = null;
let bankVectorSyncingSig = '';

function serialize(index: Bm25Index): string {
  const data: SerializedIndex = {
    v: 1,
    fingerprint: index.fingerprint,
    ids: index.docs.map((q) => q.id),
    bankIds: index.bankIds,
    lens: index.lens,
    df: [...index.df.entries()],
    postings: [...index.postings.entries()].map(([term, list]) => [
      term,
      list.map((p) => [p.d, p.tf] as [number, number]),
    ]),
  };
  return JSON.stringify(data);
}

function hydrate(text: string, docs: Map<string, BankQuestion>, fingerprint: string): Bm25Index | null {
  try {
    const data = JSON.parse(text) as SerializedIndex;
    if (!data || data.v !== 1 || data.fingerprint !== fingerprint) return null;
    if (!Array.isArray(data.ids) || data.ids.length !== data.lens.length) return null;
    const ordered: BankQuestion[] = [];
    for (const id of data.ids) {
      const q = docs.get(id);
      if (!q) return null;
      ordered.push(q);
    }
    const totalLen = data.lens.reduce((s, x) => s + x, 0);
    return {
      fingerprint,
      docs: ordered,
      bankIds: data.bankIds,
      lens: data.lens,
      avgdl: ordered.length ? totalLen / ordered.length : 0,
      df: new Map(data.df),
      postings: new Map(data.postings.map(([term, list]) => [term, list.map(([d, tf]) => ({ d, tf }))])),
      builtAt: Date.now(),
      buildMs: 0,
    };
  } catch {
    return null;
  }
}

export const useBankStore = create<BankState>()((set, get) => ({
  banks: [],
  activeBankId: null,
  questions: {},
  indexInfo: { fingerprint: '', count: 0, buildMs: 0, source: 'none', builtAt: 0 },
  vectorMode: 'off',
  loading: false,
  busy: '',
  error: '',
  notice: '',

  refreshBanks: async () => {
    set({ loading: true });
    const r = await electronApi.mockInterview.bankList();
    if (!r.ok) {
      set({ loading: false, error: r.error || '读取题库失败' });
      return;
    }
    const banks = r.banks;
    const active = get().activeBankId && banks.some((b) => b.id === get().activeBankId)
      ? get().activeBankId
      : banks.find((b) => b.type === 'builtin')?.id || banks[0]?.id || null;
    set({ banks, activeBankId: active, loading: false, error: '' });
    if (active && !get().questions[active]) await get().selectBank(active);
  },

  selectBank: async (bankId) => {
    set({ activeBankId: bankId });
    if (get().questions[bankId]) return;
    set({ busy: 'load-bank' });
    const r = await electronApi.mockInterview.bankRead(bankId);
    set((s) => ({
      busy: '',
      questions: { ...s.questions, [bankId]: r.ok ? r.questions : [] },
      error: r.ok ? '' : r.error || '读取题库失败',
    }));
  },

  ensureIndex: async (opts = {}) => {
    if (building) return building;
    // 用户可能从工作台直接发起面试、从没打开过题库 Tab：注册表为空时先加载，
    // 否则会「静默地不使用题库」（配置页写着启用，实际没召回）。
    if (!get().banks.length) await get().refreshBanks();
    const state = get();
    const enabled = state.banks.filter((b) => b.enabled);
    const fingerprint = bankFingerprint(enabled);
    if (!opts.force && indexCache && indexCache.fingerprint === fingerprint) {
      return { ...state.indexInfo, count: indexCache.docs.length, source: 'cache' };
    }
    if (!enabled.length) {
      indexCache = null;
      const info: BankIndexInfo = { fingerprint, count: 0, buildMs: 0, source: 'none', builtAt: Date.now() };
      set({ indexInfo: info });
      return info;
    }

    building = (async () => {
      set({ busy: 'build-index' });
      // 让「正在构建题库索引…」先渲染出来，再开始同步切词
      await new Promise((r) => setTimeout(r, 30));
      try {
        const docs = new Map<string, BankQuestion>();
        const inputs: IndexInput[] = [];
        for (const bank of enabled) {
          let qs = get().questions[bank.id];
          if (!qs) {
            const r = await electronApi.mockInterview.bankRead(bank.id);
            if (!r.ok) continue;
            qs = r.questions;
            set((s) => ({ questions: { ...s.questions, [bank.id]: r.questions } }));
          }
          for (const q of qs) {
            docs.set(q.id, q);
            inputs.push({ question: q, bankId: bank.id });
          }
        }

        let index: Bm25Index | null = null;
        let sourceInfo: BankIndexInfo['source'] = 'built';
        if (!opts.force) {
          const cached = await electronApi.mockInterview.bankCacheRead();
          if (cached.ok && cached.data) index = hydrate(cached.data, docs, fingerprint);
          if (index) sourceInfo = 'cache';
        }
        if (!index) index = buildIndex(inputs, fingerprint);

        indexCache = index;
        indexDocs = docs;
        const info: BankIndexInfo = {
          fingerprint,
          count: index.docs.length,
          buildMs: index.buildMs,
          source: sourceInfo,
          builtAt: Date.now(),
        };
        set({ indexInfo: info, busy: '' });
        // 装了向量包就在后台把题库向量索引补齐（不阻塞 BM25 召回；全量内置库约 1–2 分钟）
        void get().ensureVectors().catch(() => undefined);

        // 落盘只在现场重建时做；命中缓存当然不用再写
        if (sourceInfo === 'built' && inputs.length > 0) {
          void electronApi.mockInterview.bankCacheWrite(serialize(index));
        }
        return info;
      } catch (e) {
        set({ busy: '', error: `题库索引构建失败：${(e as Error).message}` });
        return { fingerprint, count: 0, buildMs: 0, source: 'none', builtAt: Date.now() } as BankIndexInfo;
      } finally {
        building = null;
      }
    })();
    return building;
  },

  ensureVectors: async () => {
    const index = indexCache;
    if (!index || !index.docs.length) {
      set((s) => (s.vectorMode === 'off' ? s : { vectorMode: 'off' }));
      return;
    }
    // 仅对当前 index 里的启用题库题目同步（禁用/删除的题库不进向量集合）
    const items = index.docs.map((q, i) => {
      const text = bankQuestionVectorText(q.text);
      return { id: q.id, hash: hashText(text), text, bankId: index.bankIds[i] };
    });
    const sig = hashText(items.map((it) => `${it.id}:${it.hash}`).join('\n'));
    if (bankVectorSyncing) {
      // 同一批内容正在同步：复用；不同内容（题库变动）时等本轮结束由调用方下次重试
      if (bankVectorSyncingSig === sig) return bankVectorSyncing;
      return;
    }
    const st = await electronApi.vector.status();
    if (!vectorReady(st)) {
      set((s) => (s.vectorMode === 'off' ? s : { vectorMode: 'off' }));
      return;
    }
    set((s) => (s.vectorMode === 'syncing' ? s : { vectorMode: 'syncing' }));
    const plan = await electronApi.vector.sync({
      collection: 'bank',
      plan: true,
      items: items.map(({ id, hash }) => ({ id, hash })),
    });
    if (!plan.ok) {
      set({ vectorMode: 'off' });
      return;
    }
    const missing = new Set(plan.missing || []);
    if (!plan.stale && missing.size === 0) {
      set({ vectorMode: 'ready' });
      return;
    }
    const full = items.map((it) => (plan.stale || missing.has(it.id) ? { id: it.id, hash: it.hash, text: it.text } : { id: it.id, hash: it.hash }));
    bankVectorSyncingSig = sig;
    const run = (async () => {
      try {
        const r = await electronApi.vector.sync({ collection: 'bank', items: full });
        if (r.ok) set({ vectorMode: 'ready' });
        else set({ vectorMode: 'off' });
      } catch {
        set({ vectorMode: 'off' });
      } finally {
        bankVectorSyncing = null;
        bankVectorSyncingSig = '';
      }
    })();
    bankVectorSyncing = run;
    return run;
  },

  clearCache: async () => {
    await electronApi.mockInterview.bankCacheClear();
    indexCache = null;
    await get().ensureIndex({ force: true });
  },

  createBank: async (name) => {
    set({ busy: 'create-bank', error: '' });
    const r = await electronApi.mockInterview.bankCreate(name);
    set({ busy: '' });
    if (!r.ok || !r.bank) {
      set({ error: r.error || '新建题库失败' });
      return null;
    }
    await get().refreshBanks();
    await get().selectBank(r.bank.id);
    set({ notice: `已新建题库「${r.bank.name}」` });
    return r.bank;
  },

  renameBank: async (bankId, name) => {
    const r = await electronApi.mockInterview.bankRename(bankId, name);
    if (!r.ok) {
      set({ error: r.error || '重命名失败' });
      return false;
    }
    await get().refreshBanks();
    return true;
  },

  deleteBank: async (bankId) => {
    const r = await electronApi.mockInterview.bankDelete(bankId);
    if (!r.ok) {
      set({ error: r.error || '删除题库失败' });
      return false;
    }
    set((s) => {
      const questions = { ...s.questions };
      delete questions[bankId];
      return { questions, activeBankId: s.activeBankId === bankId ? null : s.activeBankId };
    });
    indexCache = null;
    await get().refreshBanks();
    return true;
  },

  toggleBank: async (bankId, enabled) => {
    const r = await electronApi.mockInterview.bankToggle(bankId, enabled);
    if (!r.ok) {
      set({ error: r.error || '切换题库失败' });
      return;
    }
    indexCache = null;
    set((s) => ({
      banks: s.banks.map((b) => (b.id === bankId ? { ...b, enabled } : b)),
      indexInfo: { ...s.indexInfo, source: 'none' },
    }));
  },

  restoreBuiltin: async () => {
    const r = await electronApi.mockInterview.bankRestoreBuiltin();
    if (!r.ok) {
      set({ error: r.error || '恢复内置题库失败' });
      return;
    }
    indexCache = null;
    await get().refreshBanks();
    set({ notice: '内置题库已恢复' });
  },

  addQuestion: async (bankId, q) => {
    set({ busy: 'add-question', error: '' });
    const r = await electronApi.mockInterview.bankAddQuestion(bankId, q);
    set({ busy: '' });
    if (!r.ok) {
      set({ error: r.error || '新增题目失败' });
      return false;
    }
    await refreshBankQuestions(set, get, bankId);
    indexCache = null;
    await get().ensureIndex({ force: true });
    set({ notice: '已新增 1 道题，索引已重建' });
    return true;
  },

  updateQuestion: async (bankId, questionId, patch) => {
    set({ busy: 'update-question', error: '' });
    const r = await electronApi.mockInterview.bankUpdateQuestion(bankId, questionId, patch);
    set({ busy: '' });
    if (!r.ok) {
      set({ error: r.error || '保存题目失败' });
      return false;
    }
    await refreshBankQuestions(set, get, bankId);
    indexCache = null;
    await get().ensureIndex({ force: true });
    return true;
  },

  deleteQuestion: async (bankId, questionId) => {
    const r = await electronApi.mockInterview.bankDeleteQuestion(bankId, questionId);
    if (!r.ok) {
      set({ error: r.error || '删除题目失败' });
      return;
    }
    await refreshBankQuestions(set, get, bankId);
    indexCache = null;
    await get().ensureIndex({ force: true });
  },

  writeImport: async (bankId, questions, mode) => {
    set({ busy: 'import', error: '' });
    // 一次 IPC 写入：主进程用 tmp + rename 原子落盘，中途失败不会留下半份题库。
    // （不要分块：分块会在第 N 块失败时留下前 N-1 块，违反「失败即保持导入前状态」。）
    try {
      const r = await electronApi.mockInterview.bankImport(bankId, questions, mode);
      if (!r.ok) throw new Error(r.error || '写入失败');
      await refreshBankQuestions(set, get, bankId);
      indexCache = null;
      await get().ensureIndex({ force: true });
      set({ busy: '', notice: `已导入 ${questions.length} 道题，索引已重建` });
      return true;
    } catch (e) {
      set({ busy: '', error: (e as Error).message });
      return false;
    }
  },

  recall: async (opts) => {
    const info = await get().ensureIndex();
    if (!indexCache || !info.count) return null;
    if (get().vectorMode !== 'ready') void get().ensureVectors().catch(() => undefined);
    const query = buildRecallQuery(opts);
    const enabledIds = get().banks.filter((b) => b.enabled).map((b) => b.id);
    const topK = Math.max(1, Math.min(50, Number(opts.topK) || 20));
    const base = runRecall(indexCache, {
      queryText: query,
      topK,
      directions: opts.directions,
      difficulty: opts.difficulty ?? null,
      excludeIds: opts.excludeIds,
      enabledBankIds: enabledIds,
    });
    // 混合召回（B2）：BM25 名次 + 向量名次做 RRF（k=60），只改名次不改题面；向量不可用/索引未就绪 → 纯 BM25。
    if (get().vectorMode !== 'ready' || !indexCache) return { ...base, mode: 'bm25' as const };
    try {
      const enabledSet = new Set(enabledIds);
      const excludeSet = opts.excludeIds instanceof Set ? opts.excludeIds : new Set(opts.excludeIds || []);
      const wantDirs: BankDirection[] = (opts.directions || []).filter((d) => d !== 'general');
      const wantDiff = opts.difficulty || null;
      const candIds: string[] = [];
      for (let i = 0; i < indexCache.docs.length; i += 1) {
        const q = indexCache.docs[i];
        if (excludeSet.has(q.id) || !enabledSet.has(indexCache.bankIds[i])) continue;
        // 与 BM25 同口径的软过滤：BM25 触发过放宽（relaxed）时向量侧也不再加方向/难度限制
        if (!base.relaxed) {
          if (wantDirs.length) {
            const hit = q.directions.includes('general') || q.directions.some((d) => wantDirs.includes(d));
            if (!hit) continue;
          }
          if (wantDiff && q.difficulty !== wantDiff) continue;
        }
        candIds.push(q.id);
      }
      if (!candIds.length) return { ...base, mode: 'bm25' as const };
      const v = await electronApi.vector.search({
        collection: 'bank',
        query,
        candidateIds: candIds,
        topK: Math.max(20, topK * 2),
      });
      if (!v.ok || !v.hits.length) {
        if (v.code === 'not_installed' || v.code === 'runtime_missing') set({ vectorMode: 'off' });
        return { ...base, mode: 'bm25' as const };
      }
      const fused = rrfFuse([base.candidates.map((c) => c.id), v.hits.map((h) => h.id)], 60).slice(0, topK);
      const idxById = new Map<string, number>();
      indexCache.docs.forEach((q, i) => idxById.set(q.id, i));
      const candidates: BankCandidate[] = [];
      for (const f of fused) {
        const i = idxById.get(f.id);
        if (i == null) continue;
        const q = indexCache.docs[i];
        candidates.push({
          id: q.id,
          bankId: indexCache.bankIds[i],
          text: q.text,
          directions: q.directions,
          difficulty: q.difficulty,
          category: q.category,
          tags: q.tags,
          keyPointCount: (q.keyPoints || []).length,
        });
      }
      if (!candidates.length) return { ...base, mode: 'bm25' as const };
      return { ...base, candidates, mode: 'hybrid' as const, vectorHits: v.hits.length };
    } catch {
      return { ...base, mode: 'bm25' as const };
    }
  },

  reset: () => {
    indexCache = null;
    indexDocs = new Map();
    building = null;
    bankVectorSyncing = null;
    bankVectorSyncingSig = '';
    set({
      banks: [],
      activeBankId: null,
      questions: {},
      indexInfo: { fingerprint: '', count: 0, buildMs: 0, source: 'none', builtAt: 0 },
      vectorMode: 'off',
      error: '',
      notice: '',
    });
  },
}));

async function refreshBankQuestions(
  set: (fn: (s: BankState) => Partial<BankState>) => void,
  get: () => BankState,
  bankId: string,
): Promise<void> {
  const r = await electronApi.mockInterview.bankRead(bankId);
  if (!r.ok) return;
  set((s) => ({ questions: { ...s.questions, [bankId]: r.questions } }));
  // 注册表里的条数也要跟着更新
  const list = await electronApi.mockInterview.bankList();
  if (list.ok) set(() => ({ banks: list.banks }));
  void get;
}

/** 供出题侧使用：不依赖 React 生命周期 */
export function recallCandidates(opts: Parameters<BankState['recall']>[0]): Promise<RecallResult | null> {
  return useBankStore.getState().recall(opts);
}

export function indexSnapshot(): { index: Bm25Index | null; docs: Map<string, BankQuestion> } {
  return { index: indexCache, docs: indexDocs };
}

export const BANK_DIRECTION_OPTIONS = (Object.keys(BANK_DIRECTION_LABELS) as BankDirection[]).map((k) => ({
  value: k,
  label: BANK_DIRECTION_LABELS[k],
}));
