// relevance.ts —— 跟聊监听的「会话相关性闸门」
//
// 为什么需要它（问题 C1）：原实现只看「HR 是不是最后说话的那一方」，凡是这样的会话都生成 AI 回复。
// 后果：没投过的岗位、销售/贷款/推广告的陌生会话、群发寒暄也会被自动回复 —— 这不只是浪费额度，
// 而是拿用户的账号去对陌生人说话，风险不可接受。
//
// 判据（确定性，不调模型）：
//   1. 会话能匹配到待办里已投递的岗位 → 相关，放行；
//   2. 匹配不到 → 默认不放行；用户显式打开 replyUnmatched 才放行；
//   3. 无论是否匹配，命中明确的黑产/广告话术 → 一律不放行（这类会话没有真实招聘意图）。
//
// 宁可不回，不可乱回：放行的代价是陌生对话，拒绝的代价只是少回一条。

export interface RelevanceInput {
  /** 会话是否匹配到「待办里已投递」的岗位 */
  matched: boolean;
  /** HR 最后一条消息原文 */
  hrMessage: string;
  /** 用户是否允许回复未匹配会话（默认 false） */
  allowUnmatched?: boolean;
}

export interface RelevanceResult {
  allow: boolean;
  /** 机器可读原因：matched_job / unmatched_allowed / unmatched_blocked / spam_like / empty_message */
  reason: string;
  /** 人类可读说明（直接进跟聊日志） */
  detail: string;
}

/** 黑产/广告话术：命中即不回复，与是否匹配无关（真实 HR 不会这样开口） */
const SPAM_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /贷款|借款|信用卡套现/, label: '贷款类' },
  { re: /刷单|刷信誉|刷好评/, label: '刷单类' },
  { re: /代开.{0,4}发票|开票.{0,2}返点/, label: '发票类' },
  { re: /商务合作|广告合作|推广合作|投放广告/, label: '广告合作' },
  { re: /兼职群|日结.{0,3}群|在家.{0,4}日结/, label: '兼职群' },
];

export function relevanceGate(input: RelevanceInput): RelevanceResult {
  const msg = String(input.hrMessage ?? '').trim();
  if (!msg) return { allow: false, reason: 'empty_message', detail: 'HR 消息为空，不回复' };

  for (const p of SPAM_PATTERNS) {
    if (p.re.test(msg)) {
      return { allow: false, reason: 'spam_like', detail: `命中${p.label}话术，不回复（不是真实招聘意图）` };
    }
  }

  if (input.matched) return { allow: true, reason: 'matched_job', detail: '匹配到已投递岗位' };

  if (input.allowUnmatched) return { allow: true, reason: 'unmatched_allowed', detail: '未匹配岗位，但已开启「回复陌生会话」' };

  return {
    allow: false,
    reason: 'unmatched_blocked',
    detail: '未匹配到已投递岗位，默认不回复（开启「回复陌生会话」可放行）',
  };
}
