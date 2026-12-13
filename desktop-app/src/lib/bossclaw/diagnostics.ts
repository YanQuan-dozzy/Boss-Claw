// 投递失败诊断摘要：把「卡在哪一步 / 每步多久」变成可复制的文本。
//
// 为什么需要它：投递失败时界面只有一行 error，用户报 issue 时只能说「投不出去」，
// 维护者要反复问「停在哪一步、等了多久、页面什么样」。而 apply-stage 事件本来就在，
// 只是用完即弃（只拿来驱动进度条）。这里把它落成每个岗位的诊断片段：
//   · diagnostics 随岗位存（体积很小：最多 12 步，只有 stage/耗时/成功与否）；
//   · 「复制诊断摘要」输出一段人话，**不含简历正文、招呼语、API Key、页面 HTML**。
//
// 口径：只记阶段与耗时，不记页面快照与正文（体积 + 隐私）。回归：scripts/diagnostics-regression.mjs

export interface DiagnosticStep {
  /** 阶段 key（如 fill_message / send_message / verify_message / failed） */
  stage: string;
  /** 该阶段开始的绝对时间 */
  at: number;
  /** 该阶段耗时（到下一阶段或结束），毫秒 */
  ms: number;
  /** 是否正常完成（最后一步为 failed 时是 false） */
  ok: boolean;
}

export const MAX_DIAGNOSTIC_STEPS = 12;

/** 阶段 key → 人话（未知阶段原样显示，避免新阶段被吞掉） */
const STAGE_LABEL: Record<string, string> = {
  queued: '加入投递队列',
  open_page: '打开岗位页',
  open_tab: '打开岗位标签',
  fill_message: '填写招呼语',
  send_message: '发送招呼语',
  verify_message: '确认气泡',
  verify_result: '确认投递结果',
  prefill: '预填招呼语',
  navigating: '等待聊天页',
  failed: '失败收口',
  risk: '风控拦截',
  continue_chat: '已有会话',
  throttle: '投递间隔',
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] || stage || '未知阶段';
}

/**
 * 把「阶段 + 时间戳」流水压成诊断片段：
 * - 末步耗时用 `endAt`（默认最后一条时间）补齐；
 * - 超过 `limit` 时保留**最早 3 步 + 最后若干步**（开头能看出流程起点，结尾是卡点）；
 * - 非法输入（乱序 / 缺时间）逐条丢弃，不整体失败。
 */
export function buildDiagnostics(
  trace: { stage: string; at: number }[] | null | undefined,
  opts: { endAt?: number; limit?: number } = {},
): DiagnosticStep[] {
  const limit = Math.max(1, Number(opts.limit) || MAX_DIAGNOSTIC_STEPS);
  const raw = (Array.isArray(trace) ? trace : [])
    .filter((s) => s && typeof s.stage === 'string' && Number.isFinite(Number(s.at)))
    .map((s) => ({ stage: String(s.stage), at: Number(s.at) }))
    .sort((a, b) => a.at - b.at);
  if (!raw.length) return [];
  const endAt = Number.isFinite(Number(opts.endAt)) ? Number(opts.endAt) : raw[raw.length - 1].at;
  const steps: DiagnosticStep[] = raw.map((s, i) => {
    const nextAt = i + 1 < raw.length ? raw[i + 1].at : Math.max(endAt, s.at);
    return {
      stage: s.stage,
      at: s.at,
      ms: Math.max(0, nextAt - s.at),
      // 只有最后一步才可能是「失败」；前面各步都视为走完了
      ok: i + 1 < raw.length || s.stage !== 'failed',
    };
  });
  if (steps.length <= limit) return steps;
  const head = steps.slice(0, 3);
  const tail = steps.slice(steps.length - (limit - 3));
  return [...head, ...tail];
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 一行摘要：「打开岗位页 0.7s → 填写招呼语 1.2s → 发送招呼语 18.0s（未完成）」 */
export function diagnosticsSummary(steps?: DiagnosticStep[] | null): string {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return '';
  return list
    .map((s) => `${stageLabel(s.stage)} ${fmtMs(s.ms)}${s.ok ? '' : '（未完成）'}`)
    .join(' → ');
}

export interface DiagnosticItemLike {
  job?: { title?: string; company?: string; platform?: string; url?: string } | null;
  status?: string;
  error?: string;
  needsReview?: boolean;
  reviewReason?: string;
  retryCount?: number;
  diagnostics?: DiagnosticStep[];
}

/**
 * 供「复制诊断摘要」使用的文本。
 * **刻意不含**：简历正文、画像、招呼语、API Key / Base URL、页面 HTML。
 */
export function formatDiagnosticReport(item: DiagnosticItemLike, extra?: { version?: string; engine?: string; at?: number }): string {
  const lines: string[] = [];
  const title = String(item?.job?.title || '(无标题)');
  const company = String(item?.job?.company || '(无公司)');
  const platform = String(item?.job?.platform || 'boss');
  lines.push(`岗位：${title} @ ${company}`);
  lines.push(`平台：${platform}`);
  lines.push(`状态：${item?.status || '-'}${item?.needsReview ? '（待核实）' : ''}`);
  if (item?.reviewReason) lines.push(`待核实原因：${item.reviewReason}`);
  if (item?.retryCount) lines.push(`已重试：${item.retryCount} 次`);
  if (item?.error) lines.push(`错误：${String(item.error).slice(0, 300)}`);
  const trace = diagnosticsSummary(item?.diagnostics);
  if (trace) {
    lines.push('过程：');
    for (const s of item.diagnostics || []) {
      lines.push(`  - ${stageLabel(s.stage)}：${fmtMs(s.ms)}${s.ok ? '' : '（未完成）'}`);
    }
    lines.push(`摘要：${trace}`);
  } else {
    lines.push('过程：（无阶段记录，可能是旧任务或启动即失败）');
  }
  if (extra?.version || extra?.engine) {
    lines.push(`环境：v${extra?.version || '-'} · 引擎 ${extra?.engine || '-'}`);
  }
  if (extra?.at) lines.push(`时间：${new Date(extra.at).toLocaleString()}`);
  return lines.join('\n');
}
