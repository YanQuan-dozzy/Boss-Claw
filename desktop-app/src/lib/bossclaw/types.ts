// BossClaw 数据模型类型定义
// 对齐 job-claw-main 的运行时数据结构

// 岗位适配档位（类型定义在 fitLevel.ts，与档位→分数/决策的映射放在一起，便于离线回归测试）。
// 这里只做 type-only 引用，编译期擦除，不构成运行时循环依赖。
import type { FitLevel } from './fitLevel';
// 面试日程（时间/方式/地点/提醒标记）：语义与判定在 interviewSchedule.ts，这里只做 type-only 引用
import type { InterviewPlan } from './interviewSchedule';
// 活跃时段 / 批次休息配置（实现与默认值在 activityWindow.ts —— 纯函数模块，无运行时循环依赖）
import type { ActiveHoursConfig, BatchRestConfig } from './activityWindow';
// 企业工商字段（A 层：解析与风险提示在 companyProfile.ts，同样是纯函数模块，type-only 引用）
import type { CompanyBizProfile } from './companyProfile';
// 企业背调 B/C 层（负面信号 + AI 评级）的类型与纯函数在 companyDueDiligence.ts，type-only 引用
import type { DueDiligenceState } from './companyDueDiligence';
// 「待核实」原因分类（纯函数模块，type-only 引用，不产生运行时循环依赖）
import type { ReviewReason } from './reviewReason';
// 投递失败诊断片段（同上，纯函数模块）
import type { DiagnosticStep } from './diagnostics';

export type ExecutionMode = 'review' | 'auto';

// 招聘平台（多平台适配：BOSS 基础上新增 猎聘 / 智联招聘 / 前程无忧 51Job）
export type JobPlatform = 'boss' | 'liepin' | 'zhaopin' | 'job51';

// 预设提供商：OpenAI / DeepSeek / 通义千问 / 智谱 GLM / 硅基流动 / 火山方舟 / 自定义
// （硅基流动、火山方舟参考 AI-BossJob 的多模型接入，均为 OpenAI 兼容端点）
export type ModelProvider = 'openai' | 'deepseek' | 'qwen' | 'zhipu' | 'siliconflow' | 'volces' | 'custom';

/**
 * 已保存的模型配置（「模型管理」列表里的一条）。
 *
 * 背景：早期只有一个 `config.model`，换模型 = 覆盖唯一配置，想切回来必须重填一遍 API Key。
 * 现在支持保存多条并随时切换 —— 本类型即**单一真源**，`config.model` 只是当前激活条目的快照
 * （由 useSettingsStore 的 action 单点同步，禁止别处各自维护一份）。
 *
 * 为什么仍然把字段平铺而不是嵌套一层 `model`：`callModel(messages, config.model)` 是全项目
 * 48 处 AI 调用的入参签名，保持扁平才能让存量调用点一行不改。
 */
export interface ModelProfile {
  /** 稳定 id（列表 key / 激活指向都用它；不用模型名，因为同名模型可以有多套 key） */
  id: string;
  /** 展示名称（列表主列），默认「服务商 · 模型名」，用户可改 */
  name: string;
  provider: ModelProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  /** 思考意图（实际是否发参数由 thinkingCapability.ts 按服务商+模型名判定） */
  thinking: { enabled: boolean; effort: string };
  /** 上下文窗口上限（tokens），决定单次请求能投喂多少上下文（唯一消费方 contextBudget.ts） */
  contextWindow: number;
  /** 单次响应预留的输出 token：从窗口里先扣掉这么多留给回复（0/非法 → 用 DEFAULT_OUTPUT_RESERVE_TOKENS） */
  outputWindow: number;
  contextUsage: 'full' | 'compact';
  /**
   * 声明该模型支持图片输入。**当前版本的 AI 链路尚未发送任何图片**（图片只作为聊天附件直发 BOSS），
   * 因此这是一个「记录型」标记：不改变请求体，避免出现「开关打开但并无图片入模」的错觉。
   * 保留它是为了后续接入多模态时不再改动持久化结构。
   */
  supportsImageInput: boolean;
  /** 最近一次「测试连接」成功的时间戳（0 / 缺失 = 从未成功测过） */
  lastTestedAt?: number;
  createdAt: number;
  updatedAt: number;
}

// HR 活跃度过滤：由用户在设置中指定（确定性规则，非 AI 判断），用于跳过长期不活跃的岗位
// 7 级口径对齐 AI-BossJob（在线/刚刚活跃/今日活跃/3日内活跃/本周活跃/本月活跃/半年前活跃）
export type HrActivityFilter = 'any' | 'month' | 'week' | '3days' | 'today' | 'justActive' | 'online';

// 面试方式筛选：由用户在设置中指定（确定性规则，非 AI 判断），用于排除与设定冲突的面试方式岗位
// 3 选 1：不限 / 仅线上 / 仅线下（与用户需求的「AI 筛选组件：选择不限或者单个」对齐）
export type InterviewModeFilter = 'any' | 'online' | 'offline';

// 图片简历（对齐 AI-BossJob 的 imageResumes）：本地 base64 图片，首次沟通后自动打包发送
export interface ImageResume {
  id: string;
  /** 文件名（用于展示与智能匹配） */
  name: string;
  /** base64 dataURL（如 data:image/jpeg;base64,...） */
  data: string;
  /** 上传时间戳 */
  createdAt: number;
}

export interface AppConfig {
  executionMode: ExecutionMode;
  /** （已废弃，仅作旧数据兼容读取）已迁移到 platforms[k].dailyTarget（按平台独立每日目标） */
  dailyTarget: number;
  discoveryLimit: number;
  aiLimit: number;
  /** 推荐岗位分：岗位综合评分 ≥ 该值判为「推荐」档（recommend），默认 75 */
  minScore: number;
  /** 最低入队分：评分低于该值的岗位不进入工作台队列（0 = 不限，仅拦「不推荐」硬伤岗位），默认 60 */
  minQueueScore: number;
  /** 采集 AI 分析并发上限（1-8，默认 3）：搜索采集对 analyzeJob 做有界并发，防止视觉采集 fire-and-forget 造成无界 LLM 调用堆积 */
  analysisConcurrency?: number;
  targetLocations: string[];
  /** 城市反选：排除的省份 / 直辖市 / 自治区（简名，如 浙江 / 广东 / 北京） */
  excludedProvinces: string[];
  /** 城市反选：排除的城市（如 杭州 / 深圳），子串命中即排除 */
  excludedCities: string[];
  /** 公司黑名单：不想投的公司名（如 腾讯科技），双向子串命中即排除（不依赖 AI 判断） */
  excludedCompanies: string[];
  /** 招聘方（HR）黑名单：不想沟通的招聘方姓名（如 王老师），子串命中即排除（不依赖 AI 判断） */
  excludedRecruiters: string[];
  /** 岗位描述排除关键字（如 出差 / 驻场 / 长期外派）：岗位标题/卡片文本/描述任一命中即排除（确定性过滤，不依赖 AI 判断） */
  excludedJobDescKeywords: string[];
  employmentTypes: string[];
  experiences: string[];
  degrees: string[];
  salary: string;
  /** 公司规模筛选（单选，BOSS scale 参数：0-20人=301 / 20-99人=302 / 100-499人=303 / 500-999人=304 / 1000-9999人=305 / 10000人以上=306；不限=不附加过滤） */
  companyScale: string;
  /** 公司性质筛选（单选，全平台共用「基础求职条件」；智联 ct：国企=1/外企=2/民营=5，其余平台未验证不附加） */
  companyType: string;
  /** 融资阶段筛选（多选，全平台共用「基础求职条件」；智联 fs：不需要融资=8/未融资=1/有融资=2;3;4;5;6，其余平台未验证不附加） */
  financing: string[];
  sendResumeImage: boolean;
  sendOnlineResume: boolean;
  /**
   * 关闭窗口时收进系统托盘（默认 true）。
   * 定时任务调度器是渲染层单例、投递引擎也在窗口里 —— 关窗即退出会让「半夜定时投递」必须一直开着窗口。
   * 关掉此项回到「关窗即退出」。主进程侧还会校验托盘是否真的创建成功，失败时同样按关窗退出处理。
   */
  closeToTray?: boolean;
  /** 关键事件发系统通知（首次投递验收 / 风控暂停 / 定时任务完成），默认 true；关掉即静默 */
  systemNotify?: boolean;
  /**
   * HR 回复提醒（默认 true）：AI 跟聊扫到 HR 新消息时弹一条系统通知。
   * 与 systemNotify 是两层开关 —— 两者同时为 false 才静默；关掉本项只关「HR 新消息」，
   * 首次投递验收 / 风控暂停等关键事件仍会提醒（它们的口径强于普通新消息）。
   * 同一会话 10 分钟内只提醒一次（连发多条不刷屏），HR 明确拒绝绕过聚合且文案不同。
   */
  hrReplyNotify?: boolean;
  /**
   * HR 回复自动跟聊总开关：false = 只自动发初次招呼语，
   * HR 已有消息的会话不再进入 AI 跟聊生成（跟聊监听也拒绝启动），回复由用户手动处理。
   * 默认 true 保持既有行为。
   */
  hrAutoReply?: boolean;
  /**
   * 免打扰时段（默认关闭）：时段内**普通**通知只累积不弹，时段结束后合并成一条摘要。
   * 风控暂停 / 首次投递验收这类「必须现在处理」的通知不受限制（见 notify.ts::notifySystem 的 urgent）。
   * 用 `HH:mm` 字符串而不是小时数字：跨零点（22:00–08:00）要能表达成同一段。
   */
  quietHours?: { enabled: boolean; start: string; end: string };
  betweenJobsSeconds: number;
  /**
   * 活跃时段（模拟真人作息）：时段外**自动暂停投递**。
   * 服务端的操作时间戳统计是账号维度的长期特征，**无法靠指纹补丁掩盖** —— 详见 activityWindow.ts。
   * 默认 8:00–23:00，每日边界带 ±25 分钟抖动（按日期确定性生成，同日多次判断结果一致）。
   */
  activeHours: ActiveHoursConfig;
  /** 批次休息：连续投递 N 个岗位后长休息一次（避免「连续上百次不中断」这种机器特征） */
  batchRest: BatchRestConfig;
  attachmentDelaySeconds: number;
  /** 沟通阶段卡住超时（秒）：投递进入「沟通」阶段（打开岗位/打开沟通窗口/核对 HR 与岗位）超过该时长且无进展时，跳过当前岗位转投下一个 */
  commStuckTimeoutSec: number;
  requireSingleJobValidation: boolean;
  singleJobValidationCompletedAt: number;
  hrActivityFilter: HrActivityFilter;
  /** 面试方式筛选：不限 / 仅线上 / 仅线下（确定性规则，非 AI 判断） */
  interviewModeFilter: InterviewModeFilter;
  /** 最低薪资筛选单位：'day'（按日薪）| 'month'（按月薪），默认 'day' */
  minSalaryMode: 'day' | 'month';
  /**
   * 最低日薪（元/天，确定性硬约束，非 AI 判断）：把岗位任意薪资口径（月/日/时）
   * 折算到「元/天」后，低于该值即判定为硬拦截（reject，不进入投递队列）。
   * 0（默认）= 不限，任何日薪都放行；设为 100 即「日薪 < 100 元/天」的岗位（如 50 元/天）被排除。
   */
  minSalaryPerDay: number;
  /**
   * 最低月薪（K元/月，确定性硬约束，非 AI 判断，支持 1 位小数）：把岗位任意薪资口径（月/日/时）
   * 折算到「K元/月」后，低于该值即判定为硬拦截（reject，不进入投递队列）。
   * 0（默认）= 不限，任何月薪都放行；如设为 8 或 8.5 即「月薪 < 8 或 8.5 K元/月」的岗位被排除。
   */
  minSalaryPerMonth: number;
  /**
   * 按城市 / 投递方向细分的最低月薪规则（Issue #33，仅在 minSalaryMode === 'month' 时生效）。
   * 优先级：方向+城市 > 城市 > 方向 > 全局 minSalaryPerMonth；
   * 命中规则后不再叠加全局值，monthK 为 0 / 空视为不限。
   */
  minSalaryRules?: MinSalaryRule[];
  /** 是否排除猎头岗位（对齐 AI-BossJob 的 excludeHeadhunters） */
  excludeHeadhunters: boolean;
  /**
   * 是否排除「疑似外包 / 驻场」岗位（确定性规则，默认关闭）。
   * 判定口径见 jobNatureFilter.ts：标题 / 公司名里的关键字为强信号，JD 正文只认短语级信号，
   * 「非外包 / 无需驻场」等否定表述一律不触发。
   */
  excludeOutsourcing?: boolean;
  /**
   * 工作制度筛选：`any` 不限 / `exclude_single` 排除单休 / `only_double` 只看双休。
   * **未写明工作制度的岗位一律放行**（未说明 ≠ 单休），判定复用 workSchedule.ts。
   */
  restFilter?: 'any' | 'exclude_single' | 'only_double';
  /**
   * 是否排除「JD 已过截止日期」的岗位（确定性硬约束，非 AI 判断）。
   * 猎聘 JD 正文末尾常带「截止日期：2027年07月16日」，过期后仍然投递纯属浪费配额。
   * 判定口径见 jobExpiry.ts（唯一权威）：只在 JD 显式写了截止日期时才判定，
   * 日期不可解析 / 未写截止日期一律放行；截止日当天仍算有效。
   * 未配置时按 PLATFORM_EXPIRY_DEFAULT 兜底（仅猎聘默认开启）。
   */
  excludeExpiredJobs: boolean;
  /** 搜索采集时是否自动下拉加载更多岗位卡片（BOSS 列表为无限滚动，默认开启以收集更多岗位） */
  listAutoScroll: boolean;
  /** 自动下拉最大轮数：每轮滚到底并等待新卡片出现，连续无新卡片即停止；0 视为使用默认 12 轮 */
  listScrollRounds: number;
  /** 可视化采集滚动间隔（毫秒，每步 settleMs），越大越慢越像人工 */
  collectSpeedMs: number;
  /**
   * 搜索页加载等待上限（毫秒）：每次采集切换搜索组合后，等待「preload 就绪 + 加载遮罩消失」的最长时间，
   * 超时则重载重试一次、仍失败才跳过该组合。默认 30000（BOSS 搜索页较重，旧实现仅 8s 易整组跳过）。
   */
  collectPageTimeoutMs: number;
  /** 断点续采起始序号：0 表示从头；>0 表示跳过前 N 个岗位（已入库岗位会自动去重跳过） */
  collectResumeIndex: number;
  /**
   * 无关键字采集（随机岗位推荐）：开启后采集队列**不再附加 query（关键词）**，
   * 只保留用户已设置的城市 / 求职类型 / 经验 / 学历 / 薪资 / 公司规模等筛选，
   * 由平台按「账号内已完善的求职意向」返回推荐岗位，避免同一关键词反复重试时拿到大量重复岗位。
   * 使用前提：需先在 BOSS 直聘（网页 / App）内完善在线简历与求职意向，否则返回岗位可能不相关。
   */
  collectWithoutKeyword: boolean;
  /** 单次采集兜底上限（对齐 job-claw-main discoveryLimit:0 默认不限；本机 1000 兜底防失控）。0 表示不限 */
  maxJobsPerRun: number;
  /**
   * （已废弃，仅作旧数据兼容读取）曾为单日投递硬上限。
   * 已迁移为「按平台适配」：每平台实际上限 = min(该平台每日目标 platforms[k].dailyTarget, 平台侧上限, 150)，
   * 见 safety.ts effectiveDailyCapFor。本字段不再参与强制执行。
   */
  maxDailySent: number;
  /** 每分钟动作上限（防封号），远低于平台限速阈值 */
  maxActionsPerMinute: number;
  /** 触发风控/连续失败后的冷却时长（分钟） */
  autoCooldownMinutes: number;
  /** 冷却锁截止时间戳（毫秒）；> now 表示处于冷却期，自动辅助不可启动 */
  pausedUntil: number;
  /**
   * AI 跟聊（会话监听）的收口开关。
   * `replyUnmatched=false`（默认）：只回复能匹配到「已投递岗位」的会话，陌生会话一律不回；
   * 置 true 才放行未匹配会话。黑产/广告话术（贷款、刷单、日结群等）无论是否匹配都不回。
   */
  chatWatch?: {
    replyUnmatched?: boolean;
  };
  /** 内置浏览器：是否自动关闭闲置（未被激活/导航）超过阈值的后台标签页 */
  autoCloseIdleTabs: boolean;
  /** 内置浏览器闲置标签自动关闭的阈值（分钟），仅当 autoCloseIdleTabs 为 true 时生效 */
  idleCloseMinutes: number;
  /**
   * 内置浏览器 / 隐身引擎模式（统一三选一）：
   *   - 'webview'（默认）：Electron <webview>，原 Boss-claw 路径，与 webview.cjs 预加载协同
   *   - 'cloak'：CloakBrowser 隐身浏览器（Node + Playwright），多 Page + 持久 profile，
   *     用于降低 BOSS 直聘反检测概率（仅作可选增强，不绕过验证码/账户验证）
   *   - 'camoufox'：Camoufox 隐身引擎（Python 桥，仅 Camoufox 原生内核可用；实测 BOSS
   *     对 Playwright 驱动的系统 Chrome/Edge 返回空壳页，故本地浏览器不可复用），
   *     同样不绕过验证码/账户验证。
   * 切换后需要刷新工作台才能生效；cloak / camoufox 模式下 webviewTag 仍开启以便回退。
   * 注：'camoufox' 与下方 camoufox.enabled 在设置层互相同步；Workbench 仍以 camoufox.enabled
   * 作为「隐身通道是否启用」的功能开关判据，本字段是其语义入口。
   */
  engineMode: 'webview' | 'cloak' | 'camoufox';
  /**
   * 启用中的招聘平台（多平台适配）：默认仅 boss；liepin/zhaopin/job51 需在设置页手动启用。
   * 搜索采集与投递按启用平台分流（未启用的平台不出现在工作台搜索选择器中）。
   *
   * `priority`：平台投递顺序（数字越小越靠前；同 status 的 pending 排序时 BOSS=1
   *   优先于猎聘=2 ……）。后台引擎会按此顺序"先跑完一个平台全部 approved 任务再切下一个"。
   * 默认 BOSS=1, liepin=2, zhaopin=3, job51=4；用户可在「设置 → 招聘平台」用上下按钮调整。
   *
   * `dailyTarget`：本平台每日投递目标（0 表示不限，仍受平台侧上限与 SAFETY_LIMITS.MAX_SAFE_DAILY 双重收窄）。
   * 按平台独立配置（多平台同时启用时，每个平台各自跑自己的额度）；每平台「上限」随之适配：
   *   min(该平台每日目标, 平台侧上限(如智联 ~100/日), MAX_SAFE_DAILY=150)。
   * 用户可在「设置 → 招聘平台」每个平台卡片中调整。取代原先顶层 AppConfig.dailyTarget / maxDailySent
   * （后两者已废弃，仅作旧数据兼容读取）。
   */
  platforms: Record<JobPlatform, { enabled: boolean; priority: number; dailyTarget: number }>;
  /**
   * Camoufox 隐身引擎（可选增强，来自 boss-auto-job-main 的方案）：
   * C++ 级 Firefox 指纹伪装 + humanize 类人行为，用于降低「正常操作被误判为机器人（code 37）」的概率。
   * 仅作为可选通道；不绕过验证码/账户验证（code 35/36/32 仍立即停止交人工）。
   */
  camoufox: {
    /** 是否启用 Camoufox 隐身引擎（设置页开关；未安装 camoufox 时自动禁用） */
    enabled: boolean;
    /** 指纹伪装的操作系统（windows / macos / linux），默认 windows（与国内求职者真实环境一致） */
    os: string;
    /**
     * 搜索结果页数（仅 Camoufox 隐身采集生效；每页约 30 条），默认 1。
     * 上限见 camoufox.ts 的 CAMOUFOX_MAX_PAGES（=10，服务端 BOSCLAW_MAX_SEARCH_PAGES 可覆盖）。
     * 内置浏览器可视化采集不走本字段：BOSS 无限加载靠滚动、猎聘/智联/51Job 只采第 1 页。
     */
    pages: number;
    /** 隐身搜索/发送时是否强制走 Camoufox（true）或仅在 webview 失败时兜底（false） */
    prefer: boolean;
    /** 隐身窗口工作方式：background=启动即最小化不抢前台（默认，任务栏可点开）；visible=保持前台可见（旧行为）。login/view 恒可见不受影响 */
    backgroundMode?: 'background' | 'visible';
  };
  model: {
    provider: ModelProvider;
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    /**
     * 思考强度（可选增强）。`enabled` 是**用户意图**，不是最终状态：
     * 实际是否发思考参数由 `thinkingCapability.ts` 判定 —— 不支持的模型一律不发（见 llm.ts）。
     * `effort` 为强度档位的 API 原始取值（如 low / high / max）。
     */
    thinking: { enabled: boolean; effort: string };
    /**
     * 模型上下文窗口上限（token 数，如 1M=1000000 / 252K=252000）。
     * **用途 = 决定单次请求能投喂多少上下文**（简历 / 画像 / 岗位描述等长文本的裁剪预算），
     * 由用户按所用模型的实际窗口填写；唯一消费方 `contextBudget.ts`。
     * 缺省 / 非法值由 contextBudget.ts fail-safe 回落到 DEFAULT_CONTEXT_WINDOW（128K），不会算出无界预算。
     */
    contextWindow: number;
    /**
     * 上下文用量档位（默认 'full'）：'full' 吃满窗口上限；'compact' 只用 40%（省 token / 提速，
     * 长简历可能丢尾部细节）。实际预算计算见 contextBudget.ts（扣除输出预留与安全边际）。
     */
    contextUsage: 'full' | 'compact';
    /**
     * 单次响应预留的输出 token（从窗口里先扣掉留给回复）。
     * 与 contextWindow 分列是为了让「输入能喂多少 / 输出留多少」可分别声明：
     * 小输出模型（如 4K）预留过多会白白挤掉简历，预留过少则长 JSON 会被截断。
     */
    outputWindow: number;
    /** 声明该模型支持图片输入（记录型标记，当前链路不发送图片；说明见 ModelProfile） */
    supportsImageInput: boolean;
  };
  /**
   * 已保存的模型配置列表（模型管理）。`config.model` 恒等于 `activeProfileId` 指向条目的快照。
   * 老用户升级时由 settingsMigrations 用原 `config.model` 生成首条，不会丢配置。
   */
  modelProfiles: ModelProfile[];
  /** 当前激活的模型条目 id（不保证一定命中 —— 命中失败时由 store 回落到第一条） */
  activeProfileId: string;
}

export interface ProfileFacts {
  education: string[];
  experiences: string[];
  projects: string[];
  skills: string[];
  certificates: string[];
  /**
   * 细粒度能力清单（用于投递方向缺口/匹配技能的精确比对）：
   * 把简历里的能力按「能力名 + 细分」展开，如 `数据库(PostgreSQL/MySQL)`、`SQL 调优`、
   * `索引设计`、`事务处理`、`pgvector 向量检索`。AI 画像生成时产出，本地规则兜底推导。
   */
  capabilities: string[];
}

export interface PrimaryDirection {
  name: string;
  confidence: number;
  evidence: string[];
}

export interface HardConstraints {
  locations: string[];
  employmentTypes: string[];
  salary: string;
  experience: string;
  degree: string;
}

export interface ProfileGeneration {
  mode: string;
  label: string;
  aiStatus: string;
  warning?: string;
  technicalReason?: string;
  generatedAt?: number;
}

export interface Profile {
  facts: ProfileFacts;
  primaryDirections: PrimaryDirection[];
  secondaryDirections: string[];
  searchKeywords: string[];
  hardConstraints: HardConstraints;
  excludeDirections: string[];
  summary: string;
  generation?: ProfileGeneration;
  editedAt?: number;
}

export interface ProfileDraft {
  summary: string;
  primaryDirections: string[];
  searchKeywords: string[];
  skills: string[];
  locations: string[];
  employmentTypes: string[];
  experience: string;
  degree: string;
  salary: string;
  excludeDirections: string[];
  source: string;
  updatedAt: number;
}

export interface DirectionItem {
  id: string;
  source: 'profile' | 'custom';
  custom: boolean;
  sourceName: string;
  name: string;
  enabled: boolean;
  priority: number;
  score: number;
  reason: string;
  matchedSkills: string[];
  gaps: string[];
  keywords: string[];
  updatedAt: number;
}

export interface DirectionPlan {
  version: number;
  items: DirectionItem[];
  confirmed: boolean;
  updatedAt: number;
  appliedAt: number;
  profileSignature: string;
}

export type Decision = 'recommend' | 'cautious' | 'reject';

/**
 * 匹配维度分解（本地确定性计算，可解释；AI 分缺失时作为兜底、存在时用于校准展示）。
 * 对齐 ai-job-search 的多维评估 + Agentic-Career-Assistant 的可解释评分。
 * AI 语义评估可用时，五个业务维度（skill/direction/salary/education/experience）
 * 与 overall 会被 AI 维度分覆盖（见 matching.ts mergeAiDimensions），location 恒为本地值。
 */
export interface MatchDimensions {
  /** 技能匹配 0-100（AI 语义评估优先，本地加权命中率兜底）；信息不足为 null */
  skill: number | null;
  /** 方向匹配 0-100（AI 语义评估优先，本地标题/描述命中兜底） */
  direction: number | null;
  /** 地点匹配 0-100（岗位地点 vs 目标城市；仅本地确定性计算，不进 AI 维度） */
  location: number | null;
  /** 薪资匹配 0-100（AI 以本地校准信息为口径评估，本地解析兜底） */
  salary: number | null;
  /** 学历匹配 0-100（AI 语义评估优先，本地学历对照兜底） */
  education: number | null;
  /** 经验匹配 0-100（AI 语义评估优先，本地年限比例兜底） */
  experience: number | null;
  /** 加权综合分 0-100（AI 语义五维加权，null 维度剔除后重归一化；AI 缺失时本地加权） */
  overall: number | null;
  /** 维度计算确定程度（0-1），用于 AI 分校准的置信度 */
  confidence: number;
}

/** AI 语义评估的每维评分依据（dimensionEvidence，与 dimensions 中五维一一对应；仅 AI 给出依据时存在） */
export interface MatchDimensionEvidence {
  skill?: string;
  direction?: string;
  salary?: string;
  education?: string;
  experience?: string;
}

export interface JobAnalysis {
  score: number;
  /**
   * 岗位适配档位（AI 四层整体裁决 + 技能维错位闸门的产物，见 lib/bossclaw/fitLevel.ts）：
   * strong=推荐（>80）/ match=匹配（65-80）/ cautious=谨慎（50-64）/ unfit=不推荐（<50）。
   * score 由档位映射得到（同一档内才允许微调，不跨档）；存量数据可能缺该字段，
   * 读取侧用 fitLevelFromScore(score) 兜底，UI 缺失时降级为不展示档位标签。
   */
  fitLevel?: FitLevel;
  decision: Decision;
  hardBlocks: string[];
  matchedEvidence: string[];
  gaps: string[];
  risks: string[];
  reason: string;
  greeting: string;
  /** 本地确定性维度分解（可解释匹配；analyzeJob 计算后附加） */
  dimensions?: MatchDimensions;
  /**
   * AI 语义评估的每维评分依据（与 dimensions 中的五维一一对应；仅 AI 评分且给出依据时存在，
   * 维度分本身在 dimensions 内，AI 缺失的维度已由本地同维兜底，此处只存 AI 原文依据）。
   */
  dimensionEvidence?: MatchDimensionEvidence;
  /**
   * 总分是否已由「AI 四层整体裁决分 + 维度加权分」融合（true 表示维度加权参与了总分档内微调；
   * 仅在 AI 语义维度可用时出现，纯本地兜底不置位）。
   */
  fusedWithDimensions?: boolean;
  /**
   * 评分来源（UI 提示口径：AI 计算优先，缺 AI 才回退本地）：
   * - 'ai'：AI 分析分有效（主导评分，本地六维作为校准依据）；
   * - 'local'：AI 未参与（返回缺 score 等），分数由本地确定性规则兜底。
   * 缺省（历史数据）按 'ai' 处理。
   */
  scoreSource?: 'ai' | 'local';
  /** AI 首次返回的 JSON 不完整，已通过二次补齐自动修复（内容仍来自 AI）。非降级，仅提示。 */
  aiNote?: string;
}

export interface MinSalaryRule {
  /** 目标城市或省份简名（留空表示不限城市，仅按方向生效） */
  city?: string;
  /** 可选绑定的投递方向 ID（留空表示不限方向，仅按城市生效） */
  directionId?: string;
  /** 最低月薪（K元/月，支持 1 位小数）；0 / 空表示该范围不限 */
  monthK: number;
}

export interface JobMeta {
  /** 来源招聘平台（多平台适配）：默认 'boss'，存量数据视为 boss */
  platform?: JobPlatform;
  /** 采集来源的投递方向 ID（Issue #33：供按方向配置最低月薪规则；历史数据可能为空） */
  directionId?: string;
  title?: string;
  company?: string;
  salary?: string;
  location?: string;
  publishTime?: string;
  applicationMode?: string;
  cardText?: string;
  url?: string;
  jobId?: string;
  description?: string;
  /** HR 活跃度（BOSS 页面提取，如 在线 / 刚刚活跃 / 3日内活跃），仅用于展示与用户设定的活跃度过滤，不再作为 AI 判断依据 */
  hrActive?: string;
  /** 是否为猎头岗位（BOSS 页面标签识别，用于「排除猎头」过滤） */
  isHeadhunter?: boolean;
  /**
   * 福利 / 工作制度标签（如「周末双休」「大小周」「六险一金」）。
   * 采集来源：BOSS job/card.json 的 welfareList 与详情页标签区。用于识别工作制度，
   * 决定日薪/时薪折算月薪的工作日基数（见 workSchedule.ts，双休 22 / 大小周 24 / 单休 26）。
   */
  welfare?: string[];
  /** 面试方式（从岗位标题/描述/卡片文本提取：线上/线下/未识别），用于「面试方式筛选」 */
  interviewMode?: 'online' | 'offline' | 'unknown';
  /** 招聘方姓名（BOSS 详情页识别，用于投递前核对沟通对象） */
  recruiterName?: string;
  /** 沟通窗口链接（含 conversationId 等 token） */
  chatUrl?: string;
  /** 招聘方加密用户 ID（BOSS 官方接口 encryptUserId，投递 friend/add.json 用） */
  encryptUserId?: string;
  /** 招聘方职位（BOSS 官方接口 bossTitle） */
  recruiterTitle?: string;
  /**
   * 企业工商信息（A 层，来自招聘平台公司主页自身字段，见 companyProfile.ts）。
   * 只做展示与确定性提示：**不参与投递判定**（不改 status、不影响排序、不自动跳过）。
   * 缺失 = 从未采集过；非空但字段缺项时用 `missing` 明确「没采到」，不要当成「企业没有」。
   */
  companyProfile?: CompanyBizProfile;
  /**
   * 企业背调 B/C 层（负面信号 + AI 评级，见 companyDueDiligence.ts）。
   * 与 A 层同样**只做提示**：不参与投递判定、不改 status、不影响排序与队列。
   * 每条信号与每条 AI 依据都必须挂到具体来源（编号），挂不上的依据在解析阶段就被丢弃。
   */
  dueDiligence?: DueDiligenceState;
  [key: string]: unknown;
}

export type PendingStatus =
  | 'approved'
  | 'approved_queue'
  | 'pending'
  | 'failed'
  | 'opened'
  | 'sent'
  | 'skipped'
  | 'rejected'
  | 'ignored';

/**
 * 求职流程进展。**与 PendingStatus 正交**：
 * status 描述「投递到哪一步」，progressStage 描述「HR 那边到哪一步」。
 * 刻意不扩 PendingStatus 枚举 —— 全仓 40+ 处按 status 分支渲染 / 统计，加值会静默架空它们。
 */
export type ProgressStage =
  | 'replied'
  | 'interview_scheduled'
  | 'interviewed'
  | 'offer'
  | 'rejected_by_hr';

/**
 * 结果回收事件。**追加式时间线**：只增不改，用于「什么时候发生了哪一步」，
 * 与 `progressStage`（当前阶段，可被人工改写）并存 —— 后者是快照，前者是流水。
 */
export interface OutcomeEvent {
  /** 事件对应的流程阶段（复用 ProgressStage，不新造枚举） */
  stage: ProgressStage;
  /** 事件时间戳 */
  at: number;
  /** 来源：AI 跟聊自动识别 / 用户手动标记 */
  source: 'auto' | 'manual';
  /** 可选备注（如 HR 原话摘录），只做展示，不参与统计 */
  note?: string;
}

/** 结果时间线存储形态（`PendingItem.outcome`）。events 升序，长度上限见 outcome.ts 的 MAX_OUTCOME_EVENTS */
export interface OutcomeState {
  events: OutcomeEvent[];
  updatedAt: number;
}

/**
 * 个人故事库（见 storyBank.ts）。
 * 每条素材都必须挂 `source.excerpt`（逐字来自简历原文），
 * 摘录对不上即视为「来源已失效」—— 只标记，绝不静默删除，也绝不允许凭空生成。
 */
export interface StorySource {
  /** 来源类型：简历原文 / 模拟面试记录（本轮只做简历来源） */
  kind: 'resume' | 'interview';
  /** 原文摘录（必须能逐字在来源中找到） */
  excerpt: string;
  /** 可读定位（如「简历 · 第 12 行」） */
  ref?: string;
}

/** STAR 素材条目：situation / task 由用户填，action / result 原样搬自原文 */
export interface StoryEntry {
  id: string;
  title: string;
  situation: string;
  task: string;
  action: string;
  result: string;
  source: StorySource;
  createdAt: number;
  updatedAt: number;
}

/** 抽取候选（尚未入库；不含任何改写过的内容） */
export interface StoryCandidate {
  title: string;
  excerpt: string;
  action: string;
  result: string;
  /** 在简历原文中的行号（从 1 开始，便于人工核对） */
  line: number;
}

/** 决策矩阵权重（P2-1）：归一化与兜底见 offerCompare.ts::normalizeWeights */
export interface OfferWeights {
  pay: number;
  commute: number;
  overtime: number;
  growth: number;
  stability: number;
}

/**
 * 一份 offer（见 offerCompare.ts）。
 * 金额单位统一为 **K**（千元）：「月 base K」「年终奖月数」「股权年折算 K」「签字费 K」。
 * `claim` / `written` 只存**原文 + 用户填的数字**，不存任何解析结果 —— 差异必须能引用原文。
 */
export interface OfferEntry {
  id: string;
  company: string;
  title?: string;
  /** 月 base（K） */
  baseMonthlyK: number;
  /** 年终奖月数（如 3 个月 = 3） */
  bonusMonths: number;
  /** 股权 / 期权年折算（K/年，0 表示无） */
  equityYearlyK: number;
  /** 签字费（K，一次性，只计入第一年） */
  signOnK: number;
  /** 单程通勤（分钟） */
  commuteMin: number;
  /** 加班强度 1-5（5 = 常态 996） */
  overtimeLevel: number;
  /** 成长性 1-5（主观） */
  growth: number;
  /** 稳定性 1-5（主观） */
  stability: number;
  /** HR 口头承诺：原文 + 用户填的月薪（缺任一项即「无法核对」） */
  claim?: { text: string; monthlyK: number | null };
  /** 书面 offer：原文 + 用户填的月薪 */
  written?: { text: string; monthlyK: number | null };
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 投后跟进状态（见 followup.ts）。
 * 只记「用户做过什么」与「生成过什么草稿」，不记节奏本身 —— 节奏由 sentAt / lastDoneAt 现算，
 * 避免把「今天算第几天」这种会把数据变脏的信息写进持久化。
 */
export interface FollowupState {
  /** 用户点过「已跟进」的时间（节奏从这里重新起算） */
  lastDoneAt?: number;
  /** 用户明确「不再跟进」（永久出队） */
  mutedAt?: number;
  /** 已生成的追问草稿（同一节点只存一条，最多 3 条） */
  drafts?: { day: number; text: string; at: number }[];
}

export type TrackingClocks = Record<'starred' | 'note' | 'status' | 'followUp', number>;
export interface TrackingEntry {
  at: number;
  origin: 'desktop' | 'extension';
  text: string;
}

export interface PendingItem {
  id: string;
  runId?: string;
  /**
   * 外部采集来源标记（浏览器扩展 A1）：'extension' 的条目是「外部岗位」，
   * 可匹配 / 定制简历 / 模拟面试，但**永不进入投递或自动沟通队列**
   * （护栏统一走 extensionCapture.ts::isExternalPending）。
   */
  source?: 'extension';
  /** 外部申请只记录用户反馈，不写引擎 sentAt 或站内跟进队列。 */
  externalAppliedAt?: number;
  externalAppliedBy?: 'page_signal';
  externalFollowUp?: string;
  externalHistory?: TrackingEntry[];
  trackingClocks?: TrackingClocks;
  trackingRevision?: number;
  job: JobMeta;
  analysis?: JobAnalysis;
  task?: unknown;
  deliveryGreeting: string;
  status: PendingStatus;
  createdAt: number;
  approvedAt?: number;
  priorityScore?: number;
  priorityRank?: number | null;
  retryCount?: number;
  error?: string;
  retryable?: boolean;
  /** 成功投递时间戳（用于单日投递上限统计） */
  sentAt?: number;
  /** HR 来消息后 AI 跟聊回复的成功时间戳（不计入单日投递上限统计；sentAt 仍为空表示仅回复未投递） */
  replySentAt?: number;
  /** AI 跟聊：最近一次「已回复 / 已收口」的 HR 消息指纹（=HR 最后一条消息文本），防止同一条消息重复回复 */
  hrRepliedFingerprint?: string;
  /** AI 跟聊：HR 明确拒绝的时间戳（>0 时该会话停止继续跟聊） */
  hrRejectedAt?: number;
  /**
   * 求职流程进展：只做流程跟踪，**不改 status、不进投递队列、不影响排序与过滤**。
   * 写入点：AI 跟聊识别到面试邀约 → interview_scheduled；HR 明确拒绝 → rejected_by_hr；
   * 其余（已回复 / 已面试 / 已获 Offer）由用户手动标记。缺失 = 未标记（统计归「未标记」）。
   */
  progressStage?: ProgressStage;
  /** 求职流程进展最后一次更新时间（仅展示；手动清除时一并清空） */
  progressUpdatedAt?: number;
  /**
   * 结果时间线：`progressStage` 的**追加式流水**，记录每一步的发生时间与来源。
   * 只增不改（同一阶段重复命中不重复追加），用于归因分析与「这一步是什么时候发生的」。
   * 缺失 = 旧数据；读取一律走 outcome.ts 的 `outcomeTimeline()`（可与 progressStage 合成单事件）。
   */
  outcome?: OutcomeState;
  /** 已打开沟通窗口时间戳（工作台「点击立即沟通」后、尚未发送文字） */
  openedAt?: number;
  /**
   * 探活判定为「已关闭」的时间戳（见 liveness.ts）。
   * 与 status 的关系：判死即 `skipped`（不是 `failed`，不消耗配额/Token，可人工重置）。
   * **不要**用 `status==='skipped'` 反推已关闭 —— 外部网申、已沟通过也会 skipped。
   */
  closedDetectedAt?: number;
  /** 探活判定理由（如「页面提示「该职位已关闭」」），UI 与日志共用 */
  closedReason?: string;
  /**
   * 投后跟进：只记用户动作与草稿。**本字段不驱动任何自动发送** ——
   * 追问必须由用户自己确认后发出（项目红线：不替用户决定）。
   */
  followup?: FollowupState;
  /** 是否因风控（验证/封禁）被禁止重试 */
  riskBlocked?: boolean;
  /** 发送后未能确认「本次新增己方气泡」：证据不足，保留页面/标签交人工核对（不自动重发） */
  needsReview?: boolean;
  /**
   * 用户星标（只影响本地展示与「只看星标」筛选）。
   * 不参与排序权重、不参与 AI 判定、不进统计 —— 它是用户自己的记号，不是质量评分。
   */
  starred?: boolean;
  /**
   * 面试日程（本地时间戳 + 方式 + 地点 + 提醒去重标记）。
   * 与「进展阶段」正交：阶段说明走到哪一步，日程说明下一场面试在哪一刻。
   */
  interview?: InterviewPlan;
  /**
   * needsReview 的**原因分类**（见 lib/bossclaw/reviewReason.ts）。
   * 写库那一刻按失败文案归类，卡片据此显示不同的人话与处置建议 ——
   * 「未清空编辑框」多半没发出去，可以重发；「历史已有相同内容」多半已经发过，不要重发。
   */
  reviewReason?: ReviewReason;
  /**
   * 投递阶段流水（失败诊断用）：每步的阶段、开始时间、耗时、是否正常完成。
   * 只记阶段与耗时，**不存页面快照 / 正文 / 招呼语**；失败卡据此渲染「卡在哪一步」并可一键复制。
   * 见 lib/bossclaw/diagnostics.ts（旧任务没有该字段时按「无阶段记录」展示）。
   */
  diagnostics?: DiagnosticStep[];
  /**
   * 用户备注（普通岗位 200 字，扩展岗位 1000 字）。可参与搜索匹配，但**绝不喂给模型**，
   * 也不进统计/导出报表，避免隐私外泄与被模型当成事实引用。
   */
  userNote?: string;
}

/** 达标岗位导出记录：从工作台队列收集评分≥最低分的岗位，按「日期 → 该日已导出的达标岗位」持久化。
 *  key 是岗位去重标识（jobId/url，缺失时回退 platform|公司|标题|地点），仅用于当天内去重。 */
export interface QualifiedJobExport {
  /** 岗位去重键（当天内去重依据） */
  key: string;
  minScore: number;
  score: number;
  decision: string;
  title: string;
  company: string;
  salary: string;
  location: string;
  url: string;
  platform: string;
  recruiterName: string;
  status: string;
  /** 加入队列时间戳 */
  createdAt: number;
}

export type TaskStage =
  | 'discovered'
  | 'collect_detail'
  | 'ai_analyze'
  | 'ai_complete'
  | 'waiting_review'
  | 'queued'
  | 'retry_queued'
  | 'open_job'
  | 'open_chat'
  | 'opened'
  | 'verify_chat_target'
  | 'fill_message'
  | 'send_message'
  | 'verify_message'
  | 'send_resume'
  | 'verify_result'
  | 'success'
  | 'failed'
  | 'ignored'
  | 'skipped';

export interface TaskRun {
  id: string;
  pendingId?: string;
  job?: JobMeta;
  analysis?: JobAnalysis;
  searchTask?: unknown;
  directionId?: string;
  directionName?: string;
  directionPriority?: number;
  directionScore?: number;
  keyword?: string;
  location?: string;
  employmentType?: string;
  attempts?: number;
  processed?: number;
  discovered?: number;
  analyzed?: number;
  failed?: number;
  status: 'running' | 'success' | 'failed' | 'skipped' | 'ignored' | 'waiting_review' | 'queued' | 'pending';
  stage: TaskStage;
  progress: number;
  stageLabel: string;
  error?: string;
  retryable?: boolean;
  completedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface Stats {
  date: string;
  sent: number;
  discovered: number;
  analyzed: number;
  pending: number;
  failed: number;
  skipped: number;
  replied: number;
  interviews: number;
}

export interface Workflow {
  running: boolean;
  paused: boolean;
  phase: string;
  statusText: string;
  tasks: unknown[];
  taskIndex: number;
  cardIndex: number;
  processedKeys: string[];
  retries: number;
  currentJob: JobMeta | null;
  returnUrl: string;
  returnScrollY: number;
  pendingApplyId: string | null;
  activeRunId: string | null;
}
