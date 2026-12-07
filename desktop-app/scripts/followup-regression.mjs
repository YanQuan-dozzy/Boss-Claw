// followup-regression.mjs —— 投后跟进节奏（P1-2）回归断言
//
// 为什么需要它：跟进是「会打扰用户」的功能，错法有两种，代价都不对等：
//   · 不该提醒的提醒了（已回复 / 已拒绝 / 已关闭还在催）→ 用户被反复打扰，功能很快被关掉；
//   · 该提醒的一直不提醒 → 岗位被淹没，用户丢机会。
// 所以本脚本同时锁死「必须出队」与「必须提醒」两侧，并钉住最危险的一条：
//   **草稿只生成、不自动发送**（面板与模块里都不许出现发送通道）。
//
// 用法：node scripts/followup-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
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

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-followup-'));
const outfile = join(dir, 'bundle.cjs');
try {
  await build({
    stdin: {
      contents: [
        "export { businessDaysBetween, addBusinessDays, evaluateFollowup, hasProgressSignal, buildFollowupDraft, collectFollowups, findDraft, appendDraft, markFollowupDone, muteFollowup, FOLLOWUP_DEFAULT_DAYS, FOLLOWUP_STAGE_META } from './src/lib/bossclaw/followup.ts';",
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

  // 2026-12-07 是周一（本地时区），所有夹具都以它为一周的锚点
  const at = (y, m, d, h = 10) => new Date(y, m - 1, d, h, 0, 0, 0).getTime();
  const MON = at(2026, 12, 7);
  const FRI = at(2026, 12, 4);
  const job = (extra = {}) => ({
    id: 'j1',
    status: 'sent',
    sentAt: MON,
    job: { title: '前端开发工程师', company: '某某科技', platform: 'boss' },
    ...extra,
  });

  // ===== A. 工作日计算（周末不算「等了几天」）=====
  eq('周五投递 → 周一：只过了 1 个工作日', M.businessDaysBetween(FRI, MON), 1);
  eq('周一投递 → 周四：3 个工作日', M.businessDaysBetween(MON, at(2026, 12, 10)), 3);
  eq('同一天：0 个工作日', M.businessDaysBetween(MON, at(2026, 12, 7, 18)), 0);
  eq('时间倒流：0（不返回负数）', M.businessDaysBetween(MON, FRI), 0);
  eq('注入节假日：该日不计入工作日', M.businessDaysBetween(MON, at(2026, 12, 10), new Set(['2026-12-09'])), 2);
  const plus3 = M.addBusinessDays(MON, 3);
  ok('加 3 个工作日应落在周四（12/10）', new Date(plus3).getDate() === 10, new Date(plus3).toDateString());
  const plus3Holiday = M.addBusinessDays(MON, 3, new Set(['2026-12-09']));
  ok('节假日顺延：加 3 个工作日落到周五（12/11）', new Date(plus3Holiday).getDate() === 11, new Date(plus3Holiday).toDateString());

  // ===== B. 未到节点不出现在待跟进 =====
  eq('周一投递、当周周二：不出提示', M.evaluateFollowup(job(), at(2026, 12, 8)).stage, 'none');
  eq('周一投递、同周三（2 个工作日）：仍不到 3 天', M.evaluateFollowup(job(), at(2026, 12, 9)).stage, 'none');
  eq('未到点：shouldPrompt=false', M.evaluateFollowup(job(), at(2026, 12, 9)).shouldPrompt, false);
  ok('未到点：reason 说明「未到 X 天节点」', M.evaluateFollowup(job(), at(2026, 12, 9)).reason.includes('未到'));

  // ===== C. 三个节点 =====
  const nudge = M.evaluateFollowup(job(), at(2026, 12, 10));
  eq('3 个工作日：轻提醒', nudge.stage, 'nudge');
  eq('轻提醒：应提示', nudge.shouldPrompt, true);
  eq('轻提醒：下一个节点是 7 天', nudge.nextDay, 7);
  ok('轻提醒：给出下次预计日期', typeof nudge.nextDueAt === 'number' && nudge.nextDueAt > 0);
  eq('7 个工作日：可发追问', M.evaluateFollowup(job(), at(2026, 12, 16)).stage, 'draft');
  eq('14 个工作日：疑似沉默', M.evaluateFollowup(job(), at(2026, 12, 25)).stage, 'silent');
  eq('沉默：没有下一个节点', M.evaluateFollowup(job(), at(2026, 12, 25)).nextDay, null);
  eq('默认节奏就是 3 / 7 / 14', `${M.FOLLOWUP_DEFAULT_DAYS.nudge}/${M.FOLLOWUP_DEFAULT_DAYS.draft}/${M.FOLLOWUP_DEFAULT_DAYS.silent}`, '3/7/14');
  eq('节奏可覆盖（自定义 1/2/3：2 个工作日 → 可发追问）',
    M.evaluateFollowup(job(), at(2026, 12, 9), { days: { nudge: 1, draft: 2, silent: 3 } }).stage, 'draft');
  eq('节奏可覆盖（自定义 1/2/3：3 个工作日 → 疑似沉默）',
    M.evaluateFollowup(job(), at(2026, 12, 10), { days: { nudge: 1, draft: 2, silent: 3 } }).stage, 'silent');

  // ===== D. 有进展 / 已关闭 → 必须出队 =====
  eq('HR 已回复（replySentAt）→ 出队', M.evaluateFollowup(job({ replySentAt: at(2026, 12, 9) }), at(2026, 12, 25)).stage, 'none');
  eq('求职进展已约面 → 出队', M.evaluateFollowup(job({ progressStage: 'interview_scheduled' }), at(2026, 12, 25)).stage, 'none');
  eq('求职进展已回复 → 出队', M.evaluateFollowup(job({ progressStage: 'replied' }), at(2026, 12, 25)).stage, 'none');
  eq('HR 明确拒绝 → 出队', M.evaluateFollowup(job({ hrRejectedAt: at(2026, 12, 9) }), at(2026, 12, 25)).stage, 'none');
  eq('岗位已关闭（探活判死）→ 出队', M.evaluateFollowup(job({ closedDetectedAt: at(2026, 12, 9) }), at(2026, 12, 25)).stage, 'none');
  eq('用户标记「不再跟进」→ 出队', M.evaluateFollowup(job({ followup: { mutedAt: at(2026, 12, 9) } }), at(2026, 12, 25)).stage, 'none');
  eq('未投递成功（pending）→ 出队', M.evaluateFollowup(job({ status: 'pending' }), at(2026, 12, 25)).stage, 'none');
  eq('未投递成功（skipped）→ 出队', M.evaluateFollowup(job({ status: 'skipped' }), at(2026, 12, 25)).stage, 'none');
  eq('缺 sentAt → 出队', M.evaluateFollowup(job({ sentAt: undefined }), at(2026, 12, 25)).stage, 'none');
  ok('出队原因可读（拒因写清楚）',
    M.hasProgressSignal(job({ hrRejectedAt: 1 })).reason.includes('拒绝'));
  ok('进展原因写清楚', M.hasProgressSignal(job({ progressStage: 'offer' })).reason.includes('求职进展'));

  // ===== E. 「已跟进」重置节奏 =====
  const reset = M.evaluateFollowup(job({ followup: { lastDoneAt: at(2026, 12, 24) } }), at(2026, 12, 25));
  eq('昨天点过「已跟进」：今天重新从 0 起算（不出提示）', reset.stage, 'none');
  eq('重置后的起算时间 = lastDoneAt', reset.anchorAt, at(2026, 12, 24));
  eq('markFollowupDone 写入 lastDoneAt', M.markFollowupDone(job(), 12345).lastDoneAt, 12345);
  const keptDrafts = M.markFollowupDone(job({ followup: { drafts: [{ day: 7, text: 'x', at: 1 }] } }), 999);
  eq('标记已跟进不清空已生成草稿', keptDrafts.drafts.length, 1);
  eq('muteFollowup 写入 mutedAt', M.muteFollowup(job(), 777).mutedAt, 777);

  // ===== F. 队列：排序与「沉默降权」=====
  const rows = M.collectFollowups([
    job({ id: 'silent', sentAt: at(2026, 11, 2) }),
    job({ id: 'nudge', sentAt: at(2026, 12, 7) }),
    job({ id: 'draft', sentAt: at(2026, 12, 1) }),
    job({ id: 'replied', sentAt: at(2026, 12, 1), replySentAt: at(2026, 12, 3) }),
    job({ id: 'pending', status: 'pending', sentAt: undefined }),
  ], at(2026, 12, 10));
  eq('队列只收该跟进的岗位（已回复 / 未投递的出队）', rows.length, 3);
  eq('排序：轻提醒 → 可发追问 → 疑似沉默（沉默排最后 = 队列内降权）',
    rows.map((r) => r.stage).join(','), 'nudge,draft,silent');
  ok('行里带岗位标题与平台', rows.every((r) => r.jobTitle && r.platform));
  const replyRow = rows.find((r) => r.id === 'replied');
  eq('已回复的岗位不在队列里', replyRow, undefined);

  // ===== G. 草稿：模板本地生成、不承诺、不催促 =====
  const draftText = M.buildFollowupDraft({ jobTitle: '前端开发工程师', company: '某某科技', hrName: '李女士' });
  ok('草稿含岗位名', draftText.includes('前端开发工程师'));
  ok('草稿含称呼', draftText.startsWith('李女士您好'));
  ok('草稿长度合理（< 200 字）', draftText.length < 200);
  ok('草稿不含硬承诺 / 催促词',
    !/保证|一定能|务必|尽快回复|请立即/.test(draftText));
  ok('无 HR 名时有兜底称呼', M.buildFollowupDraft({ jobTitle: 'x' }).startsWith('您好'));
  ok('无岗位名时不说「投递「」」', !M.buildFollowupDraft({}).includes('「」'));

  // 草稿存取：同节点覆盖、不同节点追加、最多 3 条
  const d1 = M.appendDraft(job(), 7, '第一版', 100);
  eq('首次生成：1 条草稿', d1.drafts.length, 1);
  const d2 = M.appendDraft({ followup: d1 }, 7, '第二版', 200);
  eq('同节点再次生成：覆盖而不是堆积', d2.drafts.length, 1);
  eq('同节点覆盖：取最新文本', M.findDraft({ followup: d2 }, 7), '第二版');
  const d3 = M.appendDraft({ followup: d2 }, 14, '沉默版', 300);
  eq('不同节点：追加', d3.drafts.length, 2);
  const d4 = M.appendDraft({ followup: d3 }, 21, 'x', 400);
  const d5 = M.appendDraft({ followup: d4 }, 28, 'y', 500);
  ok('草稿上限 3 条（防持久化膨胀）', d5.drafts.length <= 3);
  eq('没有草稿时 findDraft 返回 null', M.findDraft(job(), 7), null);

  // ===== H. 结构守卫：只出草稿，绝不自动发送 =====
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const panel = read('src/components/FollowupPanel.tsx');
  const mod = read('src/lib/bossclaw/followup.ts');
  for (const banned of ['sendInTab', 'platformApply', 'deliverySendNow', 'camoufoxChat', 'webviewApi']) {
    ok(`面板不得出现发送通道（${banned}）`, !panel.includes(banned));
  }
  ok('面板只做复制（clipboard），不做发送', panel.includes('clipboard') && !panel.includes('send('));
  ok('模块不 import 任何发送 / 数据层', !/from '\.\/(camoufox|matching|deliveryThrottle)'/.test(mod) && !/webviewApi|electronApi/.test(mod));
  ok('面板标题写明「不自动发送」', panel.includes('不自动发送'));
  ok('工作台已挂载跟进面板', read('src/pages/Workbench.tsx').includes('<FollowupPanel'));
  ok('三档展示元数据齐全（nudge / draft / silent）',
    Object.keys(M.FOLLOWUP_STAGE_META).sort().join(',') === 'draft,nudge,silent');
  ok('每档都有中文标签与提示',
    Object.values(M.FOLLOWUP_STAGE_META).every((m) => m.label && m.hint));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n✗ followup-regression: ${fails.length} 项失败 / ${pass + fails.length} 项\n`);
  for (const f of fails) console.error('  · ' + f);
  process.exit(1);
}
console.log(`✓ followup-regression: ${pass} 项全部通过`);
