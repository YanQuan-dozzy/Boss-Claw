// 模拟面试 → 简历的反馈回流（P1-5 回流一）
//
// 背景（docs/对标调研与优化方案-2026-12-01.md P1-5 状态块「回流一未做」）：
//   模拟面试有 13.6K 题库、本地语音、跨场次弱项聚类，但结论只留在面试页里。
//   简历中心完全不知道「我总在面试里漏什么」，用户也就不会去改简历。
//   这一步把「跨场次重复出现的漏答点」翻译成「简历该补哪一类事实」。
//
// 设计口径（改之前先读，这几条都是有代价的取舍）：
//   1. **只给方向，不给句子**：每个弱项只映射到「成果量化 / 情境与任务 / 技术深度 …」这类方向
//      和一句行动建议，**绝不生成可粘贴的经历文本**。一旦生成，用户会直接粘进简历，而那就是编造。
//   2. **表达类不进简历**：时长、口条、条理、反问准备这些问题改简历没用（改了也不会改善），
//      单独归到 `interview` 桶并明说「去模拟面试里练」。混进简历建议里就是把责任推给错误的对象。
//   3. **同一条弱项只归一类**：表达类规则优先于内容类规则。「回答太长又没有量化结果」首先是个
//      时长问题 —— 它改的是答题方式，不是经历本身。
//   4. **不足两场不出结论**（复用 `WEAK_POINT_MIN_SESSIONS`）：一场面试的漏答点可能只是那道题特殊。
//   5. **只读、零 Token**：不写任何存储、不改简历、不调模型；聚合逻辑直接复用
//      `mockInterviewInsights.aggregateWeakPoints`，不另写一套聚类（另写必然与面试页漂移）。
//   6. 方向级 `sessions` 取**该方向下单个弱项的最大场次**（聚类只回传场次数、不回传场次 id），
//      是下限而非精确去重值 —— UI 与文档都必须这样表述，不能当成「涉及 N 场」的精确统计。
//
// 回归：scripts/interview-feedback-regression.mjs
import type { InsightReport, WeakPointStat } from './mockInterviewInsights';
import { aggregateWeakPoints } from './mockInterviewInsights';

/** 一次最多读多少场报告：跨场聚合要逐文件读，12 场足够看出「长期」，再多只是拖慢页面 */
export const FEEDBACK_MAX_SESSIONS = 12;
/** 方向里最多保留几条弱项原文（再多就变成噪音，用户看不完） */
export const FEEDBACK_MAX_EVIDENCE = 3;

export type FeedbackBucket = 'resume' | 'interview' | 'unsorted';

export interface WeakDirection {
  key: string;
  /** 展示用方向名，如「成果量化」 */
  direction: string;
  /** 一句行动建议（对 resume 桶：该补哪类事实；对 interview 桶：该怎么练） */
  advice: string;
  bucket: FeedbackBucket;
  /** 该方向下单个弱项的最大涉及场次（下限，见文件头第 6 条） */
  sessions: number;
  /** 该方向下所有弱项被提到的总次数 */
  mentions: number;
  /** 最近一次出现时间 */
  lastAt: number;
  /** 支撑该方向的弱项原文（最多 FEEDBACK_MAX_EVIDENCE 条） */
  evidences: string[];
}

export type FeedbackStatus = 'no-sessions' | 'need-more' | 'no-repeat' | 'ok';

export interface InterviewFeedback {
  status: FeedbackStatus;
  /** 一句话结论，UI 直接显示，不在这里拼 HTML */
  summary: string;
  /** 参与统计的场次数（去重后） */
  sessionCount: number;
  /** 跨场重复出现的漏答点条数 */
  weakTotal: number;
  resumeDirs: WeakDirection[];
  interviewDirs: WeakDirection[];
  unsortedDirs: WeakDirection[];
  notes: string[];
}

interface Rule {
  key: string;
  direction: string;
  advice: string;
  bucket: FeedbackBucket;
  re: RegExp;
}

/**
 * 表达类规则：**优先级最高**。命中即归 `interview`，不再看内容类规则。
 * 判据刻意收窄（只认明确的表达问题），避免把「没有讲清技术原理」误判成口条问题。
 */
const DELIVERY_RULES: Rule[] = [
  {
    key: 'pace',
    direction: '回答时长与节奏',
    advice: '时长问题改简历没用：去模拟面试里给同一道题设时间限制，练到 90 秒内说完重点。',
    bucket: 'interview',
    re: /(超时|太长|太短|啰嗦|冗长|废话|没讲完|时间不够|节奏)/,
  },
  {
    key: 'delivery',
    direction: '口头表达',
    advice: '口条是练出来的：录音回听一遍，只盯开头 15 秒，先把「我是谁 + 我做了什么」说利索。',
    bucket: 'interview',
    re: /(紧张|语速|口头禅|嗯啊|停顿|磕巴|结巴|声音小|听不清)/,
  },
  {
    key: 'structure',
    direction: '回答结构',
    advice: '结构问题在面试里解决：强迫自己用「结论 → 依据 → 结果」三句话说完，再展开细节。',
    bucket: 'interview',
    re: /(条理|逻辑不清|结构|没有分点|东一句|跳跃|答非所问|跑题|重点不突出)/,
  },
  {
    key: 'reverse',
    direction: '反问与常规问题',
    advice: '把动机 / 薪资期望 / 离职原因先写成一版口径，面试前过一遍；这类内容通常不必写进简历。',
    bucket: 'interview',
    re: /(反问|提问环节|薪资期望|离职原因|职业规划|为什么选)/,
  },
];

/** 内容类规则：映射到「简历该补哪一类事实」。顺序即优先级，先匹配先归。 */
const RESUME_RULES: Rule[] = [
  {
    key: 'quantify',
    direction: '成果量化',
    advice: '给对应经历补一条**真实**的可量化结果（规模 / 耗时 / 幅度）；确实没有数字，就写清影响范围与谁受益。',
    bucket: 'resume',
    re: /(量化|数字|数据|指标|结果|成果|幅度|提升了|降低了|规模)/,
  },
  {
    key: 'context',
    direction: '情境与任务',
    advice: '补写「当时面对什么约束、你负责哪一块」，让人能复述你的角色，而不是只看到一堆技术名词。',
    bucket: 'resume',
    re: /(背景|情境|场景|上下文|任务|来龙去脉|整体介绍|STAR|前因后果)/,
  },
  {
    key: 'depth',
    direction: '技术深度',
    advice: '挑一条最相关的技术难点，按「现象 → 定位 → 方案 → 结果」四段写进项目经历，别只写用了什么框架。',
    bucket: 'resume',
    re: /(技术深度|技术细节|原理|底层|源码|机制|算法|架构|选型|怎么实现|实现细节)/,
  },
  {
    key: 'collab',
    direction: '跨团队协作',
    advice: '补一条必须推动别人才落地的事：分歧在哪、你怎么对齐、最后结果如何。',
    bucket: 'resume',
    re: /(协作|沟通|跨部门|推动|对接|团队|协同|配合|对齐)/,
  },
  {
    key: 'conflict',
    direction: '冲突与复盘',
    advice: '补一条真实的失败或分歧，重点写你做了什么让局面变好；没发生过就不写，不要补一段假经历。',
    bucket: 'resume',
    re: /(冲突|分歧|压力|失败|踩坑|复盘|反思|遗憾|如果重来)/,
  },
  {
    key: 'business',
    direction: '业务价值',
    advice: '补写这件事对业务 / 用户的影响：谁受益、怎么衡量，别只写交付了什么功能。',
    bucket: 'resume',
    re: /(业务|价值|为什么做|需求|用户|收益|成本|ROI|影响面)/,
  },
  {
    key: 'impact',
    direction: '影响范围与带教',
    advice: '把你带过的人、推动的范围写清楚（人数 / 模块 / 周期都必须真实，不要凑数）。',
    bucket: 'resume',
    re: /(带人|带教|管理|领导|指导|汇报|owner|负责人|主导|推动落地)/,
  },
  {
    key: 'quality',
    direction: '质量与稳定性',
    advice: '补一条线上问题处理经历：现象 → 排查路径 → 根因 → 防复发措施。',
    bucket: 'resume',
    re: /(测试|质量|稳定|线上|故障|监控|性能|告警|事故|回滚)/,
  },
];

/** 兜底：映射不到已知方向。不硬塞进简历建议，单独归 `unsorted` 由用户自己判断 */
const FALLBACK_RULE: Rule = {
  key: 'other',
  direction: '其他（按弱项原文判断）',
  advice: '对着这条弱项原文回看简历：确有其事就补细节，没有就跳过，不必为了覆盖硬写。',
  bucket: 'unsorted',
  re: /.*/,
};

/** 全部规则（表达类在前），导出给回归脚本断言优先级 */
export const FEEDBACK_RULES: Rule[] = [...DELIVERY_RULES, ...RESUME_RULES, FALLBACK_RULE];

/** 单条弱项 → 方向规则（表达类优先；兜底永远命中，故恒有返回值） */
export function classifyWeakPoint(text: string): Rule {
  const t = String(text || '');
  for (const rule of FEEDBACK_RULES) {
    if (rule.re.test(t)) return rule;
  }
  return FALLBACK_RULE;
}

const NOTES = [
  '只读分析：不改简历、不写任何数据，也不消耗 Token。',
  '方向是「该补哪一类事实」，不是替你写句子；补写内容必须真实发生过。',
  '表达类（时长 / 口条 / 结构 / 反问）改简历没有用，已单独归到「面试表达」，去模拟面试里练。',
  '方向级的「场次」取该方向下单个弱项的最大场次，是下限而非精确去重值。',
];

function mergeInto(map: Map<string, WeakDirection>, rule: Rule, stat: WeakPointStat): void {
  const hit = map.get(rule.key);
  const evidence = String(stat.text || '').trim();
  if (!hit) {
    map.set(rule.key, {
      key: rule.key,
      direction: rule.direction,
      advice: rule.advice,
      bucket: rule.bucket,
      sessions: Number(stat.sessions) || 0,
      mentions: Number(stat.count) || 0,
      lastAt: Number(stat.lastAt) || 0,
      evidences: evidence ? [evidence] : [],
    });
    return;
  }
  hit.sessions = Math.max(hit.sessions, Number(stat.sessions) || 0);
  hit.mentions += Number(stat.count) || 0;
  hit.lastAt = Math.max(hit.lastAt, Number(stat.lastAt) || 0);
  if (evidence && !hit.evidences.includes(evidence) && hit.evidences.length < FEEDBACK_MAX_EVIDENCE) {
    hit.evidences.push(evidence);
  }
}

function sortDirs(dirs: WeakDirection[]): WeakDirection[] {
  return dirs.sort((a, b) => {
    if (b.sessions !== a.sessions) return b.sessions - a.sessions;
    if (b.mentions !== a.mentions) return b.mentions - a.mentions;
    if (b.lastAt !== a.lastAt) return b.lastAt - a.lastAt;
    return a.key.localeCompare(b.key);
  });
}

/**
 * 把跨场次报告聚合成「补强方向」。
 *
 * @param reports 已完成的面试报告（可跨岗位；同一 id 只算一次）
 * @param opts.minSessions 至少出现在几场才算长期（默认 2，与面试页同一口径）
 */
export function buildInterviewFeedback(
  reports: InsightReport[] | null | undefined,
  opts: { minSessions?: number } = {},
): InterviewFeedback {
  // 去重：同一场被重复读进来（重试 / 列表与当前会话重叠）不应放大场次
  const seen = new Set<string>();
  const valid: InsightReport[] = [];
  for (const r of Array.isArray(reports) ? reports : []) {
    if (!r || !r.report) continue;
    const id = String(r.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    valid.push(r);
  }

  const sessionCount = valid.length;
  if (sessionCount === 0) {
    return {
      status: 'no-sessions',
      summary: '还没有已完成的模拟面试报告。先去面一场，这里才会有可参考的结论。',
      sessionCount: 0,
      weakTotal: 0,
      resumeDirs: [],
      interviewDirs: [],
      unsortedDirs: [],
      notes: NOTES,
    };
  }

  const minSessions = Math.max(2, Number(opts.minSessions ?? 2));
  const weak = aggregateWeakPoints(valid, { minSessions });

  if (sessionCount < minSessions) {
    return {
      status: 'need-more',
      summary: `目前只有 ${sessionCount} 场已完成的面试。重复出现的短板至少要 ${minSessions} 场才看得出来，先别急着改简历。`,
      sessionCount,
      weakTotal: 0,
      resumeDirs: [],
      interviewDirs: [],
      unsortedDirs: [],
      notes: NOTES,
    };
  }

  if (weak.length === 0) {
    return {
      status: 'no-repeat',
      summary: `${sessionCount} 场报告里没有重复出现的漏答点 —— 这是好信号，暂不需要按面试结果改简历。`,
      sessionCount,
      weakTotal: 0,
      resumeDirs: [],
      interviewDirs: [],
      unsortedDirs: [],
      notes: NOTES,
    };
  }

  const maps: Record<FeedbackBucket, Map<string, WeakDirection>> = {
    resume: new Map(),
    interview: new Map(),
    unsorted: new Map(),
  };
  for (const stat of weak) {
    const rule = classifyWeakPoint(stat.text);
    mergeInto(maps[rule.bucket], rule, stat);
  }

  const resumeDirs = sortDirs([...maps.resume.values()]);
  const interviewDirs = sortDirs([...maps.interview.values()]);
  const unsortedDirs = sortDirs([...maps.unsorted.values()]);

  const parts = [`${sessionCount} 场面试里重复出现 ${weak.length} 个漏答点`];
  parts.push(resumeDirs.length ? `${resumeDirs.length} 类能直接补进简历` : '没有可补进简历的方向');
  if (interviewDirs.length) parts.push(`${interviewDirs.length} 类属于表达问题，该练不该写`);

  return {
    status: 'ok',
    summary: `${parts.join('，')}。`,
    sessionCount,
    weakTotal: weak.length,
    resumeDirs,
    interviewDirs,
    unsortedDirs,
    notes: NOTES,
  };
}
