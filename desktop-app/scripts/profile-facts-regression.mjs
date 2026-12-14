// profile-facts-regression.mjs —— 画像「客观事实」抽取回归断言
//
// 为什么需要它：hardConstraints.degree 与 facts.skills 都是**下游判定依据**，
// 抽错不是「展示不好看」，而是行为错误：
//   · 学历判高 → 「学历不足」硬约束永久失效，硕士要求的岗位也不再被拦；
//   · 技能漏项 → 技能维度匹配与推荐方向失真（GoFrame 认不出 Go、ES 全称认不出）。
// 本脚本重点锁三件事：
//   · 机构名里的学历词（「研究生实验室」「博士团队」）不是本人学历；
//   · 真实学历仍按最高档抽取（本科 / 硕士 / 大专 / 博士）；
//   · 技术栈别名要认出（GoFrame → Go、Elasticsearch / 「ES 索引」→ ES），且不凭空造技能。
//
// 用法：node scripts/profile-facts-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function eq(name, actual, expected) {
  if (Object.is(actual, expected)) { pass += 1; return; }
  fails.push(`${name}  → actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-facts-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: "export { buildLocalProfile } from './src/lib/bossclaw/profile.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const { buildLocalProfile } = require(outfile);
  const degreeOf = (text) => buildLocalProfile(text).hardConstraints.degree;
  const skillsOf = (text) => buildLocalProfile(text).facts.skills;

  // ===== A. 机构名不是学历 =====
  const labName = [
    '某某 全栈工程师',
    '聊城大学东昌学院',
    '本科/计算机科学与技术',
    '某某信息技术有限公司 研发组长 2026/03 - 至今',
    '负责物联网卡管理平台的研发交付与技术决策，带 7 人研发组，向上对研发经理汇报。',
    '聊城大学研究生实验室 后端开发 2025/03 - 2026/02',
    '负责开发测试环境搭建、服务部署、功能测试及日常运维，参与后端业务模块开发。',
  ].join('\n');
  eq('「研究生实验室」+ 本科 → 本科', degreeOf(labName), '本科');
  eq('「博士团队」+ 本科 → 本科',
    degreeOf('某某大学 本科/软件工程\n某某科技有限公司 后端开发 2023/03 - 2025/03\n负责服务端接口开发与数据库设计，参与博士团队科研平台建设。'), '本科');
  eq('「硕士课题组」+ 本科 → 本科',
    degreeOf('某某学院 本科/计算机科学与技术\n某某科技有限公司 测试工程师 2023/03 - 2025/03\n负责功能测试与自动化用例编写，配合硕士课题组联调。'), '本科');

  // ===== B. 真实学历按最高档 =====
  eq('硕士研究生 → 硕士',
    degreeOf('某某大学 硕士研究生/计算机科学与技术\n某某科技有限公司 后端开发 2023/07 - 2025/06\n负责服务端接口开发与数据库设计、性能优化。'), '硕士');
  eq('专科 → 大专',
    degreeOf('某某学院 专科/软件技术\n某某信息技术有限公司 测试工程师 2024/03 - 2025/05\n负责功能测试、用例编写与缺陷跟踪。'), '大专');
  eq('博士 → 博士',
    degreeOf('某某大学 博士/材料科学\n某研究院 研究员 2024/09 - 2025/10\n负责实验设计与数据分析、论文撰写。'), '博士');

  // ===== C. 技术栈别名 =====
  const stack = skillsOf([
    '某某大学 本科/计算机科学与技术',
    '某某科技有限公司 后端开发 2024/03 - 至今',
    '使用 GoFrame 搭建后端服务，把 6 类列表的 MySQL 分页检索迁移为 Elasticsearch 检索，',
    '重设 ES 宽表文档结构，消费端用 Lua 原子取件，Redis ZSET 做延迟队列，RabbitMQ 做可靠投递。',
  ].join('\n'));
  for (const name of ['Go', 'Elasticsearch', 'Lua', 'MySQL', 'Redis', 'RabbitMQ']) {
    ok(`技能识别「${name}」`, stack.includes(name), stack.join('/'));
  }
  ok('没写过的技术不出现（React）', !stack.includes('React'), stack.join('/'));
  ok('纯文本「go live」不算 Go 技能',
    !skillsOf('某某大学 本科/市场营销\n某某公司 活动运营 2023/03 - 2025/03\n负责线上活动 go live 排期与复盘，协调设计与研发排期。').includes('Go'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ profile-facts-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ profile-facts-regression: ${pass} 项全部通过`);
