// 「待核实」原因的归类与人话文案。
//
// 背景：投递点击后如果**确认不到新增的己方气泡**，既不能算成功（可能没发出去），
// 也不能算失败（可能已经发出去了，重试就是重复打扰 HR）。这类岗位被标成 needsReview，
// 但此前卡片只写「失败 / 待核实」，用户看不出到底是哪一种：
//   · 页面里压根没出现新气泡（no_bubble）
//   · 编辑框没清空（editor_not_cleared，最像「写进去没发出去」）
//   · 会话/面板变了（identity_mismatch，切了会话或弹窗被关）
//   · 历史消息里已经有相同文字（duplicate_text，很可能早就发过）
// 四类的处置动作完全不同，所以归类必须发生在写库那一刻，并由 UI 一一对应。
//
// 口径：只做**文本归类**，不改判发送结果；分类不出来的按 no_bubble 处理（最保守）。
// 回归：scripts/review-reason-regression.mjs

export type ReviewReason = 'no_bubble' | 'editor_not_cleared' | 'identity_mismatch' | 'duplicate_text';

export const REVIEW_REASON_META: Record<ReviewReason, { label: string; hint: string }> = {
  no_bubble: {
    label: '未确认到新气泡',
    hint: '点击后页面没有出现「本次新增的己方文字气泡」。可能已发出、也可能是页面渲染慢；请打开该会话核对最后一条消息。',
  },
  editor_not_cleared: {
    label: '编辑框未清空',
    hint: '文字写进了编辑框但发送后没清空 —— 通常意味着**没有真正发出**。核对后可以安全重发。',
  },
  identity_mismatch: {
    label: '会话已变化',
    hint: '发送过程中聊天面板/弹窗被切换或关闭，无法确认目标会话。请重新打开该 HR 的会话核对。',
  },
  duplicate_text: {
    label: '历史已有相同内容',
    hint: '该会话里已经存在一模一样的文字，很可能此前已发出。默认为已发送，不要重发。',
  },
};

/**
 * 从失败原因文案归类。顺序有意义：先判「重复/会话变化」这类强证据，再判编辑框，最后才落到 no_bubble。
 */
export function classifyReviewReason(reason?: string | null): ReviewReason {
  const s = String(reason || '');
  if (!s) return 'no_bubble';
  if (/历史消息已包含|相同文字|已有相同/.test(s)) return 'duplicate_text';
  if (/已变化|会话|面板|弹窗已关闭|未找到唯一的/.test(s)) return 'identity_mismatch';
  if (/未清空|草稿|编辑框/.test(s)) return 'editor_not_cleared';
  return 'no_bubble';
}

export function reviewReasonLabel(reason?: string | null): string {
  return REVIEW_REASON_META[classifyReviewReason(reason)].label;
}
