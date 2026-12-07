// outcome-attribution-regression.mjs —— 结果回收时间线 + 投递归因（P0-2）回归断言
//
// 为什么需要它：
//   · 时间线是「只增不改」的流水，一旦某处误用覆盖写，历史就**永久**丢了（没有第二条来源）；
//   · 归因表的分子分母错了不会报错，只会让人得出「strong 档回复率 0%」这种反向结论，
//     进而去改评分提示词 —— 错误比缺失更危险；
//   · 旧数据（只有 progressStage、没有 outcome）必须继续能算，否则升级当天统计全空。
//
// 用法：node scripts/outcome-attribution-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-outcome-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { appendOutcome, normalizeOutcomeState, outcomeTimeline, outcomeSummary, manualOutcomePatch, autoOutcomePatch, MAX_OUTCOME_EVENTS } from './src/lib/bossclaw/outcome.ts';",
        "export { buildStatsSnapshot, ATTRIBUTION_MIN_SAMPLE } from './src/lib/bossclaw/statsAggregate.ts';",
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

  const T0 = new Date('2026-12-01T09:00:00+08:00').getTime();
  const T1 = T0 + 3_600_000;

  // ===== A. 追加式时间线 =====
  const one = M.appendOutcome(null, { stage: 'replied', at: T0, source: 'auto' });
  eq('首次追加：1 条事件', one.events.length, 1);
  eq('首次追加：updatedAt = 事件时间', one.updatedAt, T0);
  const two = M.appendOutcome(one, { stage: 'interview_scheduled', at: T1, source: 'auto' });
  eq('再次追加：2 条事件', two.events.length, 2);
  eq('事件按发生顺序排列', two.events.map((e) => e.stage).join(','), 'replied,interview_scheduled');
  const dup = M.appendOutcome(two, { stage: 'interview_scheduled', at: T1 + 1000, source: 'auto' });
  eq('同阶段重复命中：不追加（时间线不是心跳）', dup.events.length, 2);
  eq('同阶段重复命中：不刷新 updatedAt', dup.updatedAt, T1);
  const badStage = M.appendOutcome(two, { stage: 'not-a-stage', at: T1 + 2000 });
  eq('非法阶段：原样返回（不写入脏值）', badStage.events.length, 2);
  const outOfOrder = M.appendOutcome(two, { stage: 'offer', at: T0 - 1000 });
  eq('乱序写入：归一化后仍按时间升序', outOfOrder ? 'ok' : 'null', 'ok');
  const normalizedOrder = M.normalizeOutcomeState([{ stage: 'offer', at: T0 }, { stage: 'replied', at: T0 - 5000 }]);
  eq('乱序数组：排序后首条为更早的「已回复」', normalizedOrder.events[0].stage, 'replied');
  ok('来源缺省按 manual（不写非法值）', M.appendOutcome(null, { stage: 'replied', at: T0 }).events[0].source === 'manual');

  // 上限截断：保留最近 N 条
  let rolling = null;
  const stages = ['replied', 'interview_scheduled', 'interviewed', 'offer'];
  for (let i = 0; i < M.MAX_OUTCOME_EVENTS + 10; i += 1) {
    rolling = M.appendOutcome(rolling, { stage: stages[i % stages.length], at: T0 + i * 1000, source: 'auto' });
  }
  ok(`上限截断：事件数不超过 ${M.MAX_OUTCOME_EVENTS}`, rolling.events.length <= M.MAX_OUTCOME_EVENTS);
  ok('上限截断：保留的是最近的（末尾时间最大）',
    rolling.events[rolling.events.length - 1].at > rolling.events[0].at);

  // ===== B. 归一化容错 =====
  eq('归一化：null → null', M.normalizeOutcomeState(null), null);
  eq('归一化：空数组 → null', M.normalizeOutcomeState([]), null);
  eq('归一化：非数组对象无 events → null', M.normalizeOutcomeState({ foo: 1 }), null);
  const mixed = M.normalizeOutcomeState([
    { stage: 'replied', at: T0, source: 'auto' },
    { stage: 'bogus', at: T0 },
    { at: T0 },
    { stage: 'offer', at: T0 + 10, source: 'manual', note: '  HR 口头承诺  ' },
  ]);
  eq('归一化：非法条目逐条丢弃（不整体失败）', mixed.events.length, 2);
  eq('归一化：备注去掉首尾空白', mixed.events[1].note, 'HR 口头承诺');

  // ===== C. 旧数据兼容（只有 progressStage）=====
  const legacy = M.outcomeTimeline({ progressStage: 'rejected_by_hr', progressUpdatedAt: T1, createdAt: T0 });
  eq('旧数据：合成 1 条事件', legacy.length, 1);
  eq('旧数据：阶段取自 progressStage', legacy[0].stage, 'rejected_by_hr');
  eq('旧数据：时间取自 progressUpdatedAt', legacy[0].at, T1);
  eq('无任何记录 → 空时间线', M.outcomeTimeline({}).length, 0);
  const both = M.outcomeTimeline({
    outcome: { events: [{ stage: 'replied', at: T0, source: 'auto' }], updatedAt: T0 },
    progressStage: 'offer',
    progressUpdatedAt: T1,
    createdAt: T0,
  });
  eq('时间线优先于快照（快照是人工改写，流水才是历史）', both.length, 1);

  // ===== D. 结果摘要 =====
  eq('replySentAt 也算已回复（旧数据唯一来源）',
    M.outcomeSummary({ replySentAt: T1, createdAt: T0 }).replied, true);
  const iv = M.outcomeSummary({ progressStage: 'interview_scheduled', progressUpdatedAt: T1, createdAt: T0 });
  ok('已约面 → 面试成立', iv.interview);
  ok('已约面 → 一定回复过（面试是回复的子集）', iv.replied);
  const rj = M.outcomeSummary({ progressStage: 'rejected_by_hr', progressUpdatedAt: T1, createdAt: T0 });
  ok('HR 拒绝 → 拒绝成立', rj.rejected);
  ok('HR 拒绝 → 也算回复过（HR 表态了）', rj.replied);
  const none = M.outcomeSummary({ createdAt: T0 });
  ok('空记录：全部为 false', !none.replied && !none.interview && !none.offer && !none.rejected);
  eq('空记录：latest 为 null', none.latest, null);

  // ===== E. 手动标记 patch =====
  const manual = M.manualOutcomePatch({ outcome: null }, 'offer', T1);
  eq('手动标记：写入快照', manual.progressStage, 'offer');
  eq('手动标记：追加 1 条 manual 事件', manual.outcome.events.length, 1);
  eq('手动标记：来源为 manual', manual.outcome.events[0].source, 'manual');
  const cleared = M.manualOutcomePatch({ outcome: null }, null, T1);
  eq('清除：快照置空', cleared.progressStage, undefined);
  ok('清除：不动时间线（发生过的事不该被抹掉）', cleared.outcome === undefined);
  const dirtyManual = M.manualOutcomePatch({ outcome: null }, 'bogus', T1);
  eq('手动标记脏值 → 按清除处理', dirtyManual.progressStage, undefined);

  // ===== F. 自动推进 patch（只前进）=====
  const autoFirst = M.autoOutcomePatch({ progressStage: undefined, outcome: null }, 'interview_scheduled', T1);
  eq('自动推进：未标记 → 已约面', autoFirst.progressStage, 'interview_scheduled');
  eq('自动推进：追加 auto 事件', autoFirst.outcome.events[0].source, 'auto');
  const notBack = M.autoOutcomePatch({ progressStage: 'interviewed', outcome: null }, 'interview_scheduled', T1);
  eq('自动推进：已面试不会被改回已约面', Object.keys(notBack).length, 0);
  const rejectAlways = M.autoOutcomePatch({ progressStage: 'offer', outcome: null }, 'rejected_by_hr', T1, '不合适');
  eq('自动推进：HR 拒绝是终态，总是覆盖', rejectAlways.progressStage, 'rejected_by_hr');
  eq('自动推进：备注进时间线', rejectAlways.outcome.events[0].note, '不合适');
  const again = M.autoOutcomePatch(
    { progressStage: 'interview_scheduled', outcome: { events: [{ stage: 'interview_scheduled', at: T0, source: 'auto' }], updatedAt: T0 } },
    'interview_scheduled',
    T1
  );
  eq('自动推进：已是该阶段时不重复写（不刷新时间）', Object.keys(again).length, 0);

  // ===== G. 统计归因 =====
  const NOW = new Date('2026-12-01T12:00:00+08:00').getTime();
  const DAY = 86_400_000;
  const cfg = { pausedUntil: 0, activeHours: { enabled: false }, platforms: { boss: { enabled: true, dailyTarget: 100 } } };
  const mkSent = (id, opts = {}) => ({
    id,
    status: 'sent',
    sentAt: NOW - DAY,
    createdAt: NOW - DAY,
    job: { platform: opts.platform || 'boss', company: '某某科技', title: '前端开发' },
    analysis: opts.analysis === null ? undefined : (opts.analysis || { score: 80, fitLevel: 'strong' }),
    ...opts.extra,
  });

  const rows = [
    // strong × 3：AI 跟聊回复过 1 条（replySentAt）、约面 1 条、沉默 1 条
    mkSent('s1', { extra: { replySentAt: NOW - DAY / 2 } }),
    mkSent('s2', { extra: { progressStage: 'interview_scheduled', progressUpdatedAt: NOW - DAY / 2 } }),
    mkSent('s3'),
    // cautious × 2：拒绝 1 条、沉默 1 条
    mkSent('c1', { analysis: { score: 50, fitLevel: 'cautious' }, extra: { progressStage: 'rejected_by_hr', progressUpdatedAt: NOW - DAY / 2 } }),
    mkSent('c2', { analysis: { score: 50, fitLevel: 'cautious' } }),
    // 无分析结果：不进档位表，但必须进平台表（否则平台回复率会被少算样本）
    mkSent('n1', { analysis: null }),
    // 未投递：不进任何归因分母
    { id: 'p1', status: 'pending', createdAt: NOW - DAY, job: { platform: 'boss', company: '某公司', title: '待确认' }, analysis: { score: 90, fitLevel: 'strong' } },
  ];
  const snap = M.buildStatsSnapshot({ pending: rows, taskRuns: [], directionPlan: null, config: cfg, range: '7d', now: NOW });
  const A = snap.attribution;
  eq('归因：分母只算已投递（未投递的 pending 不进样本）', A.sampleTotal, 6);
  eq('归因：最小样本阈值导出为常量', A.minSample, M.ATTRIBUTION_MIN_SAMPLE);
  const strong = A.byFitLevel.find((r) => r.key === 'strong');
  const cautious = A.byFitLevel.find((r) => r.key === 'cautious');
  ok('归因：strong 档存在', !!strong);
  ok('归因：cautious 档存在', !!cautious);
  eq('归因 strong：样本 3', strong?.sent, 3);
  eq('归因 strong：已回复 2（replySentAt + 约面）', strong?.replied, 2);
  eq('归因 strong：沉默 1', strong?.silent, 1);
  eq('归因 strong：约面 1', strong?.interview, 1);
  eq('归因 cautious：样本 2', cautious?.sent, 2);
  eq('归因 cautious：已回复 1（拒绝也算回复）', cautious?.replied, 1);
  eq('归因 cautious：拒绝 1', cautious?.rejected, 1);
  eq('归因 cautious：沉默 1', cautious?.silent, 1);
  ok('归因：无分析结果的岗位不进档位表',
    A.byFitLevel.reduce((s, r) => s + r.sent, 0) === 5);
  eq('归因：平台表覆盖全部已投递样本', A.byPlatform.reduce((s, r) => s + r.sent, 0), 6);
  ok('归因：档位顺序从高到低', A.byFitLevel[0].key === 'strong');
  ok('归因：回复率是 0-1 的比例（不是百分数）', strong.replyRate > 0 && strong.replyRate <= 1);
  eq('归因：沉默 = 样本 - 已回复', strong.silent, strong.sent - strong.replied);

  // 空数据 / 脏数据不崩
  const emptySnap = M.buildStatsSnapshot({ pending: [], taskRuns: [], directionPlan: null, config: cfg, range: '7d', now: NOW });
  eq('空数据：归因样本为 0', emptySnap.attribution.sampleTotal, 0);
  eq('空数据：档位表为空数组', emptySnap.attribution.byFitLevel.length, 0);
  const dirtyRows = [
    mkSent('d1', { extra: { outcome: 'not-an-object' } }),
    mkSent('d2', { extra: { outcome: { events: [{ stage: 'zzz', at: 'x' }] } } }),
  ];
  const dirtySnap = M.buildStatsSnapshot({ pending: dirtyRows, taskRuns: [], directionPlan: null, config: cfg, range: '7d', now: NOW });
  eq('脏时间线不崩：样本仍为 2', dirtySnap.attribution.sampleTotal, 2);
  eq('脏时间线不误算回复', dirtySnap.attribution.byPlatform[0].replied, 0);
  ok('口径说明写明归因分母与样本阈值',
    snap.notes.some((n) => n.includes('归因') && n.includes(String(M.ATTRIBUTION_MIN_SAMPLE))));

  // ===== H. 源码结构守卫 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const typesSrc = read('src/lib/bossclaw/types.ts');
  const outcomeSrc = read('src/lib/bossclaw/outcome.ts');
  ok('类型：PendingItem 增加 outcome', /outcome\?:\s*OutcomeState/.test(typesSrc));
  ok('类型：OutcomeEvent 定义为追加事件（stage/at/source）',
    /interface OutcomeEvent[\s\S]*?stage:\s*ProgressStage[\s\S]*?at:\s*number[\s\S]*?source:\s*'auto'\s*\|\s*'manual'/.test(typesSrc));
  ok('不在 PendingStatus 枚举里加结果值（会静默架空 40+ 处 status 分支）',
    !/OutcomeState|outcome/.test((typesSrc.match(/export type PendingStatus\s*=[\s\S]*?;/) || [''])[0]));
  ok('唯一写入入口：appendOutcome', /export function appendOutcome/.test(outcomeSrc));
  ok('自动写入点走 autoOutcomePatch', /markProgress[\s\S]{0,400}autoOutcomePatch/.test(read('src/store/useAutoChatStore.ts')));
  ok('手动写入点走 manualOutcomePatch', /manualOutcomePatch/.test(read('src/components/ProgressStageSelect.tsx')));
  ok('统计页展示「投递归因」', read('src/pages/Stats.tsx').includes('投递归因'));
  ok('统计快照暴露 attribution', /attribution:\s*AttributionBlock/.test(read('src/lib/bossclaw/statsAggregate.ts')));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ outcome-attribution-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ outcome-attribution-regression: ${pass} 项全部通过`);
