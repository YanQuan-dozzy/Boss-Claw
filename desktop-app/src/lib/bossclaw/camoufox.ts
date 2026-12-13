// BossClaw Camoufox 隐身引擎 —— 渲染端客户端
// 通过主进程 IPC 调用本地 Python 桥（camoufox_server.py），提供：
//   - 状态检测（python/camoufox 是否安装、桥是否就绪）
//   - 隐身搜索（joblist API，自动处理 code 37 环境检查）
//   - 隐身发送（friend/add.json + 页面点击兜底）
//   - 扫码登录（可见窗口）
// 安全不变量与 Boss-claw 其余投递链路一致：code 36/32 立即停止、交人工处理。
// 窗口后台化开关：camoufoxCall 随每次请求下发 background 标志——
// 桥是常驻进程、env 只读一次，请求级下发才能让设置页开关立即生效。
import { useSettingsStore } from '@/store/useSettingsStore';

/**
 * 单次搜索页数上限（issue #7）。
 *
 * 与 Python 侧 `camoufox_server.py` 的 `DEFAULT_MAX_SEARCH_PAGES` 同源，
 * 服务端还会用 `BOSCLAW_MAX_SEARCH_PAGES` 环境变量覆盖（1~20）。
 * 前端这里只用于渲染输入框上限；最终以服务端 `clamp_pages()` 收口为准，
 * 两边数值改动需同步（不一致不会报错，只是 UI 允许的值可能被服务端裁掉）。
 */
export const CAMOUFOX_MAX_PAGES = 10;

/** 每页岗位数（BOSS joblist.json pageSize / 各平台列表页固定条数），用于 UI 估算覆盖量 */
export const CAMOUFOX_PAGE_SIZE = 30;

export interface CamoufoxEngineInfo {
  ok: boolean;
  version?: string;
  python?: string;
  camoufox?: boolean;
  camoufoxVersion?: string;
  /** 当前使用的隐身内核：camoufox（仅此可用）/ none */
  kernel?: string;
  /** 内核可执行文件路径（仅 camoufox 原生内核，legacy chrome/edge 不再使用） */
  kernelPath?: string;
  kernelMessage?: string;
  cookies?: boolean;
  cookieCount?: number;
  /** 当前状态对应的平台（boss/liepin/zhaopin/job51） */
  platform?: string;
  /** 是否已真实登录对应平台（BOSS 看 wt2，其余平台看各自鉴权 cookie） */
  loggedIn?: boolean;
  /** 单次搜索页数上限（服务端 max_search_pages()，缺省时前端回落到 CAMOUFOX_MAX_PAGES） */
  maxPages?: number;
  message?: string;
}

export interface CamoufoxStatus {
  python: boolean;
  pythonCmd?: string | null;
  camoufox: boolean;
  running: boolean;
  ready: boolean;
  /** 依赖首次安装中（后台进行，非就绪非失败） */
  installing?: boolean;
  message?: string;
  engine?: CamoufoxEngineInfo;
}

export interface CamoufoxJob {
  /** 来源平台（boss/liepin/zhaopin/job51） */
  platform?: string;
  jobId: string;
  title: string;
  company: string;
  salary: string;
  location: string;
  experience: string;
  degree: string;
  labels: string[];
  skills: string[];
  /** 福利/工作制度标签（如「周末双休」）：日薪折算月薪的工作日基数识别来源 */
  welfare?: string[];
  /** 岗位发布时间（“今日更新 / N天前更新”等，BOSS 采集新鲜度排序与僵尸岗位过滤的数据源） */
  publishTime?: string;
  /** HR 活跃度（“今日活跃 / 3日内活跃”等；隐身采集由 card.json 的 activeTimeDesc 回填） */
  hrActive?: string;
  description: string;
  recruiterName: string;
  bossTitle: string;
  companySize: string;
  companyType: string;
  /** 公司所属行业（猎聘 compIndustry；与 companyType「公司性质」语义分离） */
  industry?: string;
  url: string;
  /** 采集溯源：该岗位由哪个关键词采到（多平台来源统计用；Python JobCandidate 追加字段） */
  sourceKeyword?: string;
  /** 招聘类型：campus(校招) / experienced(社招) / unknown(未识别)；本地保守判定，不猜测 */
  recruitmentType?: string;
}

export interface CamoufoxSearchResult {
  ok: boolean;
  code?: number;
  message?: string;
  jobs?: CamoufoxJob[];
  error?: string;
  /** 断点续采命中：该「关键词 × 城市」在 TTL 内已采过，本次整组跳过（非失败） */
  skipped?: boolean;
  /** 本轮实际完成的页数 */
  pages?: number;
}

export interface CamoufoxSendResult {
  ok: boolean;
  sent?: boolean;
  code?: number;
  message?: string;
  method?: string;
  error?: string;
}

/** 会话内一条消息（AI 跟聊多轮上下文用）：fromHr=true 为 HR 发出，false 为我方发出。 */
export interface ChatHistoryEntry {
  fromHr: boolean;
  text: string;
}

export interface CamoufoxChatResult {
  ok: boolean;
  sent?: boolean;
  code?: number;
  message?: string;
  method?: string;
  sentVia?: string;
  /** 该岗位为外部网申，无法自动沟通（应标记跳过） */
  external?: boolean;
  /** 目标 HR/会话疑似冲突，已暂停发送 */
  conflict?: boolean;
  /** HR 已发来消息，需进入「AI 跟聊」回复（code 700） */
  needsReply?: boolean;
  /** 已与该 HR 建立会话且无需回复（code 701）：跳过重复打招呼 */
  alreadyChatted?: boolean;
  hasHrMessage?: boolean;
  /** HR 最新一条消息文本（用于生成 AI 回复） */
  hrLastMessage?: string;
  /** 双方最近的消息（按时序，早→晚）：mode='check'/'auto' 命中跟聊时回传，供多轮 AI 回复 */
  hrHistory?: ChatHistoryEntry[];
  /** 本次为「只读巡检」（mode='check'）：仅读取会话，未发送任何消息 */
  checked?: boolean;
  error?: string;
}

export interface CamoufoxLoginResult {
  ok: boolean;
  loggedIn?: boolean;
  code?: number;
  message?: string;
  error?: string;
}

export type CamoufoxAction = 'search' | 'send' | 'chat' | 'chatWatch' | 'login' | 'logout' | 'view' | 'clear' | 'platforms' | 'progress';

// ===== 常驻「AI 跟聊」会话监听（/chat-watch）=====
// 单一常驻浏览器停在 BOSS 会话页：scan 读会话列表 → open 切会话读聊天记录 → send 回复。
// 身份校验（getBossData / 窗口头部）与气泡确认都在 Python 侧完成，渲染层只做 AI 决策。
export type ChatWatchCommand = 'start' | 'scan' | 'open' | 'send' | 'stop' | 'status';

/** 会话列表中的一条会话（scan 返回） */
export interface ChatWatchConversation {
  name: string;
  company?: string;
  jobName?: string;
  preview?: string;
  unread?: boolean;
  friendId?: string;
  uid?: string;
  lastFromId?: string;
  /** true = 由 DOM 兜底扫描得到（接口不可用） */
  dom?: boolean;
}

export interface ChatWatchResult {
  ok: boolean;
  code?: number;
  message?: string;
  error?: string;
  /** start：会话页是否就绪 */
  ready?: boolean;
  /** status：监听是否运行中 / 当前页面 URL */
  running?: boolean;
  url?: string;
  /** scan：会话列表 */
  conversations?: ChatWatchConversation[];
  total?: number;
  /** open：会话名 / 公司 / 岗位名 / 完整聊天记录 / 是否需要回复 */
  name?: string;
  company?: string;
  jobName?: string;
  history?: ChatHistoryEntry[];
  needsReply?: boolean;
  hrLastMessage?: string;
  /** open：身份校验依据（api=getBossData / header=窗口头部 / content=聊天内容） */
  matchedBy?: string;
  /** send：是否已发送 */
  sent?: boolean;
  method?: string;
  sentVia?: string;
}

/** 调用常驻会话监听命令（start / scan / open / send / stop / status）。 */
export function camoufoxChatWatch(
  cmd: ChatWatchCommand,
  payload?: { os?: string; name?: string; company?: string; text?: string }
): Promise<ChatWatchResult> {
  return camoufoxCall<ChatWatchResult>('chatWatch', {
    cmd,
    platform: 'boss',
    os: payload?.os || undefined,
    name: payload?.name || '',
    company: payload?.company || '',
    text: payload?.text || '',
  });
}

/** 查询 Camoufox 引擎状态（会尝试自动拉起桥；platform 指定平台登录态） */
export async function camoufoxStatus(platform: string = 'boss'): Promise<CamoufoxStatus> {
  try {
    const s = await window.electron?.camoufoxStatus?.(platform);
    return (s as CamoufoxStatus) || { python: false, camoufox: false, running: false, ready: false, message: '主进程未暴露 camoufox 接口' };
  } catch (e: any) {
    return { python: false, camoufox: false, running: false, ready: false, message: String(e?.message || e) };
  }
}

/** 调用 Camoufox 桥（搜索 / 发送 / 登录）——platform 维度进 in-flight 锁，防跨平台串锁 */
export async function camoufoxCall<T = any>(action: CamoufoxAction, payload?: Record<string, unknown>): Promise<T> {
  const platform = typeof payload?.platform === 'string' && payload.platform ? payload.platform : 'boss';
  // M-32：无 jobId 的操作（搜索类）原键坍缩为 `search:boss:global`，
  // 并发搜索不同关键词/城市会被误判为「重复操作」而丢弃。改为把 query/city/page/keyword 纳入键。
  const jobId = typeof payload?.jobId === 'string' && payload.jobId ? payload.jobId : '';
  const scope = jobId || [payload?.query, payload?.city, payload?.page, payload?.keyword]
    .map((v) => (v === undefined || v === null ? '' : String(v)))
    .filter((v) => v !== '')
    .join('|') || 'global';
  const key = `${action}:${platform}:${scope}`;
  if (CAMOUFOX_IN_FLIGHT.has(key)) {
    return ({ ok: false, error: '同一岗位/动作正在执行中，已阻止重复操作' }) as T;
  }
  CAMOUFOX_IN_FLIGHT.add(key);
  try {
    // 窗口后台化开关随每次请求下发：桥常驻、env 只读一次，
    // 请求级下发才能「设置改了立即生效」。显式传了 background 的调用（view/login）不被覆盖。
    const merged = { ...(payload || {}) };
    if (merged.background === undefined) {
      merged.background = useSettingsStore.getState().config.camoufox?.backgroundMode !== 'visible';
    }
    const r = await window.electron?.camoufoxCall?.(action, merged);
    return (r as T) ?? ({ ok: false, error: '主进程未暴露 camoufox 接口' } as T);
  } finally {
    CAMOUFOX_IN_FLIGHT.delete(key);
  }
}

/** P10：Camoufox in-flight 锁集合 */
const CAMOUFOX_IN_FLIGHT = new Set<string>();

/**
 * 隐身搜索岗位（platform 默认 boss；liepin/zhaopin/job51 走各自平台模块）。
 *
 * criteria = 设置页「基础求职条件」（全平台共用：薪资/求职类型/学历/经验/公司规模/公司性质/融资阶段），
 * 由 Python 侧 `camoufox/platforms/filters.py` 翻译成各平台自身筛选参数
 * （字段名与码值口径见该文件的「口径来源」与 FILTER_CAPABILITIES 能力表）。
 * BOSS 分支忽略该参数（BOSS 走 searchUrl.ts + webview 通道）。
 *
 * force = true 时忽略断点续采、强制重采（「任务进度 → 开始/继续」的定向重采语义）。
 * 非 BOSS 平台默认走词级断点：同一「关键词 × 城市」在 24h（可配 `resume_ttl_hours`）
 * 内采过就整组跳过，避免重复劳动与被风控盯上；命中的结果带 `skipped: true`。
 */
export function camoufoxSearch(
  query: string,
  city: string,
  pages = 1,
  os?: string,
  platform: string = 'boss',
  criteria?: Record<string, unknown>,
  force = false,
  /**
   * M-11：向 Python 侧透传断点续采 TTL 配置。
   * ⚠️ 只允许传「非敏感子集」（如 `{ platforms }`）——**严禁整份 settings.config**，
   * 其中含 `model.apiKey`，透传会把密钥写进本地桥请求体。
   */
  config?: Record<string, unknown>,
): Promise<CamoufoxSearchResult> {
  return camoufoxCall<CamoufoxSearchResult>('search', {
    query, city, pages, os: os || undefined, platform,
    criteria: criteria && Object.keys(criteria).length ? criteria : undefined,
    force: force || undefined,
    config: config && Object.keys(config).length ? config : undefined,
  });
}

/** 隐身发送招呼语 */
export function camoufoxSend(
  jobId: string,
  greeting: string,
  os?: string,
  opts?: { platform?: string; url?: string; company?: string; recruiterName?: string; jobTitle?: string },
): Promise<CamoufoxSendResult> {
  // 非 BOSS 平台走 Python `platforms.deliver`，必须带岗位上下文（缺 url 会被服务端拒绝）；
  // BOSS 只认 jobId（encryptJobId），多传字段无害。
  return camoufoxCall<CamoufoxSendResult>('send', {
    jobId,
    greeting,
    os: os || undefined,
    platform: opts?.platform || 'boss',
    url: opts?.url || '',
    company: opts?.company || '',
    recruiterName: opts?.recruiterName || '',
    jobTitle: opts?.jobTitle || '',
  });
}

export interface CamoufoxResumeImageInput {
  name: string;
  data: string;
}

/**
 * 自动沟通（真正的浏览器操作）：打开可见浏览器窗口，真实点击「立即沟通」、
 * 真实键盘输入招呼语并发送，最后确认文字气泡。
 * 区别于 camoufoxSend（friend/add.json API 优先）。
 */
export function camoufoxChat(
  jobId: string,
  greeting: string,
  opts?: {
    os?: string;
    /** 平台（boss/liepin/zhaopin/job51），默认 boss */
    platform?: string;
    sendResumeImage?: boolean;
    sendOnlineResume?: boolean;
    /** 附件延迟（秒）：文字沟通确认 → 发送简历图片/在线简历 之间的类人等待基准（0=不额外等待） */
    attachmentDelaySeconds?: number;
    /** 目标岗位上下文（用于进入沟通后核验 HR/公司，防发错人） */
    recruiterName?: string;
    company?: string;
    jobTitle?: string;
    /** 岗位 URL（非 BOSS 平台投递定位用） */
    url?: string;
    /** 本地 base64 图片简历（发送图片简历附件时携带） */
    resumeImages?: CamoufoxResumeImageInput[];
    /**
     * 'auto'（默认）首次打招呼投递：若 HR 已发来消息则返回 needsReply 供 AI 跟聊；
     * 'reply' 发送渲染层生成的 AI 回复文本（配合 replyText）。仅 BOSS 支持；
     * 'check' 只读巡检：仅打开会话读取 HR 历史（回传 hrHistory/needsReply），不发送任何消息。
     */
    mode?: 'auto' | 'reply' | 'check';
    /** mode='reply' 时要发送的 AI 回复文本 */
    replyText?: string;
  }
): Promise<CamoufoxChatResult> {
  return camoufoxCall<CamoufoxChatResult>('chat', {
    jobId,
    greeting,
    os: opts?.os || undefined,
    platform: opts?.platform || 'boss',
    sendResumeImage: Boolean(opts?.sendResumeImage),
    sendOnlineResume: Boolean(opts?.sendOnlineResume),
    attachmentDelaySeconds: Math.max(0, Number(opts?.attachmentDelaySeconds) || 4),
    recruiterName: opts?.recruiterName || '',
    company: opts?.company || '',
    jobTitle: opts?.jobTitle || '',
    url: opts?.url || '',
    resumeImages: opts?.resumeImages || [],
    mode: opts?.mode || 'auto',
    replyText: opts?.replyText || '',
  });
}

/** 打开 Camoufox 可见窗口扫码登录（platform 默认 boss；其余平台登录各自站点） */
export function camoufoxLogin(timeout = 180, os?: string, platform: string = 'boss'): Promise<CamoufoxLoginResult> {
  return camoufoxCall<CamoufoxLoginResult>('login', { timeout, os: os || undefined, platform });
}

/** 清除 Camoufox 会话 Cookie（platform 默认 boss） */
export function camoufoxLogout(platform: string = 'boss'): Promise<{ ok: boolean }> {
  return camoufoxCall('logout', { platform });
}

/** 隐身查看任意岗位/页面 URL：用隐身浏览器登录态打开（可见窗口，等用户关窗），
 *  解决「打开岗位走系统浏览器要求重复登录」。阻塞至窗口关闭（桥内 5 分钟兜底）。 */
export function camoufoxView(
  url: string,
  platform: string = 'boss',
  os?: string,
): Promise<{ ok: boolean; viewed?: boolean; message?: string; error?: string }> {
  return camoufoxCall('view', { url, platform, os: os || undefined, background: false });
}

/** 停止 Camoufox 桥（释放资源） */
export function camoufoxStop(): void {
  window.electron?.camoufoxStop?.();
}

/**
 * 重启 Camoufox 引擎桥（先停后拉）：自动沟通误触关闭后自愈用。
 * 返回重启后的状态；引擎未就绪/多轮重启仍失败时由调用方决定自动停止。
 */
export async function camoufoxRestart(platform: string = 'boss'): Promise<CamoufoxStatus> {
  try {
    const s = await window.electron?.camoufoxRestart?.(platform);
    if (!s) return { python: false, camoufox: false, running: false, ready: false, message: '主进程未暴露 camoufoxRestart 接口' };
    return s as CamoufoxStatus;
  } catch (e: any) {
    return { python: false, camoufox: false, running: false, ready: false, message: String(e?.message || e) };
  }
}

/** 检查是否已启用 Camoufox 引擎（设置开关） */
export function camoufoxEnabled(config: { camoufox?: { enabled?: boolean } } | undefined | null): boolean {
  return Boolean(config?.camoufox?.enabled);
}

/**
 * 判断引擎不可用消息是否属于**永久性**条件（重启无法解决）：
 * 未检测到 Python / 内核未就绪未下载 / 依赖安装中。这类失败重试 3 轮只会白等 24s+
 * 并报误导性的「多次重启失败」（实测：内核从未下载的机器上自动沟通必走此路径）。
 * 与之相对：无消息的传输层错误是瞬态的，仍交给自愈重启。
 */
export function isPermanentCamoufoxFailure(message?: string | null): boolean {
  const m = String(message || '');
  return /未检测到\s*Python|隐身引擎未就绪|暂未下载|未安装|安装中/.test(m);
}

/** 检查 Camoufox 搜索结果的错误码是否属于「立即停止」级风控（P11：36/32/35 统一停止交人工） */
export function isCamoufoxStopCode(code: number | null | undefined): boolean {
  return code === 36 || code === 32 || code === 35;
}

/** 环境异常码（P11：38/37 —— 需提示用户先扫码登录 / 环境异常交人工） */
export function isCamoufoxEnvCode(code: number | null | undefined): boolean {
  return code === 38 || code === 37;
}
