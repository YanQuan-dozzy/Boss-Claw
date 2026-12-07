// liveness-regression.mjs —— 岗位探活（P0-1）回归断言
//
// 为什么需要它：探活是**会直接让人漏掉岗位**的判定，它的两种错法代价完全不对称：
//   · 漏判（把已关闭当在招）→ 多投一次，浪费配额与 Token，可接受；
//   · 误杀（把在招当已关闭）→ 用户永远看不到这个机会，且**没有任何提示**。
// 因此本脚本的重点不是「能不能识别已关闭」，而是「会不会把在招的判死」：
//   - JD 正文里的「上一轮招聘已结束，欢迎投递」这类长句不得命中；
//   - 「招满即止」「长期有效」不得命中；
//   - 403 / 500 / 网络异常 / 未登记平台 / 不认识的 URL 一律放行（fail-open）。
//
// 用法：node scripts/liveness-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-liveness-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { judgeClosedText, judgeLiveness, judgeStoredLiveness, closedSkipPatch, isClosedJob, isJobListUrl, isJobDetailUrl, MAX_SIGNAL_LINE } from './src/lib/bossclaw/liveness.ts';",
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

  // ===== A. 文本证据：该判死的必须判死 =====
  ok('「该职位已关闭」判死', M.judgeClosedText('该职位已关闭').dead);
  ok('「抱歉，职位已关闭」判死（页面横幅常见形态）', M.judgeClosedText('抱歉，职位已关闭').dead);
  ok('「岗位已下线」判死', M.judgeClosedText('岗位已下线').dead);
  ok('「招聘已结束」判死', M.judgeClosedText('招聘已结束').dead);
  ok('「停止招聘」判死', M.judgeClosedText('该企业已停止招聘').dead);
  ok('「已招满」判死', M.judgeClosedText('该岗位已招满').dead);
  ok('「职位不存在」判死', M.judgeClosedText('该职位不存在').dead);
  ok('多行文本里任意一行命中即判死', M.judgeClosedText('某科技\n前端开发工程师\n该职位已关闭\n返回首页').dead);
  ok('判定理由带上原文（便于用户复核）', String(M.judgeClosedText('该职位已关闭').reason).includes('该职位已关闭'));

  // ===== B. 文本证据：绝不能误杀（本脚本的核心）=====
  ok('「招满即止」不算关闭（JD 里的常用表述）', !M.judgeClosedText('招满即止').dead);
  ok('「长期有效」不算关闭', !M.judgeClosedText('长期有效').dead);
  ok('「活动已结束」不命中（限定招聘/投递/招募语境）', !M.judgeClosedText('活动已结束').dead);
  ok('长句里出现「招聘已结束」不判死（散文不是 UI 文案）',
    !M.judgeClosedText('本项目上一轮的校园招聘已结束，欢迎关注后续的下一轮招聘计划并提前准备材料').dead);
  ok('正常 JD 行不判死', !M.judgeClosedText('任职要求：五年以上前端开发经验，熟悉 React 与 TypeScript').dead);
  ok('空文本放行', !M.judgeClosedText('').dead);
  ok('null / undefined 放行', !M.judgeClosedText(null).dead && !M.judgeClosedText(undefined).dead);
  ok('短行上限是导出的常量（防后人硬编码）', M.MAX_SIGNAL_LINE > 0 && M.MAX_SIGNAL_LINE <= 40);

  // ===== C. HTTP 证据 =====
  ok('404 判死', M.judgeLiveness({ httpStatus: 404 }).dead);
  ok('410 判死', M.judgeLiveness({ httpStatus: 410 }).dead);
  ok('500 放行（可能是临时故障）', !M.judgeLiveness({ httpStatus: 500 }).dead);
  ok('403 放行（可能是风控，不是关闭）', !M.judgeLiveness({ httpStatus: 403 }).dead);
  ok('429 放行（限流不是关闭）', !M.judgeLiveness({ httpStatus: 429 }).dead);
  ok('未给状态码放行', !M.judgeLiveness({}).dead);

  // ===== D. 跳转证据 =====
  const bossDetail = 'https://www.zhipin.com/job_detail/abc123.html';
  ok('BOSS 详情页 → 列表页：判死',
    M.judgeLiveness({ url: bossDetail, finalUrl: 'https://www.zhipin.com/web/geek/job?query=x', platform: 'boss' }).dead);
  ok('BOSS 详情页 → 登录页：放行（未登录不等于关闭）',
    !M.judgeLiveness({ url: bossDetail, finalUrl: 'https://www.zhipin.com/web/user/?ka=header-login', platform: 'boss' }).dead);
  ok('详情页 → 另一个详情页：放行',
    !M.judgeLiveness({ url: bossDetail, finalUrl: 'https://www.zhipin.com/job_detail/xyz789.html', platform: 'boss' }).dead);
  ok('未登记平台不做跳转判死',
    !M.judgeLiveness({ url: 'https://unknown.example/job/1', finalUrl: 'https://unknown.example/list', platform: 'unknown' }).dead);
  ok('URL 相同不判死', !M.judgeLiveness({ url: bossDetail, finalUrl: bossDetail, platform: 'boss' }).dead);
  ok('猎聘详情 → 猎聘列表：判死',
    M.judgeLiveness({ url: 'https://www.liepin.com/job/1970000000.shtml', finalUrl: 'https://www.liepin.com/zhaopin/?key=x', platform: 'liepin' }).dead);

  // ===== E. 已入库岗位的本地探活：不读 JD 正文 =====
  ok('标题带「（已关闭）」判死', M.judgeStoredLiveness({ title: '前端开发工程师（已关闭）', platform: 'boss' }).dead);
  ok('卡片文本命中判死', M.judgeStoredLiveness({ title: '前端开发', cardText: '该职位已关闭', platform: 'boss' }).dead);
  ok('**只看标题与卡片文本：JD 正文里的关闭文案不得导致判死**',
    !M.judgeStoredLiveness({ title: '前端开发', cardText: '20-30K', description: '该职位已关闭', platform: 'boss' }).dead);
  ok('正常岗位放行', !M.judgeStoredLiveness({ title: '前端开发', cardText: '20-30K·14薪 北京', platform: 'boss' }).dead);
  ok('空岗位放行', !M.judgeStoredLiveness(null).dead);

  // ===== F. 判死收口口径 =====
  const NOW = new Date('2026-12-01T10:00:00+08:00').getTime();
  const patch = M.closedSkipPatch({ dead: true, reason: '页面提示「该职位已关闭」', signal: 'text', evidence: '该职位已关闭' }, NOW);
  eq('判死收口：status = skipped（不是 failed）', patch.status, 'skipped');
  eq('判死收口：记录判定时间', patch.closedDetectedAt, NOW);
  eq('判死收口：记录判定理由', patch.closedReason, '页面提示「该职位已关闭」');
  eq('判死收口：error 与理由同源', patch.error, patch.closedReason);
  const fallbackPatch = M.closedSkipPatch({ dead: true, reason: '', signal: null, evidence: '' }, NOW);
  ok('判死收口：理由缺失也有兜底文案', String(fallbackPatch.closedReason || '').length > 0);
  ok('isClosedJob：有判定时间即为已关闭', M.isClosedJob({ closedDetectedAt: NOW }));
  ok('isClosedJob：字段缺失不算已关闭', !M.isClosedJob({}));
  ok('isClosedJob：脏值不算已关闭', !M.isClosedJob({ closedDetectedAt: 'x' }));

  // ===== G. URL 判定（窄匹配，认不出就不判死）=====
  ok('BOSS 详情 URL 识别', M.isJobDetailUrl('https://www.zhipin.com/job_detail/abc.html', 'boss'));
  ok('BOSS 列表 URL 识别', M.isJobListUrl('https://www.zhipin.com/web/geek/job?query=x', 'boss'));
  ok('智联列表 URL 识别', M.isJobListUrl('https://www.zhaopin.com/sou/jl530/p1?kw=x', 'zhaopin'));
  ok('未登记平台 URL 一律不识别', !M.isJobListUrl('https://example.com/zhaopin/', 'unknown'));
  ok('空 URL 不识别', !M.isJobListUrl('', 'boss') && !M.isJobDetailUrl(null, 'boss'));

  // ===== H. 源码结构守卫（接线被删掉时必须报错）=====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const wb = read('src/pages/Workbench.tsx');
  const typesSrc = read('src/lib/bossclaw/types.ts');
  ok('类型：PendingItem 增加 closedDetectedAt', /closedDetectedAt\?:\s*number/.test(typesSrc));
  ok('类型：PendingItem 增加 closedReason', /closedReason\?:\s*string/.test(typesSrc));
  ok('工作台：出队前置探活已接线', /judgeStoredLiveness\(/.test(wb));
  ok('工作台：判死走 skipClosedJob（统一收口）', /skipClosedJob\(/.test(wb) && /closedSkipPatch\(/.test(wb));
  ok('工作台：投递页就绪后有真实页面探针', /probeTabLiveness\(/.test(wb));
  ok('工作台：探针命中后以上 closed 终态收口', /settle\('closed'/.test(wb));
  ok('工作台：探针失败 fail-open（超时常量存在）', /LIVENESS_PROBE_TIMEOUT_MS/.test(wb));
  ok('工作台：卡片用「已关闭」中立标签（不是「失败」）', /isClosedJob\(p\)/.test(wb) && wb.includes('已关闭'));
  ok('工作台：人工重置会清掉判死标记（否则重试必再判死一次）',
    /closedDetectedAt:\s*undefined/.test(wb) && /closedReason:\s*undefined/.test(wb));
  ok('liveness.ts 明确写了 fail-open 口径（防后人改成严格模式）',
    read('src/lib/bossclaw/liveness.ts').includes('fail-open'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ liveness-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ liveness-regression: ${pass} 项全部通过`);
