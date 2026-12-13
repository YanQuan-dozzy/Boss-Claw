// 控制桥能力描述—— schema 是「能力真源」，不是文档
//
// 背景：
//   此前外部 agent 只能靠读文档猜有哪些 action；错误也只是 `{ ok:false, error }`，
//   401/400/404/500 与自然语言错误混在一起。对标 boss-agent-cli 的七键信封 +
//   `NOT_SUPPORTED` / `COMPLIANCE_BLOCKED` 结构化错误码，规范度差距明显。
//
// 设计口径（唯一权威）：
//   1. **本表与 `controlRuntime.ts` 的 handlers 必须一一对应**：新增 / 删除 action 必须同步这里，
//      否则 `scripts/control-schema-regression.mjs` 直接失败（missing / stale 都算错）。
//   2. 风险分三级，语义只有这三条：
//      · `read`      —— 只读，无副作用（含纯生成后返回，不写库）；
//      · `write`     —— 改本地状态 / 数据，但**不会对外发出任何消息**；
//      · `sensitive` —— 可能真实发送消息、驱动页面控件或启动投递引擎。
//      主进程控制桥可用 `BOSSCLAW_CONTROL_DENY_SENSITIVE=1` 一键封禁全部 `sensitive`。
//   3. 这里只描述「有什么能力、要什么参数、风险多高」，**不描述业务判断**（判断在各权威模块里）。

export type ActionRisk = 'read' | 'write' | 'sensitive';

export interface ActionSpec {
  action: string;
  risk: ActionRisk;
  /** 一句话说明（给 agent 读，不要写成产品文案） */
  summary: string;
  /** 参数：名字 → 类型与含义（未列出的参数视为不支持） */
  params?: Record<string, string>;
  /** 返回要点（可选） */
  returns?: string;
}

/** schema 版本：字段结构调整时递增（外部 agent 可据此判断兼容性） */
export const CONTROL_SCHEMA_VERSION = '1.0.0';

/** 结构化错误码（与 control-bridge.cjs 的 HTTP 状态一一对应） */
export const CONTROL_ERROR_CODES = {
  AUTH: 'token 无效 / 缺失（HTTP 401）',
  BAD_REQUEST: '参数或请求体不合法（HTTP 400）',
  NOT_SUPPORTED: '动作未注册 / 路由不存在（HTTP 400 / 404）',
  BLOCKED: '命中安全开关（敏感动作被封禁等，HTTP 403）',
  INTERNAL: '渲染层异常或未预期的失败（HTTP 500）',
} as const;

export type ControlErrorCode = keyof typeof CONTROL_ERROR_CODES;

export const ACTION_SPECS: Record<string, ActionSpec> = {
  state: { action: 'state', risk: 'read', summary: '读取实时状态快照（计数 / 配置摘要 / 当前任务）' },
  schema: { action: 'schema', risk: 'read', summary: '返回本能力描述（action 清单 / 参数 / 风险等级）', returns: '与 GET /schema 同一份数据' },
  // ===== ops 组（只读）：外部 agent 排障用，不必再让用户截图 =====
  logs: {
    action: 'logs', risk: 'read',
    summary: '读取运行日志（含沟通日志），可按级别 / 时间过滤；只读、不改任何状态',
    params: {
      level: 'string?，info | warn | error',
      since: 'number?，毫秒时间戳（只返回该时刻之后的记录）',
      limit: 'number?，1–500，默认 100（取最新的一批）',
      chat: 'boolean?，false 时不返回沟通日志',
    },
    returns: '{ logs, chatLogs, total, filter }',
  },
  configGet: {
    action: 'configGet', risk: 'read',
    summary: '读取当前配置（apiKey 只回掩码）；可只取指定字段',
    params: { keys: 'string[]?，需要返回的配置字段名；省略则返回完整配置' },
    returns: '{ config, missing }',
  },
  patrol: {
    action: 'patrol', risk: 'read',
    summary: '巡检：引擎 / 登录 / 风控 / 浏览器 / 队列一次汇总，返回阻塞项与提示（只读，不改状态）',
    returns: '{ ok, issues[{severity,code,message}], checks }',
  },

  navigate: { action: 'navigate', risk: 'write', summary: '切换应用内页面', params: { route: 'string，侧栏 NAV_ITEMS 的 key（如 workbench / resume / stats）' } },
  setTheme: { action: 'setTheme', risk: 'write', summary: '切换主题', params: { theme: 'string，light | dark | system' } },
  setSidebarCollapsed: { action: 'setSidebarCollapsed', risk: 'write', summary: '折叠 / 展开侧栏', params: { collapsed: 'boolean' } },
  setAutoAssist: { action: 'setAutoAssist', risk: 'sensitive', summary: '启动 / 停止投递引擎（开启后会真实投递）', params: { enabled: 'boolean' } },
  pauseDelivery: { action: 'pauseDelivery', risk: 'write', summary: '暂停投递 N 分钟（写 config.pausedUntil）', params: { minutes: 'number，默认按设置' } },
  resumeDelivery: { action: 'resumeDelivery', risk: 'sensitive', summary: '恢复投递（清空 pausedUntil，引擎恢复后会真实投递）' },
  patchConfig: { action: 'patchConfig', risk: 'write', summary: '修改设置项（仅已存在字段，DENY 列表拒绝）', params: { patch: 'object，config 的浅合并补丁' } },
  setPlatform: { action: 'setPlatform', risk: 'write', summary: '启用 / 调整单个招聘平台', params: { platform: 'string，boss | liepin | zhaopin | job51', enabled: 'boolean?', dailyTarget: 'number?', priority: 'number?' } },
  backupNow: { action: 'backupNow', risk: 'write', summary: '立即写一份本地备份' },
  restoreBackup: { action: 'restoreBackup', risk: 'write', summary: '从最近一次本地备份恢复（覆盖当前数据）' },
  addLog: { action: 'addLog', risk: 'write', summary: '写入一条运行日志', params: { level: 'string，info | warn | error', msg: 'string' } },
  clearLogs: { action: 'clearLogs', risk: 'write', summary: '清空运行日志' },
  engineStatus: { action: 'engineStatus', risk: 'read', summary: '投递 / 自动沟通引擎的运行状态与配额余量' },

  dataSetResume: { action: 'dataSetResume', risk: 'write', summary: '写入简历原文', params: { text: 'string', fileName: 'string?' } },
  dataSetProfile: { action: 'dataSetProfile', risk: 'write', summary: '写入职业画像', params: { profile: 'Profile 对象' } },
  dataSetDirectionPlan: { action: 'dataSetDirectionPlan', risk: 'write', summary: '写入投递方向方案', params: { plan: 'DirectionPlan 对象' } },
  dataSetGreetings: { action: 'dataSetGreetings', risk: 'write', summary: '写入招呼语备选列表', params: { items: 'string[]' } },
  dataSetGreetingPrompt: { action: 'dataSetGreetingPrompt', risk: 'write', summary: '写入招呼语提示词', params: { prompt: 'string' } },
  dataSetCommunicationInfo: { action: 'dataSetCommunicationInfo', risk: 'write', summary: '写入沟通背景信息', params: { info: 'object' } },
  dataPendingAdd: { action: 'dataPendingAdd', risk: 'write', summary: '向队列加入岗位', params: { item: 'PendingItem 对象' } },
  dataPendingUpdate: { action: 'dataPendingUpdate', risk: 'write', summary: '按 id 更新岗位条目', params: { id: 'string', patch: 'object（Partial<PendingItem>）' } },
  dataTaskRunUpdate: { action: 'dataTaskRunUpdate', risk: 'write', summary: '按 id 更新任务卡片', params: { id: 'string', patch: 'object（Partial<TaskRun>）' } },
  dataAddChatLog: { action: 'dataAddChatLog', risk: 'write', summary: '追加一条沟通日志', params: { entry: 'object' } },
  scheduleAdd: { action: 'scheduleAdd', risk: 'write', summary: '新增定时任务', params: { entry: 'ScheduleEntry 对象' } },
  scheduleUpdate: { action: 'scheduleUpdate', risk: 'write', summary: '更新定时任务', params: { id: 'string', patch: 'object' } },
  scheduleRemove: { action: 'scheduleRemove', risk: 'write', summary: '删除定时任务', params: { id: 'string' } },
  scheduleToggle: { action: 'scheduleToggle', risk: 'write', summary: '启用 / 停用定时任务', params: { id: 'string', enabled: 'boolean' } },

  aiAnalyzeJob: { action: 'aiAnalyzeJob', risk: 'read', summary: '分析单个岗位（需先 dataSetProfile；消耗 AI 额度，不改队列）', params: { job: 'JobMeta', resumeText: 'string?', customGreetingPrompt: 'string?' } },
  aiTailorResume: { action: 'aiTailorResume', risk: 'read', summary: '生成定制简历内容并返回（纯生成，不落盘）', params: { job: 'JobMeta', greetingInstructions: 'string?' } },

  agentTasks: { action: 'agentTasks', risk: 'read', summary: '领取待外部 agent 代答的 AI 任务（领取即心跳 90s）', params: { waitMs: 'number?', includeMessages: 'boolean?', limit: 'number?' } },
  agentSubmit: { action: 'agentSubmit', risk: 'write', summary: '提交代答结果（仍需过既有校验链）', params: { id: 'string', content: 'string' } },
  agentCancel: { action: 'agentCancel', risk: 'write', summary: '取消一个代答任务', params: { id: 'string', reason: 'string?' } },

  browserSearch: { action: 'browserSearch', risk: 'read', summary: '读取岗位列表（BOSS 官方 joblist；platform 仅支持 boss）', params: { query: 'string', city: 'string?', page: 'number?', pageSize: 'number?', platform: 'string?，boss | liepin | zhaopin | job51（仅 boss 有同源列表接口，其余平台回错）' } },
  browserOpenJob: { action: 'browserOpenJob', risk: 'write', summary: '打开岗位详情（须过 browserWhitelist）', params: { url: 'string', tabId: 'string?' } },
  browserReadPage: { action: 'browserReadPage', risk: 'read', summary: '读取当前页面正文（12k 上限）/ 标题 / 链接', params: { tabId: 'string?' } },
  browserReadJob: { action: 'browserReadJob', risk: 'read', summary: '按加密岗位号读取岗位详情', params: { encryptJobId: 'string' } },
  browserDomDump: { action: 'browserDomDump', risk: 'read', summary: '导出内置浏览器的 DOM 摘要（排障用）', params: { tabId: 'string?' } },

  deliverySetMode: { action: 'deliverySetMode', risk: 'write', summary: '切换执行模式（auto 会解锁真实发送）', params: { mode: 'string，auto | manual' } },
  deliveryDraft: { action: 'deliveryDraft', risk: 'write', summary: '把招呼语写进已打开的会话输入框（不发送）', params: { greeting: 'string?' } },
  deliverySendNow: { action: 'deliverySendNow', risk: 'sensitive', summary: '对已打开的会话**真实发送**招呼语（需 executionMode=auto）', params: { greeting: 'string?' } },

  uiSnapshot: { action: 'uiSnapshot', risk: 'read', summary: '读取界面可交互元素快照', params: { scope: 'string，app | webview', selector: 'string?', limit: 'number?' } },
  uiClick: { action: 'uiClick', risk: 'sensitive', summary: '点击界面元素（app 作用域禁高危控件）', params: { scope: 'string，app | webview', selector: 'string?', label: 'string?', index: 'number?' } },
  uiType: { action: 'uiType', risk: 'sensitive', summary: '向输入框输入文本', params: { scope: 'string', selector: 'string?', into: 'string?', label: 'string?', index: 'number?', value: 'string', clear: 'boolean?' } },
  uiSubmit: { action: 'uiSubmit', risk: 'sensitive', summary: '提交表单（等价回车 / 点提交）', params: { scope: 'string', selector: 'string?', label: 'string?' } },
  collect: { action: 'collect', risk: 'write', summary: '触发搜索采集并核验是否真的采到（指纹未变化 = 未生效，带原因）', params: { label: 'string?，按钮文案，默认「搜索采集」', waitMs: 'number?，核验窗口 15–120s，默认 60000' } },
  uiScroll: { action: 'uiScroll', risk: 'write', summary: '滚动容器或页面', params: { scope: 'string', selector: 'string?', dy: 'number?', to: 'number?' } },  uiWait: { action: 'uiWait', risk: 'read', summary: '等待一段时间或等待元素出现', params: { ms: 'number?', selector: 'string?', timeoutMs: 'number?' } },

  autochatStart: { action: 'autochatStart', risk: 'sensitive', summary: '启动自动沟通（会真实发送招呼语 / 回复）', params: { platforms: 'string[]?', maxCount: 'number?' } },
  autochatStop: { action: 'autochatStop', risk: 'write', summary: '停止自动沟通' },
  autochatStep: { action: 'autochatStep', risk: 'sensitive', summary: '自动沟通单步（会真实发送）', params: { id: 'string?' } },
  autochatStatus: { action: 'autochatStatus', risk: 'read', summary: '自动沟通队列与进度' },

  appDataFull: { action: 'appDataFull', risk: 'read', summary: '读取全量业务数据（可分段 / 限量）', params: { sections: 'string[]?', maxPending: 'number?', maxLogs: 'number?' } },
  pendingApprove: { action: 'pendingApprove', risk: 'write', summary: '批准岗位入队（不发送；入队后由引擎投递）', params: { id: 'string?', ids: 'string[]?' } },
  pendingReject: { action: 'pendingReject', risk: 'write', summary: '拒绝 / 跳过岗位', params: { id: 'string?', ids: 'string[]?' } },
  pendingRerank: { action: 'pendingRerank', risk: 'write', summary: '重排队列顺序' },
  pendingPromote: { action: 'pendingPromote', risk: 'write', summary: '把已批准岗位提升为「投递中」', params: { ids: 'string[]?' } },
  pendingRemove: { action: 'pendingRemove', risk: 'write', summary: '删除岗位记录', params: { id: 'string' } },
  taskStage: { action: 'taskStage', risk: 'write', summary: '改写任务卡片阶段', params: { id: 'string', direct: 'string?' } },

  profileRebuild: { action: 'profileRebuild', risk: 'write', summary: '重建职业画像（本地规则 + AI 精修）' },
  greetingsAppend: { action: 'greetingsAppend', risk: 'write', summary: '追加招呼语备选', params: { items: 'string[]' } },
  resumeTailor: { action: 'resumeTailor', risk: 'write', summary: '定制简历并可保存到指定位置', params: { job: 'JobMeta', saveTo: 'string?' } },
  directionPlanRebuild: { action: 'directionPlanRebuild', risk: 'write', summary: '重建投递方向方案' },
  directionItem: { action: 'directionItem', risk: 'write', summary: '调整单个方向项（启用 / 优先级）', params: { id: 'string', patch: 'object' } },
  tasksGenerate: { action: 'tasksGenerate', risk: 'write', summary: '按方向与配置重建投递任务卡片（不投递）' },

  statsExport: { action: 'statsExport', risk: 'read', summary: '返回统计汇总 / 明细 CSV / 报表 HTML 文本（不落盘）', params: { range: 'string，7d | 30d | all', kind: 'string，summary | detail | report' } },
};

export interface ControlSchema {
  schemaVersion: string;
  generatedAt: number;
  /** 按 handlers 注册顺序输出的能力清单 */
  actions: ActionSpec[];
  /** 已注册但没有 spec 的 action（必须为空，否则说明漏写） */
  missing: string[];
  /** 有 spec 但没有注册的 action（说明删动作忘删 spec） */
  stale: string[];
  risks: Record<ActionRisk, number>;
  errorCodes: Record<ControlErrorCode, string>;
  hints: string[];
}

/**
 * 生成能力描述。
 * @param registered 渲染层实际注册的 action 名（`Object.keys(handlers)`）
 */
export function buildControlSchema(registered: string[] | null | undefined): ControlSchema {
  const names = Array.isArray(registered) ? registered.filter((n) => typeof n === 'string' && n) : [];
  const actions: ActionSpec[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const spec = ACTION_SPECS[name];
    if (!spec) { missing.push(name); continue; }
    actions.push(spec);
  }
  const stale = Object.keys(ACTION_SPECS).filter((k) => !names.includes(k));
  const risks: Record<ActionRisk, number> = { read: 0, write: 0, sensitive: 0 };
  for (const spec of actions) risks[spec.risk] += 1;
  return {
    schemaVersion: CONTROL_SCHEMA_VERSION,
    generatedAt: Date.now(),
    actions,
    missing,
    stale,
    risks,
    errorCodes: CONTROL_ERROR_CODES,
    hints: [
      '错误统一为 { ok:false, code, message, hint }，旧客户端仍可读 error 字段。',
      'risk=sensitive 的动作可能真实发送消息或驱动页面控件，可被 BOSSCLAW_CONTROL_DENY_SENSITIVE=1 整体封禁。',
      '所有写入类动作都不会替用户做「是否投递」的决定：投递必须由用户人工确认或显式开启 executionMode=auto。',
    ],
  };
}
