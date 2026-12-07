// job-nature-filter-regression.mjs —— 岗位性质确定性过滤（P2-2）回归断言
//
// 为什么需要它：这两条过滤都是「默认关闭」的硬跳过，一旦误伤，用户**看不到那个岗位**且不会有二次提示。
// 所以本脚本的重点同样是「不许误杀」：
//   · 「非外包 / 无需驻场 / 不接受外包」必须放行；
//   · 甲方岗位（「负责外包供应商管理」）里的裸「外包」不算证据；
//   · **未写明工作制度 ≠ 单休**，选了「只看双休」也必须放行；
//   · 长句散文里的关键词不参与判定（与岗位置死判定同一护栏）。
//
// 用法：node scripts/job-nature-filter-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-nature-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { detectOutsourcing, checkJobNature, REST_FILTER_OPTIONS } from './src/lib/bossclaw/jobNatureFilter.ts';",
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
  const job = (extra = {}) => ({ title: '前端开发工程师', company: '某某科技', ...extra });

  // ===== A. 外包 / 驻场：该判的必须判 =====
  ok('标题含「外包」→ 命中', M.detectOutsourcing(job({ title: 'Java 开发（外包岗）' })).hit);
  ok('公司名含「人力外包」→ 命中', M.detectOutsourcing(job({ company: '某某人力外包有限公司' })).hit);
  ok('标题含「驻场」→ 命中', M.detectOutsourcing(job({ title: '驻场开发工程师' })).hit);
  ok('JD 短语「本岗位为外包岗位」→ 命中',
    M.detectOutsourcing(job({ description: '本岗位为外包岗位，需与甲方对接' })).hit);
  ok('JD 短语「长期驻场办公」→ 命中', M.detectOutsourcing(job({ cardText: '长期驻场办公' })).hit);
  ok('JD 短语「劳务派遣」→ 命中', M.detectOutsourcing(job({ description: '用工形式：劳务派遣' })).hit);
  ok('福利标签含「驻场」→ 命中', M.detectOutsourcing(job({ welfare: ['驻场', '五险一金'] })).hit);
  ok('命中时给出原文依据', String(M.detectOutsourcing(job({ title: '驻场开发工程师' })).evidence).length > 0);

  // ===== B. 绝不误杀 =====
  ok('「非外包岗位」→ 不命中', !M.detectOutsourcing(job({ title: '前端开发（非外包岗位）' })).hit);
  ok('「无需驻场」→ 不命中', !M.detectOutsourcing(job({ title: '后端开发（无需驻场）' })).hit);
  ok('「不接受外包」→ 不命中', !M.detectOutsourcing(job({ description: '本岗位不接受外包人员' })).hit);
  ok('甲方岗位「负责外包供应商管理」→ 不命中（裸「外包」不是证据）',
    !M.detectOutsourcing(job({ description: '负责外包供应商管理，协调交付进度' })).hit);
  const longLine = '本岗位为外包岗位' + '，负责与甲方对接需求并协调内部资源完成交付与验收的完整流程管理以及团队日常建设与人才培养工作'.repeat(2);
  ok('长句散文里出现「外包岗位」→ 不命中（>60 字不参与判定）', !M.detectOutsourcing(job({ description: longLine })).hit);
  ok('普通岗位 → 不命中', !M.detectOutsourcing(job({ description: '负责后台系统开发，使用 React 与 TypeScript' })).hit);
  ok('空岗位 → 不命中', !M.detectOutsourcing(null).hit);

  // ===== C. 工作制度（复用 workSchedule，未说明一律放行）=====
  const onlyDouble = { restFilter: 'only_double' };
  const excludeSingle = { restFilter: 'exclude_single' };
  ok('未说明制度 + 只看双休 → 放行（未说明 ≠ 单休）',
    !M.checkJobNature(job({ cardText: '20-30K' }), onlyDouble).excluded);
  ok('「单休」+ 排除单休 → 排除',
    M.checkJobNature(job({ cardText: '单休，早九晚六' }), excludeSingle).excluded);
  ok('「大小周」+ 排除单休 → 放行（大小周不算单休）',
    !M.checkJobNature(job({ cardText: '大小周' }), excludeSingle).excluded);
  ok('「大小周」+ 只看双休 → 排除',
    M.checkJobNature(job({ cardText: '大小周' }), onlyDouble).excluded);
  ok('「周末双休」+ 只看双休 → 放行',
    !M.checkJobNature(job({ welfare: ['周末双休'] }), onlyDouble).excluded);
  ok('「月休 4 天」（折算 6 天/周）+ 排除单休 → 排除',
    M.checkJobNature(job({ description: '月休 4 天' }), excludeSingle).excluded);
  ok('不限（any）→ 从不因制度排除',
    !M.checkJobNature(job({ cardText: '单休' }), { restFilter: 'any' }).excluded);
  ok('缺字段（旧配置）→ 按不限处理', !M.checkJobNature(job({ cardText: '单休' }), {}).excluded);
  ok('排除时给出制度与依据', (() => {
    const r = M.checkJobNature(job({ cardText: '单休' }), excludeSingle);
    return r.reason.includes('单休') && r.evidence.length > 0;
  })());

  // ===== D. 开关与组合 =====
  ok('未开启外包过滤 → 外包岗放行', !M.checkJobNature(job({ title: '驻场开发工程师' }), {}).excluded);
  ok('开启外包过滤 → 外包岗排除',
    M.checkJobNature(job({ title: '驻场开发工程师' }), { excludeOutsourcing: true }).excluded);
  const both = M.checkJobNature(job({ title: '驻场开发工程师', cardText: '单休' }), { excludeOutsourcing: true, restFilter: 'exclude_single' });
  ok('两条都命中时先报外包（原因更明确）', both.excluded && both.reason.includes('外包'));
  ok('排除时 reason 非空且含命中关键词', (() => {
    const r = M.checkJobNature(job({ title: '驻场开发工程师' }), { excludeOutsourcing: true });
    return r.reason.length > 8 && r.evidence.length > 0;
  })());
  ok('放行时 reason / evidence 均为空', (() => {
    const r = M.checkJobNature(job(), {});
    return !r.excluded && r.reason === '' && r.evidence === '';
  })());

  // ===== E. 选项文案 =====
  eq('三个口径齐全（any / exclude_single / only_double）',
    M.REST_FILTER_OPTIONS.map((o) => o.value).join(','), 'any,exclude_single,only_double');
  ok('每个口径都有中文标签与说明', M.REST_FILTER_OPTIONS.every((o) => o.label && o.hint));
  ok('「只看双休」的说明写明未说明制度会放行',
    M.REST_FILTER_OPTIONS.find((o) => o.value === 'only_double').hint.includes('未写明'));

  // ===== F. 结构守卫 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const src = read('src/lib/bossclaw/jobNatureFilter.ts');
  ok('复用 workSchedule 的工作制度判定（禁另写一套正则）', /from '\.\/workSchedule'/.test(src) && /detectWorkSchedule\(/.test(src));
  ok('零 Token：不引用 llm', !/from '\.\/llm'|callModel/.test(src));
  ok('不引用 store / 持久化', !/useDataStore|persistSafe|electronApi/.test(src));
  const wb = read('src/pages/Workbench.tsx');
  ok('工作台两处入口都接线（加入任务 + 采集入库）', (wb.match(/checkJobNature\(/g) || []).length >= 2);
  const settings = read('src/pages/Settings.tsx');
  ok('设置页有外包开关', /excludeOutsourcing/.test(settings) && /REST_FILTER_OPTIONS/.test(settings));
  const defaults = read('src/lib/bossclaw/defaults.ts');
  ok('默认关闭外包过滤', /excludeOutsourcing:\s*false/.test(defaults));
  ok('默认工作制度不限', /restFilter:\s*'any'/.test(defaults));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ job-nature-filter-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ job-nature-filter-regression: ${pass} 项全部通过`);
