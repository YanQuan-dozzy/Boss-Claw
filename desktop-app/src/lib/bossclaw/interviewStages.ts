// 模拟面试的三段节奏（开场 / 追问 / 收尾）—— 纯函数，只决定「这一轮该用什么口吻与目标」。
//
// 为什么需要它：原来只有「难度分级」（标准/压力/挑战），没有节奏层 —— 于是第 1 题和最后 1 题
// 用的是同一套追问策略：开场就压细节、收尾还在开新战场，体验上像「一直被打」而不是一场面试。
// 这里把节奏抽出来：给「已答几题 / 共几题 / 当前阶段」→ 返回当前段位与一句可直接拼进提示词的指令。
//
// 口径（刻意保守）：
//   · **不改变评分与追问意图判定**，只影响措辞与「是否允许再开新考点」；
//   · 段位由进度确定性推导（同一进度永远同一段位），不做随机、不依赖模型；
//   · 压力难度只在「追问中段」加压，开场与收尾一律回收压力 —— 这是面试官的常识节奏。
//
// 回归：scripts/interview-stages-regression.mjs

export type InterviewStage = 'opening' | 'probing' | 'pressure' | 'closing';

export interface StageInput {
  /** 已答题数（含追问后的主答） */
  answered: number;
  /** 本阶段总题数 */
  total: number;
  /** 会话阶段：1 出题 / 2 追问 / 3 反问收尾 */
  phase: 1 | 2 | 3;
  difficulty: 'standard' | 'stress' | 'challenge' | 'transfer' | string;
}

export interface StageDirective {
  stage: InterviewStage;
  label: string;
  /** 直接拼进提示词的一句话（祈使句，不含评分口径） */
  directive: string;
}

const DIRECTIVES: Record<InterviewStage, { label: string; directive: string }> = {
  opening: {
    label: '开场',
    directive: '现在是开场：先让对方用一两句话概述最近一段与岗位最相关的经历，语气友好、不追问细节；不要在开场就压边界条件或反例。',
  },
  probing: {
    label: '追问',
    directive: '现在是正常追问：围绕考察点深挖一层，追问只问一个最关键的点，接住对方原话里的具体词或数字。',
  },
  pressure: {
    label: '加压',
    directive: '现在是中段加压：可以给一个反例或边界条件，检验判断力；一次只压一层，不要连续否定，压完记得把话递回去让对方解释。',
  },
  closing: {
    label: '收尾',
    directive: '现在是收尾：不再开新的考点，把当前话题收住；如果还有时间，问一句「你有什么想问我的」，语气放松、给对方面子。',
  },
};

export function resolveInterviewStage(input: StageInput): StageDirective {
  const total = Math.max(1, Number(input?.total) || 1);
  const answered = Math.max(0, Number(input?.answered) || 0);
  const phase = input?.phase === 3 ? 3 : input?.phase === 2 ? 2 : 1;
  const stressLike = String(input?.difficulty || '') === 'stress';

  let stage: InterviewStage;
  if (phase === 3) {
    stage = 'closing';
  } else if (answered <= 0) {
    // 第一题（还没有任何作答）一律开场：不压细节
    stage = 'opening';
  } else if (answered >= total - 1) {
    // 最后一题收尾：避免「最后一问还在加码」
    stage = 'closing';
  } else if (phase === 2 && stressLike) {
    stage = 'pressure';
  } else {
    stage = 'probing';
  }
  return { stage, ...DIRECTIVES[stage] };
}

/** 提示词行：`阶段：追问 — <指令>`（模型读一行即可，不需要它自己推断节奏） */
export function stagePromptLine(d: StageDirective): string {
  return `阶段：${d.label} —— ${d.directive}`;
}
