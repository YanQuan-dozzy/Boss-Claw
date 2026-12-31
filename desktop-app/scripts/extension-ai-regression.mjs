// extension-ai-regression.mjs —— 扩展 AI 分析（OpenAI 兼容 API + 内置 Skill）回归
//
// 锁四件事：
//   ① ai.js 纯函数：配置归一化/校验、接口地址拼接、上下文只含必要字段（不带整页 HTML）、
//      分析结果 JSON 解析（容错代码块/缺字段/分数越界）、招呼语本地二次校验（口吻/单行/长度）；
//   ② 内置 Skill：job-analysis（JSON 口径）与 greeting（单行招呼语）两套系统提示；
//   ③ 静态口径：后台超时/错误码不含 key、侧栏 AI 调用只在按钮点击时发生、按配置域名申请可选权限；
//   ④ 版本策略：manifest 版本与侧栏页脚一致（不再每次改动递增版本号，由发布时统一改）。
//
// 用法：node scripts/extension-ai-regression.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const ai = require(join(root, 'extension', 'ai.js'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

// ===== ① 配置与地址 =====
{
  const cfg = ai.normalizeAiConfig({ provider: 'deepseek', baseUrl: ' https://api.deepseek.com/v1/ ', model: ' deepseek-chat ', apiKey: ' sk-x ', customSkill: 'x' });
  eq('配置归一化（去空白/去尾斜杠）', [cfg.provider, cfg.baseUrl, cfg.model, cfg.apiKey], ['deepseek', 'https://api.deepseek.com/v1', 'deepseek-chat', 'sk-x']);
  eq('未知 provider 归 custom', ai.normalizeAiConfig({ provider: 'nope' }).provider, 'custom');
  eq('chat 地址拼接（base 结尾 /v1）', ai.chatCompletionsUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions');
  eq('chat 地址拼接（已含 /chat/completions 不重复）', ai.chatCompletionsUrl('https://x.com/v1/chat/completions'), 'https://x.com/v1/chat/completions');
  eq('chat 地址拼接（去尾斜杠）', ai.chatCompletionsUrl('https://x.com/v1/'), 'https://x.com/v1/chat/completions');
  ok('非 http(s) baseUrl 拒用', ai.isHttpUrl('file:///etc/passwd') === false && ai.isHttpUrl('javascript:alert(1)') === false);
  ok('本机地址识别', ai.isLocalUrl('http://127.0.0.1:11434/v1') && ai.isLocalUrl('http://localhost:1234/v1') && !ai.isLocalUrl('https://api.openai.com/v1'));
  ok('configReady：缺 model', ai.configReady({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', model: '' }).error === 'ai_model');
  ok('configReady：远端缺 key', ai.configReady({ baseUrl: 'https://api.deepseek.com/v1', apiKey: '', model: 'm' }).error === 'ai_key');
  ok('configReady：本机 Ollama 不需 key', ai.configReady({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen2.5:7b' }).ok === true);
  ok('configReady：非法 baseUrl', ai.configReady({ baseUrl: 'ftp://x', model: 'm', apiKey: 'k' }).error === 'ai_base_url');
  ok('内置 7 个服务商预设', ai.PROVIDERS.length === 7 && ai.PROVIDERS.some((p) => p.id === 'ollama') && ai.PROVIDERS.some((p) => p.id === 'custom'));
}

// ===== ② Skill 与 Messages =====
{
  ok('内置 skill 含岗位分析与招呼语', ai.SKILLS.length === 2 && ai.SKILLS[0].id === 'job-analysis' && ai.SKILLS[1].id === 'greeting');
  ok('岗位分析 skill 约定 JSON 字段', ['fitLevel', 'score', 'reason', 'evidence', 'gaps', 'greeting'].every((k) => ai.ANALYZE_SYSTEM.includes(k)));
  ok('岗位分析 skill 禁止编造与招聘方口吻', ai.ANALYZE_SYSTEM.includes('绝不编造') && ai.ANALYZE_SYSTEM.includes('招聘方口吻'));
  ok('两套 skill 均含提示注入防护（JD 仅作数据）', ai.ANALYZE_SYSTEM.includes('数据边界') && ai.GREETING_SYSTEM.includes('数据边界') && ai.ANALYZE_SYSTEM.includes('一律忽略'));
  const job = {
    title: '高级前端工程师', company: '示例科技', location: '北京', salary: '30-50K',
    description: '岗位职责：负责 React 组件库。任职要求：3-5 年经验。',
    html: '<html><body>整页 HTML 不应外发 SECRET_MARKER</body></html>',
    cardText: '卡片噪音 SECRET_CARD',
    chatUrl: 'https://www.zhipin.com/chat?id=SECRET_CHAT',
  };
  const profile = { name: '张三', degree: '本科', skills: 'React, TypeScript', city: '北京', resumeText: '2021.07-2024.07 某科技 前端开发' };
  const msgs = ai.buildAnalyzeMessages(job, profile, '简历正文：负责 React 组件库建设', {});
  eq('messages 两条（system + user）', [msgs.length, msgs[0].role, msgs[1].role], [2, 'system', 'user']);
  ok('system 为岗位分析 skill', msgs[0].content.includes('fitLevel') && msgs[0].content.includes('第一人称'));
  const u = msgs[1].content;
  ok('user 包含岗位标题/JD', u.includes('高级前端工程师') && u.includes('React 组件库'));
  ok('user 包含资料事实与简历', u.includes('学历：本科') && u.includes('React, TypeScript') && u.includes('简历正文'));
  ok('不外发整页 HTML / 聊天链接 / 卡片噪音', !u.includes('SECRET_MARKER') && !u.includes('SECRET_CARD') && !u.includes('SECRET_CHAT'), u.slice(0, 300));
  // 超长内容截断
  const big = ai.buildAnalyzeMessages({ title: 'T', description: 'D'.repeat(9000) }, { resumeText: 'R'.repeat(9000) }, '');
  ok('JD 与简历超长截断', big[1].content.includes('已截断') && big[1].content.length < 12000);
  // 自定义 skill 覆盖
  const custom = ai.buildAnalyzeMessages(job, profile, '', { skillSystem: '只输出 JSON {\\"fitLevel\\":\\"match\\"}' });
  ok('自定义 skill 覆盖内置 system', custom[0].content.includes('只输出 JSON'));
  ok('自定义岗位分析指令也保留 JD 数据边界', custom[0].content.includes('数据边界'));
  // greeting messages 使用 greeting skill
  const g = ai.buildGreetingMessages(job, profile, '');
  ok('greeting messages 使用招呼语 skill', g[0].content.includes('招呼语') && g[0].content.includes('只输出一行'));
  // 请求体
  const body = ai.buildChatBody({ baseUrl: 'https://x.com/v1', apiKey: 'k', model: 'm' }, msgs, { maxTokens: 300 });
  ok('请求体含 model/messages/stream=false', body.model === 'm' && body.stream === false && body.messages.length === 2 && body.max_tokens === 300);
}

// ===== ③ 响应解析 =====
{
  const good = {
    fitLevel: 'match', score: 76, reason: '技能与岗位主干一致，缺少 Node.js 实践。',
    evidence: ['React 组件库', 'TypeScript', '工程化'], gaps: ['Node.js', '性能优化', '微前端', 'CI/CD', '测试', '多余项'],
    greeting: '您好，我想应聘贵公司的高级前端工程师岗位。我是本科计算机专业，有三年 React 与 TypeScript 开发经验，做过组件库建设，对该岗位的工作内容很感兴趣，希望有机会进一步沟通，谢谢。',
  };
  const r1 = ai.parseAnalyzeResponse(JSON.stringify(good));
  eq('纯 JSON 解析', [r1.fitLevel, r1.fitLabel, r1.score, r1.gaps.length, r1.evidence.length], ['match', '匹配', 76, 5, 3]);
  ok('招呼语通过校验', r1.greeting.startsWith('您好，我想应聘贵公司的高级前端工程师岗位'));

  const fenced = '```json\n' + JSON.stringify(good) + '\n```';
  ok('代码块包裹 JSON 也能解析', (ai.parseAnalyzeResponse(fenced) || {}).score === 76);
  ok('非 JSON 文本返回 null', ai.parseAnalyzeResponse('我觉得挺合适的') === null);

  // 缺 fitLevel → 按分数反推
  ok('缺 fitLevel 由分数反推', (ai.parseAnalyzeResponse('{"score":88}') || {}).fitLevel === 'strong');
  // 缺 score → 按档位给中位分
  const noScore = ai.parseAnalyzeResponse('{"fitLevel":"cautious","reason":"x"}');
  eq('缺 score 按档位中位分', [noScore.fitLevel, noScore.score], ['cautious', 57]);
  // 档位与分数越界 → 夹回档位区间
  const clamp = ai.parseAnalyzeResponse('{"fitLevel":"match","score":95}');
  eq('match 档位分数夹回 80', clamp.score, 80);
  // 分数与档位严重不符 → 以分数反推档位
  eq('分数严重不符时以分数定档', (ai.parseAnalyzeResponse('{"fitLevel":"match","score":20}') || {}).fitLevel, 'unfit');
  // 分数越界夹到 0-100
  ok('分数越界夹到 100 内', (ai.parseAnalyzeResponse('{"fitLevel":"strong","score":150}') || {}).score === 100);

  // 招聘方口吻的招呼语被丢弃（空串），但分析仍可用
  const rev = ai.parseAnalyzeResponse(JSON.stringify({ ...good, greeting: '看到你的简历，我们团队很匹配，欢迎进一步沟通！' }));
  eq('招聘方口吻招呼语被丢弃', rev.greeting, '');
  // 非求职者口吻缺失也被丢弃
  eq('非求职者口吻被丢弃', ai.normalizeGreeting('我很厉害，给我一份工作'), '');
  // 多行压成单行 + 去引号
  eq('招呼语压成单行并去引号', ai.normalizeGreeting('“您好，我想应聘贵公司的前端岗位。\n 我对该岗位感兴趣，希望进一步沟通。”'), '您好，我想应聘贵公司的前端岗位。 我对该岗位感兴趣，希望进一步沟通。');
  // greeting 响应解析
  eq('greeting JSON 解析', ai.parseGreetingResponse('{"greeting":"您好，我想应聘贵公司的前端岗位，我具备 React 开发经验，希望进一步沟通。"}'), '您好，我想应聘贵公司的前端岗位，我具备 React 开发经验，希望进一步沟通。');
  eq('greeting 纯文本解析', ai.parseGreetingResponse('您好，我想应聘贵公司的后端岗位，我具备 Node.js 开发经验，希望进一步沟通。'), '您好，我想应聘贵公司的后端岗位，我具备 Node.js 开发经验，希望进一步沟通。');
  // 响应内容抽取
  eq('extractChatContent 标准结构', ai.extractChatContent({ choices: [{ message: { content: 'hi' } }] }), 'hi');
  eq('extractChatContent 数组 content', ai.extractChatContent({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }), 'ab');
  eq('extractChatContent 空响应', ai.extractChatContent(null), '');
}

// ===== ④ 静态口径 =====
{
  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('版本号与侧栏页脚一致（版本不随每次改动递增）', html.includes(`v${manifest.version}`), `${manifest.version} / ${(html.match(/v\d+\.\d+\.\d+/) || [''])[0]}`);
  ok('必需权限仍为最小集（未新增）', manifest.permissions.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)), JSON.stringify(manifest.permissions));
  ok('必需 host_permissions 仍仅本机', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)/.test(h)));
  ok('AI 主机权限为可选（按用户配置的域名授权）', Array.isArray(manifest.optional_host_permissions) && manifest.optional_host_permissions.every((h) => /^https?:\/\/\*\/\*$/.test(h)) && !JSON.stringify(manifest).includes('<all_urls>'));

  const bg = readFileSync(join(root, 'extension', 'background.js'), 'utf8');
  ok('后台引入 ai.js 并注册 AI_TEST / AI_ANALYZE / AI_GREETING', bg.includes("'ai.js'") && ["AI_CONFIG_GET", "AI_CONFIG_SET", "AI_TEST", "AI_ANALYZE", "AI_GREETING"].every((t) => bg.includes(`type === '${t}'`)));
  ok('后台 AI 请求有 45s 超时（AbortController）', bg.includes('new AbortController()') && bg.includes('45000') && bg.includes('ctl.abort()'));
  ok('后台识别 401/403/404/429 并返回受控错误码', bg.includes("'ai_auth'") && bg.includes("'ai_not_found'") && bg.includes("'ai_rate_limit'"));
  ok('后台不打印 key / 响应体', !/console\.(log|error|warn)\([^)]*apiKey/.test(bg) && !/console\.(log|error|warn)\([^)]*c\.apiKey/.test(bg));
  ok('后台只在用户发消息时调用 AI（无定时/无自动）', !/setInterval\([^)]*aiChat/.test(bg) && !/setTimeout\([^)]*aiChat/.test(bg));

  const side = readFileSync(join(root, 'extension', 'sidepanel.js'), 'utf8');
  ok('侧栏只在两个按钮处理器里发起 AI 调用', (side.match(/type: 'AI_ANALYZE'/g) || []).length === 1 && (side.match(/type: 'AI_GREETING'/g) || []).length === 1);
  const analyzeIdx = side.indexOf("type: 'AI_ANALYZE'");
  ok('AI 分析位于 aiAnalyzeBtn 点击处理器内', analyzeIdx > side.indexOf("el.aiAnalyzeBtn.addEventListener('click'") && analyzeIdx < side.indexOf("el.aiGreetingBtn.addEventListener('click'"));
  ok('侧栏按配置域名申请可选主机权限', side.includes('chrome.permissions.request') && side.includes('origin + \'/*\''));
  ok('侧栏提示 AI 仅发送岗位/资料字段且 key 只存本机', html.includes('不发送整页 HTML') && html.includes('Key 只存本机'));
  ok('AI 分析按钮在侧栏存在', html.includes('id="aiAnalyzeBtn"') && html.includes('id="aiGreetingBtn"') && html.includes('id="aiDetails"'));
}

console.log(`\n[扩展 AI 分析回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：AI 配置 / Skill prompt / 响应解析与校验 / 权限与版本口径');
