// electron/preload/app.cjs —— 主窗口预加载（contextBridge 安全接口）
'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// →IPC 通道白名单（硬约束）。
// 原实现只 `console.warn` 不拦截 → 渲染层一旦 XSS 就能用通用逃生口 invoke/send/on
// 调用主进程**所有**已注册 handler、并订阅任意通道。现改为白名单：不在表内的通道直接抛错。
// 表 = main.cjs / electron/*.cjs 中出现的全部 `jc:` 通道（含主进程主动 push 的事件通道）。
const ALLOWED_IPC_CHANNELS = new Set([
  'jc:app-info', 'jc:autostart-get', 'jc:autostart-set',
  'jc:backup-delete', 'jc:backup-dir-get', 'jc:backup-dir-pick', 'jc:backup-dir-set', 'jc:backup-read', 'jc:backup-write',
  'jc:boss-login', 'jc:boss-logout', 'jc:bridge-control', 'jc:bridge-token',
  'jc:camoufox-call', 'jc:camoufox-restart', 'jc:camoufox-status', 'jc:camoufox-stop', 'jc:clipboard-write',
  'jc:cloak-binary', 'jc:cloak-event', 'jc:cloak-health', 'jc:cloak-page-back', 'jc:cloak-page-close',
  'jc:cloak-page-forward', 'jc:cloak-page-input', 'jc:cloak-page-list', 'jc:cloak-page-navigate',
  'jc:cloak-page-new', 'jc:cloak-page-reload', 'jc:cloak-page-send', 'jc:cloak-start', 'jc:cloak-status',
  'jc:cloak-status-changed', 'jc:cloak-stop',
  'jc:fetch-url', 'jc:llm-proxy', 'jc:material-pick', 'jc:material-read', 'jc:open-external',
  'jc:models-probe',
  'jc:mock-interview-clear', 'jc:mock-interview-clear-sessions', 'jc:mock-interview-delete',
  'jc:mock-interview-export', 'jc:mock-interview-export-md', 'jc:mock-interview-list', 'jc:mock-interview-read',
  'jc:mock-interview-usage', 'jc:mock-interview-write',
  'jc:mock-interview-bank-add-question', 'jc:mock-interview-bank-cache-clear',
  'jc:mock-interview-bank-cache-read', 'jc:mock-interview-bank-cache-write',
  'jc:mock-interview-bank-create', 'jc:mock-interview-bank-delete',
  'jc:mock-interview-bank-delete-question', 'jc:mock-interview-bank-import',
  'jc:mock-interview-bank-list', 'jc:mock-interview-bank-read',
  'jc:mock-interview-bank-rename', 'jc:mock-interview-bank-restore-builtin',
  'jc:mock-interview-bank-toggle', 'jc:mock-interview-bank-update-question',
  'jc:mock-interview-bank-usage',
  'jc:mock-interview-speech-cancel', 'jc:mock-interview-speech-install', 'jc:mock-interview-speech-progress',
  'jc:mock-interview-speech-remove', 'jc:mock-interview-speech-set-online', 'jc:mock-interview-speech-set-pack',
  'jc:mock-interview-speech-status',
  'jc:mock-interview-tts', 'jc:mock-interview-tts-clear-cache', 'jc:mock-interview-tts-preview',
  'jc:mock-interview-tts-stream', 'jc:mock-interview-tts-cancel', 'jc:mock-interview-tts-chunk',
  'jc:mock-interview-asr', 'jc:mock-interview-asr-warmup',
  'jc:mock-interview-voice-clear', 'jc:mock-interview-voice-create', 'jc:mock-interview-voice-list',
  'jc:mock-interview-voice-import', 'jc:mock-interview-voice-pack-pick',
  'jc:mock-interview-voice-pack-preview', 'jc:mock-interview-voice-remove',
  'jc:mock-interview-voice-rename', 'jc:mock-interview-voice-usage',
  // 本地向量模型（状态 / 安装 / 取消 / 删除 / 索引同步 / 检索 / 进度事件）
  'jc:vector-status', 'jc:vector-install', 'jc:vector-cancel', 'jc:vector-remove',
  'jc:vector-reset-index', 'jc:vector-sync', 'jc:vector-search', 'jc:vector-rank', 'jc:vector-progress',
  'jc:qualified-jobs-dir-get', 'jc:qualified-jobs-dir-pick', 'jc:qualified-jobs-dir-set', 'jc:read-doc',
  'jc:queue-clear', 'jc:queue-load', 'jc:queue-save', 'jc:queue-save-patch', 'jc:queue-usage',
  // 浏览器扩展本地桥（A1 只读采集：状态 / 开关 / 白名单 / 配对 / 采集箱 / 事件）
  'jc:ext-status', 'jc:ext-set-enabled', 'jc:ext-whitelist-set', 'jc:ext-pair-code', 'jc:ext-revoke',
  'jc:ext-inbox', 'jc:ext-inbox-ack', 'jc:ext-inbox-remove', 'jc:ext-inbox-clear',
  'jc:ext-captured', 'jc:ext-status-changed', 'jc:ext-match-request', 'jc:ext-match-reply',
  'jc:ext-sync-request', 'jc:ext-sync-reply',
  'jc:save-file', 'jc:save-pdf', 'jc:save-pdf-batch', 'jc:save-pdf-batch-cancel',
  'jc:save-pdf-batch-progress', 'jc:save-qualified-jobs', 'jc:save-report-pdf', 'jc:show-item',
  'jc:skills-delete', 'jc:skills-import', 'jc:skills-list', 'jc:skills-read',
  'jc:webview-diag', 'jc:webview-input', 'jc:webview-input-done', 'jc:webview-open-link', 'jc:webview-source',
  'jc:window-always-on-top', 'jc:window-always-on-top-changed', 'jc:window-always-on-top-set',
  'jc:window-close', 'jc:window-focus-changed', 'jc:window-is-maximized', 'jc:window-maximize',
  'jc:window-maximized-changed', 'jc:window-minimize',
  'jc:notify', 'jc:notify-action', 'jc:tray-prefs-set',
  // 定时任务（判据在主进程）：同步任务快照 / 主进程派发到点事件 / 渲染层回执
  'jc:schedule-sync', 'jc:schedule-fired', 'jc:schedule-fire',
]);

const assertIpcChannel = (method, channel) => {
  if (typeof channel !== 'string' || !ALLOWED_IPC_CHANNELS.has(channel)) {
    const msg = `[preload/app] 拒绝非白名单 IPC 通道 ${method}('${String(channel)}') —— 通道须在 ALLOWED_IPC_CHANNELS 表内`;
    console.error(msg);
    throw new Error(msg);
  }
  return channel;
};

const api = {
  // 版本信息（状态栏显示）
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },

  // 应用信息（名称、版本号）— 标题栏使用
  getAppInfo: () => ipcRenderer.invoke('jc:app-info'),

  // 岗位队列存储模式（issue #10 / 回滚开关）：
  // 默认 'file'（<userData>/queue/queue-store.json）；设 BOSSCLAW_QUEUE_STORE=localstorage
  // 启动时退回旧路径（队列仍写在 bossclaw-data 里），用于发布后观察期出问题时的现场回滚。
  // 渲染层在模块初始化时同步读取，因此不能走 IPC（异步拿不到首帧前的值）。
  queueStoreMode: process.env.BOSSCLAW_QUEUE_STORE === 'localstorage' ? 'localstorage' : 'file',

  // 窗口控制（frame:false 自绘标题栏按钮）
  winMinimize: () => ipcRenderer.send('jc:window-minimize'),
  winMaximize: () => ipcRenderer.send('jc:window-maximize'),
  winClose: () => ipcRenderer.send('jc:window-close'),
  winIsMaximized: () => ipcRenderer.invoke('jc:window-is-maximized'),
  // 系统通知 / 托盘常驻（设置页开关；主进程按同一份偏好再拦截一次）
  notify: (payload) => ipcRenderer.invoke('jc:notify', payload || {}),
  setTrayPrefs: (prefs) => ipcRenderer.send('jc:tray-prefs-set', prefs || {}),
  // 订阅「通知被点击后回传的动作」（如跳转跟聊页并高亮会话），返回取消订阅函数。
  // 动作由主进程原样转发渲染层传入的 clickAction，解释权在渲染层（见 App.tsx）。
  onNotifyAction: (callback) => {
    const listener = (_event, action) => callback(action || {});
    ipcRenderer.on('jc:notify-action', listener);
    return () => ipcRenderer.removeListener('jc:notify-action', listener);
  },

  // 定时任务（判据在主进程）：同步任务快照、订阅到点事件、执行完回执。
  // 快照只带判据字段（id / enabled / time / daysOfWeek），动作参数仍留在渲染层。
  scheduleSync: (entries) => ipcRenderer.send('jc:schedule-sync', entries || []),
  scheduleFired: (payload) => ipcRenderer.send('jc:schedule-fired', payload || {}),
  onScheduleFire: (callback) => {
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('jc:schedule-fire', listener);
    return () => ipcRenderer.removeListener('jc:schedule-fire', listener);
  },

  // 窗口置顶（标题栏图钉按钮）：查询状态 / 设置 / 订阅变化
  winAlwaysOnTop: () => ipcRenderer.invoke('jc:window-always-on-top'),
  winAlwaysOnTopSet: (value) => ipcRenderer.send('jc:window-always-on-top-set', Boolean(value)),
  // 订阅窗口最大化状态变化（maximize/unmaximize 事件），返回取消订阅函数
  onWindowMaximized: (callback) => {
    const listener = (_event, maximized) => callback(Boolean(maximized));
    ipcRenderer.on('jc:window-maximized-changed', listener);
    return () => ipcRenderer.removeListener('jc:window-maximized-changed', listener);
  },
  // 订阅窗口置顶状态变化，返回取消订阅函数
  onWindowAlwaysOnTopChanged: (callback) => {
    const listener = (_event, isOnTop) => callback(Boolean(isOnTop));
    ipcRenderer.on('jc:window-always-on-top-changed', listener);
    return () => ipcRenderer.removeListener('jc:window-always-on-top-changed', listener);
  },

  // 打开外部链接
  openExternal: (url) => ipcRenderer.send('jc:open-external', url),

  // 读取「使用前必读」文档（首页「阅读使用文档」入口；文档源 = 应用 resources/docs/，打包版由 extraResources 拷入）
  readDoc: () => ipcRenderer.invoke('jc:read-doc'),

  // 检查 BOSS 直聘登录态（主进程读 persist:bossclaw 会话 wt2 cookie）
  bossLogin: () => ipcRenderer.invoke('jc:boss-login'),
  // 清除指定平台在 persist:bossclaw 会话中的登录 cookie（设置页「退出登录」用）
  bossLogout: (platform) => ipcRenderer.invoke('jc:boss-logout', platform),

  // 本地桥（OpenClaw）访问令牌：随机生成、存于 ~/.bossclaw/bridge-token（不随 bundle 分发）
  bridgeToken: () => ipcRenderer.invoke('jc:bridge-token'),

  // 内置浏览器 webview 预加载脚本绝对路径（由 BrowserView 组件读取后设置到 <webview>）
  // 注意：webview 标签的 preload 属性协议必须是 file:（Electron 文档硬性要求，反斜杠绝对路径会被拒绝加载）
  webviewPreload: pathToFileURL(path.join(__dirname, 'webview.cjs')).href,

  // CORS 无关的 URL 抓取（主进程转发，供获取 BOSS 公开接口如城市编码表）
  fetchUrl: (url) => ipcRenderer.invoke('jc:fetch-url', url),

  // LLM 主进程代理：渲染层经此转发 OpenAI 兼容请求，规避渲染层 CORS，超时/错误到主进程统一处理
  llmProxy: (url, payload, apiKey, timeoutMs) => ipcRenderer.invoke('jc:llm-proxy', url, payload, apiKey, timeoutMs),

  // 网关模型能力探测（/v1/models）：设置页「大模型接入」动态判定上下文/思考等级/模态能力
  modelsProbe: (url, apiKey, timeoutMs) => ipcRenderer.invoke('jc:models-probe', url, apiKey, timeoutMs),

  // ===== 模拟面试（会话文件存于 <userData>/mock-interview/，不进 localStorage）=====
  // 列表 / 读取 / 写入 / 删除 / 清空 / 导出 / 目录占用。写入带 seq，主进程拒绝更旧的迟到包。
  mockInterviewList: () => ipcRenderer.invoke('jc:mock-interview-list'),
  mockInterviewRead: (id) => ipcRenderer.invoke('jc:mock-interview-read', id),
  mockInterviewWrite: (session, opts) => ipcRenderer.invoke('jc:mock-interview-write', session, opts),
  mockInterviewDelete: (id) => ipcRenderer.invoke('jc:mock-interview-delete', id),
  mockInterviewClear: () => ipcRenderer.invoke('jc:mock-interview-clear'),
  mockInterviewClearSessions: () => ipcRenderer.invoke('jc:mock-interview-clear-sessions'),
  mockInterviewExport: () => ipcRenderer.invoke('jc:mock-interview-export'),
  mockInterviewExportMd: (payload) => ipcRenderer.invoke('jc:mock-interview-export-md', payload),
  mockInterviewUsage: () => ipcRenderer.invoke('jc:mock-interview-usage'),

  // ===== 模拟面试 · 题库（内置库随包只读，用户库写 <userData>/mock-interview/bank/）=====
  mockInterviewBankList: () => ipcRenderer.invoke('jc:mock-interview-bank-list'),
  mockInterviewBankRead: (bankId) => ipcRenderer.invoke('jc:mock-interview-bank-read', bankId),
  mockInterviewBankCreate: (name, type) => ipcRenderer.invoke('jc:mock-interview-bank-create', name, type),
  mockInterviewBankRename: (bankId, name) => ipcRenderer.invoke('jc:mock-interview-bank-rename', bankId, name),
  mockInterviewBankDelete: (bankId) => ipcRenderer.invoke('jc:mock-interview-bank-delete', bankId),
  mockInterviewBankToggle: (bankId, enabled) => ipcRenderer.invoke('jc:mock-interview-bank-toggle', bankId, enabled),
  mockInterviewBankRestoreBuiltin: () => ipcRenderer.invoke('jc:mock-interview-bank-restore-builtin'),
  mockInterviewBankAddQuestion: (bankId, question) =>
    ipcRenderer.invoke('jc:mock-interview-bank-add-question', bankId, question),
  mockInterviewBankUpdateQuestion: (bankId, questionId, patch) =>
    ipcRenderer.invoke('jc:mock-interview-bank-update-question', bankId, questionId, patch),
  mockInterviewBankDeleteQuestion: (bankId, questionId) =>
    ipcRenderer.invoke('jc:mock-interview-bank-delete-question', bankId, questionId),
  mockInterviewBankImport: (bankId, questions, opts) =>
    ipcRenderer.invoke('jc:mock-interview-bank-import', bankId, questions, opts),
  mockInterviewBankUsage: () => ipcRenderer.invoke('jc:mock-interview-bank-usage'),
  mockInterviewBankCacheRead: () => ipcRenderer.invoke('jc:mock-interview-bank-cache-read'),
  mockInterviewBankCacheWrite: (payload) => ipcRenderer.invoke('jc:mock-interview-bank-cache-write', payload),
  mockInterviewBankCacheClear: () => ipcRenderer.invoke('jc:mock-interview-bank-cache-clear'),

  // ===== 模拟面试 · 语音（本地 sherpa-onnx；模型与缓存存 <userData>/speech/）=====
  mockInterviewSpeechStatus: () => ipcRenderer.invoke('jc:mock-interview-speech-status'),
  mockInterviewSpeechInstall: (pack) => ipcRenderer.invoke('jc:mock-interview-speech-install', pack),
  mockInterviewSpeechCancel: () => ipcRenderer.invoke('jc:mock-interview-speech-cancel'),
  mockInterviewSpeechRemove: (pack) => ipcRenderer.invoke('jc:mock-interview-speech-remove', pack),
  mockInterviewSpeechSetOnline: (on) => ipcRenderer.invoke('jc:mock-interview-speech-set-online', on),
  mockInterviewSpeechSetPack: (pack) => ipcRenderer.invoke('jc:mock-interview-speech-set-pack', pack),
  mockInterviewTts: (opts) => ipcRenderer.invoke('jc:mock-interview-tts', opts),
  mockInterviewTtsStream: (opts) => ipcRenderer.invoke('jc:mock-interview-tts-stream', opts),
  mockInterviewTtsCancel: (streamId) => ipcRenderer.invoke('jc:mock-interview-tts-cancel', streamId),
  // 流式朗读的分块（主进程 → 渲染层），返回取消订阅函数
  onMockInterviewTtsChunk: (callback) => {
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on('jc:mock-interview-tts-chunk', listener);
    return () => ipcRenderer.removeListener('jc:mock-interview-tts-chunk', listener);
  },
  mockInterviewTtsPreview: (opts) => ipcRenderer.invoke('jc:mock-interview-tts-preview', opts),
  mockInterviewTtsClearCache: () => ipcRenderer.invoke('jc:mock-interview-tts-clear-cache'),
  // 语音识别：渲染层传 16k Float32 PCM + 能量 VAD 分段
  mockInterviewAsr: (opts) => ipcRenderer.invoke('jc:mock-interview-asr', opts),
  mockInterviewAsrWarmup: () => ipcRenderer.invoke('jc:mock-interview-asr-warmup'),

  // ===== 模拟面试 · 克隆音色 =====
  mockInterviewVoiceList: () => ipcRenderer.invoke('jc:mock-interview-voice-list'),
  mockInterviewVoiceCreate: (payload) => ipcRenderer.invoke('jc:mock-interview-voice-create', payload),
  mockInterviewVoicePackPick: () => ipcRenderer.invoke('jc:mock-interview-voice-pack-pick'),
  mockInterviewVoicePackPreview: (dir, sid) => ipcRenderer.invoke('jc:mock-interview-voice-pack-preview', dir, sid),
  mockInterviewVoiceImport: (dir, opts) => ipcRenderer.invoke('jc:mock-interview-voice-import', dir, opts),
  mockInterviewVoiceRename: (id, name) => ipcRenderer.invoke('jc:mock-interview-voice-rename', id, name),
  mockInterviewVoiceRemove: (id) => ipcRenderer.invoke('jc:mock-interview-voice-remove', id),
  mockInterviewVoiceUsage: () => ipcRenderer.invoke('jc:mock-interview-voice-usage'),
  mockInterviewVoiceClear: () => ipcRenderer.invoke('jc:mock-interview-voice-clear'),
  // 安装进度（下载/解压/校验），返回取消订阅函数
  onMockInterviewSpeechProgress: (callback) => {
    const listener = (_event, p) => callback(p);
    ipcRenderer.on('jc:mock-interview-speech-progress', listener);
    return () => ipcRenderer.removeListener('jc:mock-interview-speech-progress', listener);
  },

  // ===== 本地向量模型（可选包：bge-small-zh-v1.5 量化；索引存 <userData>/vector/）=====
  vectorStatus: () => ipcRenderer.invoke('jc:vector-status'),
  vectorInstall: (opts) => ipcRenderer.invoke('jc:vector-install', opts || {}),
  vectorCancel: () => ipcRenderer.invoke('jc:vector-cancel'),
  vectorRemove: () => ipcRenderer.invoke('jc:vector-remove'),
  vectorResetIndex: (collection) => ipcRenderer.invoke('jc:vector-reset-index', collection || ''),
  vectorSync: (payload) => ipcRenderer.invoke('jc:vector-sync', payload || {}),
  vectorSearch: (payload) => ipcRenderer.invoke('jc:vector-search', payload || {}),
  vectorRank: (payload) => ipcRenderer.invoke('jc:vector-rank', payload || {}),
  onVectorProgress: (callback) => {
    const listener = (_event, p) => callback(p);
    ipcRenderer.on('jc:vector-progress', listener);
    return () => ipcRenderer.removeListener('jc:vector-progress', listener);
  },

  // ===== 开机自启动（Windows 登录项）=====
  autostartGet: () => ipcRenderer.invoke('jc:autostart-get'),
  autostartSet: (enabled) => ipcRenderer.invoke('jc:autostart-set', enabled),

  // ===== 本地数据备份目录（localStorage 主存储 + 周期脏检查写盘）=====
  backupDir: () => ipcRenderer.invoke('jc:backup-dir-get'),
  backupDirSet: (dir) => ipcRenderer.invoke('jc:backup-dir-set', dir),
  backupDirPick: () => ipcRenderer.invoke('jc:backup-dir-pick'),
  backupWrite: (bundle) => ipcRenderer.invoke('jc:backup-write', bundle),
  backupRead: () => ipcRenderer.invoke('jc:backup-read'),
  backupDelete: () => ipcRenderer.invoke('jc:backup-delete'),

  // ===== 岗位队列文件仓储（issue #10 / 存储迁移）=====
  // load/save 走主进程 <userData>/queue/；save 交「已序列化字符串 + 单调 seq」，
  // savePatch 只交通常变化条目（per-item 写入）。
  queueLoad: () => ipcRenderer.invoke('jc:queue-load'),
  queueSave: (text, seq, opts) => ipcRenderer.invoke('jc:queue-save', text, seq, opts),
  queueSavePatch: (text, seq) => ipcRenderer.invoke('jc:queue-save-patch', text, seq),
  queueClear: () => ipcRenderer.invoke('jc:queue-clear'),
  queueUsage: () => ipcRenderer.invoke('jc:queue-usage'),

  // ===== 浏览器扩展本地桥（A1 只读采集；不提供任何发送/投递能力）=====
  extensionStatus: () => ipcRenderer.invoke('jc:ext-status'),
  extensionSetEnabled: (enabled) => ipcRenderer.invoke('jc:ext-set-enabled', Boolean(enabled)),
  extensionSetWhitelist: (list) => ipcRenderer.invoke('jc:ext-whitelist-set', list),
  extensionPairCode: () => ipcRenderer.invoke('jc:ext-pair-code'),
  extensionRevoke: () => ipcRenderer.invoke('jc:ext-revoke'),
  extensionInbox: () => ipcRenderer.invoke('jc:ext-inbox'),
  extensionAckInbox: (ids) => ipcRenderer.invoke('jc:ext-inbox-ack', ids),
  extensionRemoveInbox: (id) => ipcRenderer.invoke('jc:ext-inbox-remove', id),
  extensionClearInbox: () => ipcRenderer.invoke('jc:ext-inbox-clear'),
  onExtensionCaptured: (callback) => {
    const handler = (_event, item) => callback(item);
    ipcRenderer.on('jc:ext-captured', handler);
    return () => ipcRenderer.removeListener('jc:ext-captured', handler);
  },
  onExtensionStatus: (callback) => {
    const handler = (_event, st) => callback(st);
    ipcRenderer.on('jc:ext-status-changed', handler);
    return () => ipcRenderer.removeListener('jc:ext-status-changed', handler);
  },
  // 侧栏「匹配参考」：主进程把岗位发来 → 渲染层用 computeLocalMatch 算完回传（只读计算）
  onExtensionMatchRequest: (callback) => {
    const handler = (_event, req) => callback(req);
    ipcRenderer.on('jc:ext-match-request', handler);
    return () => ipcRenderer.removeListener('jc:ext-match-request', handler);
  },
  extensionMatchReply: (id, result) => ipcRenderer.invoke('jc:ext-match-reply', String(id || ''), result || null),
  onExtensionSyncRequest: (callback) => {
    const handler = (_event, request) => callback(request);
    ipcRenderer.on('jc:ext-sync-request', handler);
    return () => ipcRenderer.removeListener('jc:ext-sync-request', handler);
  },
  extensionSyncReply: (id, result) => ipcRenderer.invoke('jc:ext-sync-reply', id, result),

  // 保存定制简历 PDF：渲染进程传 A4 打印 HTML，主进程 printToPDF 后弹出保存对话框写盘
  savePdf: (defaultName, html) => ipcRenderer.invoke('jc:save-pdf', defaultName, html),
  savePdfBatch: (items, requestId) => ipcRenderer.invoke('jc:save-pdf-batch', items, requestId),
  cancelPdfBatch: (requestId) => ipcRenderer.invoke('jc:save-pdf-batch-cancel', requestId),
  onPdfBatchProgress: (callback) => {
    const handler = (_event, progress) => callback(progress);
    ipcRenderer.on('jc:save-pdf-batch-progress', handler);
    return () => ipcRenderer.removeListener('jc:save-pdf-batch-progress', handler);
  },
  // 通用文本导出（CSV）：主进程弹系统保存对话框由用户选位置后写盘（extWhitelist 默认 ['csv']）
  saveFile: (defaultName, content, extWhitelist) =>
    ipcRenderer.invoke('jc:save-file', defaultName, content, extWhitelist),
  // 统计数据报表 PDF：A4 横版 printToPDF + 系统保存对话框（与简历通道独立，标题不复用）
  saveReportPdf: (defaultName, html) => ipcRenderer.invoke('jc:save-report-pdf', defaultName, html),
  // 在系统文件管理器中定位到指定文件（导出后的「打开所在文件夹」）
  showItem: (filePath) => ipcRenderer.invoke('jc:show-item', filePath),
  // 保存「达标岗位」数据到本地：系统保存对话框（dir 为空）或导出目录（dir 为绝对路径，自动按天写文件）→ JSON 写盘
  saveQualifiedJobs: (defaultName, jsonText, dir) => ipcRenderer.invoke('jc:save-qualified-jobs', defaultName, jsonText, dir),
  // 达标岗位导出目录：读取 / 设置 / 系统目录选择对话框（选择即应用并持久化）
  qualifiedJobsDirGet: () => ipcRenderer.invoke('jc:qualified-jobs-dir-get'),
  qualifiedJobsDirSet: (dir) => ipcRenderer.invoke('jc:qualified-jobs-dir-set', dir),
  qualifiedJobsDirPick: () => ipcRenderer.invoke('jc:qualified-jobs-dir-pick'),

  // ===== 经历补充材料（只记文件路径；正文每次调用 AI 前现读，不缓存不持久化）=====
  // 系统文件选择对话框（多选）→ 返回 [{ path, name }]
  materialPick: () => ipcRenderer.invoke('jc:material-pick'),
  // 按绝对路径现读文件 → { ok, name, dataUrl, bytes }
  // 防护由主进程统一实施（扩展名白名单 + 敏感文件名/目录黑名单 + 20MB 上限）——
  // 刻意**不**在渲染层做「仅允许本次选过的路径」限制：历史素材只存在渲染层 localStorage，
  // 那样做会让升级后所有历史素材都需重新选择（UX 回归），且防护面并未真正收紧。
  materialRead: (filePath) => ipcRenderer.invoke('jc:material-read', filePath),

  // ===== AI Skills 层（skills/<id>/SKILL.md，调用 AI 时按作用域启用）=====
  // 技能元数据列表（id/name/description/scope/defaultEnabled/source/custom）
  skillsList: () => ipcRenderer.invoke('jc:skills-list'),
  // 读取指定技能 SKILL.md 的指令正文（body）
  skillsRead: (id) => ipcRenderer.invoke('jc:skills-read', id),
  // 导入 / 新建自定义技能：payload = { raw?: string }（SKILL.md 全文）或 { fields: {name, description?, scope, instructions, source?} }
  skillsImport: (payload) => ipcRenderer.invoke('jc:skills-import', payload),
  // 删除自定义技能（内置技能会拒绝）
  skillsDelete: (id) => ipcRenderer.invoke('jc:skills-delete', id),

  // ===== Camoufox 隐身引擎（可选，Python 桥）=====
  // 状态检测（探测 python + camoufox 包 + 桥运行态）；ready=true 表示可搜索/发送
  // platform（boss/liepin/zhaopin/job51）必须透传给主进程：/status 按平台返回各自登录态，
  // 不透传会让猎聘/智联/前程无忧的登录卡都显示 BOSS 的状态。无参时主进程按 boss 兜底。
  camoufoxStatus: (platform) => ipcRenderer.invoke('jc:camoufox-status', platform),
  // 调用 Camoufox 桥：action ∈ search/send/login/logout/clear，payload 透传
  camoufoxCall: (action, payload) => ipcRenderer.invoke('jc:camoufox-call', action, payload),
  // 停止 Camoufox 桥（设置页用）
  camoufoxStop: () => ipcRenderer.send('jc:camoufox-stop'),
  // 重启 Camoufox 桥（自动沟通误触关闭后自愈用），返回最终状态
  camoufoxRestart: () => ipcRenderer.invoke('jc:camoufox-restart'),

  // ===== CloakBrowser 隐身浏览器（可选增强，Node + Playwright）=====
  // 探测二进制状态（不启动浏览器；首次启动会在 launcher.start 内部自动下载 ~200MB）
  cloakBinary: () => ipcRenderer.invoke('jc:cloak-binary'),
  // 启动 / 停止隐身浏览器；start 后才有 page 可用
  cloakStart: (opts) => ipcRenderer.invoke('jc:cloak-start', opts),
  cloakStop: () => ipcRenderer.invoke('jc:cloak-stop'),
  // 状态（ready / binary / lastError）
  cloakStatus: () => ipcRenderer.invoke('jc:cloak-status'),
  // 健康检查：探测 Playwright context 进程是否真的活着（防止 ready=true 但进程已死）。
  // alive=true：直接复用；alive=false：UI 走自动重启路径。
  cloakHealth: () => ipcRenderer.invoke('jc:cloak-health'),
  // 打开新标签（返回 tabId，浏览器内多 Page）
  cloakPageNew: (tabId, url) => ipcRenderer.invoke('jc:cloak-page-new', tabId, url),
  // 关闭标签
  cloakPageClose: (tabId) => ipcRenderer.invoke('jc:cloak-page-close', tabId),
  // 在指定标签内导航 / 后退 / 前进 / 刷新
  cloakPageNavigate: (tabId, url) => ipcRenderer.invoke('jc:cloak-page-navigate', tabId, url),
  cloakPageBack: (tabId) => ipcRenderer.invoke('jc:cloak-page-back', tabId),
  cloakPageForward: (tabId) => ipcRenderer.invoke('jc:cloak-page-forward', tabId),
  cloakPageReload: (tabId) => ipcRenderer.invoke('jc:cloak-page-reload', tabId),
  // 向指定标签页发送通道消息（等价于 webview.send；cloakPreload.cjs 通过 __bossclaw_dispatch 派发）
  cloakPageSend: (tabId, channel, payload) => ipcRenderer.invoke('jc:cloak-page-send', tabId, channel, payload),
  // 真实键盘输入（替换 jc:webview-input；走 Playwright CDP Input，天然 isTrusted:true）
  cloakPageInput: (tabId, action, text) => ipcRenderer.invoke('jc:cloak-page-input', tabId, action, text),
  // 列出所有打开的标签
  cloakPageList: () => ipcRenderer.invoke('jc:cloak-page-list'),
  // 订阅 Page 事件回传（{tabId, channel, payload}）
  onCloakEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('jc:cloak-event', listener);
    return () => ipcRenderer.removeListener('jc:cloak-event', listener);
  },
  // 订阅启动/状态变化
  onCloakStatusChanged: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('jc:cloak-status-changed', listener);
    return () => ipcRenderer.removeListener('jc:cloak-status-changed', listener);
  },

  // 通用 IPC 调用（桥接 / LLM 代理等后续阶段使用）
  // @deprecated 仅桥接层遗留使用，新代码请用具名方法（上方各具名通道均以 jc: 前缀规范命名）
  invoke: (channel, ...args) => {
    assertIpcChannel('invoke', channel);
    return ipcRenderer.invoke(channel, ...args);
  },
  send: (channel, ...args) => {
    assertIpcChannel('send', channel);
    return ipcRenderer.send(channel, ...args);
  },
  on: (channel, callback) => {
    assertIpcChannel('on', channel);
    const listener = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
};

contextBridge.exposeInMainWorld('electron', api);
