// BossClaw AI Skills 层 —— 标准 SKILL.md 技能体系
// 技能定义（名称/描述/作用域/指令正文）存放在 `desktop-app/skills/<id>/SKILL.md`
// （标准格式：frontmatter 含 name/description/scope/defaultEnabled，正文为指令），
// 由主进程 IPC（jc:skills-list / jc:skills-read）读取，软件运行时调用 AI 时按作用域启用注入。
//
// 机制：
//   - 每个 skill 绑定一个 AI 调用作用域（scope），启用时把正文指令追加到该调用点的 system prompt；
//   - 启用状态持久化 localStorage（bossclaw-skills-v1），默认全部启用；
//   - IPC 不可用/未加载完成时，回退内置 BOSS_SKILLS（与 SKILL.md 正文一致），保证功能可用；
//   - 技能指令是 system prompt 的一部分：开关变化 → messages 变化 → AI 缓存 key 自动失效。

import type { AICacheScope } from './llm';

export type SkillScope = AICacheScope; // 'profile' | 'job-analysis' | 'greetings' | 'assistant'

export interface BossSkill {
  /** 技能 ID（唯一，= skills/<id> 目录名） */
  id: string;
  /** 展示名 */
  name: string;
  /** 一句话说明（设置页展示） */
  description: string;
  /** 绑定的 AI 调用作用域 */
  scope: SkillScope;
  /** 默认启用 */
  defaultEnabled: boolean;
  /** 指令正文（SKILL.md 正文；IPC 不可用时用内置兜底） */
  instructions: string;
  /** 是否用户自定义技能（true=存储在 userData/skills，可删除；false=内置只读） */
  custom?: boolean;
  /**
   * 是否允许删除：用户自行导入 / 新建的技能，以及用户自己放进 skills/ 目录的非出厂技能；
   * 出厂内置技能为 false（只能停用）。未提供时按 custom 判断。
   */
  removable?: boolean;
}

// ===== 内置技能注册表（IPC 不可用 / 未加载完成时的兜底，与 SKILL.md 正文一致） =====

export const BOSS_SKILLS: BossSkill[] = [
  {
    id: 'resume-profile',
    name: '职业画像',
    description: '简历 → 职业画像：本地规则锚点 + AI 精修，方向覆盖全行业',
    scope: 'profile',
    defaultEnabled: true,
    instructions:
      '仅使用简历真实事实生成画像，禁止推断或编造技能/经历/成果；主方向覆盖全部职业场景（技术/产品/设计/运营/市场/销售/人力资源/财务/法务/行政/客服/供应链/制造/建筑/医疗/教育/传媒/咨询/电商/翻译等全行业职能岗位），按整体技能栈权重判断，不得仅因前端关键词把全栈/后端/AI 背景误判为前端；在校生/应届生岗位名一律用"XX实习生"且求职类型以"实习"为先，社会求职者用正式岗位名且求职类型为"全职"；搜索词必须是真实岗位名称；教育/经历/项目各最多 4 条、每条不超过 80 字，技能最多 15 个，摘要 120-180 字且只引用简历事实；即使信息不完整也必须给出可编辑初稿，禁止返回空内容。',
  },
  {
    id: 'job-analysis',
    name: '岗位匹配评估',
    description: '岗位分析：硬条件门槛 + 技能匹配评分 + 第一人称打招呼草稿',
    scope: 'job-analysis',
    defaultEnabled: true,
    instructions:
      '先读懂 JD，分三层（判定骨架）：\n1. 硬门槛：行业背景、地点、是否接受远程/出差、求职类型。任一明确不满足 → 直接判不推荐（fitLevel=unfit、decision=reject、score=40），记入 hardBlocks，不再往下看。\n学历不足（JD 明确要求高于简历学历）不判不推荐、不写入 hardBlocks：最多降到谨慎档（60），把学历维打到 30 并在 reason 说明差距（岗位卡另有「学历提醒」，是否投递由用户决定）。\n经验年限与语言要求（不足→谨慎，绝不判不推荐）：岗位要求常被夸大、与实际差距大，不能仅凭年限或语言否决岗位；年限不足或未体现语言证书 → 降到谨慎档（60），reason 说明能否用真实同领域经历/项目补位。达标则正常参与匹配。\n2. 优先条件：「优先/加分/更佳」。有可迁移经历补位才算覆盖，否则只降不升。\n3. 职责信号：反复提「沟通/推进/协同/复盘」→重推进能力；「转化/留存/增长/投放」→重结果导向；「方案/需求/迭代」→重结构化思考。据此判断「活对不对口」。\n团队信号（快速变化/体系完善等）只作中性提示，不参与打分。\n误区：①别只看职位名，看职责；②JD 有理想化成分，找到能对上的核心点即可，找不到就按缺口对待。\n\n整体分 score：分两步判定——先判推荐与不推荐，再对达标岗分配匹配/谨慎并按贴合度细化：\n- 不推荐 unfit（0-49）：先按硬门槛/领域级技术栈错位/方向完全错位判定，命中即 reject（常见 20-40）。\n- 推荐 strong（81-100）：极稀有，仅方向高度同向+核心技能直接命中+零实质缺口+优先条件多数覆盖才给（81-90，91+几乎不给）。\n- 其余达标岗大致匹配约 60% / 谨慎约 40% 分配（不要全匹配、也别全谨慎），并按 JD×简历贴合度在各自档内细化：匹配 match（65-80）普通65-68/较好69-72/很强73-76/近乎完美77-80（80极少，避免一堆75+）；谨慎 cautious（50-64）弱50-53/中54-58/强59-64。\n同档内按贴合度上下取值，严禁同一档全打同一分（如清一色64/75/80）。\n\ndimensionScores 五维各自独立评分、各自拉开、不许全 80-95，每维 {score: 0-100 整数, evidence: ≤30字依据}：\nskill 技能：全命中 90 / 大多命中有个别缺 80 / 需迁移或学 70 / 缺口明显 60 / 缺口很重 50 / 领域级错位 20\ndirection 方向：完全同向 90 / 基本同向 80 / 近似 70 / 有偏移 60 / 弱相关 50 / 错位 40\nsalary 薪资（按本地校准信息）：达标偏上 85 / 高度重叠 75 / 部分重叠偏低 60 / 明显低于期望 30 / 期望未设或面议 60\neducation 学历：达标 90 / 高于要求 70 / 未要求 65 / 不达标 30\nexperience 经验（年限比例）：≥要求 85 / 八成 75 / 六成 60 / 四成 45 / 不足 30 / 未要求 60\n技术栈错位不做一刀切：仅「领域级」无关才算根本错位（如岗位核心在电子/硬件/嵌入式/通信基带/固件、简历只有纯软件开发）；同属软件开发时语言/框架不同不算错位（Java↔Python、React↔Vue、前端↔后端、Go↔Java、C#↔Java），按需迁移/现学给 60-70；判定的对象是岗位每天做的核心工作，不是某个语言名。技能维 ≤25 时整体档位不得高于谨慎。信息不足给中性分（技能/方向 50、薪资 60、学历 65、经验 60）并在 evidence 写明「无可比对信息」；五维加权（34/28/14/8/6）只作总分档内微调、不得改变 fitLevel。\n\nmatchedEvidence 写 3-6 条「岗位要求 X — 简历具备 Y」真实证据（每条 ≤40 字，禁无证据泛词）；gaps 只列岗位明确要求而简历未涉及的实质技能（≤3 条，格式「技能名：匹配说明」，同义/同族已覆盖不算缺口、非技能词不计），硬性条件不满足记入 hardBlocks；greeting 用求职者第一人称（「您好，我想应聘贵公司的{岗位名}」开头），项目亮点精炼（只挑 1-2 个最相关真实项目/技能、一句话概括，禁罗列技术栈清单），全文 120-250 字（含标点，建议约 150 字），单行不换行，仅引用简历事实，禁承诺薪资/到岗/面试时间；greeting 中的院校名称只在简历院校属于 985/211 时才允许写出（以系统给出的「校名披露」本地核验结论为准，不得自行判断院校层级），其余院校一律不出现任何院校名称、简称或层级字样，只写学历/专业/年级；以上判断严禁编造简历不存在的技能。',
  },
  {
    id: 'greetings',
    name: '打招呼语（工作台定制）',
    description: '工作台定制打招呼语（求职信）：按岗位生成第一人称求职招呼语，统一口径（工作台 / 简历中心预览 / 定制简历求职信共用）',
    scope: 'greetings',
    defaultEnabled: true,
    instructions:
      'greeting 是求职者发给招聘方/HR 的第一人称求职招呼语（求职信），必须遵守工作台打招呼语统一口径：①以"您好，我想应聘贵公司的{岗位名}"开头（关键锚点，缺失会被系统替换为通用模板）；②一句话点明真实身份（简历中的学历/年级/专业）；③**项目亮点必须精炼**——只挑与岗位最相关的 1-2 个真实项目/技能，每个用一句话概括「做了什么 + 最贴岗位的关键成果或技术要点」，**禁止罗列技术栈清单**（不写"使用 A、B、C、D 与 E 实现…""封装 N 个服务 / M 个工具入口"这类多项枚举），不写与岗位无关的经历；④结尾表达对岗位方向与具体工作内容的兴趣和加入意愿；⑤全文 120-250 字（含标点，建议约 150 字），单行不换行（长度统一口径见 greetings.ts::GREETING_LENGTH_RULE）；⑥**校名披露**：身份句里只有简历院校属于 985/211 工程院校时才写出校名，其余院校一律不出现任何院校名称、简称或层级字样（不写"重点大学""名校""双一流"），只写学历/专业/年级——院校层级以系统给出的「校名披露」本地核验结论为准，不得自行判断，无结论时按"不写校名"处理。严禁招聘方口吻（"看到你的简历""你的经历很匹配我们""欢迎进一步沟通""我们团队""候选人"等），不得承诺薪资、到岗时间、年限或不存在的能力。',
  },
  {
    id: 'tailor-cv',
    name: '岗位定制简历',
    description: '根据岗位 JD 定制简历：匹配技能 / 量化经历 / 摘要 / 求职信 / 优化建议',
    scope: 'assistant',
    defaultEnabled: true,
    instructions:
      '定制内容以简历/画像事实为底色，岗位 JD 是能力编写与表述的规范来源（对齐 resume-alchemist：按 JD 关键词编写能力、STAR 润色经历、量化提升匹配度）；能力/技能按 JD 适当编写（鼓励方向）：候选人在相关领域确有真实背景时，允许把其真实掌握与相近的泛化能力用 JD 规范术语合理编写为技能并写入技能区/摘要/经历，放大与岗位的匹配点（如做过多表数据处理→“Python + Pandas 数据清洗”）；硬性事实红线绝不逾越：不得虚构公司/职位/在职时长、学校/学历/专业、证书/奖项、具体数字/比例/金额/用户量/时长，不得承诺薪资/到岗时间/面试时间，与岗位能力域毫无交集无法合理外推的不得凭空宣称；tailoredSummary 120-150 字开头点明身份、突出与目标岗位最相关的真实技能与项目，可按 JD 规范名编写岗位适配能力；tailoredExperiences 2-4 条按岗位相关性重排，按 STAR（情境/任务→行动→结果）精简为一句亮点，允许把真实做过但表述泛化的能力按岗位语境写得更具指向性，量化改写规则：简历事实本身含数字时才允许提炼为「行动动词+可量化成果」句式，简历没有数字就保持事实描述，严禁编造或推算任何百分比、金额、人数、用户量、时长；highlightedSkills 3-8 个「岗位适配技能」：按 JD 规范名编写与岗位匹配的能力（含简历已具备与可合理外推的相近能力），体现对岗位的胜任力；coverLetter 为第一人称求职打招呼语("您好，我想应聘贵公司的{岗位名}"开头)，项目亮点精炼（只挑 1-2 个最相关的真实项目/技能、一句话概括，禁止罗列技术栈清单），全文 120-250 字（含标点，建议约 150 字），单行不换行，严禁招聘方口吻，不得承诺薪资、到岗时间、面试时间；coverLetter 中的院校名称只在简历院校属于 985/211 时才允许写出（以系统「校名披露」本地核验结论为准，不得自行判断），其余院校一律不出现任何院校名称、简称或层级字样，只写学历/专业/年级；suggestions 为 3-5 条可执行的优化建议（基于简历与 JD 的真实差距），每条 ≤40 字，不得建议编造事实。多轮自检（系统级，对齐 ai-job-search 的 drafter-reviewer）：首轮草稿后，程序发起独立的第二轮 Reviewer 审阅（以招聘方/ATS 视角逐字段自检，仅修订需改进字段，null 表示保留草稿）；修订若把求职信改坏（口吻/非空校验不过）会回退为草稿，绝不外泄低质内容。**保留原简历的能力描述语（保真红线）**：原文的「精通/熟练/熟悉/掌握/擅长/了解/具备…能力/沉淀」必须原样保留（可同义替换，禁止降级或删除），**严禁把带描述语的表述压成裸技能罗列**（原文「前端：熟悉 React、TypeScript，沉淀通用组件库」不得改成「前端：React、TypeScript、通用组件库」）；按 JD 补充新技能沿用同组同强度描述语，不得凭空升级为「精通」；resume.skills 每组一行「类别：<描述语><技能>、<描述语><技能>」。',
  },
  {
    id: 'jd-reading',
    name: 'JD 拆解方法（读 JD 再定制）',
    description: '定制简历前先按四层拆解 JD（硬门槛/优先条件/职责信号/团队信号），再据此改写简历：要点提取、经历重排、结果表达与顶部摘要',
    scope: 'assistant',
    defaultEnabled: true,
    instructions:
      '【执行顺序】先把 JD 读完（四层拆解 → 关键词 → 顺序 → 结果表达），再开始输出定制内容，不得跳过拆解直接润色。四层：硬门槛（学历/年限/语言/行业背景/远程出差，不能绕开）、优先条件（「优先/加分/更佳」，不完全匹配时用可迁移经历补位）、职责信号（描述每天做什么：重推进/结果导向/结构化思考）、团队信号（判断公司阶段，只作中性参考）。读完 JD 后立刻做四件事：①提取高频关键词；②重排经历顺序（最贴岗位的排前面）；③改结果不只改动作（尽量补数字/范围/变化，但只能用简历已有的数字）；④顶部一行面向 JD 的摘要。把 JD 翻译成投递说明（3 句结构：我为什么适合 / 哪段经历最接近 / 能解决什么问题）。落地到输出：jdPoints 每条标注层级 layer（must/prefer/duty/team）、同类合并 ≤20 条、每条 ≤12 字，并给 verdict（covered 简历已体现 / addable 画像或补充材料真实具备但简历未写 / missing 与真实背景毫无交集无法合理外推）与 ≤30 字 evidence；matchScore 输出 before（原简历+补充材料+画像对 JD）与 after（定制后简历文档对 JD）两个 0-100 整数，两者必须基于同一份 jdPoints 与同一套判断标准，after 只有在确实补上要点时才允许高于 before，不得为好看抬分；highlightedSkills 按 JD 规范名编写 3-8 个岗位适配技能；resume.projects/internships/works 的 bullets 按岗位相关性从高到低重排，每条写清「动作 → 结果/价值」；resume.skills 按类别分组，每组一行「类别：技能A、技能B」，与 JD 相关性高的组排前面；tailoredSummary 为 120-150 字面向该 JD 的摘要，开头点明身份；coverLetter 按「我为什么适合 / 哪段经历最接近 / 能解决什么问题」结构写，其中的院校名称只在简历院校属于 985/211 时才允许写出（以系统「校名披露」本地核验结论为准），其余院校一律不出现任何院校名称或层级字样、只写学历/专业/年级；rewrites 每条被改写的条目都要带一条原简历原文摘录 before（必须来自简历原文或补充材料的真实文字，不得改写拼凑），after 为对应改写结果，没有实质改写的模块不输出条目。定制简历文档固定七个模块，顺序为 教育经历 → 实习经历 → 工作经历 → 项目经历 → 专业技能 → 个人荣誉 → 自我评价；你只填内容，顺序与「空模块不输出」由程序决定，没有内容的模块返回空数组或空字符串，不要编造内容填充、也不要写「暂无」。边界：只允许按 JD 规范名重新表达真实具备的能力，不得为覆盖要点而虚构公司/职位/在职时长/学校/学历/专业/证书/奖项/数字/承诺；只能靠编造才能覆盖的要点一律记 missing。**保留能力描述语（保真红线）**：原文的「精通/熟练/熟悉/掌握/擅长/了解/具备…能力/沉淀」必须原样保留（禁止降级或删除），严禁把带描述语的表述压成裸技能罗列（「前端：熟悉 React、TypeScript，沉淀通用组件库」不得改成「前端：React、TypeScript、通用组件库」）；resume.skills 每组一行「类别：<描述语><技能>、<描述语><技能>」，按 JD 补新技能沿用同组同强度描述语，不得凭空升级为「精通」。',
  },
  {
    id: 'mock-interview-question',
    name: '模拟面试出题',
    description: '两段式出题方法论：阶段一只按岗位出通用题，阶段二按简历与上一轮回答深挖；含自检清单与深挖优先级',
    scope: 'mock-interview',
    defaultEnabled: true,
    instructions:
      '阶段一只按岗位方向与面试官类型出题，不要引用简历里的具体项目（简历还没给你）；至少各 1 道破冰 / 专业基础 / 行为题。阶段二必须引用简历或上一轮回答里的真实事实（resumeRef），深挖优先级：指标口径与定义 > 方法与工具细节 > 业务价值与影响 > 量化结果的真实性与推导过程；锚不到真实事实时改问「如果让你做你会怎么做」并留空 resumeRef。绝不引入简历与回答里没有的公司/项目/数字。题干口语化，禁止「请列举三点」这类笔试腔，禁止询问年龄、婚育、户籍、健康、政治面貌。追问一次只问一个最关键的点（20–40 字），同题最多 2 轮。',
  },
  {
    id: 'mock-interview-report',
    name: '模拟面试评分',
    description: '4+1 维四档语义、六态证据、证据必须逐字引用原句、要点来源标注与事实边界',
    scope: 'mock-interview',
    defaultEnabled: true,
    instructions:
      '只给档位不给分数：每维输出 { reasoning, level:1–4, pos:1–3, evidence }，reasoning 必须写在 level 之前；不输出 0–100、总分或录用档位。四档：4 强（有事实有数量且口径清楚）/ 3 扎实（有事实数量，归属或口径之一模糊）/ 2 部分（有做法缺数量或结果）/ 1 不足（只有概括名词）。每维必须逐字引用候选人回答原句作 evidence（10–60 字，不得改写或编造），系统会做子串校验，对不上会把该维压到 69 以下。回答长不等于答得好，冗余重复在相关性上扣分。未作答或该维不适用标 na（不按 0 分），但不得为省事整题全标 na。不评价人格/情绪/诚实/健康/外貌，不预测录用概率。改写回答只能用原答与简历里的真实事实与数字，需要新数字的地方写入 gaps。',
  },
];

// ===== 磁盘加载（skills/*/SKILL.md，经主进程 IPC） =====

interface LoadedSkill {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  defaultEnabled: boolean;
  custom: boolean;
  removable: boolean;
  body: string;
}

let loadedSkills: LoadedSkill[] | null = null;
let loadPromise: Promise<void> | null = null;

/** 使已加载定义失效（导入/删除自定义技能后调用，下次访问自动重载） */
function invalidateSkills(): void {
  loadedSkills = null;
  loadPromise = null;
}

/**
 * 每次 AI 调用前强制从磁盘重读技能文件：清空内存缓存后重新加载 SKILL.md。
 * 用途：用户/开发者改了 `skills/<id>/SKILL.md`（含 JD 拆解方法技能）后**无需重启应用即时生效**，
 * 也避免「文件已改但进程内仍是旧指令」导致的提示词与文档不一致。
 */
export async function reloadSkills(): Promise<void> {
  invalidateSkills();
  await ensureSkillsLoaded();
}

/** 从磁盘加载 skills 目录下各 SKILL.md 定义（幂等；失败时保持内置兜底，不阻塞调用） */
export async function ensureSkillsLoaded(): Promise<void> {
  if (loadedSkills) return;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const list: any[] = (await window.electron?.skillsList?.()) || [];
      const defs = await Promise.all(
        list.map(async (s: any) => {
          const body = String((await window.electron?.skillsRead?.(s.id))?.body || '');
          return {
            id: String(s.id || ''),
            name: String(s.name || s.id || ''),
            description: String(s.description || ''),
            scope: (['profile', 'job-analysis', 'greetings', 'assistant', 'mock-interview'].includes(s.scope) ? s.scope : 'assistant') as SkillScope,
            defaultEnabled: s.defaultEnabled !== false,
            custom: Boolean(s.custom),
            removable: s.removable === undefined ? Boolean(s.custom) : Boolean(s.removable),
            body,
          } as LoadedSkill;
        })
      );
      if (defs.length) loadedSkills = defs;
    } catch {
      /* IPC 不可用：保持 null，走内置兜底 */
    }
  })();
  try {
    await loadPromise;
  } finally {
    loadPromise = null;
  }
}

function currentDefs(): LoadedSkill[] | BossSkill[] {
  if (loadedSkills && loadedSkills.length) return loadedSkills;
  return BOSS_SKILLS;
}

function findSkill(id: string): (LoadedSkill | BossSkill) | undefined {
  return currentDefs().find((s) => s.id === id);
}

// ===== 启用状态持久化（localStorage，独立于业务配置） =====

const SKILL_STATE_KEY = 'bossclaw-skills-v1';

function loadState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SKILL_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, boolean>;
    }
  } catch {
    /* 数据损坏则重建 */
  }
  return {};
}

function saveState(states: Record<string, boolean>): void {
  try {
    localStorage.setItem(SKILL_STATE_KEY, JSON.stringify(states));
  } catch {
    /* 存储不可用时静默降级 */
  }
}

/** 读取某技能是否启用（未记录时按 defaultEnabled） */
export function isSkillEnabled(id: string): boolean {
  const skill = findSkill(id);
  if (!skill) return false;
  const state = loadState();
  return state[id] ?? skill.defaultEnabled;
}

/** 启停某技能（true=启用）。开关变化会改变注入指令 → 对应 AI 缓存 key 自动失效。 */
export function setSkillEnabled(id: string, enabled: boolean): void {
  if (!findSkill(id)) return;
  const state = loadState();
  state[id] = enabled;
  saveState(state);
}

/** 全部技能 + 当前启用状态（设置页渲染用；未加载完成时自动触发磁盘加载） */
export function allSkillsWithState(): (BossSkill & { enabled: boolean })[] {
  void ensureSkillsLoaded(); // 惰性加载：本次先返回当前可见定义，加载完成后调用方刷新
  const state = loadState();
  return currentDefs().map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    scope: s.scope,
    defaultEnabled: s.defaultEnabled,
    instructions: 'body' in s ? s.body : s.instructions,
    custom: 'custom' in s ? s.custom : false,
    removable: 'removable' in s ? Boolean(s.removable) : Boolean(('custom' in s ? s.custom : false)),
    enabled: state[s.id] ?? s.defaultEnabled,
  }));
}

/** 恢复全部技能为默认启用 */
export function resetAllSkills(): void {
  saveState({});
}

// ===== 自定义技能（导入 / 新建 / 删除，经主进程写 userData/skills） =====

export interface CustomSkillFields {
  name: string;
  description?: string;
  scope: SkillScope;
  instructions: string;
}

type SkillOpResult = {
  ok: boolean;
  error?: string;
  /** 删除时目录只读（安装包 asar / Program Files）→ 已改为屏蔽：列表不展示、指令不注入 */
  blocked?: boolean;
  /** 删除时是否真的移除了磁盘目录 */
  removed?: boolean;
};

/** 导入 SKILL.md 全文（frontmatter + 正文），成功后在下次访问时重载技能列表 */
export async function importSkillFromRaw(raw: string): Promise<SkillOpResult> {
  try {
    const r = (await window.electron?.skillsImport?.({ raw })) || { ok: false, error: 'IPC 不可用' };
    if (r.ok) invalidateSkills();
    return { ok: Boolean(r.ok), error: r.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 新建自定义技能（表单字段），成功后在下次访问时重载技能列表 */
export async function createCustomSkill(fields: CustomSkillFields): Promise<SkillOpResult> {
  try {
    const r = (await window.electron?.skillsImport?.({ fields: { ...fields, scope: fields.scope } })) || { ok: false, error: 'IPC 不可用' };
    if (r.ok) invalidateSkills();
    return { ok: Boolean(r.ok), error: r.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 停用并清除某技能的启用状态记录（技能被删除后调用，避免同 id 重新导入时沿用旧状态） */
export function forgetSkillState(id: string): void {
  const state = loadState();
  if (!(id in state)) return;
  delete state[id];
  saveState(state);
}

/**
 * 删除自行导入的技能（出厂内置技能主进程会拒绝），成功后重载技能列表。
 * 磁盘目录只读时主进程降级为「屏蔽」，返回 blocked=true，列表同样不再展示。
 */
export async function deleteCustomSkill(id: string): Promise<SkillOpResult> {
  try {
    const r = (await window.electron?.skillsDelete?.(id)) || { ok: false, error: 'IPC 不可用' };
    if (r.ok) invalidateSkills();
    // 类型已在 vite-env.d.ts 的 skillsDelete 上声明 blocked/removed，这里不再用 as any 兜底
    return { ok: Boolean(r.ok), error: r.error, blocked: Boolean(r.blocked), removed: r.removed };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 按作用域返回启用技能的指令（含引导语），供各 AI 调用点追加到 system prompt 末尾。
 * 无启用技能时返回空串，调用点应只在非空时拼接，避免污染提示词。
 * **必须 await**：先等磁盘加载完成再取定义——否则首次调用（启动预热未完成 / 刚导入自定义技能后）
 * 会退化为内置 BOSS_SKILLS 兜底，用户导入/新建的自定义技能被静默漏掉（只有内置技能生效）。
 */
export async function skillInstructionsFor(scope: SkillScope): Promise<string> {
  await ensureSkillsLoaded();
  const state = loadState();
  const enabled = currentDefs().filter((s) => s.scope === scope && (state[s.id] ?? s.defaultEnabled));
  if (!enabled.length) return '';
  const blocks = enabled.map((s) => {
    const body = 'body' in s ? s.body : s.instructions;
    return `【AI 技能 · ${s.name}】（由软件 skills 层注入，必须遵守）\n${body}`;
  });
  return `\n\n${blocks.join('\n\n')}`;
}
