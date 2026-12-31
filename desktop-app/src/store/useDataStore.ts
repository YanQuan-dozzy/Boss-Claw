import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createSafePersistStorage } from '@/lib/persistSafe';
import { isQueueFileMode } from '@/lib/bossclaw/queueMode';
import { isExternalPending, normalizeCapturedUrl } from '@/lib/bossclaw/extensionCapture';
import { stampTracking } from '@/lib/bossclaw/extensionTracking';
import type {
  DirectionPlan,
  PendingItem,
  Profile,
  ProfileDraft,
  Stats,
  TaskRun,
  JobMeta,
  JobAnalysis,
  ImageResume,
  QualifiedJobExport,
  StoryEntry,
  OfferEntry,
} from '@/lib/bossclaw/types';
import { DEFAULT_STATS, DEFAULT_PROFILE, DEFAULT_PROFILE_DRAFT, DEFAULT_DIRECTION_PLAN, today } from '@/lib/bossclaw/defaults';
import { cleanCompanyName } from '@/lib/bossclaw/jobDisplay';

/** 达标岗位本地缓存上限：最多保留最近 N 天（按日期分组）的达标岗位数据，超出自动清理更早几天的数据，
 *  防止 localStorage 体积无限膨胀（写盘体积直接决定每次 persist 的主线程序列化开销）。
 * 口径修正：localStorage 的真实上限是 52,428,800 码元（≈50 Mi，见 lib/storage.ts 实测），
 *  不是历史文档里的 5 MB；按每天约 460 条估算，7 天（≈3200 条）只占约 0.6%，7 天并非配额压力点。 */
const MAX_QUALIFIED_CACHE_DAYS = 7;

/** 裁剪达标岗位缓存：日期键多于上限时，删除最早（更久之前）的日期分组 */
function pruneQualifiedCache(records: Record<string, QualifiedJobExport[]>, maxDays: number): Record<string, QualifiedJobExport[]> {
  const keys = Object.keys(records);
  if (keys.length <= maxDays) return records;
  // 日期键为 YYYY-MM-DD，字典序即时间序，升序后最前面的是最早几天
  const sorted = keys.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const toDrop = keys.length - maxDays;
  const dropSet = new Set(sorted.slice(0, toDrop));
  const pruned: Record<string, QualifiedJobExport[]> = {};
  for (const k of sorted) {
    if (!dropSet.has(k)) pruned[k] = records[k];
  }
  return pruned;
}

/** 经历补充材料（用户导入的补充经历**文件引用**，会话内存态，不持久化） */
export interface ExperienceMaterial {
  id: string;
  /** 来源文件名（展示用） */
  name: string;
  /** 文件绝对路径：正文不缓存，每次调用 AI 前经主进程现读 */
  path: string;
  addedAt: number;
}

interface DataState {
  resumeText: string;
  resumeFileName: string;
  /**
   * 经历补充材料（**会话内存态，不持久化**）：用户导入的补充经历文件仅记绝对路径，
   * 正文在每次调用 AI 前由主进程从磁盘现读并重新解析（外部改了文件即时生效，应用内不存内容副本）。
   * 口径：**仅用于定制简历链路**（定制简历内容与 JD 要点判定），既不改动 resumeText，也不参与
   * 职业画像生成与工作台评分口径。
   */
  experienceMaterials: ExperienceMaterial[];
  resumeImage: string | null; // dataURL，非持久化
  /** 图片简历（base64，持久化）：首次沟通后自动打包发送 */
  imageResumes: ImageResume[];
  /** AI 生成的求职打招呼语（持久化）：定制简历「存入打招呼语」写入，工作台岗位沟通可选用（无招呼语时兜底） */
  greetings: string[];
  /**
   * 个人故事库（持久化）：沉淀 STAR 素材。
   * 每条都挂 `source.excerpt`（逐字来自简历），**不参与任何投递判定**，只是素材池。
   */
  storyBank: StoryEntry[];
  /**
   * Offer 对比（持久化）：用户手工录入的多份 offer。
   * 与求职进展（progressStage）无关，不参与任何投递 / 排序判定。
   */
  offers: OfferEntry[];
  /** 简历中心「打招呼语提示词」输入框内容（持久化）。
   *  生成时的提示词来源优先级：① skill（greetings 技能，含用户自定义技能）→ ② 本输入框内容 → ③ 都不满足则本地规则。 */
  greetingPrompt: string;
  /** 沟通信息（持久化）：用户自行填写的面试时间/到岗时间等真实信息，AI 跟聊回复 HR 时引用；留空则维持原回复行为 */
  communicationInfo: string;
  profile: Profile | null;
  profileDraft: ProfileDraft | null;
  directionPlan: DirectionPlan | null;
  pending: PendingItem[];
  taskRuns: TaskRun[];
  stats: Stats;
  /** 达标岗位导出记录（持久化）：按「日期 → 该日已导出的达标岗位」累积，用于当天内去重 */
  qualifiedExports: Record<string, QualifiedJobExport[]>;
  /**
   * 最近删除缓冲（可撤销）：一次「清理 / 批量删除」把被删条目连同样式完整存下来，
   * 用户点「撤销」即原样回到队列。只保留最近 50 条 / 7 天，随队列一起持久化 ——
   * 重启后仍能撤销，这是「删了才发现删错」的唯一兜底。
   */
  recentlyDeleted: { at: number; item: PendingItem }[];

  setResumeText: (text: string, fileName?: string) => void;
  /** 追加一条经历补充材料（只记文件路径，正文每次调用现读） */
  addExperienceMaterial: (item: { name: string; path: string; id?: string }) => void;
  removeExperienceMaterial: (id: string) => void;
  clearExperienceMaterials: () => void;
  setResumeImage: (dataUrl: string | null) => void;
  setImageResumes: (items: ImageResume[]) => void;
  addImageResume: (item: ImageResume) => void;
  removeImageResume: (id: string) => void;
  setGreetings: (items: string[]) => void;
  /** 整体替换个人故事库（P1-5）：增删都走 storyBank.ts 的纯函数算好再写入 */
  setStoryBank: (items: StoryEntry[]) => void;
  /** 整体替换 offer 列表（P2-1）：增删改都走 offerCompare.ts / 面板内纯函数 */
  setOffers: (items: OfferEntry[]) => void;
  setGreetingPrompt: (prompt: string) => void;
  setCommunicationInfo: (info: string) => void;
  setProfile: (p: Profile | null) => void;
  setProfileDraft: (d: ProfileDraft | null) => void;
  setDirectionPlan: (p: DirectionPlan | null) => void;

  addPendingItem: (item: PendingItem) => void;
  updatePending: (id: string, patch: Partial<PendingItem>) => void;
  setPending: (items: PendingItem[]) => void;
  /** 删除单条岗位记录（含已投递终态）：仅从队列移除，不改动其它岗位 */
  removePending: (id: string) => void;
  /** 批量删除岗位记录（如清理「已投递」堆积）：按 id 移除，未命中的 id 自动忽略 */
  removePendingMany: (ids: string[]) => void;
  /** 软删除（可撤销）：先放进 recentlyDeleted 再从队列移除；返回实际移动的条数 */
  softRemovePendingMany: (ids: string[]) => number;
  /** 撤销最近的软删除（默认全量恢复；传 ids 只恢复指定条目） */
  restoreRecentlyDeleted: (ids?: string[]) => number;
  /** 丢弃撤销缓冲（用户明确不再需要 / 超期清理） */
  purgeRecentlyDeleted: () => void;

  upsertTaskRun: (run: TaskRun) => void;
  updateTaskRun: (id: string, patch: Partial<TaskRun>) => void;
  setTaskRuns: (runs: TaskRun[]) => void;
  /** 删除单条任务（仅移除该卡片，不动其它任务与岗位记录） */
  removeTaskRun: (id: string) => void;
  /** 追加某日的达标岗位导出记录（用于当天内去重累积） */
  mergeQualifiedExports: (date: string, items: QualifiedJobExport[]) => void;

  recomputeStats: () => void;
  resetDailyStats: () => void;
  /**
   * 启动水合：把主进程数据文件里读回的 pending / qualifiedExports / 简历灌入 store（issue #10）。
   * 仅在启动阶段调用一次；调用后立刻重算 stats，保证持久化的统计与文件队列一致。
   * resume 缺省时保持 store 当前值（迁移失败的老数据仍从 localStorage 水合而来）。
   */
  hydrateFromFile: (
    pending: PendingItem[],
    qualifiedExports: Record<string, QualifiedJobExport[]>,
    resume?: { resumeText?: string; resumeFileName?: string; imageResumes?: ImageResume[] },
  ) => void;
}

export const useDataStore = create<DataState>()(
  persist(
    (set, get) => ({
      resumeText: '',
      resumeFileName: '',
      experienceMaterials: [],
      resumeImage: null,
      imageResumes: [],
      greetings: [],
      storyBank: [],
      offers: [],
      greetingPrompt: '',
      communicationInfo: '',
      profile: DEFAULT_PROFILE,
      profileDraft: DEFAULT_PROFILE_DRAFT,
      directionPlan: DEFAULT_DIRECTION_PLAN,
      pending: [],
      taskRuns: [],
      stats: DEFAULT_STATS,
      qualifiedExports: {},
      recentlyDeleted: [],

      setResumeText: (text, fileName) =>
        set((s) => {
          // 本地存储容量保护（借鉴 AI-BossJob 的自动截断降级方案）：
          // 简历原文过长时截断保存，避免单次写盘体积过大（配额口径见 lib/storage.ts 实测值）
          const MAX_RESUME_CHARS = 160_000;
          const raw = String(text || '');
          const stored = raw.length > MAX_RESUME_CHARS ? raw.slice(0, MAX_RESUME_CHARS) : raw;
          return {
            resumeText: stored,
            resumeFileName: fileName ?? s.resumeFileName,
          };
        }),
      setResumeImage: (dataUrl) => set({ resumeImage: dataUrl }),
      addExperienceMaterial: (item) =>
        set((s) => {
          const path = String(item.path || '').trim();
          if (!path) return s;
          // 同一文件重复导入直接忽略（按路径判重）
          if (s.experienceMaterials.some((m) => m.path === path)) return s;
          const next: ExperienceMaterial = {
            id: item.id || `mat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            name: String(item.name || '').trim() || path.split(/[\\/]/).pop() || '补充材料',
            path,
            addedAt: Date.now(),
          };
          return { experienceMaterials: [...s.experienceMaterials, next] };
        }),
      removeExperienceMaterial: (id) =>
        set((s) => ({ experienceMaterials: s.experienceMaterials.filter((m) => m.id !== id) })),
      clearExperienceMaterials: () => set({ experienceMaterials: [] }),
      setImageResumes: (items) => set({ imageResumes: items }),
      addImageResume: (item) => set((s) => ({ imageResumes: [...s.imageResumes, item] })),
      removeImageResume: (id) => set((s) => ({ imageResumes: s.imageResumes.filter((r) => r.id !== id) })),
      setGreetings: (items) => set({ greetings: Array.isArray(items) ? items.filter((g) => String(g || '').trim().length >= 8) : [] }),
      setStoryBank: (items) => set({ storyBank: Array.isArray(items) ? items : [] }),
      setOffers: (items) => set({ offers: Array.isArray(items) ? items : [] }),
      setGreetingPrompt: (prompt) => set({ greetingPrompt: String(prompt || '').trim() }),
      setCommunicationInfo: (info) => set({ communicationInfo: String(info || '') }),
      setProfile: (p) => set({ profile: p }),
      setProfileDraft: (d) => set({ profileDraft: d }),
      setDirectionPlan: (p) => set({ directionPlan: p }),

      addPendingItem: (item) =>
        set((s) => {
          // 同岗位查重：同一岗位（归一化去 query/hash 后 URL **或** jobId 任一相同）已入队则不再叠卡。
          // 归一化 URL 在某些采集场景仍会漏（同一岗位 anchor href 与 dataJobId 构造 url 可能不同），
          // 故叠加 jobId（BOSS encryptJobId / 平台岗位 id 的稳定标识）判重；
          // 再叠加软匹配（sameJobSoft）兜底「真实 URL/jobId 与稳定哈希兜底身份」跨形态重复
          // （智联 span 变体无 jobdetail 锚点且主进程注解未命中 → 弱身份，键与强身份恒不同，
          // 同一岗位一次采到真实链接、一次落到哈希兜底时会被判成两个岗位）。
          // 企业官网可能只用 query 或 hash 路由区分岗位，扩展入库须与采集箱采用同一归一化规则。
          const external = isExternalPending(item);
          const key = external ? normalizeCapturedUrl(item.job.url || '') : jobUrlKey(item.job);
          const jid = String(item.job?.jobId || '')
            .trim()
            .toLowerCase();
          const hit = s.pending.some((p) =>
            (key && (external ? normalizeCapturedUrl(p.job.url || '') : jobUrlKey(p.job)) === key) ||
            (jid && String(p.job?.jobId || '').trim().toLowerCase() === jid) ||
            sameJobSoft(item.job, p.job)
          );
          if (hit) return s;
          return { pending: [item, ...s.pending] };
        }),
      updatePending: (id, patch) =>
        set((s) => ({ pending: s.pending.map((p) => (p.id === id ? stampTracking(p, { ...p, ...patch }) : p)) })),
      setPending: (items) => set((s) => {
        const existing = new Map(s.pending.filter(isExternalPending).map(p => [p.id, p]));
        if (!existing.size) return { pending: items };
        return { pending: items.map(p => {
          const previous = existing.get(p.id);
          return previous ? stampTracking(previous, p) : p;
        }) };
      }),
      removePending: (id) =>
        set((s) => {
          // 无变化时返回原 state，避免无意义地触发一次整包持久化
          if (!s.pending.some((p) => p.id === id)) return s;
          return { pending: s.pending.filter((p) => p.id !== id) };
        }),
      removePendingMany: (ids) =>
        set((s) => {
          const targets = new Set((Array.isArray(ids) ? ids : []).map(String));
          if (!targets.size) return s;
          const next = s.pending.filter((p) => !targets.has(p.id));
          if (next.length === s.pending.length) return s;
          return { pending: next };
        }),

      softRemovePendingMany: (ids) => {
        const targets = new Set((Array.isArray(ids) ? ids : []).map(String));
        if (!targets.size) return 0;
        let moved = 0;
        set((s) => {
          const removed = s.pending.filter((p) => targets.has(p.id));
          if (!removed.length) return s;
          moved = removed.length;
          const now = Date.now();
          const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
          // 上限 50 条 / 7 天：缓冲只为「刚删错了」，不是回收站
          const buffer = [
            ...s.recentlyDeleted.filter((r) => r.at >= weekAgo),
            ...removed.map((item) => ({ at: now, item })),
          ].slice(-50);
          return { pending: s.pending.filter((p) => !targets.has(p.id)), recentlyDeleted: buffer };
        });
        return moved;
      },

      restoreRecentlyDeleted: (ids) => {
        let restored = 0;
        set((s) => {
          const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
          const back = s.recentlyDeleted.filter((r) => (want ? want.has(r.item.id) : true));
          if (!back.length) return s;
          // 已存在的 id 不重复插入（避免撤销把同一岗位放两遍）
          const alive = new Set(s.pending.map((p) => p.id));
          const add = back.filter((r) => !alive.has(r.item.id)).map((r) => r.item);
          restored = add.length;
          const kept = s.recentlyDeleted.filter((r) => !(want ? want.has(r.item.id) : true));
          return { pending: [...s.pending, ...add], recentlyDeleted: kept };
        });
        return restored;
      },

      purgeRecentlyDeleted: () => set({ recentlyDeleted: [] }),

      upsertTaskRun: (run) =>
        set((s) => {
          const exists = s.taskRuns.some((r) => r.id === run.id);
          return { taskRuns: exists ? s.taskRuns.map((r) => (r.id === run.id ? { ...r, ...run } : r)) : [run, ...s.taskRuns] };
        }),
      updateTaskRun: (id, patch) =>
        set((s) => ({ taskRuns: s.taskRuns.map((r) => (r.id === id ? { ...r, ...patch } : r)) })),
      setTaskRuns: (runs) => set({ taskRuns: runs }),
      removeTaskRun: (id) => set((s) => ({ taskRuns: s.taskRuns.filter((r) => r.id !== id) })),
      mergeQualifiedExports: (date, items) =>
        set((s) => {
          const next = { ...s.qualifiedExports, [date]: items };
          return { qualifiedExports: pruneQualifiedCache(next, MAX_QUALIFIED_CACHE_DAYS) };
        }),

      recomputeStats: () => {
        const { pending, stats } = get();
        // 单次遍历聚合，替代原先 6 次 filter
        let sent = 0;
        let skipped = 0;
        let failed = 0;
        let pendingCount = 0;
        let analyzed = 0;
        for (const p of pending) {
          if (isExternalPending(p)) continue;
          if (p.status === 'sent') sent += 1;
          else if (p.status === 'skipped') skipped += 1;
          else if (p.status === 'failed') failed += 1;
          if (p.status === 'approved' || p.status === 'approved_queue' || p.status === 'pending') pendingCount += 1;
          if (p.analysis) analyzed += 1;
        }
        const next = {
          ...stats,
          sent,
          skipped,
          failed,
          pending: pendingCount,
          discovered: pending.length,
          analyzed,
        };
        // 计数未变化时跳过 set，避免无条件 persist 对整个数据包（含 base64 图片简历）重复序列化
        if (
          stats.sent === next.sent &&
          stats.skipped === next.skipped &&
          stats.failed === next.failed &&
          stats.pending === next.pending &&
          stats.discovered === next.discovered &&
          stats.analyzed === next.analyzed
        ) {
          return;
        }
        set({ stats: next });
      },
      resetDailyStats: () => set({ stats: { ...DEFAULT_STATS, date: today() } }),
      hydrateFromFile: (pending, qualifiedExports, resume) => {
        const patch: Partial<DataState> = {
          pending: Array.isArray(pending) ? pending : [],
          qualifiedExports: qualifiedExports && typeof qualifiedExports === 'object' ? qualifiedExports : {},
        };
        // 简历已迁到 <userData>/queue/resume.json；缺省字段不覆盖（兼容迁移失败 / 旧文件）
        if (resume) {
          if (typeof resume.resumeText === 'string') patch.resumeText = resume.resumeText;
          if (typeof resume.resumeFileName === 'string') patch.resumeFileName = resume.resumeFileName;
          if (Array.isArray(resume.imageResumes)) patch.imageResumes = resume.imageResumes;
        }
        set(patch);
        // 文件队列是唯一事实来源，统计需立即对齐（否则持久化的 stats 会停留在 localStorage 旧值）
        get().recomputeStats();
      },
    }),
    {
      name: 'bossclaw-data',
      // 防抖 + 容错持久化。日志（logs/chatLogs）已拆至独立键 bossclaw-runtime-logs，
      // 本键不再承载高频写入的日志与运行时产物，序列化体积与写盘频率大幅下降；
      // 仍保留防抖合批（短窗口内多次 set 只写一次）+ 配额超限兜底（仅丢弃该次持久化，绝不抛进业务代码）。
      storage: createSafePersistStorage(),
      // 版本迁移：v1 起对存量 pending 清洗公司名（剔除采集误把地名当公司名写入的脏数据，
      // 如「深圳·南山区·科技园」），修复「数据统计 · 公司 Top」把地名当公司名展示的 bug；
      // v2 起折叠存量重复岗位（归一化 URL / jobId / 弱身份软匹配，保留更完整的一条）。
      version: 2,
      migrate: (state) => {
        let s = state as DataState;
        if (s && typeof s === 'object' && Array.isArray(s.pending)) {
          // v1：清洗公司名（幂等，可叠加）
          s = {
            ...s,
            pending: s.pending.map((p) => {
              if (p?.job && typeof p.job.company === 'string') {
                const cleaned = cleanCompanyName(p.job.company);
                // cleanCompanyName 有两个出口：undefined（判脏：地名/保留字/长度不合理 → 置空）
                // 与规范化后的字符串（压缩空白）。原实现只处理了前者，后者的返回值被直接丢弃，
                // 「清洗」对合法但含多余空白的公司名完全不生效。
                return {
                  ...p,
                  job: { ...p.job, company: cleaned === undefined ? '' : cleaned },
                };
              }
              return p;
            }),
          };
          // v2：折叠重复岗位（保留更完整的一条，见 dedupePendingItems）
          s = { ...s, pending: dedupePendingItems(s.pending) };
        }
        return s;
      },
      partialize: (s) => {
        // experienceMaterials 是「经历补充文件」的会话态引用：不持久化（正文每次调用现读磁盘），
        // 重启后需用户重新选择，避免应用内长期留存素材内容副本。
        const { resumeImage, experienceMaterials: _materials, ...rest } = s;
        if (isQueueFileMode()) {
          // issue #10：队列与简历已由主进程文件承载（lib/bossclaw/queueRepo.ts）。
          // 这里必须把 pending / qualifiedExports / resumeText / resumeFileName / imageResumes
          // 从 localStorage 载荷里剔除：
          //   · 它们是 bossclaw-data 体积与写入频率的绝对大头（旧数据 5MB+）；
          //   · 继续留在 localStorage 会和文件形成双源，一旦两边不一致就会出现「重启后回退」。
          // 迁移失败/环境变量回滚时 isQueueFileMode() 为 false，行为自动退回旧路径。
          const {
            pending: _pending,
            qualifiedExports: _qualified,
            resumeText: _resumeText,
            resumeFileName: _resumeFileName,
            imageResumes: _imageResumes,
            ...queueFree
          } = rest;
          return queueFree as DataState;
        }
        return rest as DataState;
      },
    }
  )
);

// 岗位链接查重键：归一化去 query/hash 并小写，作为同一岗位的唯一标识（同链接不再重复入队）
export function jobUrlKey(job?: { url?: string }): string {
  if (!job?.url) return '';
  return String(job.url).split(/[?#]/)[0].trim().toLowerCase();
}

/**
 * 弱身份判定：岗位无真实详情 URL（智联无 jobdetail 锚点变体且主进程注解未命中、或列表级采集字段缺失）时，
 * 其 jobId 只能是「标题|公司|薪资|地点」稳定哈希兜底（webview.cjs stableFallbackJobId，前缀 'f'）或空串。
 * 这类键与真实 URL/jobId 恒不同，仅凭精确键（normUrl/jobId）无法去重 —— 需软匹配兜底。
 */
export function isWeakJobIdentity(job?: { url?: string }): boolean {
  return !job || !String(job.url || '').trim();
}

/** 薪资归一（仅去空白小写；保留元/天、元/月等计薪单位语义，避免把不同计薪单位误并） */
function normSalaryForDedup(s: string): string {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

/**
 * 软匹配去重（弱身份兜底）：至少一方为弱身份（无真实 URL）时，
 * 同平台 + 同标题 + 同薪资 + 公司不冲突（任一方缺失即视为一致；双方都填写且不同才算不同岗位）
 * 即判定为同一岗位。防止「同一岗位一次采到真实链接、一次落到哈希兜底」重复入队 / 重复分析。
 * 双方都是强身份时返回 false（精确键已足够，软匹配不介入，避免误并不同岗位）。
 */
export function sameJobSoft(
  a?: Pick<JobMeta, 'platform' | 'title' | 'company' | 'salary' | 'url'> | null,
  b?: Pick<JobMeta, 'platform' | 'title' | 'company' | 'salary' | 'url'> | null,
): boolean {
  if (!a || !b) return false;
  if (!isWeakJobIdentity(a) && !isWeakJobIdentity(b)) return false;
  const pa = String(a.platform || 'boss').trim().toLowerCase();
  const pb = String(b.platform || 'boss').trim().toLowerCase();
  if (pa !== pb) return false;
  const ta = String(a.title || '').trim();
  const tb = String(b.title || '').trim();
  if (!ta || !tb || ta !== tb) return false;
  const sa = normSalaryForDedup(String(a.salary || ''));
  const sb = normSalaryForDedup(String(b.salary || ''));
  if (!sa || !sb || sa !== sb) return false;
  const ca = String(a.company || '').trim();
  const cb = String(b.company || '').trim();
  if (ca && cb && ca !== cb) return false;
  return true;
}

/** 岗位信息完整度（迁移折叠重复时保留更完整的一条：有真实 URL 优先，其次字段更全） */
function jobCompleteness(job?: Pick<JobMeta, 'url' | 'company' | 'location' | 'salary'> | null): number {
  if (!job) return 0;
  let n = 0;
  if (String(job.url || '').trim()) n += 4;
  if (String(job.company || '').trim()) n += 1;
  if (String(job.location || '').trim()) n += 1;
  if (String(job.salary || '').trim()) n += 1;
  return n;
}

/** pending 折叠重复（v2 迁移）：精确键（归一化 URL / jobId）或软匹配命中即视为同一岗位，保留更完整的一条。
 * 性能：精确键改走 Map 索引，避免对每条记录都在 `kept.some` 里重算 `jobUrlKey`（O(n²)，
 *  每次比较都要 split/trim 字符串）；软匹配只对「至少一方是弱身份」的少量记录生效，保留原语义。
 */
function dedupePendingItems(pending: PendingItem[]): PendingItem[] {
  const kept: PendingItem[] = [];
  const byUrl = new Map<string, number>();
  const byJid = new Map<string, number>();
  const jidOf = (p: PendingItem) => String(p.job?.jobId || '').trim().toLowerCase();
  const dropIndex = (idx: number, prev: PendingItem) => {
    const prevUrl = jobUrlKey(prev.job);
    if (prevUrl && byUrl.get(prevUrl) === idx) byUrl.delete(prevUrl);
    const prevJid = jidOf(prev);
    if (prevJid && byJid.get(prevJid) === idx) byJid.delete(prevJid);
  };
  const addIndex = (idx: number, item: PendingItem) => {
    const key = jobUrlKey(item.job);
    if (key) byUrl.set(key, idx);
    const jid = jidOf(item);
    if (jid) byJid.set(jid, idx);
  };
  for (const item of pending) {
    // L-27：迁移/损坏数据可能含 null 元素，先跳过，避免 `item.job` 抛 TypeError 使整次迁移失败
    if (!item || typeof item !== 'object') continue;
    const key = jobUrlKey(item.job);
    const jid = jidOf(item);
    const exactIdx = (key ? byUrl.get(key) : undefined) ?? (jid ? byJid.get(jid) : undefined);
    if (exactIdx !== undefined) continue;
    const softIdx = kept.findIndex((p) => sameJobSoft(item.job, p.job));
    if (softIdx >= 0) {
      if (jobCompleteness(item.job) > jobCompleteness(kept[softIdx].job)) {
        dropIndex(softIdx, kept[softIdx]);
        kept[softIdx] = item;
        addIndex(softIdx, item);
      }
      continue;
    }
    addIndex(kept.length, item);
    kept.push(item);
  }
  return kept;
}

// 将"加入任务"封装为一步：分析 -> 生成 PendingItem -> 入队
export function makePendingItem(
  job: JobMeta,
  analysis: JobAnalysis,
  deliveryGreeting: string,
  runId: string
): PendingItem {
  // 清洗公司名：剔除采集把地名误当公司名的脏数据（如「深圳·南山区·科技园」）
  const cleanedJob: JobMeta = job.company
    ? { ...job, company: cleanCompanyName(job.company) ?? job.company }
    : job;
  return {
    id: runId,
    runId,
    job: cleanedJob,
    analysis,
    deliveryGreeting: String(deliveryGreeting || analysis.greeting || '').trim(),
    status: 'pending',
    createdAt: Date.now(),
    retryCount: 0,
  };
}
