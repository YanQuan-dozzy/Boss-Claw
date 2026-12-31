// BossClaw 浏览器扩展 · 网申高频问答库（A2）
//
// 预置 10 条高频网申问题（拍板 D6），用户自行填写答案，仅存本机 chrome.storage.local；
// 纯函数模块：可在 Node 侧离线回归，不碰 chrome.*。
// 映射来源顺序：本地资料（事实字段）→ 问答库（本模块）→ 规则词典（fillProfile.js）；缺事实留空，不编造。

(function (root) {
  'use strict';

  var PRESET_QA = [
    { id: 'qa-arrival', key: 'arrival', question: '到岗时间', aliases: ['到岗', '入职时间', '可入职', '最快到岗', '何时到岗', '到岗时间'], placeholder: '如：一周内 / 一个月内 / 随时' },
    { id: 'qa-salary', key: 'expectedSalary', question: '期望薪资口径', aliases: ['期望薪资', '期望薪酬', '薪资要求', '薪酬期望', '期望月薪', '月薪要求', '期望工资'], placeholder: '如：25-30K（月薪）' },
    { id: 'qa-travel', key: 'travel', question: '是否接受出差', aliases: ['出差'], placeholder: '如：接受 / 可短期出差 / 不接受' },
    { id: 'qa-overtime', key: 'overtime', question: '加班态度', aliases: ['加班'], placeholder: '如：可接受合理加班' },
    { id: 'qa-leave', key: 'leaveReason', question: '离职原因', aliases: ['离职原因', '离开原因', '为什么离职', '辞职原因'], placeholder: '一句话说明' },
    { id: 'qa-plan', key: 'careerPlan', question: '职业规划', aliases: ['职业规划', '五年规划', '职业发展', '发展方向'], placeholder: '一到两句，结合应聘岗位' },
    { id: 'qa-why', key: 'whyCompany', question: '为什么选择我司', aliases: ['为什么选择', '为什么应聘', '应聘理由', '选择我们公司', '选择我司', '求职动机', '入职意愿'], placeholder: '结合岗位/公司，一两句' },
    { id: 'qa-unified', key: 'unifiedDegree', question: '是否统招全日制', aliases: ['统招', '全日制', '第一学历'], placeholder: '如：是 / 否' },
    { id: 'qa-social', key: 'socialSecurity', question: '社保公积金', aliases: ['社保', '公积金', '五险一金'], placeholder: '如：正常缴纳 / 已停缴' },
    { id: 'qa-emergency', key: 'emergencyContact', question: '紧急联系人', aliases: ['紧急联系人', '紧急联络人', '紧急联系人电话', '联系人电话'], placeholder: '姓名 + 关系 + 电话' },
  ];

  function defaults() {
    return PRESET_QA.map(function (q) {
      return { id: q.id, key: q.key, question: q.question, aliases: q.aliases.slice(), placeholder: q.placeholder, answer: '', preset: true };
    });
  }

  function normalizeText(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/[\s\u3000（）()【】\[\]：:，,。.、<>《》\/\\|_\-]+/g, '');
  }

  /** 归一化问答库：保留预置 10 条（缺失则补回），附加用户自定义条目。 */
  function normalizeBank(input) {
    var list = Array.isArray(input) ? input : [];
    var byId = {};
    list.forEach(function (it) {
      if (it && typeof it === 'object' && it.id) byId[String(it.id)] = it;
    });
    var out = PRESET_QA.map(function (q) {
      var cur = byId[q.id] || {};
      return {
        id: q.id,
        key: q.key,
        question: q.question,
        aliases: q.aliases.slice(),
        placeholder: q.placeholder,
        answer: String(cur.answer || '').slice(0, 1000),
        preset: true,
      };
    });
    var presetIds = new Set(out.map(function (q) { return q.id; }));
    list.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      var id = String(it.id || '');
      if (!id || presetIds.has(id)) return;
      var question = String(it.question || '').trim().slice(0, 120);
      if (!question) return;
      out.push({
        id: id,
        key: String(it.key || id).slice(0, 40),
        question: question,
        aliases: Array.isArray(it.aliases) ? it.aliases.map(String).slice(0, 12) : [],
        placeholder: String(it.placeholder || '').slice(0, 120),
        answer: String(it.answer || '').slice(0, 1000),
        preset: false,
      });
    });
    return out;
  }

  function setAnswer(bank, id, answer) {
    return normalizeBank(bank).map(function (q) {
      if (q.id !== id) return q;
      return Object.assign({}, q, { answer: String(answer == null ? '' : answer).slice(0, 1000) });
    });
  }

  /**
   * 在问答库里找与问题文本最匹配、且**已填写答案**的条目。
   * 匹配口径：别名（含用户自定义问题文本）在归一化文本中出现，取最长命中；没有答案视为未命中。
   */
  function matchQA(text, bank) {
    var t = normalizeText(text);
    if (!t) return null;
    var list = normalizeBank(bank);
    var best = null;
    var bestScore = 0;
    for (var i = 0; i < list.length; i += 1) {
      var q = list[i];
      var answer = String(q.answer || '').trim();
      if (!answer) continue;
      var cands = [q.question].concat(q.aliases || []);
      for (var j = 0; j < cands.length; j += 1) {
        var a = normalizeText(cands[j]);
        if (!a || a.length < 2) continue;
        if (t.indexOf(a) >= 0 || (a.length >= 4 && a.indexOf(t) >= 0)) {
          if (a.length > bestScore) {
            bestScore = a.length;
            best = { id: q.id, question: q.question, answer: answer, matched: cands[j] };
          }
        }
      }
    }
    return best;
  }

  var api = { PRESET_QA: PRESET_QA, defaults: defaults, normalizeBank: normalizeBank, setAnswer: setAnswer, matchQA: matchQA, normalizeText: normalizeText };
  root.BossClawQaBank = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
