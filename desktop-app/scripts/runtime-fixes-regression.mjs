// runtime-fixes-regression.mjs —— 会话身份 / 城市码 / 任务卡 / 引擎止损 / 删除确认 / 队列出口的回归断言
//
// 为什么需要它：这批修复的共同点是「失效后不报错」——
//   聊天头部改版后身份恒读不到（一律 500）；截断名被当成冲突证据不足；
//   平台 PK 通知被当成 HR 真人消息（首次打招呼被劫持成跟聊等待 / 701 假完成）；
//   城市码返回数字 → 整张热门城市表被丢弃，静默按定位城市采集；
//   应用重启后 running/queued 卡片永久挂「采集中」；
//   隐身平台登录态只在挂载时探测一次，桥热身期把「未就绪」钉死；
//   内核未下载属永久性故障，仍空转 3 轮 24s+ 后报误导性的「多次重启失败」；
//   Popconfirm 在「减少动画」下弹层跑到屏幕外，点删除毫无反馈；
//   网关把能力放嵌套 capabilities，只读顶层 → reasoning 恒 false，思考开关被误禁；
//   投递分派看 prefer 而非 engineMode，切引擎后投递仍回落 webview；
//   队列 / 任务缺出口、批量入口死禁用。
// 两头都测：①纯函数的正反例（真实打包，不写平行实现）；②这些函数**真的接在代码路径上**。
//
// 用法：node scripts/runtime-fixes-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const temporary = mkdtempSync(join(tmpdir(), 'bossclaw-upstream-'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}
const read = (rel) => readFileSync(join(root, rel), 'utf8');

try {
  /* ==================== U1–U4 Python 侧：会话与身份 ==================== */
  const pySrc = read('camoufox/camoufox_server.py');

  ok('U1 头部候选含 2026-12 新结构（旧候选 0 命中 → 身份恒 500）',
    pySrc.includes('.top-info-content,[class*="top-info-content"],.user-info-wrap')
    && pySrc.includes('.name-content,[class*="name-content"]'));
  ok('U1 公司名新结构兜底 companyNewStyle（.name-text 的无类名兄弟 span）',
    /const companyNewStyle = \(\) => \{/.test(pySrc) && /\.name-text,\.base-title,\.position-name,\.salary,\.city,\.time/.test(pySrc));

  ok('U2 截断前缀匹配（≥2 字且 expected 以其开头）',
    /def _truncated_prefix/.test(pySrc) && /exp\.startswith\(prefix\)/.test(pySrc));
  ok('U2 身份匹配走 _identity_matches（截断不先被归一抹掉）',
    /def _identity_matches/.test(pySrc) && /_identity_matches\(exp_key/.test(pySrc));
  ok('U2 500 返回体带 identityProbe 诊断',
    /"identityProbe": probe/.test(pySrc) && /"expectedRecruiter"/.test(pySrc));
  ok('U2 job_detail 弹窗 + 期望双空放行（入口即强证据）',
    /on_job_detail and not exp_name and not exp_company:/.test(pySrc));
  ok('U2 发送链路传 page_url（否则弹窗形态拿不到入口证据）',
    /page_url=target_page\.url/.test(pySrc));
  ok('U2 602 冲突口径未变（仍只认两个完整值明确不等）',
    /"code": 602, "conflict": True/.test(pySrc));

  // PK 通知过滤：从源码提取真实 sysRe（守卫与实现同源，不复制第二份模式）
  const sysReSrc = /const sysRe = \/(.+?)\/;/.exec(pySrc);
  ok('U3 sysRe 可从源码提取', Boolean(sysReSrc));
  if (sysReSrc) {
    const rx = new RegExp(sysReSrc[1]);
    ok('U3 竞争者 PK 通知必须判为系统消息（真机三岗位被它劫持）',
      rx.test('你与该职位竞争者PK情况共人投递，你超过竞争者优秀竞争者会，建议你查看详细分析'));
    for (const real of ['你好，看了你的简历挺匹配的，方便聊聊吗', '我们这个岗位收到很多人投递，你先发个简历吧', '期望薪资多少？']) {
      ok(`U3 真人消息不得误杀：${real}`, !rx.test(real));
    }
  }
  ok('U4 friendCount 只认真实 HR 消息（只有系统通知的会话不算已建立）', pySrc.includes('if (fromHr && !sys) {'));
  ok('U4 旧的「无条件计数」写法已不存在', !pySrc.includes('if (fromHr) {\n                    friendCount'));

  /* ==================== U5 城市码 ==================== */
  const searchUrlSrc = read('src/lib/bossclaw/searchUrl.ts');
  // 只保留「数字码兼容」这条通用修复；城市码表不做单城定制增补（解析不到就靠可见告警，
  // 不往里塞硬编码城市码）。
  ok('U5 walkCityTree 数字码兼容（String 化后校验 9 位）', /String\(rawCode\)/.test(searchUrlSrc));
  ok('U5 城市码表不做单城定制（101200200 这类单点值不得回潮）', !/襄阳:\s*'101200200'/.test(searchUrlSrc));
  ok('U5 注释不再声称「补全全量城市编码」（该接口只回 26 热门城市）',
    !searchUrlSrc.includes('补全全量城市编码'));
  const wbSrc = read('src/pages/Workbench.tsx');
  const badBlockAt = wbSrc.indexOf('BOSS 城市码校验');
  ok('U5 未识别城市有可见告警（不能只写日志）',
    badBlockAt >= 0 && /message\.warning\(/.test(wbSrc.slice(badBlockAt, badBlockAt + 900)));

  /* ==================== U6 重启鬼卡（纯函数真跑） ==================== */
  const outfile = join(temporary, 'libs.cjs');
  // 三个纯模块一起打（ghostTaskRuns / engineRouting / modelCapabilities 都只依赖类型或自身）
  await build({
    entryPoints: [
      join(root, 'src', 'lib', 'bossclaw', 'ghostTaskRuns.ts'),
      join(root, 'src', 'lib', 'bossclaw', 'engineRouting.ts'),
      join(root, 'src', 'lib', 'bossclaw', 'modelCapabilities.ts'),
    ],
    bundle: true, format: 'cjs', platform: 'node', outdir: temporary, logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });

  const ghost = require(join(temporary, 'ghostTaskRuns.js'));
  const SESSION = 1_000_000;
  const runOf = (id, status, updatedAt) => ({ id, status, stage: 'discovered', progress: 0, stageLabel: '', updatedAt });
  const patches = ghost.collectGhostRunPatches([
    runOf('a', 'running', SESSION - 60_000),  // 上一会话遗留
    runOf('b', 'queued', SESSION - 1),        // 上一会话遗留（边界内）
    runOf('c', 'running', SESSION + 5_000),   // 本会话活跃卡
    runOf('d', 'success', SESSION - 60_000),  // 终态不动
    runOf('e', 'running', SESSION),           // 边界：updatedAt === 会话起点不收口
  ], SESSION, SESSION + 10_000);
  eq('U6 只收口上一会话的 running/queued', patches.map((p) => p.id).join(','), 'a,b');
  ok('U6 收口补丁语义：skipped + 可继续采集的提示 + 刷新时间戳',
    patches.every((p) => p.status === 'skipped' && p.stage === 'skipped'
      && /应用重启中断/.test(p.stageLabel) && p.updatedAt === SESSION + 10_000));
  eq('U6 空输入不炸', ghost.collectGhostRunPatches(null, SESSION).length, 0);
  ok('U6 App 挂载一次性收口已接线（SESSION_START + collectGhostRunPatches）',
    /const SESSION_START = Date\.now\(\);/.test(read('src/App.tsx'))
    && /useEffect\(\(\) => \{ settleGhostTaskRuns\(\); \}, \[\]\)/.test(read('src/App.tsx')));

  /* ==================== U7 隐身平台状态自愈 ==================== */
  const settingsSrc = read('src/pages/Settings.tsx');
  ok('U7 5s 轮询在 Camoufox 模式下每 6 拍静默自愈',
    /cfxPollTick\.current % 6 === 0/.test(settingsSrc)
    && /useSettingsStore\.getState\(\)\.config\.engineMode === 'camoufox'/.test(settingsSrc));
  ok('U7 refreshCamoufox 连带刷新平台行（否则「检测状态」刷不到它们）',
    /const refreshCamoufox = async[\s\S]{0,900}refreshAllPlatformStatus\(\);/.test(settingsSrc));
  ok('U7 preload 的 camoufoxStatus 透传 platform（本地已有，防回退）',
    /camoufoxStatus:\s*\(platform\)\s*=>\s*ipcRenderer\.invoke\(\s*'jc:camoufox-status'\s*,\s*platform\s*\)/
      .test(read('electron/preload/app.cjs')));
  ok('U7 两套登录态有区分提示（内置浏览器 vs 隐身）',
    /两套登录态独立|两套 Cookie 独立存储/.test(settingsSrc));

  /* ==================== U8 永久性失败止损（纯函数真跑） ==================== */
  const camoufoxSrc = read('src/lib/bossclaw/camoufox.ts');
  const permSrc = /export function isPermanentCamoufoxFailure[\s\S]*?\n}/.exec(camoufoxSrc);
  ok('U8 isPermanentCamoufoxFailure 已定义', Boolean(permSrc));
  if (permSrc) {
    // 直接跑真实实现（剥掉 TS 参数注解，避免与源码锚点漂移）
    const jsSrc = permSrc[0].replace(
      /export function isPermanentCamoufoxFailure\(message\?: string \| null\): boolean/,
      'function isPermanentCamoufoxFailure(message)',
    );
    const fn = new Function(`${jsSrc}; return isPermanentCamoufoxFailure;`)();
    for (const hit of ['未检测到 Python，请安装', '隐身引擎未就绪', '内核暂未下载', '依赖安装中']) {
      ok(`U8 永久性故障命中：${hit}`, fn(hit) === true);
    }
    for (const miss of ['', 'socket hang up', 'ECONNRESET', undefined]) {
      ok(`U8 瞬态故障不误判：${miss || '(空)'}`, fn(miss) === false);
    }
  }
  const acSrc = read('src/store/useAutoChatStore.ts');
  ok('U8 首轮止损接入（not-ready + 永久类 → dead + deadReason）',
    /isPermanentCamoufoxFailure\(restartMsg\)/.test(acSrc) && /deadReason: restartMsg/.test(acSrc));
  ok('U8 岗位错误写明原因与安装指引（替代误导性的「多次重启失败」）',
    /Camoufox 引擎未就绪：\$\{initial\.deadReason\}/.test(acSrc));

  /* ==================== U9 删除确认统一 Modal.confirm ==================== */
  const pages = {
    Tasks: read('src/pages/Tasks.tsx'),
    Workbench: read('src/pages/Workbench.tsx'),
    Directions: read('src/pages/Directions.tsx'),
    AutoChat: read('src/pages/AutoChat.tsx'),
  };
  for (const [name, src] of Object.entries(pages)) {
    const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    ok(`U9 ${name} 删除类确认不再使用 Popconfirm`, !code.includes('Popconfirm'));
  }
  ok('U9 Tasks 岗位删除走 Modal.confirm 且保留「删除可撤销」',
    /const onDeleteItem[\s\S]{0,1200}Modal\.confirm\([\s\S]{0,900}deleteWithUndo\(\[p\.id\]/.test(pages.Tasks));
  ok('U9 Tasks 删除口径含待确认（DELETABLE_STATUSES）',
    /DELETABLE_STATUSES = \['pending', 'sent', 'failed', 'skipped', 'ignored'\]/.test(pages.Tasks));
  ok('U9 Workbench 岗位删除走 Modal.confirm 且保留撤销',
    /const onDeleteTerminal[\s\S]{0,1600}Modal\.confirm\([\s\S]{0,700}deleteWithUndo\(\[id\]/.test(pages.Workbench));
  ok('U9 Directions 方向删除走 Modal.confirm',
    /const onDelete = \(id: string\)[\s\S]{0,900}Modal\.confirm\(/.test(pages.Directions));
  ok('U9 AutoChat 队列删除走 Modal.confirm', /const onDeleteQueueItem[\s\S]{0,1600}Modal\.confirm\(/.test(pages.AutoChat));

  /* ==================== U10 嵌套 capabilities（纯函数真跑） ==================== */
  const caps = require(join(temporary, 'modelCapabilities.js'));
  const nested = caps.parseModelEntry({
    id: 'gw/model-x',
    context_length: 128000,
    capabilities: {
      reasoning: true,
      thinkingFormat: 'deepseek',
      thinkingCanDisable: false,
      context_length: 256000,
      modalities: { input: ['text', 'image'], output: ['text'] },
      tools: true,
    },
  });
  eq('U10 嵌套 reasoning 被读到（否则思考开关被误禁）', nested.reasoning, true);
  eq('U10 顶层优先：context_length 取顶层 128000', nested.contextWindow, 128000);
  eq('U10 thinkingFormat 透传', nested.thinkingFormat, 'deepseek');
  eq('U10 thinkingCanDisable=false 透传', nested.thinkingCanDisable, false);
  ok('U10 嵌套 modalities 被读到', nested.inputModalities.includes('image'));
  ok('U10 capabilities.tools 认作工具调用', nested.toolCall === true);
  const flat = caps.parseModelEntry({ id: 'plain', reasoning: true, context_length: 32000 });
  eq('U10 顶层形态行为不变（reasoning）', flat.reasoning, true);
  eq('U10 未声明 thinkingCanDisable 默认可关', flat.thinkingCanDisable, true);
  eq('U10 未声明 thinkingFormat 默认空串', flat.thinkingFormat, '');
  ok('U10 空 capabilities 不炸', caps.parseModelEntry({ id: 'x', capabilities: [] }) !== null);

  const thinkingSrc = read('src/lib/bossclaw/thinkingCapability.ts');
  ok('U10 思考档案读 thinkingCanDisable → always-on',
    /cap\.thinkingCanDisable !== false/.test(thinkingSrc) && /mode: 'always-on'/.test(thinkingSrc));
  ok('U10 思考档案读 thinkingFormat=deepseek', /thinkingFormat \|\| ''\)\.toLowerCase\(\) === 'deepseek'/.test(thinkingSrc));

  /* ==================== U12 投递通道判据收口 ==================== */
  const routing = require(join(temporary, 'engineRouting.js'));
  eq('U12 enabled + prefer → 隐身', routing.shouldPreferStealthChannel({ engineMode: 'webview', camoufox: { enabled: true, prefer: true } }), true);
  eq('U12 enabled + engineMode=camoufox（切整机引擎）→ 隐身', routing.shouldPreferStealthChannel({ engineMode: 'camoufox', camoufox: { enabled: true, prefer: false } }), true);
  eq('U12 未启用引擎 → 不隐身（prefer 单独为真也不行）', routing.shouldPreferStealthChannel({ engineMode: 'camoufox', camoufox: { enabled: false, prefer: true } }), false);
  eq('U12 cloak 引擎不算隐身投递', routing.shouldPreferStealthChannel({ engineMode: 'cloak', camoufox: { enabled: true, prefer: false } }), false);
  eq('U12 空配置安全', routing.shouldPreferStealthChannel(undefined), false);
  ok('U12 Workbench 分派与守卫同源（两处都调 shouldPreferStealthChannel）',
    (wbSrc.match(/shouldPreferStealthChannel\(/g) || []).length >= 2);
  ok('U12 camoufoxSend 透传 platform 与岗位上下文（非 BOSS 缺 url 会被服务端拒）',
    /camoufoxSend[\s\S]{0,1200}platform: opts\?\.platform \|\| 'boss'/.test(read('src/lib/bossclaw/camoufox.ts')));
  ok('U12 Workbench 隐身投递带 platform / url / company',
    /camoufoxSend\(jobId, greeting, cfx0\.os, \{[\s\S]{0,300}platform: pf/.test(wbSrc));

  /* ==================== U13 / U14 / U15 队列与任务出口 ==================== */
  ok('U13 AutoChat 在途守卫：正在沟通的岗位拒删',
    /p\.id === activeChatId[\s\S]{0,300}正在沟通中/.test(pages.AutoChat));
  ok('U13 AutoChat 在途守卫：投递锁占用拒删（两引擎同口径）',
    /isDeliveryClaimed\(p\.id/.test(pages.AutoChat));
  ok('U13 AutoChat 删除出口不再限定 sent/failed',
    !/p\.status === 'sent' \|\| p\.status === 'failed'\)\s*&&\s*\(\s*<Popconfirm/.test(pages.AutoChat)
    && /onClick=\{\(\) => onDeleteQueueItem\(p\)\}/.test(pages.AutoChat));

  ok('U14 Tasks 批量删除：勾选集合 + 全选 + 批删',
    /const \[checkedRuns, setCheckedRuns\] = useState<Set<string>>\(new Set\(\)\)/.test(pages.Tasks)
    && /onToggleAllRuns/.test(pages.Tasks) && /onDeleteCheckedRuns/.test(pages.Tasks));
  ok('U14 Tasks 批量删除在 onOk 内复检执行态（勾选期间可能开跑）',
    /const onDeleteCheckedRuns[\s\S]{0,1400}const live = useDataStore\.getState\(\)\.taskRuns[\s\S]{0,300}isTaskBusy\(cur\)/.test(pages.Tasks));
  ok('U14 Tasks 全选只覆盖可勾选集合（执行中不可选）',
    /const selectableRuns = useMemo\(\(\) => taskRuns\.filter\(\(t\) => !isTaskBusy\(t\)\)/.test(pages.Tasks));
  ok('U14 Tasks 任务行有勾选框且执行中禁用',
    /<Checkbox[\s\S]{0,200}disabled=\{isTaskBusy\(t\)\}/.test(pages.Tasks));

  ok('U15 AutoChat 批量入口判据：已批准与可批准待确认双空才禁用',
    /disabled=\{queueCount === 0 && approvableCount === 0\}/.test(pages.AutoChat));
  ok('U15 待确认批量批准用 approved（approved_queue 会掉出批量队列）',
    /status: 'approved' as const, approvedAt: Date\.now\(\)/.test(pages.AutoChat));
  ok('U15 缺招呼语者留在待确认（不静默外发）',
    /noGreeting\.push[\s\S]{0,1500}留在「待确认」/.test(pages.AutoChat));

  /* ==================== U11 BOSS JD 补齐 ==================== */
  ok('U11 fill_boss_jd 已定义（card.json 逐岗回填）', /def fill_boss_jd\(page, raw_jobs\):/.test(pySrc));
  ok('U11 参数自适应：securityId 与 encryptJobId 都试（两实测结论互斥，不写死）',
    /def _boss_card_queries/.test(pySrc) && /securityId=/.test(pySrc) && /encryptJobId=/.test(pySrc)
    && /for qs in queries:/.test(pySrc));
  ok('U11 在页面会话内调用（with 块未退出才带得上 Cookie）',
    /if last_code in \(0, None\) and all_jobs:\s*\n\s*fill_boss_jd\(page, all_jobs\)/.test(pySrc));
  ok('U11 三档护栏齐备（上限 / 熔断 / 间隔）',
    /JD_FILL_MAX_PER_RUN/.test(pySrc) && /JD_FILL_FAIL_STREAK/.test(pySrc) && /JD_FILL_GAP_SECONDS/.test(pySrc));
  ok('U11 失败不丢岗位（无 JD 也照常入库）', /JD 是增强信息/.test(pySrc) && /静默/.test(pySrc));
  ok('U11 hrActive 透传到前端（card.json activeTimeDesc）',
    /"hrActive": j\.get\('hrActive', ''\)/.test(pySrc)
    && /hrActive\?: string/.test(read('src/lib/bossclaw/camoufox.ts'))
    && /hrActive: j\.hrActive \|\| ''/.test(wbSrc));

  /* ==================== U16 隐身窗口后台化 + /view ==================== */
  const commonPy = read('camoufox/platforms/common.py');
  ok('U16 后台化基座（运行时覆盖优先于 env 默认）',
    /def set_background_mode/.test(commonPy) && /def background_mode_default/.test(commonPy)
    && /_BACKGROUND_OVERRIDE/.test(commonPy));
  ok('U16 Windows 最小化只看 camoufox 进程（不误伤用户自己的 Firefox）',
    /SW_MINIMIZE/.test(commonPy) && /'camoufox' in exe/.test(commonPy));
  ok('U16 open_browser 支持 background 入参且两处启动都应用',
    /def open_browser\(os_name: str \| None = None, headless: bool = False, platform: str = 'boss',\s*\n\s*background: bool \| None = None\)/.test(commonPy)
    && (commonPy.match(/if do_background:/g) || []).length >= 2);
  ok('U16 请求级下发 background（桥常驻、env 只读一次）',
    /if 'background' in body:\s*\n\s*set_background_mode/.test(pySrc));
  ok('U16 后台模式下不再把窗口拉回前台',
    /if not background_mode_default\(\):\s*\n\s*target_page\.bring_to_front\(\)/.test(pySrc));
  ok('U16 扫码登录窗口恒可见（background=False）',
    /open_browser\(os_name=os_name, headless=False, platform='boss', background=False\)/.test(pySrc));
  ok('U16 /view 路由（可见窗口 + Cookie 注入 + 230s 兜底）',
    /parsed\.path == '\/view'/.test(pySrc) && /viewed/.test(pySrc) && /time\.time\(\) \+ 230/.test(pySrc));
  ok('U16 主进程 pathMap 放行 view', /view: '\/view'/.test(read('electron/main.cjs')));
  ok('U16 渲染层 view action + camoufoxView(background=false)',
    /'view'/.test(read('src/lib/bossclaw/camoufox.ts'))
    && /export function camoufoxView\(/.test(read('src/lib/bossclaw/camoufox.ts'))
    && /camoufoxCall\('view', \{ url, platform, os: os \|\| undefined, background: false \}\)/.test(read('src/lib/bossclaw/camoufox.ts')));
  ok('U16 设置项 backgroundMode 默认 background（想围观可切 visible）',
    /backgroundMode\?: 'background' \| 'visible'/.test(read('src/lib/bossclaw/types.ts'))
    && /backgroundMode: 'background',/.test(read('src/lib/bossclaw/defaults.ts')));
  ok('U16 设置页有「窗口后台运行」开关', /窗口后台运行/.test(settingsSrc));

  /* ==================== U17 岗位「打开」跟随引擎 ==================== */
  ok('U17 工作台统一出口 openJobByEngine（stealth → 隐身查看，失败回落内置浏览器）',
    /const openJobByEngine = useCallback\([\s\S]{0,900}shouldPreferStealthChannel\(cfg\)[\s\S]{0,600}camoufoxView\(/.test(wbSrc));
  ok('U17 四处入口都走 openJobByEngine（不再硬编码 openInNewTab(job.url)）',
    (wbSrc.match(/openJobByEngine\(/g) || []).length >= 4
    && !/openInNewTab\(p\.job\.url, p\.job\?\.title\)/.test(wbSrc));
  ok('U17 待沟通队列「打开岗位」同样跟随引擎',
    /shouldPreferStealthChannel\(cfg\)[\s\S]{0,300}camoufoxView\(url/.test(pages.AutoChat));

  /* ==================== U19 HR 回复自动跟聊开关 + 任务页过滤 ==================== */
  ok('U19 hrAutoReply 字段与默认值（默认 true 保既有行为）',
    /hrAutoReply\?: boolean/.test(read('src/lib/bossclaw/types.ts'))
    && /hrAutoReply: true/.test(read('src/lib/bossclaw/defaults.ts')));
  ok('U19 跟聊监听拒绝启动 + 每轮重查开关（覆盖配置回滚路径）',
    /config\.hrAutoReply === false[\s\S]{0,300}跟聊监听不启动/.test(acSrc)
    && /watchCycle[\s\S]{0,500}hrAutoReply === false/.test(acSrc));
  ok('U19 生成期间关开关 → 已生成回复不再发送',
    /生成期间已关闭「HR 回复自动跟聊」/.test(acSrc));
  ok('U19 HR 已回复但开关关闭 → 转人工（skipped + 提醒，不补发招呼语）',
    /hrAutoReply === false\)[\s\S]{0,900}status: 'skipped',[\s\S]{0,300}不自动跟聊/.test(acSrc)
    && /notifyHrReply\(/.test(acSrc));
  ok('U19 页面上有总开关，关掉即停监听',
    /HR 回复自动跟聊/.test(pages.AutoChat) && /if \(!v\) setWatch\(false\)/.test(pages.AutoChat));
  ok('U19 任务页城市过滤 + 只看重点关注（复用 starred）',
    /cityFilter/.test(pages.Tasks) && /onlyStarred/.test(pages.Tasks)
    && /只看重点关注/.test(pages.Tasks) && /p\.starred/.test(pages.Tasks));

  /* ==================== 汇总 ==================== */
  if (fails.length) {
    console.error(`\n❌ upstream-fixes-regression：${pass} 通过 / ${fails.length} 失败`);
    for (const f of fails) console.error('  - ' + f);
    process.exitCode = 1;
  } else {
    console.log(`✅ upstream-fixes-regression：${pass} 项全部通过`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
