// BossClaw 浏览器扩展 · 独立模式本地匹配（不连接桌面端时使用）
//
// 定位：**轻量关键词覆盖估算**，不是 BossClaw 桌面端的多维匹配口径（关键词/技能词表/学历/薪资/硬约束）。
// 仅在「未配对 / 连不上桌面端」时兜底给出参考：JD 关键词在本人简历/技能里的覆盖率 → 0-100 分与档位，
// 外加职级定位（年限）与本地招呼语模板。纯函数、零依赖，可离线回归。
// 隐私：全部在扩展本机计算，不联网、不调用任何模型、不向外发送。

(function (root) {
  'use strict';

  var EN_STOP = new Set([
    'the', 'and', 'for', 'with', 'you', 'your', 'our', 'we', 'us', 'are', 'will', 'can', 'should', 'must', 'may',
    'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their', 'his', 'her', 'he', 'she', 'who',
    'what', 'which', 'when', 'where', 'why', 'how', 'about', 'above', 'below', 'between', 'during', 'after',
    'before', 'under', 'over', 'through', 'into', 'out', 'up', 'down', 'off', 'against', 'upon', 'not', 'no',
    'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same',
    'than', 'then', 'have', 'has', 'had', 'been', 'being', 'was', 'were', 'is', 'be', 'do', 'does', 'did',
    'work', 'works', 'working', 'job', 'jobs', 'position', 'role', 'team', 'company', 'business', 'project',
    'product', 'experience', 'experiences', 'skill', 'skills', 'ability', 'abilities', 'responsibility',
    'responsibilities', 'requirement', 'requirements', 'require', 'requires', 'required', 'qualification',
    'qualifications', 'candidate', 'candidates', 'applicant', 'applicants', 'excellent', 'good', 'strong',
    'solid', 'able', 'prefer', 'preferred', 'plus', 'including', 'include', 'etc', 'year', 'years', 'month',
    'months', 'day', 'days', 'time', 'full', 'part', 'remote', 'onsite', 'office', 'base', 'based', 'location',
    'salary', 'benefit', 'benefits', 'level', 'senior', 'junior', 'mid', 'entry', 'lead', 'new', 'high', 'low',
    'large', 'small', 'various', 'multiple', 'different', 'one', 'two', 'three', 'using', 'used', 'use', 'usage',
    'development', 'develop', 'developer', 'developers', 'design', 'designer', 'designers', 'manage', 'management',
    'manager', 'support', 'analysis', 'analyze', 'implementation', 'implement', 'maintain', 'maintenance',
    'knowledge', 'familiar', 'familiarity', 'understanding', 'understand', 'proficient', 'and', 'or', 'but',
    'from', 'as', 'in', 'on', 'at', 'by', 'to', 'of', 'a', 'an', 'is', 'be', 'we', 'our', 'http', 'https',
    'www', 'com', 'org', 'net', 'cn', 'html', 'css', 'js', 'ts', 'io', 'etc', 'all', 'per', 'every', 'within',
    'related', 'relevant', 'prior', 'previous', 'function', 'field', 'area', 'areas', 'various', 'responsible',
    'duties', 'duty', 'description', 'descriptions', 'offer', 'offers', 'join', 'welcome', 'looking', 'seeking',
  ]);

  // 常见中文技能 / 能力词（JD 关键词提取用；避免把「岗位」「公司」「负责」这类泛词当技能）
  var ZH_TERMS = [
    '前端', '后端', '全栈', '移动端', '客户端', '服务端', '嵌入式', '算法', '数据结构', '计算机视觉', '自然语言处理',
    '机器学习', '深度学习', '大模型', '数据挖掘', '数据分析', '数据仓库', '数据治理', '数据可视化', '大数据',
    '测试', '自动化测试', '性能测试', '运维', '安全', '网络', '云计算', '容器', '微服务', '分布式', '高并发',
    '高可用', '中间件', '消息队列', '缓存', '数据库', '关系型数据库', '搜索引擎', '架构设计', '系统设计',
    '产品设计', '产品经理', '需求分析', '用户研究', '交互设计', '视觉设计', '用户体验', '原型设计', '项目管理',
    '运营', '内容运营', '用户运营', '活动运营', '数据运营', '增长', '商业化', '市场', '销售', '客户',
    '供应链', '采购', '财务', '会计', '审计', '法务', '人力资源', '招聘', '薪酬', '绩效', '培训',
    '英语', '日语', '沟通', '协作', '抗压', '责任心', '学习能力', '问题解决', '逻辑思维', '团队管理',
    '数据分析', '报表', 'Excel', 'PPT', 'Photoshop', 'Figma', 'Axure', 'Sketch', 'SQL', 'Linux', 'Git',
    'React', 'Vue', 'Angular', 'TypeScript', 'JavaScript', 'Node', 'Java', 'Python', 'Go', 'Golang', 'C++', 'C#',
    'Rust', 'PHP', 'Kotlin', 'Swift', 'Docker', 'Kubernetes', 'K8s', 'MySQL', 'PostgreSQL', 'Oracle', 'MongoDB',
    'Redis', 'Kafka', 'RabbitMQ', 'Elasticsearch', 'Spring', 'SpringBoot', 'Django', 'Flask', 'FastAPI', 'Vue3',
    'React Native', 'Flutter', 'Android', 'iOS', 'Webpack', 'Vite', 'Nginx', 'AWS', 'Azure', '阿里云', '腾讯云',
  ];

  var ZH_STOP = new Set(['负责', '熟悉', '要求', '岗位', '工作', '经验', '优先', '以及', '具备', '相关', '能力', '良好',
    '以上', '我们', '公司', '团队', '项目', '任职', '职责', '描述', '进行', '参与', '推动', '支持', '完成', '任职要求',
    '岗位职责', '工作内容', '岗位要求', '任职资格', '职位描述', '职位详情']);

  function clean(v, max) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200);
  }

  function lower(v) {
    return String(v == null ? '' : v).toLowerCase();
  }

  function escRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** 英文/技术词在文本中的词边界命中（复用桌面端 keywordHit 的口径：对 +/#/. 这类非 \w 首尾字符放宽左界）。 */
  function termHit(term, text) {
    var k = lower(term);
    var t = lower(text);
    if (!k) return false;
    if (!/^[\x00-\x7F]+$/.test(k)) return t.indexOf(k) >= 0;
    var head = /[a-z0-9_]/.test(k[0]) ? '(?<![\\w])' : '';
    try {
      return new RegExp(head + escRe(k) + '(?![\\w])').test(t);
    } catch (e) {
      return t.indexOf(k) >= 0;
    }
  }

  /** 从 JD 提取「要求关键词」列表（英文技术词 + 中文技能词典命中，去重、按出现顺序、上限 48）。 */
  function extractJdTerms(jd) {
    var text = String(jd || '');
    var out = [];
    var seen = new Set();
    function push(term) {
      var key = lower(term).trim();
      if (!key || seen.has(key)) return;
      if (ZH_STOP.has(key) || EN_STOP.has(key)) return;
      if (out.length >= 48) return;
      seen.add(key);
      out.push(term.trim());
    }
    // 1) 英文/技术 token
    var re = /[A-Za-z][A-Za-z0-9.+#/-]{1,24}/g;
    var m;
    while ((m = re.exec(text))) {
      var tok = m[0].replace(/[./+#-]+$/, '');
      if (tok.length < 2 || tok.length > 20) continue;
      if (EN_STOP.has(lower(tok))) continue;
      if (/^[0-9]+$/.test(tok)) continue;
      if (/^(?:https?|www)$/i.test(tok)) continue;
      push(tok);
    }
    // 2) 中文技能词典（按词长倒序匹配，长词优先）
    var zhSorted = ZH_TERMS.slice().sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < zhSorted.length; i += 1) {
      var term = zhSorted[i];
      var hit = /^[\x00-\x7F]+$/.test(term) ? termHit(term, text) : text.indexOf(term) >= 0;
      if (hit) push(term);
    }
    return out;
  }

  // 档位阈值可由扩展独立设置调整（默认 81 / 65 / 50，与桌面端口径一致）；非法阈值回落默认。
  function normThresholds(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    function num(v, def) {
      if (v === null || v === undefined || v === '') return def;
      var n = Math.round(Number(v));
      return Number.isFinite(n) ? n : def;
    }
    var t = { strongMin: num(r.strongMin, 81), matchMin: num(r.matchMin, 65), cautiousMin: num(r.cautiousMin, 50) };
    if (!(t.strongMin > t.matchMin && t.matchMin > t.cautiousMin && t.cautiousMin >= 0 && t.strongMin <= 100)) {
      return { strongMin: 81, matchMin: 65, cautiousMin: 50 };
    }
    return t;
  }

  function fitLevelFromScore(score, thresholds) {
    if (score === null || score === undefined || !Number.isFinite(Number(score))) return { level: 'cautious', label: '谨慎' };
    var s = Number(score);
    var t = normThresholds(thresholds);
    if (s >= t.strongMin) return { level: 'strong', label: '推荐' };
    if (s >= t.matchMin) return { level: 'match', label: '匹配' };
    if (s >= t.cautiousMin) return { level: 'cautious', label: '谨慎' };
    return { level: 'unfit', label: '不推荐' };
  }

  // ===== 职级定位（与桌面端 seniorityFit.ts 同口径的精简版）=====
  function clampYears(n) {
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(40, n);
  }

  function parseRequiredYears(text) {
    var src = String(text || '');
    if (!src.trim()) return null;
    var range = src.match(/(\d{1,2})\s*[-–—~～至到]\s*(\d{1,2})\s*年/);
    if (range) {
      var a = clampYears(Number(range[1]));
      var b = clampYears(Number(range[2]));
      var lo = Math.min(a, b);
      var hi = Math.max(a, b);
      if (hi - lo <= 15) return { min: lo, max: hi, raw: range[0].replace(/\s+/g, '') };
    }
    var above = src.match(/(\d{1,2})\s*年(?:及|或)?以上/);
    if (above) {
      var n1 = clampYears(Number(above[1]));
      return { min: n1, max: 99, raw: above[0].replace(/\s+/g, '') };
    }
    var below = src.match(/(\d{1,2})\s*年(?:及|或)?(?:以内|以下)/);
    if (below) {
      var n2 = clampYears(Number(below[1]));
      return { min: 0, max: n2, raw: below[0].replace(/\s+/g, '') };
    }
    if (/(?:经验不限|不限经验|无需经验|无须经验|不需要经验|无经验可|欢迎应届|接受应届|应届生|在校生|实习生)/.test(src)) {
      var m0 = src.match(/(?:经验不限|不限经验|无需经验|无须经验|不需要经验|无经验可|欢迎应届|接受应届|应届生|在校生|实习生)/);
      return { min: 0, max: 1, raw: m0 ? m0[0] : '应届/不限' };
    }
    var bare = src.match(/(\d{1,2})\s*年(?:以上)?\s*(?:工作)?经验/);
    if (bare) {
      var n3 = clampYears(Number(bare[1]));
      return { min: n3, max: n3 + 2, raw: bare[0].replace(/\s+/g, '') };
    }
    return null;
  }

  function yearsFromResumeText(resumeText) {
    var t = String(resumeText || '').slice(0, 20000);
    var m = t.match(/(\d{1,2})\s*年(?:以上)?(?:的)?(?:工作|从业|相关|开发|研发)?经验/);
    return m ? clampYears(Number(m[1])) : null;
  }

  function yearsFromDateRanges(text) {
    var t = String(text || '').slice(0, 20000);
    var re = /((?:19|20)\d{2})\s*[.\-/年]\s*(\d{1,2})?\s*月?\s*(?:-|–|—|~|至|到)\s*((?:19|20)\d{2}|至今|现在|今)?\s*[.\-/年]?\s*(\d{1,2})?\s*月?/g;
    var minStart = Infinity;
    var maxEnd = -Infinity;
    var hits = 0;
    var nowYear = new Date().getFullYear();
    var m;
    while ((m = re.exec(t))) {
      var sy = Number(m[1]);
      var sm = m[2] ? Number(m[2]) : 1;
      if (sy < 1980 || sy > nowYear + 1) continue;
      var start = sy + (sm >= 1 && sm <= 12 ? (sm - 1) / 12 : 0);
      var end;
      if (m[3] === '至今' || m[3] === '现在' || m[3] === '今') {
        end = nowYear + 0.5;
      } else if (m[3]) {
        var ey = Number(m[3]);
        var em = m[4] ? Number(m[4]) : 12;
        if (ey < sy || ey > nowYear + 1) continue;
        end = ey + (em >= 1 && em <= 12 ? em / 12 : 1);
      } else {
        continue;
      }
      if (end < start) continue;
      hits += 1;
      minStart = Math.min(minStart, start);
      maxEnd = Math.max(maxEnd, end);
    }
    if (!hits) return null;
    var span = maxEnd - minStart;
    if (!Number.isFinite(span) || span <= 0) return null;
    return clampYears(Math.round(span));
  }

  function candidateYears(profile, resumeText) {
    var p = profile || {};
    if (p.years !== '' && p.years !== null && p.years !== undefined && Number.isFinite(Number(p.years)) && Number(p.years) >= 0) {
      return { years: clampYears(Number(p.years)), source: '本地资料填写的年限' };
    }
    var fromText = yearsFromResumeText(resumeText);
    if (fromText !== null) return { years: fromText, source: '简历表述' };
    var fromDates = yearsFromDateRanges(resumeText);
    if (fromDates !== null) return { years: fromDates, source: '简历经历时间' };
    return { years: null, source: '' };
  }

  function seniorityLocal(job, profile, resumeText) {
    var title = job && job.title ? job.title : '';
    var desc = job && job.description ? job.description : '';
    var req = parseRequiredYears(title + '\n' + desc);
    var cand = candidateYears(profile, resumeText);
    var base = {
      verdict: 'unknown',
      label: '未知',
      requiredMin: req ? req.min : null,
      requiredMax: req ? req.max : null,
      requiredText: req ? req.raw : '',
      candidateYears: cand.years,
      candidateSource: cand.source,
      note: '',
    };
    if (!req) {
      base.note = '岗位描述里没写明确的经验年限要求，无法做职级定位。';
      return base;
    }
    if (cand.years === null) {
      base.note = '岗位要求 ' + req.raw + '，但本地资料/简历里没有可识别的本人年限，无法比较。';
      return base;
    }
    var diff = req.min - cand.years;
    var verdict = diff >= 2 ? 'stretch' : (diff <= -2 ? 'over' : 'match');
    base.verdict = verdict;
    base.label = verdict === 'stretch' ? '上浮' : (verdict === 'over' ? '降级' : '平级');
    var reqText = req.max >= 99 ? req.min + '年以上' : req.raw;
    if (verdict === 'stretch') {
      base.note = '岗位要求 ' + reqText + '，约 ' + cand.years + ' 年（' + cand.source + '）——要求高于当前年限，属于冲刺岗位。';
    } else if (verdict === 'over') {
      base.note = '岗位要求 ' + reqText + '，约 ' + cand.years + ' 年（' + cand.source + '）——岗位门槛低于当前年限，注意是否符合职级预期。';
    } else {
      base.note = '岗位要求 ' + reqText + '，约 ' + cand.years + ' 年（' + cand.source + '）——年限基本对得上。';
    }
    return base;
  }

  function profileSkills(profile) {
    var raw = profile && profile.skills ? profile.skills : '';
    var arr = Array.isArray(raw) ? raw : String(raw).split(/[,，、;；\n]+/);
    return arr.map(function (s) { return clean(s, 40); }).filter(Boolean).slice(0, 30);
  }

  /** 本地招呼语模板（只引用用户自己填写/简历里的信息，不编造；单行 ≤ 200 字）。 */
  function greetingLocal(job, profile, matched) {
    var title = clean(job && job.title, 60) || '该岗位';
    var p = profile || {};
    var skills = profileSkills(p).slice(0, 3);
    if (!skills.length && Array.isArray(matched)) skills = matched.slice(0, 3);
    var years = candidateYears(p, p.resumeText || '').years;
    var parts = ['您好，我想应聘贵公司的' + title + '岗位。'];
    var who = [];
    var degree = clean(p.degree, 20);
    if (degree) who.push(degree);
    if (years !== null && years > 0) who.push('有' + years + '年相关经验');
    if (skills.length) who.push('熟悉' + skills.join('、'));
    if (who.length) parts.push('我' + who.join('，') + '。');
    parts.push('对该岗位的工作内容很感兴趣，希望有机会进一步沟通，谢谢。');
    return parts.join('').replace(/。{2,}/g, '。').slice(0, 200);
  }

  /**
   * 独立模式匹配：关键词覆盖率 → 0-100 分 + 档位。
   * 返回结构与桌面端 extensionMatch 对齐（fitLevel/fitLabel/score/gaps/evidence/hardBlocks/greeting/seniority）。
   */
  function buildLocalMatch(job, profile, resumeText, now, thresholds) {
    var j = job && typeof job === 'object' ? job : {};
    var p = profile && typeof profile === 'object' ? profile : {};
    var text = String(resumeText != null ? resumeText : (p.resumeText || ''));
    var corpus = [text, profileSkills(p).join(' ')].join('\n');
    var terms = extractJdTerms(clean(j.title, 200) + '\n' + String(j.description || ''));
    var matched = [];
    var missing = [];
    for (var i = 0; i < terms.length; i += 1) {
      if (termHit(terms[i], corpus)) matched.push(terms[i]);
      else missing.push(terms[i]);
    }
    var score = terms.length && corpus.trim() ? Math.round((matched.length / terms.length) * 100) : null;
    var fl = fitLevelFromScore(score, thresholds);
    return {
      ok: true,
      source: 'standalone',
      score: score,
      fitLevel: fl.level,
      fitLabel: fl.label,
      gaps: missing.slice(0, 6),
      evidence: matched.slice(0, 6),
      hardBlocks: [],
      greeting: greetingLocal(j, p, matched),
      seniority: seniorityLocal(j, p, text),
      keywordTotal: terms.length,
      keywordMatched: matched.length,
      generatedAt: Number(now) || Date.now(),
    };
  }

  var api = {
    extractJdTerms: extractJdTerms,
    termHit: termHit,
    parseRequiredYears: parseRequiredYears,
    seniorityLocal: seniorityLocal,
    greetingLocal: greetingLocal,
    fitLevelFromScore: fitLevelFromScore,
    normThresholds: normThresholds,
    buildLocalMatch: buildLocalMatch,
  };

  root.BossClawLocalMatch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
