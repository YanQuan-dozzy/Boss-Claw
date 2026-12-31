// test-all.mjs —— 一键跑全部「可离线、无外部运行时」回归
//
// 背景：
//   仓库里 40+ 个回归脚本各自独立可跑，但 19 个从未出现在 package.json 里，等于没有入口；
//   另有 4 个依赖 Electron / Playwright / 语音模型，混在一起就变成「跑一次红一片」，
//   于是没人再跑 —— 门槛缺失的真正后果不是缺命令，而是**没人执行**。
//
// 本脚本的分工：
//   · SUITES  = 纯逻辑 / DOM 仿真 / 文本解析类，秒级完成，可在 CI 无条件跑；
//   · SKIP    = 需要真实 Electron、Playwright Chromium 或语音模型的用例，写清原因后排除；
//   · GUARD   = 新增 `*-regression.mjs` / `*-smoke.mjs` 却既没进 SUITES 也没进 SKIP → 直接失败。
// 「清单型不变量」靠人眼必然漂移，这是审查里反复出现的教训。
//
// 用法：node scripts/test-all.mjs [--only mock-interview] [--list]

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptsDir = join(root, 'scripts');

/** 纯逻辑回归（顺序即执行顺序：先静态守卫，再领域逻辑，最后 IO/解析） */
const SUITES = [
  'ipc-channel-parity.mjs',
  // A1~A7 事故级修复：出站闸门 / 相关性闸门 / 登录三态 / 采集核验 / 定时守卫 / 控制桥确认审计
  'accident-fixes-regression.mjs',
  // 止血四件：平台参数透传 / 隐身登录归因 / 首页成功率口径 / 开机自启回读
  'hygiene-fixes-regression.mjs',
  // 工作台搜索 / 组合筛选 / 排序 —— 出错的表现是「岗位静默消失」，只能靠断言守
  'workbench-filter-regression.mjs',
  // 浏览器扩展本地桥（A1 只读采集）：配对 / 采集 / 去重 / 持久化 + 扩展源码权限与只读红线
  'extension-bridge-regression.mjs',
  // 外部采集岗位入库/判重 + 投递护栏（确认/批量/引擎/自动沟通/统计全部跳过 source='extension'）
  'extension-capture-regression.mjs',
  'extension-sync-regression.mjs',
  // 扩展侧栏「匹配参考」纯函数 + 职级定位 + /match 只读往返
  'extension-match-regression.mjs',
  // 扩展独立模式：本机采集库 / 关键词匹配 / 被动已投标记
  'extension-standalone-regression.mjs',
  // A2 网申辅助填写：问答库 / 字段映射 / 安全默认 / 审阅后填
  'extension-autofill-regression.mjs',
  // AI 分析（OpenAI 兼容 API + 内置 skill）纯函数与静态口径
  'extension-ai-regression.mjs',
  // 列表页批量采集 / 去重补全 / 备份导入 / 一键清除
  'extension-list-regression.mjs',
  // 扩展独立设置：偏好评估 / 薪资解析 / 匹配阈值与记录上限生效 / 设置备份 / 简历解析
  'extension-settings-regression.mjs',
  // 待核实原因归类 + 投递失败诊断摘要（用户报障时能说清「卡在哪一步」）
  'diagnostics-regression.mjs',
  // 排障包：白名单 + 脱敏 —— 关键断言是「Key / Base URL / 简历正文不进包」
  'diag-pack-regression.mjs',
  // 免打扰时段（跨零点边界）+ 回复情商自检
  'notify-quiet-regression.mjs',
  // 删除可撤销缓冲（清理已投递点错了的唯一兜底）
  'undo-delete-regression.mjs',
  // 面试三段节奏（开场不压细节 / 中段加压 / 收尾不再开新考点）
  'interview-stages-regression.mjs',
  // 被过滤岗位要能解释、能捞回：分类口径 + 汇总面板接线（只改状态、不新增记录）
  'skip-summary-regression.mjs',
  // 面试日程：两个提醒时点的边界 / 同场只提醒一次 / 过期不提醒 / 改约重新计时
  'interview-schedule-regression.mjs',
  // 定时任务判据下沉主进程：容差窗口边界 / 去重 / 补触发只取最近一个（≤24h）/ 回执与降级
  'scheduler-main-regression.mjs',
  // 会话身份 / 城市码 / 重启鬼卡 / 引擎止损 / 删除确认 / 嵌套能力 / 投递通道判据 / 队列与任务出口
  // —— 失效后都不报错，只能靠断言守
  'runtime-fixes-regression.mjs',
  // 共用文件（README.md / .gitignore）不得出现私有仓库口径 —— 串味不报错，只能靠断言
  'repo-hygiene.mjs',
  // issue #24：Python 导入期从 app.asar.unpacked 读 electron/preload/liepin-im.cjs，
  // asarUnpack 漏掉它 → 桥进程 exit 1、四个平台全部不可用
  'packaging-unpack-regression.mjs',
  'theme-vars-regression.mjs',
  'css-guard-regression.mjs',
  'jsx-key-regression.mjs',
  // issue #13：antd Select 弹层偶发停在 -1000vw/-1000vh（检测 + 补发 resize）不得误伤正常弹层
  'select-popup-align-regression.mjs',
  // issue #15：模型服务商预设与「切换服务商」必须逐字段一致（否则表现为「选不了其他模型」）
  'settings-provider-regression.mjs',
  // HR 回复提醒 —— 会话聚合 / 两层开关 / 拒绝文案 / 点击回传接线
  'notify-reply-regression.mjs',
  // A 层：企业工商字段解析（多排版 / 金额与日期归一 / 噪声黑名单 / 只提示不评级）
  'company-biz-regression.mjs',
  // B/C 层：负面信号（中性词共现规则）+ AI 评级（无来源依据必须丢弃）
  'company-due-diligence-regression.mjs',
  // 求职进展（与 status 正交）—— 脏值归一 / 约面只前进 / 统计分布与漏斗面试数
  'progress-stage-regression.mjs',
  // 岗位探活 —— 误杀比漏判贵得多，重点断言「在招的绝不被判死」（fail-open）
  'liveness-regression.mjs',
  // 结果回收时间线 + 投递归因（只追加不覆盖 / 旧数据兼容 / 分母只算已投递）
  'outcome-attribution-regression.mjs',
  // 评分校准 —— 样本不足闭嘴 / 只判档位序关系 / 永不自动改分
  'calibration-regression.mjs',
  // 简历独立体检 —— 纯文本层不假装有洞察 / 缺失项不许说「必须补」
  'resume-checkup-regression.mjs',
  // 画像客观事实 —— 机构名里的学历词不算学历 / 真实学历按最高档 / 技术栈别名（GoFrame、ES）
  'profile-facts-regression.mjs',
  // 投后跟进节奏 —— 工作日口径 / 有进展必出队 / 草稿绝不自动发送
  'followup-regression.mjs',
  // 控制桥 schema —— 覆盖必须完整（漏一个动作就失败）/ 错误码 / 旧客户端兼容
  'control-schema-regression.mjs',
  // 个人故事库 —— 只搬运原文 / 来源逐字可追溯 / 失效只标记不删除
  'story-bank-regression.mjs',
  // 回流一：面试补强方向 —— 表达类优先且不进简历 / 不足两场不出结论 / 只读零 Token
  'interview-feedback-regression.mjs',
  // 岗位性质过滤 —— 否定表述不误判 / 甲方岗位不算外包 / 未说明制度一律放行
  'job-nature-filter-regression.mjs',
  // 长列表窗口化 —— 窗口算术封顶 / 「还有更多」判定 / 不许引入虚拟滚动库
  'list-window-regression.mjs',
  // Offer 对比 —— 年总包口径 / 权重归一 / 差异必须引用原文（缺原文判无法核对）
  'offer-compare-regression.mjs',
  'context-budget-regression.mjs',
  // issue #10：写失败必须可见（配额耗尽时数据静默不落盘 → 重启后进度回退）
  'persist-health-regression.mjs',
  // issue #10 根治：队列迁到主进程文件（原子写 / .bak 回退 / 防抖单飞 / 迁移验真）
  'queue-store-regression.mjs',
  'activity-window-regression.mjs',
  'cooldown-regression.mjs',
  'delivery-throttle-regression.mjs',
  'score-regression.mjs',
  'mock-interview-score-regression.mjs',
  'mock-interview-report-regression.mjs',
  'mock-interview-prompt-regression.mjs',
  'mock-interview-delivery-regression.mjs',
  'bank-recall-regression.mjs',
  'bank-repo-smoke.mjs',
  // 本地向量层：WordPiece 分词 / 索引增量与失效 / 交集检索 / 安装校验 / 降级 / RRF 纯函数（stub embedder）
  'vector-index-regression.mjs',
  'llm-json-regression.mjs',
  // issue #28：输出长度字段名（max_tokens / max_completion_tokens）与 temperature 的模型口径 ——
  // gpt-5.x 起只认新字段，写死旧字段会让「测试连接」直接 400
  'llm-params-regression.mjs',
  // 版本更新检查：版本比较用字符串会静默判错（2.10.0 < 2.9.0），必须断言
  'update-check-regression.mjs',
  'material-path-regression.mjs',
  'greeting-regression.mjs',
  'humanize-regression.mjs',
  'tailor-job-regression.mjs',
  'tailor-batch-regression.mjs',
  'liepin-im-regression.mjs',
  'liepin-apply-regression.mjs',
  'liepin-jd-regression.mjs',
  'liepin-url-regression.mjs',
  'zhaopin-jd-regression.mjs',
  'zhaopin-url-regression.mjs',
  'doc-parse-regression.mjs',
  'pdf-parse-regression.mjs',
  'edge-tts-protocol-regression.mjs',
  'edge-tts-service-regression.mjs',
  'voice-repo-regression.mjs',
  'speech-pack-switch-regression.mjs',
  'voice-pack-regression.mjs',
  'tts-stream-regression.mjs',
  'tts-pcm-regression.mjs',
  // 网关动态能力探测：/v1/models 解析（上下文/思考等级/模态/工具）与缓存、思考开关联动
  'model-capabilities-regression.mjs',
  // 多平台「按平台选标签」：boss-api 目标标签 / joblist 拒绝非 BOSS / 采集标签回收后按平台重选
  'platform-tab-routing-regression.mjs',
];

/** 需外部运行时的用例：file → 原因（改这里之前先确认环境真的具备） */
const SKIP = new Map([
  ['extension-panel-smoke.mjs', '需 Playwright Chromium 或设置 BOSSCLAW_TEST_BROWSER 指向本机浏览器'],
  ['tailor-iteration-regression.mjs', '需真实 Electron 窗口 + offscreen 截图（无显示环境会「等待超时」）'],
  ['webview-send-regression.mjs', '需 Playwright Chromium 二进制（npx playwright install chromium）'],
  ['webview-native-send-regression.mjs', '需真实 Electron <webview> 运行时（node node_modules/electron/install.js）'],
  ['mock-interview-tts-smoke.mjs', '需本地语音模型（sherpa-onnx）与音频输出'],
  ['mock-interview-tts-service-smoke.mjs', '需本地语音模型（sherpa-onnx）'],
  ['mock-interview-tts-stream-smoke.mjs', '需本地语音模型（流式合成）'],
  ['mock-interview-voice-vits-smoke.mjs', '需 VITS 音色模型'],
  ['mock-interview-voice-melo-smoke.mjs', '需 MeloTTS 音色模型'],
  ['mock-interview-clone-smoke.mjs', '需 ZipVoice 克隆模型'],
  ['mock-interview-asr-smoke.mjs', '需 ASR 模型（model.int8.onnx）'],
  ['vector-pack-smoke.mjs', '需本地向量模型包（bge-small-zh-v1.5 量化，设置 → 本地能力 下载，或设 BOSCLAW_VECTOR_SMOKE_DIR）'],
]);

const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf('--only');
const only = onlyIdx >= 0 ? String(argv[onlyIdx + 1] || '') : '';
if (argv.includes('--list')) {
  for (const f of SUITES) console.log('  ' + f);
  console.log(`\n跳过 ${SKIP.size} 个（需外部运行时）：`);
  for (const [f, why] of SKIP) console.log(`  - ${f}：${why}`);
  process.exit(0);
}

// ===== 守卫：脚本目录里的回归/冒烟用例必须登记 =====
// 注意：`onDisk` 只取 *-regression / *-smoke 用于「孤儿检查」；「已不存在」必须与**全部**
// 脚本文件比对 —— 否则 guard 类脚本（ipc-channel-parity / repo-hygiene 等不遵命名约定的）
// 每次都会被误报成「文件已不存在」。
const onDiskAll = readdirSync(scriptsDir);
const onDisk = onDiskAll.filter((f) => /-(regression|smoke)\.mjs$/.test(f));
const registered = new Set([...SUITES, ...SKIP.keys()]);
const orphans = onDisk.filter((f) => !registered.has(f)).sort();
if (orphans.length) {
  console.error(`\n❌ 有 ${orphans.length} 个回归脚本未登记（既不在 SUITES 也不在 SKIP）：`);
  for (const f of orphans) console.error('  - ' + f);
  console.error('\n请把它加进本文件：能离线跑 → SUITES；需要外部运行时 → SKIP 并写明原因。');
  process.exit(1);
}
const missing = [...registered].filter((f) => !onDiskAll.includes(f));
if (missing.length) {
  console.warn(`\n⚠️ 登记表里有 ${missing.length} 个文件已不存在，请清理：${missing.join(', ')}`);
}

const list = only ? SUITES.filter((f) => f.includes(only)) : SUITES;
if (!list.length) {
  console.error(`❌ --only ${only} 没有匹配任何用例`);
  process.exit(1);
}

const TIMEOUT_MS = 180_000;
const results = [];
const started = Date.now();

for (const [i, file] of list.entries()) {
  const label = `[${i + 1}/${list.length}] ${file}`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(scriptsDir, file)], {
    cwd: root,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    windowsHide: true,
  });
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  results.push({ file, ok, ms, status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` });
  if (ok) {
    process.stdout.write(`  ✓ ${label}  ${(ms / 1000).toFixed(1)}s\n`);
  } else {
    process.stdout.write(`  ✗ ${label}  ${(ms / 1000).toFixed(1)}s  (exit ${r.status}${r.signal ? '/' + r.signal : ''})\n`);
  }
}

const failed = results.filter((x) => !x.ok);
console.log(`\n[全部回归] ${results.length - failed.length}/${results.length} 通过，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
if (failed.length) {
  for (const f of failed) {
    const tail = f.out.trim().split('\n').slice(-12).join('\n');
    console.error(`\n--- 失败：${f.file} (exit ${f.status}) ---\n${tail}`);
  }
  console.error(`\n共 ${failed.length} 个套件失败。单跑排查：node scripts/<file>`);
  process.exit(1);
}
console.log(`已跳过 ${SKIP.size} 个需外部运行时的用例（--list 查看原因）。`);
