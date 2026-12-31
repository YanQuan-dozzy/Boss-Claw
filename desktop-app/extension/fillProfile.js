// BossClaw 浏览器扩展 · 网申辅助填写：字段映射引擎（A2，通用启发式）
//
// 输入：扫描器（autofill.js）给出的字段描述数组（**只含标签/属性/是否为空/选项文字，不含用户已填内容**）。
// 输出：逐字段的「建议值 / 来源 / 置信度 / 是否默认勾选 / 拦截原因」。
//
// 映射来源顺序（与拍板一致）：
//   1) 本地资料事实（姓名/手机/邮箱/学校/专业/学历/毕业时间/城市/年限/公司/职位）
//   2) 网申问答库（qaBank.js；预置 10 条 + 用户自定义）
//   3) 规则词典（字段名/label 关键词 → 语义键；下拉/单选选项按同义映射）
//   （LLM 兜底：扩展端不直连模型，本版不启用；缺事实一律留空，不编造）
//
// 安全口径（映射层）：
//   · 密码 / 验证码 / 证件号 / 银行卡 → 拦截（blocked）
//   · 勾选框（含同意条款/声明）→ 不自动勾选（blocked）
//   · 文件上传 → 只提示手动上传（manual）
//   · 字段已有内容 → 默认不勾选（不覆盖手工已填）

(function (root) {
  'use strict';

  var qaBank = root.BossClawQaBank;
  if (!qaBank && typeof require === 'function') {
    try { qaBank = require('./qaBank.js'); } catch (e) { qaBank = null; }
  }

  function lower(v) {
    return String(v == null ? '' : v).toLowerCase();
  }

  function cleanLabel(v) {
    return String(v == null ? '' : v)
      .replace(/[\s\u3000]+/g, ' ')
      .replace(/^[\s*＊•·]+/, '')
      .replace(/[:：*＊]\s*$/, '')
      .trim()
      .slice(0, 80);
  }

  function contextOf(f) {
    return lower([
      f.autocomplete || '',
      f.name || '',
      f.id || '',
      f.placeholder || '',
      f.ariaLabel || '',
      f.labelText || '',
    ].join(' | '));
  }

  function has(text, re) {
    return re.test(text);
  }

  /** 红线拦截 / 人工处理分类；返回 null 表示可参与映射。 */
  function classifyBlocked(f) {
    var type = lower(f.type);
    var ctx = contextOf(f);
    if (f.tag === 'input' && type === 'password') return { blocked: true, reason: '密码字段不填写' };
    if (f.tag === 'input' && type === 'file') return { blocked: true, reason: '附件请手动上传（不代传）' };
    if (f.tag === 'input' && type === 'checkbox') return { blocked: true, reason: '勾选框（含同意条款/声明）不自动勾选，请人工确认' };
    if (has(ctx, /验证码|动态码|一次性密码|one-time-code|captcha|vcode|verify[_ -]?code|verification[_ -]?code|smscode|graphcode|imgcode|\botp\b/)) {
      return { blocked: true, reason: '验证码字段不填写' };
    }
    if (has(ctx, /身份证|证件号|护照号|银行卡|银行账号|id[_ -]?card|passport|bank[_ -]?card|bank[_ -]?account/)) {
      return { blocked: true, reason: '证件 / 银行类字段不填写' };
    }
    if (has(ctx, /支付|信用卡|安全码|付款|cc-|credit[_ -]?card|card[_ -]?number|payment|\b(?:cvc|cvv)\b/)) {
      return { blocked: true, reason: '支付信息不填写' };
    }
    if (has(ctx, /同意|条款|隐私政策|隐私协议|授权书|承诺书|声明|\b(?:consent|terms|agreement|privacy)\b/)) {
      return { blocked: true, reason: '同意条款 / 声明类字段不自动处理' };
    }
    return null;
  }

  function qaByKey(profile, key) {
    var bank = qaBank && qaBank.normalizeBank ? qaBank.normalizeBank(profile && profile.qa) : [];
    for (var i = 0; i < bank.length; i += 1) {
      if (bank[i].key === key && String(bank[i].answer || '').trim()) {
        return { answer: String(bank[i].answer).trim(), question: bank[i].question };
      }
    }
    return null;
  }

  // ===== 语义键规则表（顺序即优先级：更具体的在前）=====
  // key: 语义键；source: 'profile' | 'qa'；confidence: 基础置信度（命中后若需要选项映射再微调）
  var RULES = [
    { key: 'emergencyContact', source: 'qa', qaKey: 'emergencyContact', conf: 0.9, re: /紧急|emergency/ },
    { key: 'email', source: 'profile', conf: 0.95, re: /邮箱|email|e-mail|e_mail|邮件地址/, exclude: /紧急|emergency/ },
    { key: 'phone', source: 'profile', conf: 0.95, re: /手机|联系电话|电话号码|mobile|phone|telephone|cellphone|^tel$/, exclude: /紧急|emergency|验证码|captcha/ },
    { key: 'name', source: 'profile', conf: 0.95, re: /姓名|真实姓名|fullname|realname|yourname|中文名|^name$|^xingming$/, exclude: /公司|company|学校|school|院校|紧急|emergency|英文|english|岗位|职位|项目|project|单位/ },
    { key: 'gender', source: 'profile', conf: 0.95, re: /性别|gender|^sex$/ },
    { key: 'birthday', source: 'profile', conf: 0.9, re: /出生|生日|birthday|birth_?date/ },
    { key: 'school', source: 'profile', conf: 0.95, re: /毕业院校|就读学校|学校名称|院校名称|学校|院校|university|college|school/, exclude: /高中|中学|初中|小学/ },
    { key: 'major', source: 'profile', conf: 0.95, re: /专业名称|就读专业|所学专业|专业|major/, exclude: /技能|skill/ },
    { key: 'degree', source: 'profile', conf: 0.95, re: /最高学历|学历|学位|degree|education_?level/, exclude: /第一学历|统招|全日制/ },
    { key: 'graduationDate', source: 'profile', conf: 0.9, re: /毕业时间|毕业年份|毕业日期|graduation|expected_?graduation|graduat/ },
    { key: 'city', source: 'profile', conf: 0.9, re: /现居|居住地|所在城市|现住|current_?city|现所在地|意向城市/ },
    { key: 'currentCompany', source: 'profile', conf: 0.85, re: /当前公司|目前公司|现公司|工作单位|单位名称|current_?company|company_?name/ },
    { key: 'currentTitle', source: 'profile', conf: 0.85, re: /当前职位|目前职位|现职位|职位名称|job_?title|current_?title|现任职务/ },
    { key: 'workYears', source: 'profile', conf: 0.85, re: /工作年限|从业年限|工作经验|years_?of_?experience|work_?experience/ },
    { key: 'expectedSalary', source: 'qa', qaKey: 'expectedSalary', conf: 0.9, re: /期望薪资|期望薪酬|薪资要求|期望待遇|期望月薪|salary_?expect|expected_?salary/ },
    { key: 'arrival', source: 'qa', qaKey: 'arrival', conf: 0.9, re: /到岗|入职时间|可入职|available_?date|onboard|何时到岗/ },
    { key: 'unifiedDegree', source: 'qa', qaKey: 'unifiedDegree', conf: 0.9, re: /统招|全日制|第一学历/ },
    { key: 'travel', source: 'qa', qaKey: 'travel', conf: 0.9, re: /出差|出差意愿|business_?trip/ },
    { key: 'overtime', source: 'qa', qaKey: 'overtime', conf: 0.85, re: /加班/ },
    { key: 'socialSecurity', source: 'qa', qaKey: 'socialSecurity', conf: 0.85, re: /社保|公积金|五险一金/ },
    { key: 'leaveReason', source: 'qa', qaKey: 'leaveReason', conf: 0.85, re: /离职原因|离开原因|辞职原因|为什么离职/ },
    { key: 'careerPlan', source: 'qa', qaKey: 'careerPlan', conf: 0.85, re: /职业规划|发展规划|职业目标/ },
    { key: 'whyCompany', source: 'qa', qaKey: 'whyCompany', conf: 0.85, re: /为什么选择|为什么应聘|应聘理由|选择理由|求职动机|选择我司|选择我们/ },
  ];

  function matchRule(ctx) {
    for (var i = 0; i < RULES.length; i += 1) {
      var r = RULES[i];
      if (!r.re.test(ctx)) continue;
      if (r.exclude && r.exclude.test(ctx)) continue;
      return r;
    }
    return null;
  }

  function valueForKey(profile, rule) {
    var p = profile || {};
    if (rule.source === 'profile') {
      var raw = p[rule.key] != null ? String(p[rule.key]).trim() : '';
      if (rule.key === 'workYears' && !raw && p.years != null && String(p.years).trim() !== '') raw = String(p.years).trim();
      return raw;
    }
    var qa = qaByKey(p, rule.qaKey);
    return qa ? qa.answer : '';
  }

  // ===== 下拉 / 单选选项映射 =====
  var DEGREE_GROUPS = [
    ['大专', '专科'],
    ['本科', '学士', '本科及以上'],
    ['硕士', '研究生', '硕士研究生'],
    ['博士', '博士研究生'],
    ['高中', '中专'],
  ];
  var YES_WORDS = ['是', '接受', '同意', '愿意', '可以', '能', '服从', '有', '已', '全日制', '统招', '正常'];
  var NO_WORDS = ['否', '不接受', '不同意', '不愿意', '不能', '无', '非全日制', '未', '不能接受'];

  function normOpt(v) {
    return cleanLabel(v).replace(/\s+/g, '').toLowerCase();
  }

  function optionLabel(o) {
    return String((o && (o.label || o.value)) || '');
  }

  function pickOption(options, value, semanticKey) {
    var val = String(value || '').trim();
    if (!val || !Array.isArray(options) || !options.length) return null;
    var nv = normOpt(val);
    var normOpts = options.map(function (o) { return { index: o.index, label: optionLabel(o), n: normOpt(optionLabel(o)), value: o.value }; });

    // 1) 学历分组
    if (semanticKey === 'degree') {
      for (var g = 0; g < DEGREE_GROUPS.length; g += 1) {
        var grp = DEGREE_GROUPS[g];
        if (grp.some(function (w) { return nv.indexOf(normOpt(w)) >= 0; })) {
          var hit = normOpts.find(function (o) { return grp.some(function (w) { return o.n.indexOf(normOpt(w)) >= 0; }); });
          if (hit) return hit;
        }
      }
    }
    // 2) 性别
    if (semanticKey === 'gender') {
      var g2 = nv.indexOf('女') >= 0 ? '女' : (nv.indexOf('男') >= 0 ? '男' : '');
      if (g2) {
        var hitG = normOpts.find(function (o) { return o.n === g2 || o.n.indexOf(g2) >= 0; });
        if (hitG) return hitG;
      }
    }
    // 3) 是非题（消费意图：肯定/否定；否定优先，避免「不接受」被「接受」吞掉）
    var wantsNo = NO_WORDS.some(function (w) { return nv === w || nv.indexOf(w) >= 0; });
    var wantsYes = !wantsNo && YES_WORDS.some(function (w) { return nv === w || nv.indexOf(w) >= 0; });
    if (wantsNo || wantsYes) {
      var wantPlain = wantsNo ? '否' : '是';
      var plainHit = normOpts.find(function (o) { return o.n === wantPlain; });
      if (plainHit) return plainHit;
      var words = wantsNo ? NO_WORDS : YES_WORDS;
      var altWords = wantsNo ? YES_WORDS : NO_WORDS;
      var hitWord = normOpts.find(function (o) {
        var hitW = words.some(function (w) { return o.n === w || o.n.indexOf(w) >= 0; });
        var hitAlt = altWords.some(function (w) { return o.n === w || o.n.indexOf(w) >= 0; });
        return hitW && !hitAlt;
      });
      if (hitWord) return hitWord;
    }
    // 4) 直接包含（互含）匹配
    var direct = normOpts.find(function (o) { return o.n === nv; }) || normOpts.find(function (o) { return o.n && (o.n.indexOf(nv) >= 0 || nv.indexOf(o.n) >= 0); });
    if (direct) return direct;
    // 5) 拆词：取 value 中的关键词段再匹配（如「一周内到岗」→「一周」）
    var tokens = val.split(/[\s,，、；;/]+/).filter(function (x) { return x.length >= 1; });
    for (var t = 0; t < tokens.length; t += 1) {
      var nt = normOpt(tokens[t]);
      if (!nt) continue;
      var hitT = normOpts.find(function (o) { return o.n === nt || o.n.indexOf(nt) >= 0 || nt.indexOf(o.n) >= 0; });
      if (hitT) return hitT;
    }
    return null;
  }

  function optionize(value, semanticKey, f) {
    // 单选组 / 下拉框需要映射到具体选项；普通文本直接返回原值
    if (f.tag !== 'select' && f.tag !== 'radio-group') return { ok: true, value: value, optionIndex: null, valueOut: value };
    var opt = pickOption(f.options || [], value, semanticKey);
    if (!opt) return { ok: false, value: '', optionIndex: null, valueOut: '' };
    return { ok: true, value: opt.value != null ? String(opt.value) : opt.label, optionIndex: opt.index, valueOut: opt.label };
  }

  /**
   * 生成填充计划（纯函数）。
   * @param {Array} fields 扫描器字段描述
   * @param {Object} profile { name, phone, email, ..., qa: [...] }
   */
  function buildFillPlan(fields, profile) {
    var list = Array.isArray(fields) ? fields : [];
    var p = profile && typeof profile === 'object' ? profile : {};
    var out = [];
    var summary = { total: list.length, fillable: 0, checked: 0, blocked: 0, unresolved: 0, manual: 0 };

    for (var i = 0; i < list.length; i += 1) {
      var f = list[i] || {};
      var index = typeof f.index === 'number' ? f.index : i;
      var label = cleanLabel(f.labelText || f.ariaLabel || f.placeholder || f.name || f.id || ('字段 ' + (index + 1)));
      var base = {
        index: index,
        label: label,
        tag: String(f.tag || 'input'),
        type: String(f.type || ''),
        name: String(f.name || ''),
        required: Boolean(f.required),
        empty: f.empty !== false,
        options: Array.isArray(f.options) ? f.options.map(function (o) { return { index: o.index, value: String(o.value == null ? '' : o.value), label: String(o.label == null ? '' : o.label) }; }) : null,
        value: '',
        optionIndex: null,
        source: '',
        confidence: 0,
        checked: false,
        blocked: false,
        reason: '',
      };

      var blocked = classifyBlocked(f);
      if (blocked) {
        base.blocked = true;
        base.reason = blocked.reason;
        if (/附件/.test(blocked.reason)) summary.manual += 1;
        else summary.blocked += 1;
        out.push(base);
        continue;
      }

      var ctx = contextOf(f);
      var rule = matchRule(ctx);
      var semanticKey = rule ? rule.key : '';
      var value = '';
      var source = '';
      var confidence = 0;

      if (rule) {
        value = valueForKey(p, rule);
        if (value) {
          source = rule.source;
          confidence = rule.conf;
        }
      }
      // 规则未命中或事实缺失 → 尝试问答库泛匹配（按字段标签 + 占位提示）
      if (!value && qaBank && qaBank.matchQA) {
        var qaHit = qaBank.matchQA([f.labelText, f.placeholder, f.name, f.id].join(' '), p.qa);
        if (qaHit) {
          value = qaHit.answer;
          source = 'qa';
          confidence = 0.85;
          if (!semanticKey) semanticKey = 'qa:' + qaHit.id;
        }
      }

      if (!value) {
        base.reason = rule ? '本地资料 / 问答库里还没有对应答案' : '未识别字段语义，请人工填写';
        base.unresolved = true;
        summary.unresolved += 1;
        if (f.empty !== false) summary.fillable += 1;
        out.push(base);
        continue;
      }

      var mapped = optionize(value, semanticKey, f);
      if (!mapped.ok) {
        base.reason = '选项里找不到匹配项，请人工选择';
        base.unresolved = true;
        summary.unresolved += 1;
        if (f.empty !== false) summary.fillable += 1;
        out.push(base);
        continue;
      }
      if (f.tag === 'select' || f.tag === 'radio-group') {
        confidence = Math.min(confidence, 0.9);
      }

      base.value = mapped.valueOut;
      base.optionIndex = mapped.optionIndex;
      base.source = source;
      base.confidence = confidence;

      if (!base.empty) {
        base.reason = '字段已有内容，默认不覆盖（可手动勾选替换）';
      } else if (confidence >= 0.85) {
        base.checked = true;
        base.reason = source === 'profile' ? '来自本地资料' : '来自网申问答库';
      } else {
        base.reason = '置信度较低，默认不勾选，请核对后再勾';
      }
      if (base.checked) summary.checked += 1;
      if (base.empty) summary.fillable += 1;
      out.push(base);
    }
    return { ok: true, fields: out, summary: summary };
  }

  var api = {
    buildFillPlan: buildFillPlan,
    pickOption: pickOption,
    classifyBlocked: classifyBlocked,
  };
  root.BossClawFillProfile = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
