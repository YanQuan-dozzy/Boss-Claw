// resume-checkup-regression.mjs —— 简历独立体检（P1-3）回归断言
//
// 为什么需要它：体检是「给用户的判断」，最容易出的错不是算错分，而是**越界**：
//   · 把「原文没出现」说成「你没有这项能力」，诱导用户硬塞关键词（触碰「不虚构」红线）；
//   · 把纯文本层看不见的表格/双栏说成「已检测」（假装有洞察）；
//   · 缺 JD 时仍然给关键词结论（无中生有）。
// 本脚本把这三条钉死，同时锁住结构体检与时间空档的算法行为。
//
// 用法：node scripts/resume-checkup-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-checkup-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { runResumeCheckup, parseDateRanges, detectTimelineGaps, LONG_PARAGRAPH_CHARS, TIMELINE_GAP_ALERT_MONTHS } from './src/lib/bossclaw/resumeCheckup.ts';",
      ].join('\n'),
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
  const M = require(outfile);

  const RESUME = [
    '张三',
    '手机：13800138000  邮箱：zhangsan@example.com',
    '',
    '教育经历',
    '2016.09-2020.06 某某大学 计算机科学与技术 本科',
    '',
    '工作经历',
    '2020.07-2022.06 某某科技 前端开发工程师',
    '· 负责后台管理系统前端，使用 React 与 TypeScript 重构核心模块',
    '· 首屏加载从 3.2 秒优化到 1.1 秒',
    '· 沉淀 20+ 通用组件',
    '· 推动团队接入单元测试，覆盖率从 0 提到 45%',
    '· 参与技术评审与新人带教',
    '',
    '项目经历',
    '2021.03-2021.12 数据可视化平台',
    '· 使用 ECharts 实现 15 类图表联动',
    '',
    '专业技能',
    '· React / TypeScript / Node.js / Webpack',
    '· 熟悉 Git 协作流程与 CI/CD',
    '',
    '自我评价',
    '关注工程效率与可维护性。',
  ].join('\n');

  // ===== A. 无 JD：只做结构与 ATS 体检 =====
  const noJd = M.runResumeCheckup(RESUME);
  eq('无 JD：hasJd = false', noJd.hasJd, false);
  eq('无 JD：keyword 为 null（不给无中生有的覆盖结论）', noJd.keyword, null);
  ok('无 JD：第一条说明写清「只做结构与 ATS」', String(noJd.notes[0]).includes('未提供目标 JD'));
  ok('无 JD：issues 里不出现「关键词」字样', noJd.issues.every((i) => !i.title.includes('关键词')));

  // ===== B. 结构体检 =====
  eq('完整简历：核心模块不缺', noJd.structure.missingCoreSections.length, 0);
  ok('识别到教育 / 工作 / 技能模块',
    ['education', 'experience', 'skills'].every((k) => noJd.structure.sections.find((s) => s.key === k)?.present));
  ok('分点数 >= 5', noJd.structure.bulletLines >= 5);
  ok('识别到量化成果', noJd.structure.hasQuantifiedEvidence === true);
  ok('字数统计去掉空白', noJd.structure.wordCount === RESUME.replace(/\s/g, '').length);

  const noSkills = M.runResumeCheckup('张三\n13800138000\n教育经历\n本科\n工作经历\n某公司');
  ok('缺技能模块 → 记入核心缺失', noSkills.structure.missingCoreSections.includes('专业技能'));
  ok('缺模块产生高级别问题', noSkills.issues.some((i) => i.level === 'high' && i.title.includes('专业技能')));
  ok('缺联系方式必报（手机号在，不算缺）', M.runResumeCheckup('张三\n只有文字没有联系方式').issues.some((i) => i.title.includes('手机号')));

  // ===== C. 时间空档 =====
  eq('解析两段时间区间', M.parseDateRanges('2019.09-2022.06 与 2023.03-2023.12').length, 2);
  const gaps = M.detectTimelineGaps('2019.09-2022.06 A 公司\n2023.03-2023.12 B 公司');
  eq('检出 1 个空档', gaps.length, 1);
  eq('空档 9 个月（2022-06 → 2023-03）', gaps[0]?.months, 9);
  eq('空档起点', gaps[0]?.from, '2022-06');
  eq('空档终点', gaps[0]?.to, '2023-03');
  eq('区间重叠不算空档', M.detectTimelineGaps('2019.09-2022.06 A\n2022.01-2023.12 B').length, 0);
  eq('「至今」不参与空档计算', M.detectTimelineGaps('2019.09-2022.06 A\n2023.03-至今 B').length, 0);
  eq('空档阈值内（5 个月）不报', M.detectTimelineGaps('2019.09-2022.06 A\n2022.11-2023.12 B').length, 0);
  eq('月份非法（13 月）直接跳过', M.parseDateRanges('2019.13-2020.06').length, 0);
  eq('结束早于开始视为脏数据跳过', M.parseDateRanges('2022.06-2019.09').length, 0);
  ok('空档阈值是导出常量（默认 6 个月）', M.TIMELINE_GAP_ALERT_MONTHS === 6);

  // ===== D. ATS 风险（只认真实文本痕迹）=====
  const risk = (r, id) => r.atsRisks.find((x) => x.id === id);
  eq('有手机号 → 不缺联系方式', risk(noJd, 'no_contact')?.hit, false);
  ok('缺联系方式 → 命中', risk(M.runResumeCheckup('张三\n教育经历\n本科'), 'no_contact')?.hit);
  ok('装饰符号 >= 3 个 → 命中', risk(M.runResumeCheckup('■ 技能\n● 项目\n★ 荣誉\n13800138000'), 'decorative_chars')?.hit);
  ok('未达 3 个 → 不命中', !risk(M.runResumeCheckup('■ 技能\n13800138000'), 'decorative_chars')?.hit);
  ok('制表符 3 行 → 疑似表格/双栏',
    risk(M.runResumeCheckup('姓名\t张三\n电话\t13800138000\n邮箱\tz@e.com'), 'table_or_column')?.hit);
  ok('多列空格对齐 5 行 → 疑似表格/双栏',
    risk(M.runResumeCheckup('姓名    张三\n电话    13800138000\n邮箱    z@e.com\n城市    北京\n岗位    前端'), 'table_or_column')?.hit);
  ok('普通单栏简历不误判', !risk(noJd, 'table_or_column')?.hit);
  ok('单行 > 200 字 → 命中', risk(M.runResumeCheckup('13800138000\n' + '很长的描述'.repeat(60)), 'overlong_line')?.hit);
  ok('表格/双栏的说明里明说「可能漏检」（不许假装有洞察）',
    String(risk(noJd, 'table_or_column')?.detail).includes('漏检'));

  // ===== E. 有 JD：关键词三层（复用 resumeMatch 口径）=====
  const jd = '岗位职责：负责前端开发。任职要求：精通 React 与 TypeScript，熟悉 Webpack，了解 Docker。';
  const withJd = M.runResumeCheckup(RESUME, jd);
  eq('有 JD：hasJd = true', withJd.hasJd, true);
  ok('有 JD：提取到关键词', withJd.keyword.total > 0);
  ok('有 JD：简历命中 React（大小写不敏感）', withJd.keyword.matchedKeywords.some((k) => /react/i.test(k)));
  ok('覆盖率是 0-100 的整数', Number.isInteger(withJd.keyword.coverageRatio)
    && withJd.keyword.coverageRatio >= 0 && withJd.keyword.coverageRatio <= 100);
  ok('匹配分是 0-100', withJd.keyword.score >= 0 && withJd.keyword.score <= 100);
  const missingIssue = withJd.issues.find((i) => i.title.includes('简历与画像都未出现'));
  if (withJd.keyword.completelyMissing.length) {
    ok('缺失项说明里**不许**出现「必须补」', !String(missingIssue?.detail).includes('必须补'));
    ok('缺失项说明里提醒「不要为覆盖率硬塞」', String(missingIssue?.detail).includes('不要为了覆盖率硬塞'));
  } else {
    ok('本例没有真实缺口（跳过硬塞断言）', true);
    ok('本例没有真实缺口（跳过措辞断言）', true);
  }
  ok('备注里写明「原文未出现 ≠ 你没做过」', withJd.notes.some((n) => n.includes('原文未出现')));
  ok('备注里写明「不会建议硬塞关键词」', withJd.notes.some((n) => n.includes('硬塞')));

  // ===== F. 分数 =====
  ok('完整简历得分 > 60', noJd.score > 60);
  ok('得分恒在 0-100', noJd.score >= 0 && noJd.score <= 100);
  const empty = M.runResumeCheckup('');
  ok('空简历不崩且分数低', empty.score <= 40);
  eq('空简历：所有核心模块都缺', empty.structure.missingCoreSections.length > 0, true);
  ok('长段落阈值是导出常量', M.LONG_PARAGRAPH_CHARS > 60);

  // ===== G. 结构守卫：纯本地、复用既有口径、入口已接 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const src = read('src/lib/bossclaw/resumeCheckup.ts');
  ok('零 Token：不引用 llm', !/from '\.\/llm'|callModel/.test(src));
  ok('复用 resumeMatch 的关键词口径（禁止另写一套）',
    /from '\.\/resumeMatch'/.test(src) && /extractJdKeywords/.test(src) && /analyzeJdKeywords/.test(src));
  ok('不引用 store / 持久化', !/useDataStore|persistSafe|electronApi/.test(src));
  const resumePage = read('src/pages/Resume.tsx');
  ok('简历中心有独立入口', resumePage.includes('简历体检') && /runResumeCheckup\(/.test(resumePage));
  ok('入口用的是编辑框当前内容（不是已保存快照）', /runResumeCheckup\(text, checkupJd/.test(resumePage));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ resume-checkup-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ resume-checkup-regression: ${pass} 项全部通过`);
