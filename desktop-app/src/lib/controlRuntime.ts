// src/lib/controlRuntime.ts —— 渲染层控制运行时（配合 electron/control-bridge.cjs）
// ---------------------------------------------------------------------------
// 外部 agent（bossclaw-mcp）通过主进程控制桥 → executeJavaScript → window.__bossclawControl.dispatch()
// 来读取实时状态与执行**白名单**动作。这里就是白名单的唯一权威实现。
//
// 安全边界（硬约束，任何扩展都必须保持）：
//   · 不提供发送消息 / 触发批量投递 / 绕过验证码 / 修改安全上限的能力；
//   · patchConfig 只允许修改**已存在**且不在 DENY 列表中的 config 字段；
//   · 暂停/恢复投递走专用动作，写 config.pausedUntil（与人工在设置页操作等价）。
import { useAppStore, NAV_ITEMS } from '@/store/useAppStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore } from '@/store/useRuntimeLogsStore';
import { useScheduleStore } from '@/store/useScheduleStore';
import { useAutoChatStore } from '@/store/useAutoChatStore';
import { writeLocalBackup, restoreFromLocalBackup } from '@/lib/localBackup';
import { electronApi } from '@/lib/electronApi';
import { PLATFORM_IDS, PLATFORM_META, platformEnabled, type JobPlatform } from '@/lib/bossclaw/platforms';
import { isWhitelistedUrl, whitelistHostOf } from '@/lib/bossclaw/browserWhitelist';
import { SAFETY_LIMITS, isLockedOut, effectiveDailyCap, enabledSentCount, cooldownRemaining } from '@/lib/bossclaw/safety';
import { analyzeJob } from '@/lib/bossclaw/matching';
import { tailorForJob } from '@/lib/bossclaw/jobAssistant';
import { buildProfile } from '@/lib/bossclaw/profile';
import { mergeTargetLocationsWith, syncTargetLocationsOnStart } from '@/lib/bossclaw/targetLocationSync';
import { buildDirectionPlan } from '@/lib/bossclaw/directions';
import { createTasks } from '@/lib/bossclaw/tasks';
import { buildStatsSnapshot, DEFAULT_STATS_RANGE, rangeText, type StatsRangeKey } from '@/lib/bossclaw/statsAggregate';
import { buildDetailRows, buildSummaryRows, exportFilename, toCsv } from '@/lib/bossclaw/statsExport';
import { buildStatsReportHtml } from '@/lib/bossclaw/statsReport';
import {
  listAgentTasks,
  submitAgentAnswer,
  cancelAgentAnswer,
  agentAnswerStats,
} from '@/lib/bossclaw/agentAnswer';
import { rerankPending, promoteApprovedToQueue } from '@/lib/bossclaw/priority';
// 能力描述（schema 是能力真源，与 handlers 一一对应，不一致会被 control-schema-regression 拦下）
import { ACTION_SPECS, buildControlSchema } from '@/lib/controlSchema';
import { TASK_STAGE_META, TERMINAL_RUN_STATUSES, taskStageMetaFor } from '@/lib/bossclaw/taskState';
import { isDeliveryClaimed } from '@/lib/bossclaw/deliveryLock';
// 控制桥「显式确认 + 审计」（问题 A7）：高危控件默认仍拒，带 confirm:true + 理由才放行并留痕。
import { confirmedReason, pushAudit, sliceRecent, type AuditEntry } from '@/lib/bossclaw/controlConfirm';
// 采集动作的结果核验（缺陷 D4）：点击成功 ≠ 采集发生，用指纹变化判定「真的采到了」。
import { collectFingerprintOf, sameFingerprint, judgeCollect } from '@/lib/bossclaw/collectWatch';
import { getBrowser } from '@/lib/browserRegistry';
import {
  queryInteractive,
  snapshotInteractive,
  clickElement,
  typeInto,
  submitBy,
  scrollElement,
  waitFor,
  waitForSelector,
  isDangerousAppControl,
  describeControlText,
} from '@/lib/uiOps';
import type { JobMeta, Profile, PendingItem, TaskRun, TaskStage, PendingStatus, DirectionPlan } from '@/lib/bossclaw/types';
import type { ScheduleEntry } from '@/store/useScheduleStore';

interface ControlOp {
  action: string;
  params?: Record<string, unknown>;
}

interface ControlResult {
  applied: boolean;
  accepted?: boolean;
  sent?: boolean | null;
  message?: string;
  previous?: unknown;
  next?: unknown;
  /** P1-6 结构化错误码（仅失败时出现；旧客户端仍可只读 message / applied） */
  code?: string;
  /** 该动作的风险等级（由 controlSchema.ts 统一声明，dispatch 统一附加） */
  risk?: 'read' | 'write' | 'sensitive';
  [key: string]: unknown;
}

/** 禁止通过 patchConfig 直接改写的字段（走专用动作或会破坏安全语义）。
 *  `executionMode` 列入的原因：`deliverySendNow` 以「用户已开启全自动」为护栏判据，
 * 任何能改写该字段的控制桥动作都会使护栏被自证绕过。
 * 补充：安全侧配置（活跃时段 / 批次休息 / 首条验收）原本不在 DENY 内，
 *  agent 可关掉活跃时段转 24 小时作业、取消批次休息，或预置 singleJobValidationCompletedAt
 *  绕过「首次投递后暂停验收」——均属「不得修改安全上限」。故一并列入 DENY。 */
const CONFIG_DENY = new Set([
  'model',
  'pausedUntil',
  'platforms',
  'executionMode',
  // 安全侧配置：只能由用户在设置页手动修改
  'activeHours',
  'batchRest',
  'requireSingleJobValidation',
  'singleJobValidationCompletedAt',
  'maxDailySent',
  'dailyTarget',
]);

/** agent 代答长轮询上限：agent 一次调用最多等这么久（避免客户端工具超时） */
const AGENT_TASKS_MAX_WAIT_MS = 55_000;
/** agent 代答长轮询的检查间隔 */
const AGENT_TASKS_POLL_INTERVAL_MS = 800;

const ROUTE_KEYS = new Set(NAV_ITEMS.map((n) => n.key));

function countByStatus(items: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of (items as Array<{ status?: string }>) || []) {
    const k = it?.status ?? 'unknown';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/**
 * 控制桥审计痕迹（内存最多 50 条，随 state 暴露最近 20 条）。
 * 凡「显式确认」越过安全默认值的动作都留一条：谁、什么时候、为什么点了应用界面的高危控件。
 * 不落盘（本地应用、会话级追溯足够），重启即清 —— 与「这一次会话里 agent 做了什么」的口径一致。
 */
let controlAudit: AuditEntry[] = [];
function auditControl(action: string, reason: string, target?: string): void {
  controlAudit = pushAudit(controlAudit, { at: Date.now(), action, reason, target });
  try {
    useRuntimeLogsStore.getState().addLog('warn', `控制桥显式确认放行：${action}（理由：${reason}${target ? `；目标：${target}` : ''}）`);
  } catch { /* 日志失败不影响放行 */ }
}

function maskKey(key?: string): string | null {
  if (!key) return null;
  return key.length <= 8 ? `${key.slice(0, 2)}***` : `${key.slice(0, 4)}***${key.slice(-4)}`;
}

/** 实时状态快照（把内存里的 store 汇总成一个可 JSON 序列化的对象） */
function snapshotState(): Record<string, unknown> {
  const app = useAppStore.getState();
  const cfg = useSettingsStore.getState().config;
  const data = useDataStore.getState();
  const rlogs = useRuntimeLogsStore.getState();
  const sched = useScheduleStore.getState();
  const auto = useAutoChatStore.getState();
  const now = Date.now();
  const pausedUntil = Number(cfg.pausedUntil) || 0;
  const profile = data.profile as unknown as { primaryRole?: string; role?: string } | null;

  return {
    at: now,
    app: {
      activeRoute: app.activeRoute,
      theme: app.theme,
      effectiveTheme: (() => {
        try {
          return document.documentElement.getAttribute('data-theme') || app.theme;
        } catch {
          return app.theme;
        }
      })(),
      autoAssist: app.autoAssist,
      engineStatus: app.engineStatus,
      bridgeStatus: app.bridgeStatus,
      bossLoggedIn: app.bossLoggedIn,
      sidebarCollapsed: app.sidebarCollapsed,
      currentAction: app.currentAction,
      pauseRemainMin: pausedUntil > now ? Math.ceil((pausedUntil - now) / 60000) : 0,
      pausedUntil,
    },
    browser: (() => {
      const b = getBrowser();
      if (!b) return { available: false, mode: null, tabs: [] };
      return { available: true, mode: b.mode, tabs: (() => { try { return b.tabs(); } catch { return []; } })() };
    })(),
    settings: {
      config: { ...cfg, model: { ...cfg.model, apiKey: maskKey(cfg.model?.apiKey) } },
      safetyLimits: SAFETY_LIMITS,
    },
    data: {
      stats: data.stats,
      pendingCounts: countByStatus(data.pending),
      pendingTotal: (data.pending || []).length,
      taskRunCounts: countByStatus(data.taskRuns),
      resume: { chars: (data.resumeText || '').length, fileName: data.resumeFileName || null },
      profile: { present: !!data.profile, role: profile?.primaryRole || profile?.role || null },
      greetings: data.greetings || [],
      greetingPromptChars: (data.greetingPrompt || '').length,
      directionPlan: !!data.directionPlan,
      logs: { count: (rlogs.logs || []).length, tail: (rlogs.logs || []).slice(-20) },
      chatLogs: { count: (rlogs.chatLogs || []).length, tail: (rlogs.chatLogs || []).slice(-20) },
    },
    schedule: { entries: sched.entries || [] },
    controlAudit: sliceRecent(controlAudit, 20),
    autochat: { chatRunning: auto.chatRunning, activeChatId: auto.activeChatId, progress: auto.progress },
    // agent 代答通道状态（只读，不刷新心跳）：online=false 时应用内 AI 无密钥一律走本地规则
    agentAnswer: agentAnswerStats(),
    engine: {
      engineStatus: app.engineStatus,
      autoAssist: app.autoAssist,
      pausedUntil,
      engineMode: (cfg as unknown as { engineMode?: string }).engineMode ?? null,
    },
    routes: NAV_ITEMS,
  };
}

// ===========================================================================
// 动作白名单
// ===========================================================================

type Handler = (params: Record<string, unknown>) => Promise<ControlResult> | ControlResult;

const handlers: Record<string, Handler> = {
  state: () => ({ applied: true, message: '实时状态快照', next: snapshotState() }),

  // 运行日志读取（ops 组）：外部 agent 排障时不必再让用户截图。
  // 口径：只读、按级别/时间过滤、受 limit 上限（500）约束；聊天日志可用 chat:false 关掉。
  logs: (params) => {
    const rlogs = useRuntimeLogsStore.getState();
    const level = String(params.level || '').trim();
    const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
    const since = Number(params.since) || 0;
    const pick = (arr: any[]) => (Array.isArray(arr) ? arr : [])
      .filter((l) => (!level || String(l.level) === level) && (!since || Number(l.time) >= since))
      .slice(-limit);
    const logs = pick(rlogs.logs || []);
    const chatLogs = params.chat === false ? [] : pick(rlogs.chatLogs || []);
    return {
      applied: true,
      message: `日志 ${logs.length} 条 / 沟通日志 ${chatLogs.length} 条（总量 ${(rlogs.logs || []).length} / ${(rlogs.chatLogs || []).length}）`,
      next: {
        at: Date.now(),
        logs,
        chatLogs,
        total: { logs: (rlogs.logs || []).length, chatLogs: (rlogs.chatLogs || []).length },
        filter: { level: level || null, since: since || null, limit },
      },
    };
  },

  // 配置读取（只读、脱敏）：agent 需要「看到当前设置」而不是靠猜；apiKey 只回掩码，
  // 其余字段原样返回（含 baseUrl —— 私有部署要能确认指向哪个网关）。
  configGet: (params) => {
    const cfg = useSettingsStore.getState().config as unknown as Record<string, unknown> & { model?: Record<string, unknown> };
    const model = { ...(cfg.model || {}) };
    model.apiKey = maskKey(String(model.apiKey || ''));
    const full: Record<string, unknown> = { ...cfg, model };
    const keys = Array.isArray(params.keys) ? params.keys.map(String).filter(Boolean) : [];
    const picked = keys.length ? Object.fromEntries(keys.filter((k) => k in full).map((k) => [k, full[k]])) : full;
    return {
      applied: true,
      message: keys.length ? `已返回 ${Object.keys(picked).length}/${keys.length} 个配置项` : '已返回完整配置（apiKey 已脱敏）',
      next: { at: Date.now(), config: picked, missing: keys.filter((k) => !(k in full)) },
    };
  },

  // 巡检（只读）：一次拿到「能不能投 / 为什么不能投」的结论，而不是让 agent 自己拼 state 判断。
  // 只做汇总与归因，不改任何状态；issues 按 severity 排序（blocker → warn → info）。
  patrol: () => {
    const app = useAppStore.getState();
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const b = (() => { try { return getBrowser(); } catch { return null; } })();
    const now = Date.now();
    const pausedUntil = Number(cfg.pausedUntil) || 0;
    const counts = countByStatus(data.pending);
    const issues: { severity: 'blocker' | 'warn' | 'info'; code: string; message: string }[] = [];
    if (!cfg.model?.apiKey) issues.push({ severity: 'warn', code: 'NO_API_KEY', message: '未配置模型 API Key：AI 分析/回复会退化为本地规则' });
    if (!data.resumeText) issues.push({ severity: 'warn', code: 'NO_RESUME', message: '简历为空：匹配与定制简历都缺少依据' });
    if (!data.directionPlan?.confirmed) issues.push({ severity: 'warn', code: 'NO_DIRECTION', message: '投递方向未确认：采集会因缺少关键词而不准' });
    if (app.bossRisk) issues.push({ severity: 'blocker', code: 'RISK_CONTROL', message: `BOSS 风控中（${app.bossRisk.code}）：需人工处理验证` });
    else if (app.bossLoggedIn === false) issues.push({ severity: 'blocker', code: 'NOT_LOGGED_IN', message: 'BOSS 未登录：投递会被平台拦下' });
    if (pausedUntil > now) issues.push({ severity: 'warn', code: 'COOLDOWN', message: `冷却中，剩余 ${Math.ceil((pausedUntil - now) / 60000)} 分钟` });
    if (!b) issues.push({ severity: 'warn', code: 'NO_BROWSER', message: '内置浏览器未就绪：采集/投递不可用' });
    if ((counts.failed || 0) > 0) issues.push({ severity: 'info', code: 'HAS_FAILED', message: `${counts.failed} 个岗位投递失败，可查看 logs 与诊断摘要` });
    const needsReview = (data.pending || []).filter((p) => p.needsReview).length;
    if (needsReview > 0) issues.push({ severity: 'warn', code: 'NEEDS_REVIEW', message: `${needsReview} 个岗位待人工核对（证据不足，不会自动重发）` });
    return {
      applied: true,
      message: issues.length ? `巡检完成：${issues.filter((i) => i.severity === 'blocker').length} 个阻塞 / ${issues.length} 条提示` : '巡检完成：未发现异常',
      next: {
        at: now,
        ok: !issues.some((i) => i.severity === 'blocker'),
        issues,
        checks: {
          engineRunning: Boolean(app.autoAssist),
          pausedUntil,
          engineMode: (cfg as unknown as { engineMode?: string }).engineMode ?? null,
          bossLoggedIn: app.bossLoggedIn,
          bossRisk: app.bossRisk ? { code: app.bossRisk.code } : null,
          browserMode: b?.mode ?? null,
          counts,
          pendingTotal: (data.pending || []).length,
        },
      },
    };
  },

  // 能力描述（只读）。schema 是「有哪些动作 / 要什么参数 / 风险多高」的唯一真源，
  // 外部 agent 调一次就知道能做什么，不必读文档猜。
  schema: () => ({
    applied: true,
    message: `能力清单：${Object.keys(handlers).length} 个动作（schema v${buildControlSchema(Object.keys(handlers)).schemaVersion}）`,
    next: buildControlSchema(Object.keys(handlers)),
  }),

  navigate: ({ route }) => {
    const r = String(route || '');
    if (!ROUTE_KEYS.has(r as never)) {
      return { applied: false, message: `未知路由 ${r}（可用：${[...ROUTE_KEYS].join(', ')}）` };
    }
    const prev = useAppStore.getState().activeRoute;
    useAppStore.getState().setRoute(r as never);
    return { applied: true, message: `已切换到「${NAV_ITEMS.find((n) => n.key === r)?.label ?? r}」`, previous: prev, next: r };
  },

  setTheme: ({ theme }) => {
    if (theme !== 'light' && theme !== 'dark') return { applied: false, message: 'theme 必须是 light 或 dark' };
    const prev = useAppStore.getState().theme;
    useAppStore.getState().setTheme(theme);
    return { applied: true, message: `主题已切换为 ${theme}`, previous: prev, next: theme };
  },

  setSidebarCollapsed: ({ collapsed }) => {
    const prev = useAppStore.getState().sidebarCollapsed;
    useAppStore.getState().setSidebarCollapsed(Boolean(collapsed));
    return { applied: true, message: `侧栏${collapsed ? '已收起' : '已展开'}`, previous: prev, next: Boolean(collapsed) };
  },

  /** 等价于标题栏「投递引擎」开关；不会自行发起任何投递 */
  setAutoAssist: ({ enabled }) => {
    const prev = useAppStore.getState().autoAssist;
    useAppStore.getState().setAutoAssist(Boolean(enabled));
    return {
      applied: true,
      message: `投递引擎开关已${enabled ? '开启' : '关闭'}（仅切换开关，不会自动投递）`,
      previous: prev,
      next: Boolean(enabled),
    };
  },

  pauseDelivery: ({ minutes }) => {
    const m = Math.min(Math.max(Number(minutes) || 30, 1), 1440);
    const prev = useSettingsStore.getState().config.pausedUntil;
    const next = Date.now() + m * 60_000;
    useSettingsStore.getState().setConfig({ pausedUntil: next });
    return { applied: true, message: `投递已暂停 ${m} 分钟（至 ${new Date(next).toLocaleString()}）`, previous: prev, next };
  },

  resumeDelivery: () => {
    const prev = useSettingsStore.getState().config.pausedUntil;
    useSettingsStore.getState().setConfig({ pausedUntil: 0 });
    return { applied: true, message: '已解除暂停', previous: prev, next: 0 };
  },

  patchConfig: ({ patch }) => {
    if (!patch || typeof patch !== 'object') return { applied: false, message: 'patch 必须是对象' };
    const cfg = useSettingsStore.getState().config as unknown as Record<string, unknown>;
    const applied: Record<string, unknown> = {};
    const skipped: string[] = [];
    const previous: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      if (CONFIG_DENY.has(k)) {
        skipped.push(`${k}（受保护，请用专用动作）`);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(cfg, k)) {
        skipped.push(`${k}（不是已有配置字段）`);
        continue;
      }
      previous[k] = cfg[k];
      applied[k] = v;
    }
    if (!Object.keys(applied).length) {
      return { applied: false, message: `没有可应用的字段：${skipped.join('；')}`, next: { skipped } };
    }
    useSettingsStore.getState().setConfig(applied as never);
    return {
      applied: true,
      message: `已修改 ${Object.keys(applied).join(', ')}${skipped.length ? `；跳过 ${skipped.join('；')}` : ''}`,
      previous,
      next: applied,
    };
  },

  setPlatform: ({ platform, enabled, dailyTarget, priority }) => {
    const p = String(platform || '') as JobPlatform;
    if (!PLATFORM_IDS.includes(p)) return { applied: false, message: `未知平台 ${p}（可用：${PLATFORM_IDS.join(', ')}）` };
    const cfg = useSettingsStore.getState().config;
    const prev = { ...(cfg.platforms?.[p] as object) };
    const patch: Record<string, unknown> = {};
    if (enabled !== undefined) patch.enabled = Boolean(enabled);
    if (dailyTarget !== undefined) patch.dailyTarget = Math.min(Math.max(Number(dailyTarget) || 0, 0), SAFETY_LIMITS.MAX_SAFE_DAILY);
    if (priority !== undefined) patch.priority = Number(priority);
    if (!Object.keys(patch).length) return { applied: false, message: '至少提供 enabled / dailyTarget / priority 之一' };
    useSettingsStore.getState().setConfig({
      platforms: { ...cfg.platforms, [p]: { ...cfg.platforms[p], ...patch } },
    } as never);
    return {
      applied: true,
      message: `平台 ${p} 已更新${patch.dailyTarget !== undefined ? `（日目标会被平台侧上限与 ${SAFETY_LIMITS.MAX_SAFE_DAILY} 封顶）` : ''}`,
      previous: prev,
      next: patch,
    };
  },

  backupNow: async () => {
    const r = await writeLocalBackup(true);
    return {
      applied: r.wrote,
      message: r.wrote ? '已立即写入本地备份快照' : `未写盘：${r.error || '内容无变化'}`,
      next: r,
    };
  },

  restoreBackup: async () => {
    const r = await restoreFromLocalBackup();
    if (r.restored) setTimeout(() => { try { window.location.reload(); } catch { /* 忽略 */ } }, 400);
    return {
      applied: r.restored,
      message: r.restored ? '已从备份恢复，400ms 后整页重载生效' : `未恢复：${r.error || '备份中没有可用数据'}`,
      next: r,
    };
  },

  addLog: ({ level, msg }) => {
    const lv = (['info', 'warn', 'error', 'success'] as const).includes(level as never) ? (level as 'info' | 'warn' | 'error' | 'success') : 'info';
    useRuntimeLogsStore.getState().addLog(lv, `[agent] ${String(msg ?? '').slice(0, 400)}`);
    return { applied: true, message: '已写入日志面板' };
  },

  clearLogs: () => {
    useRuntimeLogsStore.getState().clearLogs();
    return { applied: true, message: '日志面板已清空' };
  },

  /** 只读：探测两套隐身引擎的真实状态（可能耗时数百毫秒，按需调用） */
  engineStatus: async () => {
      const [camoufox, cloak] = await Promise.all([
        electronApi.camoufox.status().catch(() => ({ ready: false, running: false, message: '探测失败' })),
        electronApi.cloak.status().catch(() => ({ ready: false, lastError: '探测失败' })),
      ]);
      return { applied: true, message: '引擎状态', next: { camoufox, cloak } };
    },

  // ---- 业务数据管理（直接读写 store）----
  dataSetResume: ({ text, fileName }) => {
    const next = String(text ?? '');
    const prev = useDataStore.getState().resumeText;
    useDataStore.getState().setResumeText(next, fileName !== undefined ? String(fileName) : undefined);
    return { applied: true, message: `已保存简历（${next.length} 字）`, previous: { length: prev.length }, next: { length: next.length } };
  },
  dataSetProfile: ({ profile }) => {
    useDataStore.getState().setProfile((profile ?? null) as Profile | null);
    // 目标城市同源：画像里带进来的城市并入设置页「目标城市」（两处恒等，删除仍由用户决定）
    syncTargetLocationsOnStart();
    return { applied: true, message: profile ? '职业画像已更新' : '职业画像已清空', next: Boolean(profile) };
  },
  dataSetDirectionPlan: ({ plan }) => {
    useDataStore.getState().setDirectionPlan((plan ?? null) as never);
    return { applied: true, message: plan ? '投递方向计划已更新' : '投递方向计划已清空' };
  },
  dataSetGreetings: ({ items }) => {
    const list = Array.isArray(items) ? items.map((x) => String(x)) : [];
    const prev = useDataStore.getState().greetings.length;
    useDataStore.getState().setGreetings(list);
    const next = useDataStore.getState().greetings.length;
    return { applied: true, message: `打招呼语已保存（有效 ${next} 条，已过滤过短项）`, previous: prev, next };
  },
  dataSetGreetingPrompt: ({ prompt }) => {
    useDataStore.getState().setGreetingPrompt(String(prompt ?? ''));
    return { applied: true, message: '打招呼语提示词已更新' };
  },
  dataSetCommunicationInfo: ({ info }) => {
    useDataStore.getState().setCommunicationInfo(String(info ?? ''));
    return { applied: true, message: '沟通信息已更新' };
  },
  dataPendingAdd: ({ item }) => {
    if (!item || typeof item !== 'object') return { applied: false, message: '缺少待沟通岗位对象 item' };
    useDataStore.getState().addPendingItem(item as PendingItem);
    return { applied: true, message: '已加入待沟通岗位' };
  },
  dataPendingUpdate: ({ id, patch }) => {
    const pid = String(id ?? '');
    if (!pid || !patch || typeof patch !== 'object') return { applied: false, message: '需要 id 与 patch' };
    const exist = useDataStore.getState().pending.some((p) => p.id === pid);
    if (!exist) return { applied: false, message: `待沟通岗位不存在：${pid}` };
    useDataStore.getState().updatePending(pid, patch as Partial<PendingItem>);
    return { applied: true, message: `待沟通岗位 ${pid} 已更新` };
  },
  dataTaskRunUpdate: ({ id, patch }) => {
    const rid = String(id ?? '');
    if (!rid || !patch || typeof patch !== 'object') return { applied: false, message: '需要 id 与 patch' };
    useDataStore.getState().updateTaskRun(rid, patch as Partial<TaskRun>);
    return { applied: true, message: `任务进度 ${rid} 已更新` };
  },
  dataAddChatLog: ({ entry }) => {
    if (!entry || typeof entry !== 'object') return { applied: false, message: '缺少沟通日志对象 entry' };
    useRuntimeLogsStore.getState().addChatLog(entry as never);
    return { applied: true, message: '已追加一条沟通日志' };
  },
  scheduleAdd: ({ entry }) => {
    if (!entry || typeof entry !== 'object') return { applied: false, message: '缺少定时任务对象 entry' };
    const created = useScheduleStore.getState().addEntry(entry as never);
    return { applied: true, message: `已新增定时任务「${created.name}」`, next: { id: created.id } };
  },
  scheduleUpdate: ({ id, patch }) => {
    const sid = String(id ?? '');
    if (!sid || !patch || typeof patch !== 'object') return { applied: false, message: '需要 id 与 patch' };
    useScheduleStore.getState().updateEntry(sid, patch as Partial<ScheduleEntry>);
    return { applied: true, message: `定时任务 ${sid} 已更新` };
  },
  scheduleRemove: ({ id }) => {
    const sid = String(id ?? '');
    if (!sid) return { applied: false, message: '缺少 id' };
    useScheduleStore.getState().removeEntry(sid);
    return { applied: true, message: `定时任务 ${sid} 已删除` };
  },
  scheduleToggle: ({ id, enabled }) => {
    const sid = String(id ?? '');
    if (!sid) return { applied: false, message: '缺少 id' };
    useScheduleStore.getState().toggleEntry(sid, Boolean(enabled));
    return { applied: true, message: `定时任务 ${sid} 已${enabled ? '启用' : '停用'}` };
  },

  // ---- AI 按需生成（复用工作台定制提示词链路；未配置 API Key 时该链路回退本地规则，不转交 agent；长耗时）----
  aiAnalyzeJob: async ({ job, resumeText, customGreetingPrompt }) => {
    if (!job || typeof job !== 'object') return { applied: false, message: '缺少岗位对象 job（含 title/company/salary/location/description 等字段）' };
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const out = await analyzeJob(
      job as JobMeta,
      data.profile,
      resumeText !== undefined ? String(resumeText) : data.resumeText,
      cfg,
      cfg.model,
      customGreetingPrompt !== undefined ? String(customGreetingPrompt) : undefined
    );
    return { applied: true, message: 'AI 岗位分析完成（含决策/分数/打招呼语）', next: out };
  },
  aiTailorResume: async ({ job, greetingInstructions }) => {
    if (!job || typeof job !== 'object') return { applied: false, message: '缺少岗位对象 job' };
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const out = await tailorForJob(
      job as JobMeta,
      data.resumeText,
      data.profile,
      cfg.model,
      greetingInstructions !== undefined ? String(greetingInstructions) : undefined
    );
    return { applied: true, message: 'AI 定制简历/求职信完成', next: out };
  },

  // ---- agent 代答（未配置 API Key 时，外部 agent 经 bossclaw_agent_* 工具领取提示词 / 回填结果）----
  // 本组动作只搬运「提示词 ↔ 生成文本」，不触碰投递 / 发送 / 安全上限；代答结果同样要过上层既有校验链。
  agentTasks: async ({ waitMs, includeMessages, limit }) => {
    const wait = Math.min(Math.max(Number(waitMs) || 0, 0), AGENT_TASKS_MAX_WAIT_MS);
    const opts = { includeMessages: includeMessages !== false, limit: Number(limit) || 10 };
    const started = Date.now();
    let out = listAgentTasks(opts);
    while (!out.tasks.length && Date.now() - started < wait) {
      await new Promise((resolve) => setTimeout(resolve, AGENT_TASKS_POLL_INTERVAL_MS));
      out = listAgentTasks(opts);
    }
    const waitedMs = Date.now() - started;
    if (out.tasks.length) {
      useRuntimeLogsStore.getState().addLog('info', `[agent] 领取代答任务 ${out.tasks.length} 个：${out.tasks.map((t) => `${t.id}(${t.purpose})`).join('、')}`);
    }
    const message = out.tasks.length
      ? `待代答任务 ${out.tasks.length} 个（等待 ${Math.round(waitedMs / 1000)}s）`
      : `暂无待代答任务（已等待 ${Math.round(waitedMs / 1000)}s）`;
    return { applied: true, message, next: { ...out.stats, tasks: out.tasks, waitedMs } };
  },
  agentSubmit: async ({ id, content }) => {
    const res = submitAgentAnswer(String(id ?? ''), String(content ?? ''));
    useRuntimeLogsStore.getState().addLog(res.applied ? 'success' : 'warn', `[agent] 代答回填：${res.message}`);
    return { applied: res.applied, message: res.message, next: { remaining: res.remaining } };
  },
  agentCancel: async ({ id, reason }) => {
    const res = cancelAgentAnswer(String(id ?? ''), reason !== undefined ? String(reason) : undefined);
    useRuntimeLogsStore.getState().addLog('warn', `[agent] 放弃代答：${res.message}`);
    return { applied: res.applied, message: res.message, next: { remaining: res.remaining } };
  },

  // ---- 浏览器只读探索（经 browserRegistry；cloak 引擎不可用或返回明确说明）----
  browserSearch: async ({ query, city, page, pageSize, platform }) => {
    const b = getBrowser();
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    // 平台参数决定「去哪个平台的标签取列表」。旧实现忽略它、由句柄兜底到「第一个标签」：
    // 多平台标签同时开着时，BOSS 官方接口的请求会落到智联 / 猎聘标签上（相对路径跨域 → 404），
    // 表现为「岗位列表获取失败」且无法归因为路由错误（issue #30）。
    // 允许值受 platforms.ts 的平台表约束；非 BOSS 平台由句柄回错（只有 BOSS 有同源列表接口）。
    const rawPf = platform === undefined || platform === null ? '' : String(platform).trim();
    if (rawPf && !(PLATFORM_IDS as readonly string[]).includes(rawPf)) {
      return { applied: false, message: `未知平台：${rawPf}（可选 ${PLATFORM_IDS.join(' / ')}）` };
    }
    const out = await b.joblist(
      String(query ?? ''),
      city !== undefined ? String(city) : undefined,
      page ? Number(page) : undefined,
      pageSize ? Number(pageSize) : undefined,
      rawPf ? (rawPf as JobPlatform) : undefined
    );
    const err = (out as { error?: string })?.error;
    const pfLabel = rawPf ? (PLATFORM_META[rawPf as JobPlatform]?.label || rawPf) : 'BOSS直聘';
    return { applied: !err, message: err ? `岗位列表获取失败（${pfLabel}）：${err}` : `岗位列表（${pfLabel} 官方 joblist，只读）`, next: out };
  },
  browserOpenJob: ({ url, tabId }) => {
    const b = getBrowser();
    const u = String(url ?? '');
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    if (!/^https?:\/\//.test(u)) return { applied: false, message: `URL 必须是 http(s) 绝对地址` };
    // 仅校验协议会让 agent 把已登录的 webview 导航到任意站点（钓鱼/外泄登录态）。
    // 复用内置浏览器导航白名单（唯一权威 browserWhitelist.ts，招聘平台 + 背调核查站点）。
    if (!isWhitelistedUrl(u)) {
      return { applied: false, message: `拒绝导航：${whitelistHostOf(u) || u} 不在内置浏览器招聘平台白名单内` };
    }
    b.loadURL(u, tabId !== undefined ? String(tabId) : undefined);
    return { applied: true, message: '已在浏览器打开岗位详情', next: { url: u, mode: b.mode } };
  },
  browserReadPage: async ({ tabId }) => {
    const b = getBrowser();
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    const out = await b.readPage(tabId !== undefined ? String(tabId) : undefined);
    return { applied: true, message: '页面文本读取（只读）', next: out };
  },
  browserReadJob: async ({ encryptJobId }) => {
    const b = getBrowser();
    const jid = String(encryptJobId ?? '');
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    if (!jid) return { applied: false, message: '缺少岗位 encryptJobId' };
    const out = await b.jobCard(jid);
    const err = (out as { error?: string })?.error;
    return { applied: !err, message: err ? `岗位详情获取失败：${err}` : '岗位详情（BOSS 官方 API，只读）', next: out };
  },
  browserDomDump: ({ tabId }) => {
    const b = getBrowser();
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    const out = b.domDump(tabId !== undefined ? String(tabId) : undefined);
    return { applied: true, message: '已触发 DOM 诊断', next: out };
  },

  // ---- 投递（半自动 / 全自动，跟随 executionMode）----
  deliverySetMode: ({ mode }) => ({
    // 安全护栏：执行模式**不允许经控制桥切换**（动作保留仅为兼容旧调用，行为已改为拒绝）。
    // 原因：`deliverySendNow` 用 `executionMode === 'auto'` 判定「用户已开启全自动」；
    // 若同一白名单里还存在能改该字段的动作，护栏的开关就由被护栏约束的一方自己掌握
    // —— agent 可先 deliverySetMode(auto) 再 deliverySendNow，护栏被自证绕过。
    // 该字段已列入 CONFIG_DENY，只能由用户在应用设置页手动切换。
    applied: false,
    message:
      `执行模式（全自动/人工确认）不允许经控制桥切换（收到 ${String(mode)}）；` +
      '该字段受保护，请在应用「设置页」手动切换。半自动场景请用 deliveryDraft 预填后由用户发送。',
    previous: useSettingsStore.getState().config.executionMode,
  }),
  deliveryDraft: async ({ greeting }) => {
    const g = String(greeting ?? '');
    if (!g.trim()) return { applied: false, message: '缺少招呼语 greeting' };
    const b = getBrowser();
    if (!b) return { applied: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    const out = await b.prefillGreeting(g);
    return { applied: out.ok, message: out.ok ? '已在沟通框填入草稿（未发送，请用户核对后发送）' : `预填失败：${out.reason || '未知原因'}`, next: out };
  },
  deliverySendNow: async ({ greeting }) => {
    // 安全护栏：仅当用户已开启「全自动」（executionMode==='auto'）时，agent 才能触发自动投递
    const mode = useSettingsStore.getState().config.executionMode;
    if (mode !== 'auto') {
      return { applied: false, accepted: false, sent: false, message: '全自动未开启（executionMode 为 review），自动投递已被拒绝；请先在应用内开启全自动，或用 delivery.draft 草拟后由用户发送' };
    }
    const b = getBrowser();
    if (!b) return { applied: false, accepted: false, sent: false, message: '浏览器控制不可用（需 webview 引擎运行）' };
    try {
      const out = await b.sendApply(greeting !== undefined ? { greeting: String(greeting) } : {});
      return {
        applied: out.ok,
        accepted: out.accepted,
        sent: out.sent,
        message: out.ok ? (out.hint || '已派发自动投递请求；发送结果尚未确认') : (out.reason || '触发失败'),
        next: out,
      };
    } catch (e) {
      return { applied: false, accepted: false, sent: false, message: `投递请求未能派发：${(e as Error)?.message || e}` };
    }
  },

  // ===== A. 通用 UI 接管（scope: app → document；webview → browser.uiExec）=====
  uiSnapshot: async ({ scope, selector, limit }) => {
    if (scope === 'webview') {
      const b = getBrowser();
      if (!b) return { applied: false, message: 'webview 引擎不可用' };
      const res = await b.uiExec('query', { selector, limit });
      if (!res?.ok) return { applied: false, message: res?.result?.error || res?.error || '页面查询失败', next: res?.result };
      const elements = res.result?.elements || res.result || [];
      return { applied: true, message: 'webview 交互元素快照', next: { elements, count: elements?.length || 0 } };
    }
    const elements = snapshotInteractive(document, selector ? String(selector) : undefined, Number(limit) || undefined);
    return { applied: true, message: '应用界面交互元素快照', next: { elements, count: elements.length } };
  },

  uiClick: async ({ scope, selector, label, index, confirm, reason }) => {
    // uiClick/uiType/uiSubmit 会改变状态，必须显式声明作用域（缺省不再默认 app）；
    // 且 app 作用域下禁止命中「投递/发送/批量/清空」等高危控件——否则 agent 可合成点击
    // 「一键投递」「开始批量沟通」，绕过动作白名单与 executionMode 护栏。
    if (scope !== 'webview' && scope !== 'app') {
      return { applied: false, message: `必须显式指定 scope（'app' 或 'webview'）；收到 ${scope === undefined ? '（缺省）' : String(scope)}。app 界面高危操作请由用户在应用内手动执行` };
    }
    if (scope === 'webview') {
      const b = getBrowser();
      if (!b) return { applied: false, message: 'webview 引擎不可用' };
      const res = await b.uiExec('click', { selector, label, index });
      if (!res?.ok) return { applied: false, message: res?.result?.error || res?.error || '点击失败', next: res?.result };
      return { applied: true, message: '已在 webview 点击元素', next: res.result };
    }
    const el = queryInteractive(selector ? String(selector) : undefined, label ? String(label) : undefined, Number(index) || 0);
    if (!el) return { applied: false, message: `未命中可见元素${selector ? `：${selector}` : '（无候选）'}` };
    if (isDangerousAppControl(el)) {
      // A7：高危控件默认仍拒绝；带 confirm:true + ≥4 字理由才放行，并写审计（可从 state.controlAudit 追溯）。
      const why = confirmedReason({ confirm, reason });
      if (!why) {
        return { applied: false, message: `拒绝点击应用界面高危控件（文本含投递/发送/批量/清空等语义）：${describeControlText(el).slice(0, 60)}；确需 agent 操作请带 confirm:true + reason（会写审计）` };
      }
      auditControl('uiClick', why, describeControlText(el).slice(0, 60));
    }
    clickElement(el);
    return { applied: true, message: '已点击元素', previous: { selector: selector || null }, next: { clicked: true } };
  },

  uiType: async ({ scope, selector, into, label, index, value, clear, confirm, reason }) => {
    if (scope !== 'webview' && scope !== 'app') {
      return { applied: false, message: `必须显式指定 scope（'app' 或 'webview'）；收到 ${scope === undefined ? '（缺省）' : String(scope)}` };
    }
    const targetSel = String(into || selector || '');
    const v = String(value ?? '');
    if (!targetSel) return { applied: false, message: '需要 selector/into 指定输入框' };
    if (scope === 'webview') {
      const b = getBrowser();
      if (!b) return { applied: false, message: 'webview 引擎不可用' };
      const res = await b.uiExec('type', { selector: targetSel, label, index, value: v, clear: !!clear });
      if (!res?.ok) return { applied: false, message: res?.result?.error || res?.error || '输入失败', next: res?.result };
      return { applied: true, message: '已在 webview 写入输入框', next: res.result };
    }
    const el = queryInteractive(targetSel, label ? String(label) : undefined, Number(index) || 0);
    if (!el) return { applied: false, message: `未命中输入框：${targetSel}` };
    if (isDangerousAppControl(el)) {
      // A7：默认仍拒；显式确认（confirm:true + ≥4 字理由）才放行并写审计。
      const why = confirmedReason({ confirm, reason });
      if (!why) return { applied: false, message: `拒绝写入应用界面高危输入框：${describeControlText(el).slice(0, 60)}；确需写入请带 confirm:true + reason（会写审计）` };
      auditControl('uiType', why, describeControlText(el).slice(0, 60));
    }
    if (el.matches('[contenteditable]')) return { applied: false, message: 'contenteditable 聊天框请用 deliveryDraft' };
    const ok = typeInto(el, v);
    if (!ok) return { applied: false, message: '目标不是可输入的 input/textarea' };
    return { applied: true, message: '已写入输入框', previous: { value: v }, next: { value: v, selector: targetSel } };
  },

  uiSubmit: async ({ scope, selector, confirm, reason }) => {
    if (scope !== 'webview' && scope !== 'app') {
      return { applied: false, message: `必须显式指定 scope（'app' 或 'webview'）；收到 ${scope === undefined ? '（缺省）' : String(scope)}` };
    }
    if (scope === 'webview') {
      const b = getBrowser();
      if (!b) return { applied: false, message: 'webview 引擎不可用' };
      const res = await b.uiExec('click', { selector: selector || 'button[type="submit"], input[type="submit"]' });
      if (!res?.ok) return { applied: false, message: res?.result?.error || res?.error || '提交失败', next: res?.result };
      return { applied: true, message: '已在 webview 触发提交', next: res.result };
    }
    const el = selector ? queryInteractive(String(selector)) : (document.activeElement as HTMLElement);
    if (!el) return { applied: false, message: '未命中可提交元素' };
    if (isDangerousAppControl(el)) {
      // A7：默认仍拒；显式确认（confirm:true + ≥4 字理由）才放行并写审计。
      const why = confirmedReason({ confirm, reason });
      if (!why) return { applied: false, message: `拒绝提交应用界面高危控件：${describeControlText(el).slice(0, 60)}；确需提交请带 confirm:true + reason（会写审计）` };
      auditControl('uiSubmit', why, describeControlText(el).slice(0, 60));
    }
    const ok = submitBy(el);
    return { applied: ok, message: ok ? '已提交表单' : '该元素不是可提交目标', next: { submitted: ok } };
  },

  // ── 缺陷 D4：采集动作必须核验「真的采到了」──────────────────────────────
  // 真机：`collect` 返回 {applied:true, clicked:true}，但 0 条新增、日志一片空白。
  // 点击成功 ≠ 采集发生 —— 与「接口 ok 当发送成功」是同一类错误。
  // 这里先取指纹（已发现 / 采集任务 / 队列），点击后等窗口内指纹必须变化才算生效；
  // 没变化时把原因从同期日志里读出来（风控 / 登录墙 / 冷却 / 未命中按钮），让失败可归因。
  collect: async ({ label, waitMs }) => {
    const snap = () => {
      const d = useDataStore.getState();
      return collectFingerprintOf(d.stats, countByStatus(d.taskRuns), (d.pending || []).length);
    };
    const before = snap();
    const click = await handlers.uiClick({ scope: 'app', label: label ? String(label) : '搜索采集', index: 0 });
    if (!click.applied) return click;
    const budget = Math.max(15000, Math.min(120000, Number(waitMs) || 60000));
    const started = Date.now();
    while (Date.now() - started < budget) {
      await new Promise((r) => setTimeout(r, 2000));
      const after = snap();
      if (!sameFingerprint(before, after)) {
        return { applied: true, message: '采集已生效（已发现 / 采集任务 / 队列之一发生变化）', next: { before, after, waitedMs: Date.now() - started } };
      }
    }
    const logs = (useRuntimeLogsStore.getState().chatLogs || []).slice(-20).map((l) => ({ msg: String(l && l.msg) }));
    const verdict = judgeCollect({ before, after: snap(), logs, waitedMs: Date.now() - started });
    useRuntimeLogsStore.getState().addChatLog({ level: 'warn', stage: 'system', msg: `采集未生效：${verdict.reason}` });
    return { applied: false, message: `采集未生效：${verdict.reason}`, next: { before, verdict, waitedMs: Date.now() - started } };
  },

  uiScroll: async ({ scope, selector, dy, to }) => {
    const target = selector ? String(selector) : undefined;
    if (scope === 'webview') {
      const b = getBrowser();
      if (!b) return { applied: false, message: 'webview 引擎不可用' };
      const res = await b.uiExec('scroll', { selector: target, dy: dy ? Number(dy) : undefined, to });
      if (!res?.ok) return { applied: false, message: res?.result?.error || res?.error || '滚动失败', next: res?.result };
      return { applied: true, message: '已滚动 webview', next: res.result };
    }
    const el = target ? queryInteractive(target) : null;
    const ok = scrollElement(el, dy ? Number(dy) : undefined, to === 'top' || to === 'bottom' ? to : undefined);
    return { applied: ok, message: ok ? '已滚动' : '滚动参数无效', next: {} };
  },

  uiWait: async ({ ms, selector, timeoutMs }) => {
    if (ms != null) {
      await waitFor(Number(ms));
      return { applied: true, message: `等待 ${ms}ms` };
    }
    if (selector && String(selector).trim()) {
      const el = await waitForSelector(String(selector), Number(timeoutMs) || 10_000);
      return { applied: !!el, message: el ? '元素已就绪' : `等待元素超时：${selector}`, next: { found: !!el } };
    }
    return { applied: false, message: 'uiWait 需要 ms 或 selector' };
  },

  // ===== B. 自动沟通引擎接管 =====
  autochatStart: ({ platforms, maxCount }) => {
    const auto = useAutoChatStore.getState();
    if (auto.chatRunning) return { applied: false, message: '后台沟通已在运行' };
    const cfg = useSettingsStore.getState().config;
    // 安全护栏：自动沟通经 camoufoxChat 真实发送招呼语，与 deliverySendNow 同等副作用，
    // 必须同样以「用户已开启全自动」为前置条件；否则 agent 可改调本动作实现真实批量发送，
    // 使 deliverySendNow 的 executionMode 护栏被自证绕过。executionMode 只能由用户在设置页切换。
    if (cfg.executionMode !== 'auto') {
      return { applied: false, message: '全自动未开启（executionMode 为 review），自动沟通（真实发送招呼语）已被拒绝；请由用户在应用内开启全自动，或使用 deliveryDraft 草拟后由用户发送' };
    }
    if (isLockedOut(cfg)) return { applied: false, message: `冷却期内不可启动（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟）` };
    auto.start({
      platforms: Array.isArray(platforms) ? (platforms.map(String) as JobPlatform[]) : undefined,
      maxCount: maxCount != null ? Number(maxCount) : undefined,
    });
    return { applied: true, message: '后台自动沟通已启动（持续处理队列，切页仍运行）', next: { chatRunning: true } };
  },

  autochatStop: () => {
    useAutoChatStore.getState().stop();
    return { applied: true, message: '已停止后台沟通', next: { chatRunning: false } };
  },

  autochatStep: ({ id }) => {
    const auto = useAutoChatStore.getState();
    if (auto.chatRunning) return { applied: false, message: '后台沟通运行中，请先 autochatStop 再单步' };
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    // 安全护栏：单步沟通同样会真实发送招呼语，与 autochatStart 同源，须校验全自动。
    if (cfg.executionMode !== 'auto') {
      return { applied: false, message: '全自动未开启（executionMode 为 review），单步沟通（真实发送招呼语）已被拒绝；请由用户在应用内开启全自动，或使用 deliveryDraft 草拟后由用户发送' };
    }
    if (isLockedOut(cfg)) return { applied: false, message: `冷却期内不可投递（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟）` };
    // 账号级「已用」必须与额度（effectiveDailyCap，只累加**已启用**平台）
    // 同源 —— 用 enabledSentCount 而非 dailySentCount（后者含已关闭平台的历史投递，会把账号误判为已满）。
    if (enabledSentCount(cfg, data.pending) >= effectiveDailyCap(cfg)) return { applied: false, message: `今日已达上限 ${effectiveDailyCap(cfg)} 条` };
    let item: PendingItem | undefined;
    if (id) {
      item = data.pending.find((p) => p.id === String(id));
      if (!item) return { applied: false, message: `待沟通岗位不存在：${id}` };
    } else {
      item = rerankPending(data.pending, cfg).find(
        (p) =>
          (p.status === 'approved' || p.status === 'opened') &&
          !isDeliveryClaimed(p.id, String(p.job?.platform || 'boss')) &&
          platformEnabled(cfg, String(p.job?.platform || 'boss') as JobPlatform)
      );
    }
    if (!item) return { applied: false, message: '没有可单步沟通的岗位（需 status∈approved/opened 且平台已启用）' };
    if (!(item.deliveryGreeting || '').trim()) return { applied: false, message: '该岗位招呼语为空，拒绝发送' };
    auto.chatOne(item);
    return {
      applied: true,
      message: '已触发单条沟通（结果异步，可轮询 autochatStatus / bossclaw_app_state）',
      next: { id: item.id, title: item.job?.title, company: item.job?.company, note: '异步' },
    };
  },

  autochatStatus: () => {
    const auto = useAutoChatStore.getState();
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const nextEligible = rerankPending(data.pending, cfg).find(
      (p) =>
        (p.status === 'approved' || p.status === 'opened') &&
        platformEnabled(cfg, String(p.job?.platform || 'boss') as JobPlatform)
    );
    return {
      applied: true,
      message: '自动沟通状态',
      next: {
        chatRunning: auto.chatRunning,
        activeChatId: auto.activeChatId,
        progress: auto.progress,
        eligibleNext: nextEligible
          ? { id: nextEligible.id, title: nextEligible.job?.title, company: nextEligible.job?.company }
          : null,
      },
    };
  },

  // ===== C. 完整数据读取 =====
  appDataFull: ({ sections, maxPending, maxLogs }) => {
    const data = useDataStore.getState();
    const rlogs = useRuntimeLogsStore.getState();
    const sched = useScheduleStore.getState();
    const want = (k: string) => !Array.isArray(sections) || sections.length === 0 || (sections as string[]).map(String).includes(k);
    const maxP = Math.min(Math.max(Number(maxPending) || 100, 1), 500);
    const maxL = Math.min(Math.max(Number(maxLogs) || 200, 1), 500);
    const sectionsOut: Record<string, unknown> = {};
    if (want('resume')) sectionsOut.resume = { present: !!data.resumeText, chars: data.resumeText.length, fileName: data.resumeFileName, text: data.resumeText };
    if (want('profile')) sectionsOut.profile = { present: !!data.profile, value: data.profile };
    if (want('directionPlan')) sectionsOut.directionPlan = { present: !!data.directionPlan, value: data.directionPlan };
    if (want('greetings')) sectionsOut.greetings = data.greetings || [];
    if (want('greetingPrompt')) sectionsOut.greetingPrompt = data.greetingPrompt || '';
    if (want('communicationInfo')) sectionsOut.communicationInfo = data.communicationInfo || '';
    if (want('pending')) {
      sectionsOut.pending = {
        present: (data.pending || []).length > 0,
        items: (data.pending || []).slice(0, maxP).map((p) => (p.job ? { ...p, job: { ...p.job, description: (p.job.description || '').slice(0, 200), cardText: (p.job.cardText || '').slice(0, 200) } } : p)),
      };
    }
    if (want('taskRuns')) sectionsOut.taskRuns = { present: (data.taskRuns || []).length > 0, items: (data.taskRuns || []).slice(0, 200) };
    if (want('schedule')) sectionsOut.schedule = { present: (sched.entries || []).length > 0, items: sched.entries };
    if (want('chatLogs')) sectionsOut.chatLogs = { present: (rlogs.chatLogs || []).length > 0, items: (rlogs.chatLogs || []).slice(-maxL) };
    if (want('imageResumes')) sectionsOut.imageResumes = (data.imageResumes || []).map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt }));
    return {
      applied: true,
      message: '完整数据读取（不含 base64 图片）',
      next: {
        counts: {
          pending: data.pending.length,
          taskRuns: data.taskRuns.length,
          greetings: data.greetings.length,
          chatLogs: rlogs.chatLogs.length,
          schedule: sched.entries.length,
          imageResumes: (data.imageResumes || []).length,
        },
        sections: sectionsOut,
      },
    };
  },

  // ===== D. 队列与任务深度接管 =====
  pendingApprove: ({ id, ids }) => {
    const data = useDataStore.getState();
    const targets = Array.isArray(ids) ? ids.map(String) : id ? [String(id)] : [];
    if (!targets.length) return { applied: false, message: '需要 id 或 ids' };
    const updated: string[] = [];
    const missing: string[] = [];
    for (const t of targets) {
      if (!data.pending.some((p) => p.id === t)) { missing.push(t); continue; }
      data.updatePending(t, { status: 'approved' as PendingStatus, approvedAt: Date.now() });
      updated.push(t);
    }
    return { applied: updated.length > 0, message: `已批准 ${updated.length} 条${missing.length ? `；缺失 ${missing.join(', ')}` : ''}`, next: { updated, missing } };
  },

  pendingReject: ({ id, ids }) => {
    const data = useDataStore.getState();
    const targets = Array.isArray(ids) ? ids.map(String) : id ? [String(id)] : [];
    if (!targets.length) return { applied: false, message: '需要 id 或 ids' };
    const updated: string[] = [];
    const missing: string[] = [];
    for (const t of targets) {
      if (!data.pending.some((p) => p.id === t)) { missing.push(t); continue; }
      data.updatePending(t, { status: 'rejected' as PendingStatus });
      updated.push(t);
    }
    return { applied: updated.length > 0, message: `已拒绝 ${updated.length} 条${missing.length ? `；缺失 ${missing.join(', ')}` : ''}`, next: { updated, missing } };
  },

  pendingRerank: () => {
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const next = rerankPending(data.pending, cfg);
    data.setPending(next);
    return { applied: true, message: `已按优先级重排 ${next.length} 条`, next: { reordered: next.length } };
  },

  pendingPromote: ({ ids }) => {
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    let base = data.pending;
    if (Array.isArray(ids) && ids.length) {
      const set = new Set(ids.map(String));
      base = base.filter((p) => set.has(p.id));
    }
    const r = promoteApprovedToQueue(base, cfg);
    data.setPending(r.next);
    return { applied: r.count > 0, message: `已将 ${r.count} 条 approved 提升为 approved_queue`, next: { count: r.count } };
  },

  pendingRemove: ({ id }) => {
    const data = useDataStore.getState();
    const tid = String(id ?? '');
    if (!tid) return { applied: false, message: '需要 id' };
    if (!data.pending.some((p) => p.id === tid)) return { applied: false, message: `待沟通岗位不存在：${tid}` };
    data.setPending(data.pending.filter((p) => p.id !== tid));
    return { applied: true, message: `已移除岗位 ${tid}`, next: { removed: true } };
  },

  taskStage: ({ id, direct }) => {
    const data = useDataStore.getState();
    const run = data.taskRuns.find((r) => r.id === String(id ?? ''));
    if (!run) return { applied: false, message: `任务不存在：${id}` };
    const ORDER = Object.keys(TASK_STAGE_META) as TaskStage[];
    const terminal = TERMINAL_RUN_STATUSES.has(run.status);
    let nextStage: TaskStage | null = null;
    if (direct === 'next' || direct === 'prev') {
      if (terminal) return { applied: false, message: '任务已到终态，无法默认 next/prev，请显式传 stage' };
      const idx = ORDER.indexOf(run.stage);
      const ni = direct === 'next' ? (idx < 0 ? 0 : Math.min(idx + 1, ORDER.length - 1)) : idx <= 0 ? 0 : idx - 1;
      nextStage = ORDER[ni];
    } else if (typeof direct === 'string' && ORDER.includes(direct as TaskStage)) {
      nextStage = direct as TaskStage;
    } else {
      return { applied: false, message: `direct 必须是 next/prev 或合法阶段（${ORDER.join('/')}）` };
    }
    const meta = taskStageMetaFor(run.job?.platform, nextStage);
    data.updateTaskRun(run.id, { stage: nextStage, progress: meta.progress, stageLabel: meta.label, updatedAt: Date.now() });
    return { applied: true, message: `任务 ${run.id} 阶段 → ${nextStage}`, previous: { stage: run.stage }, next: { stage: nextStage, progress: meta.progress, stageLabel: meta.label } };
  },

  // ===== E. 模块级控制（简历中心 / 定制简历 / 投递方向 / 任务进度）=====
  profileRebuild: async () => {
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const text = (data.resumeText || '').trim();
    if (!text) return { applied: false, message: '尚未导入简历，无法生成职业画像' };
    const profile = await buildProfile(text, cfg.model);
    // 目标城市同源：重建后新推断出的城市补进设置页（只补不删，与简历中心「生成画像」同口径）
    const mergedLocations = mergeTargetLocationsWith(profile.hardConstraints?.locations);
    profile.hardConstraints = { ...profile.hardConstraints, locations: mergedLocations };
    data.setProfile(profile);
    return { applied: true, message: '职业画像已重建（简历中心 → 生成画像）', next: { method: profile.generation?.mode || 'local' } };
  },

  greetingsAppend: ({ items }) => {
    const data = useDataStore.getState();
    const list = (Array.isArray(items) ? items : []).map(String);
    if (!list.length) return { applied: false, message: '缺少 items' };
    const prev = data.greetings.length;
    data.setGreetings([...data.greetings, ...list]);
    const after = useDataStore.getState().greetings.length;
    return { applied: true, message: '已追加打招呼语', previous: { count: prev }, next: { count: after } };
  },

  resumeTailor: async ({ job, saveTo }) => {
    if (!job || typeof job !== 'object') return { applied: false, message: '缺少岗位对象 job（含 title/company/description 等）' };
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const out = await tailorForJob(job as JobMeta, data.resumeText, data.profile, cfg.model, data.greetingPrompt || undefined);
    const save = String(saveTo || 'none');
    if (save === 'greetings' && out.coverLetter?.trim()) {
      data.setGreetings([...data.greetings, out.coverLetter.trim()]);
    }
    if (save === 'resume') {
      const block = [
        out.tailoredSummary,
        ...(out.tailoredExperiences || []).map((e) => `- ${e}`),
        `技能：${(out.highlightedSkills || []).join('、')}`,
      ].filter(Boolean).join('\n');
      const jm = job as JobMeta;
      const label = `${jm.title || jm.company || '该岗位'}`;
      data.setResumeText(`${data.resumeText.trim()}\n\n== 岗位定制版本（${label}）==\n${block}`, data.resumeFileName);
    }
    return {
      applied: true,
      message: `定制简历完成（method=${out.method}${save !== 'none' ? `，已存至 ${save}` : '，未落盘'}）`,
      next: out,
    };
  },

  directionPlanRebuild: () => {
    const data = useDataStore.getState();
    const next = buildDirectionPlan(data.profile, data.directionPlan, { preserveEdits: true, preserveSelections: true });
    data.setDirectionPlan(next);
    return { applied: true, message: '投递方向计划已重建', next: { count: next.items?.length || 0 } };
  },

  directionItem: ({ id, patch }) => {
    const data = useDataStore.getState();
    const plan = data.directionPlan;
    if (!plan) return { applied: false, message: '尚未生成投递方向计划，请先 directionPlanRebuild' };
    const tid = String(id ?? '');
    const items = plan.items || [];
    const idx = items.findIndex((it) => it.id === tid);
    if (idx < 0) return { applied: false, message: `方向项不存在：${tid}` };
    if (!patch || typeof patch !== 'object') return { applied: false, message: '需要 patch' };
    const previous = { enabled: items[idx].enabled, priority: items[idx].priority };
    const nextItems = items.map((it, i) => (i === idx ? { ...it, ...patch } : it));
    data.setDirectionPlan({ ...plan, items: nextItems, updatedAt: Date.now() } as DirectionPlan);
    return { applied: true, message: `方向项 ${tid} 已更新`, previous, next: { ...patch } };
  },

  tasksGenerate: () => {
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const tasks = createTasks(data.profile, cfg, data.directionPlan);
    // 与首页「新建任务」（Home.handleCreateTasks）保持同一口径：本动作只重建**投递任务**，
    // 采集任务（cr_ 前缀，由工作台「搜索采集」经 markCollectRun → upsertTaskRun 逐条写入）
    // 必须原样保留 —— taskRuns 是「投递任务 / 采集任务」共用的单一数组，整表 setTaskRuns(tasks)
    // 会把任务进度页的采集卡片、工作台的采集统计条、定时定向采集的 runIds 目标一起抹掉。
    const keptCollectRuns = data.taskRuns.filter((r) => String(r.id || '').startsWith('cr_'));
    data.setTaskRuns([...tasks, ...keptCollectRuns]);
    return {
      applied: true,
      message: `已生成 ${tasks.length} 个任务进度卡片（不自动投递；保留 ${keptCollectRuns.length} 个采集任务）`,
      next: { count: tasks.length, keptCollectRuns: keptCollectRuns.length },
    };
  },

  /**
   * 统计数据导出（**只读**）：返回与统计页完全同源的汇总 / 明细 / 报表文本。
   * 安全边界：不落盘、不弹对话框、不改任何状态 —— 落盘必须由人工在应用内完成
   * （导出硬契约：每次导出都要用户自己选保存位置），因此这里只回传文本。
   */
  statsExport: ({ range, kind }) => {
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const raw = String(range ?? '');
    const rk: StatsRangeKey = raw === '30d' || raw === 'all' ? raw : DEFAULT_STATS_RANGE;
    const snapshot = buildStatsSnapshot({
      pending: data.pending,
      taskRuns: data.taskRuns,
      directionPlan: data.directionPlan,
      config: cfg,
      range: rk,
    });
    const base = {
      range: rk,
      rangeText: rangeText(snapshot),
      generatedAt: snapshot.generatedAt,
      total: snapshot.total,
      sent: snapshot.sent,
      failed: snapshot.failed,
      waiting: snapshot.waiting,
      successRate: snapshot.successRate,
      avgScore: snapshot.avgScore,
    };
    const k = String(kind ?? 'summary');
    if (k === 'detail') {
      return {
        applied: true,
        message: `岗位明细 ${snapshot.total} 条（范围内，已剔除会话 token 与招呼语正文）`,
        next: {
          ...base,
          kind: 'detail',
          filename: exportFilename('detail', snapshot, 'csv'),
          content: toCsv(buildDetailRows(data.pending, snapshot)),
        },
      };
    }
    if (k === 'report') {
      return {
        applied: true,
        message: '统计报表 HTML（A4 横版，落盘需在应用内导出）',
        next: { ...base, kind: 'report', filename: exportFilename('report', snapshot, 'pdf'), content: buildStatsReportHtml(snapshot) },
      };
    }
    return {
      applied: true,
      message: `统计汇总（长表）${snapshot.total} 条岗位范围内`,
      next: {
        ...base,
        kind: 'summary',
        filename: exportFilename('summary', snapshot, 'csv'),
        content: toCsv(buildSummaryRows(snapshot, { pending: data.pending, taskRuns: data.taskRuns, config: cfg })),
      },
    };
  },
};

// ===========================================================================
// 对外暴露
// ===========================================================================

async function dispatch(op: ControlOp): Promise<ControlResult> {
  const action = String(op?.action || '');
  const spec = ACTION_SPECS[action];
  const handler = handlers[action];
  if (!handler) {
    // 结构化错误码（旧客户端只读 applied/message 也不受影响）
    return {
      applied: false,
      code: 'NOT_SUPPORTED',
      risk: spec?.risk,
      message: `不支持的动作：${action}（可用：${Object.keys(handlers).join(', ')}）`,
      hint: '调用 { action: "schema" } 或 GET /schema 获取完整能力清单（含参数与风险等级）。',
    };
  }
  try {
    const out = await handler(op.params || {});
    // 风险等级统一在此附加：主进程桥与 MCP 都不必自己维护第二份风险表
    return { ...out, risk: spec?.risk || 'write' };
  } catch (e) {
    return {
      applied: false,
      code: 'INTERNAL',
      risk: spec?.risk || 'write',
      message: `动作 ${action} 执行异常：${(e as Error)?.message || e}`,
      hint: '请查看应用内运行日志（含动作名与异常栈）后再重试。',
    };
  }
}

declare global {
  interface Window {
    __bossclawControl?: {
      version: string;
      actions: string[];
      dispatch: (op: ControlOp) => Promise<ControlResult>;
      /** P1-6：能力描述（与 GET /schema 同一份数据） */
      schema: () => ReturnType<typeof buildControlSchema>;
      snapshot: () => Record<string, unknown>;
    };
  }
}

let installed = false;

/** 在应用启动时调用一次（main.tsx）；DEV（Vite HMR）下允许覆盖，保证 actions 快照不陈旧 */
export function installControlRuntime(): void {
  if (typeof window === 'undefined') return;
  if (installed && !import.meta.env.DEV) return;
  installed = true;
  const actions = Object.keys(handlers);
  // DEV 下把 schema 缺口直接喊出来（生产不打扰用户，但 control-schema-regression 会拦下）
  if (import.meta.env.DEV) {
    const schema = buildControlSchema(actions);
    if (schema.missing.length) console.warn('[controlRuntime] 以下动作缺少 schema 描述：', schema.missing);
    if (schema.stale.length) console.warn('[controlRuntime] 以下 schema 描述没有对应动作：', schema.stale);
  }
  window.__bossclawControl = {
    version: '1.2.0',
    actions,
    dispatch,
    schema: () => buildControlSchema(actions),
    snapshot: snapshotState,
  };
}
