// BossClaw 浏览器扩展 · 独立设置（本机求职偏好 / 匹配阈值 / 记录上限）
//
// 定位：不连接桌面端也能独立配置的偏好与阈值。只存扩展本机存储（bc_settings），不参与任何自动投递 / 自动发送。
// 纯函数、零依赖，浏览器侧由 background.js importScripts 后调用，Node 侧由回归脚本 require。
//
// 口径：
//   · 偏好评估只做「可解释的提示」：符合 / 不符合（带原因）/ 未判定；地点、薪资、公司等字段未识别时不判不符。
//   · 匹配阈值只改「独立模式关键词覆盖率」的档位映射；桌面端返回的匹配结果不受影响。
//   · 导出设置只含偏好、阈值与记录上限，不含 API Key、配对令牌与采集记录。

(function (root) {
  'use strict';

  // 月工作日对齐桌面端 workSchedule 口径：周天数 × 52 / 12（默认五天工作制）
  var WORK_DAYS_PER_MONTH = 5 * 52 / 12;
  var WORK_HOURS_PER_DAY = 8;

  var MAX_JOBS_MIN = 100;
  var MAX_JOBS_MAX = 1000;
  var MAX_JOBS_DEFAULT = 300;

  var LIMITS = {
    cities: 10,
    terms: 20,
    companies: 20,
    cityLen: 20,
    termLen: 30,
    companyLen: 40,
    salaryMinK: 500,
  };

  var JOB_TYPES = [
    { id: 'any', label: '不限' },
    { id: 'fulltime', label: '全职' },
    { id: 'internship', label: '实习' },
    { id: 'parttime', label: '兼职' },
  ];

  var DEFAULT_MATCH = { strongMin: 81, matchMin: 65, cautiousMin: 50 };

  function cleanList(input, maxItems, maxLen) {
    var arr = Array.isArray(input) ? input : String(input == null ? '' : input).split(/[,，、;；\n]+/);
    var out = [];
    var seen = {};
    for (var i = 0; i < arr.length && out.length < maxItems; i += 1) {
      var s = String(arr[i] == null ? '' : arr[i]).replace(/\s+/g, ' ').trim().slice(0, maxLen || 30);
      if (!s) continue;
      var key = s.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      out.push(s);
    }
    return out;
  }

  function intOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.round(n);
  }

  function clampInt(v, min, max, def) {
    var n = intOrNull(v);
    if (n === null) return def;
    return Math.min(max, Math.max(min, n));
  }

  function thresholdsValid(t) {
    var s = intOrNull(t && t.strongMin);
    var m = intOrNull(t && t.matchMin);
    var c = intOrNull(t && t.cautiousMin);
    if (s === null || m === null || c === null) return false;
    if (s < 0 || s > 100 || m < 0 || m > 100 || c < 0 || c > 100) return false;
    return s > m && m > c;
  }

  function thresholdsOf(raw) {
    var m = raw && typeof raw === 'object' ? raw : {};
    var t = {
      strongMin: intOrNull(m.strongMin) === null ? DEFAULT_MATCH.strongMin : intOrNull(m.strongMin),
      matchMin: intOrNull(m.matchMin) === null ? DEFAULT_MATCH.matchMin : intOrNull(m.matchMin),
      cautiousMin: intOrNull(m.cautiousMin) === null ? DEFAULT_MATCH.cautiousMin : intOrNull(m.cautiousMin),
    };
    return thresholdsValid(t) ? t : { strongMin: DEFAULT_MATCH.strongMin, matchMin: DEFAULT_MATCH.matchMin, cautiousMin: DEFAULT_MATCH.cautiousMin };
  }

  function normalizeSettings(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var pref = r.preference && typeof r.preference === 'object' ? r.preference : {};
    var jobType = JOB_TYPES.some(function (x) { return x.id === pref.jobType; }) ? pref.jobType : 'any';
    var rec = r.records && typeof r.records === 'object' ? r.records : {};
    return {
      version: 1,
      preference: {
        cities: cleanList(pref.cities, LIMITS.cities, LIMITS.cityLen),
        jobType: jobType,
        minSalaryK: clampInt(pref.minSalaryK, 0, LIMITS.salaryMinK, 0),
        includeTerms: cleanList(pref.includeTerms, LIMITS.terms, LIMITS.termLen),
        excludeTerms: cleanList(pref.excludeTerms, LIMITS.terms, LIMITS.termLen),
        excludeCompanies: cleanList(pref.excludeCompanies, LIMITS.companies, LIMITS.companyLen),
      },
      match: thresholdsOf(r.match),
      records: { maxJobs: clampInt(rec.maxJobs, MAX_JOBS_MIN, MAX_JOBS_MAX, MAX_JOBS_DEFAULT) },
    };
  }

  function defaultSettings() {
    return normalizeSettings(null);
  }

  /** 表单输入校验：阈值必须 推荐 > 匹配 > 谨慎 且 0-100；记录上限 100-1000；薪资下限 0-500。 */
  function validateSettingsInput(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var m = r.match && typeof r.match === 'object' ? r.match : {};
    var s = intOrNull(m.strongMin);
    var mt = intOrNull(m.matchMin);
    var c = intOrNull(m.cautiousMin);
    if (s === null || mt === null || c === null) return { ok: false, error: 'match_thresholds' };
    if (s < 0 || s > 100 || mt < 0 || mt > 100 || c < 0 || c > 100) return { ok: false, error: 'match_thresholds' };
    if (!(s > mt && mt > c)) return { ok: false, error: 'match_thresholds' };
    var rec = r.records && typeof r.records === 'object' ? r.records : {};
    if (rec.maxJobs !== undefined && rec.maxJobs !== '') {
      var maxJobs = intOrNull(rec.maxJobs);
      if (maxJobs === null || maxJobs < MAX_JOBS_MIN || maxJobs > MAX_JOBS_MAX) return { ok: false, error: 'records_max' };
    }
    var pref = r.preference && typeof r.preference === 'object' ? r.preference : {};
    if (pref.minSalaryK !== undefined && pref.minSalaryK !== '') {
      var sal = intOrNull(pref.minSalaryK);
      if (sal === null || sal < 0 || sal > LIMITS.salaryMinK) return { ok: false, error: 'min_salary' };
    }
    if (pref.jobType !== undefined && !JOB_TYPES.some(function (x) { return x.id === pref.jobType; })) {
      return { ok: false, error: 'job_type' };
    }
    return { ok: true };
  }

  function hasPreference(raw) {
    var s = normalizeSettings(raw);
    var p = s.preference;
    return Boolean(p.cities.length || p.includeTerms.length || p.excludeTerms.length || p.excludeCompanies.length ||
      p.minSalaryK > 0 || p.jobType !== 'any');
  }

  function fmtK(v) {
    var n = Math.round(Number(v) * 10) / 10;
    return (Math.abs(n - Math.round(n)) < 1e-9 ? String(Math.round(n)) : n.toFixed(1)) + 'K';
  }

  /**
   * 从岗位薪资文本解析「月薪下限（K/月）」，解析不出返回 null（不判不符）。
   * 支持：30-50K / 15K-25K / 1.5-2.5万 / 8千-1.2万 / 19000–28000 CNY/月 / 200-300元/天 / 25元/小时 / 20-30万/年 / 30K·13薪。
   */
  function parseSalaryMonthlyK(input) {
    var raw = String(input == null ? '' : input).trim();
    if (!raw) return null;
    if (/面议|不限|暂无|待定|经验|应届|在校/.test(raw)) return null;
    var s = raw
      .replace(/[，,]/g, ' ')
      .replace(/[–—~～至到]/g, '-')
      .replace(/／/g, '/')
      .replace(/\s+/g, ' ')
      .replace(/¥|￥/g, '元')
      .replace(/CNY|RMB/gi, '元');
    var numMatch = s.match(/\d+(?:\.\d+)?/);
    if (!numMatch) return null;
    var a = Number(numMatch[0]);
    if (!Number.isFinite(a) || a <= 0) return null;

    // 第一个数字紧邻的单位优先（处理「8千-1.2万」这类混合写法）
    var unit = '';
    var m = s.match(/(\d+(?:\.\d+)?)\s*(万|千|[kK]|元)/);
    if (m && Number(m[1]) === a) unit = m[2];
    if (!unit) {
      if (/万/.test(s)) unit = '万';
      else if (/[kK千]/.test(s)) unit = 'K';
      else if (/元/.test(s) || a >= 1000) unit = '元';
      else unit = 'K';
    }
    var factor = unit === '万' ? 10000 : (unit === '千' || unit === 'k' || unit === 'K' ? 1000 : 1);
    var yuan = a * factor;

    var period = 'month';
    if (/元\s*\/\s*(天|日)|元每天|\/\s*天|\/\s*日|日薪|天薪/.test(s)) period = 'day';
    else if (/元\s*\/\s*(小时|时)|元每小时|时薪/.test(s)) period = 'hour';
    else if (/\/\s*年|年薪|万\s*年/.test(s)) period = 'year';
    if (period === 'day') yuan = yuan * WORK_DAYS_PER_MONTH;
    else if (period === 'hour') yuan = yuan * WORK_HOURS_PER_DAY * WORK_DAYS_PER_MONTH;
    else if (period === 'year') yuan = yuan / 12;

    var k = yuan / 1000;
    if (!Number.isFinite(k) || k <= 0 || k > 9999) return null;
    return Math.round(k * 10) / 10;
  }

  function lower(v) {
    return String(v == null ? '' : v).toLowerCase();
  }

  function hitAny(text, terms) {
    var t = lower(text);
    for (var i = 0; i < terms.length; i += 1) {
      if (t.indexOf(lower(terms[i])) >= 0) return terms[i];
    }
    return '';
  }

  /**
   * 求职偏好评估：返回 { configured, level, label, hits, misses, unknown }。
   * level: fit（全部可判项命中）/ unfit（存在明确不符）/ unknown（未配置或缺少可判字段）。
   * 缺字段（地点/公司/薪资未识别）记 unknown，不判不符。
   */
  function evaluatePreference(job, rawSettings) {
    var s = normalizeSettings(rawSettings);
    var p = s.preference;
    var j = job && typeof job === 'object' ? job : {};
    var title = String(j.title || '').trim();
    var company = String(j.company || '').trim();
    var location = String(j.location || '').trim();
    var salaryText = String(j.salary || '').trim();
    var desc = String(j.description || '').trim();
    var fields = lower(title + '\n' + desc);
    var allText = lower([title, company, location, salaryText, desc].join('\n'));
    var hits = [];
    var misses = [];
    var unknown = [];

    if (p.cities.length) {
      if (!location) unknown.push('地点未识别');
      else {
        var city = hitAny(location, p.cities);
        if (city) hits.push('地点命中目标城市：' + city);
        else misses.push('地点不在目标城市（' + location + '）');
      }
    }

    if (p.includeTerms.length) {
      if (!fields.trim()) unknown.push('缺少岗位标题与 JD');
      else {
        var inc = hitAny(fields, p.includeTerms);
        if (inc) hits.push('命中岗位关键词：' + inc);
        else misses.push('未命中岗位关键词：' + p.includeTerms.join('、'));
      }
    }

    if (p.excludeTerms.length) {
      var exHit = [];
      for (var i = 0; i < p.excludeTerms.length; i += 1) {
        if (allText.indexOf(lower(p.excludeTerms[i])) >= 0) exHit.push(p.excludeTerms[i]);
      }
      if (exHit.length) misses.push('命中排除关键词：' + exHit.join('、'));
    }

    if (p.excludeCompanies.length) {
      if (company) {
        var coHit = hitAny(company, p.excludeCompanies);
        if (coHit) misses.push('命中排除公司：' + coHit);
      } else {
        unknown.push('公司未识别');
      }
    }

    if (p.minSalaryK > 0) {
      var floor = parseSalaryMonthlyK(salaryText);
      if (floor === null) unknown.push('薪资未识别，无法比较 ' + fmtK(p.minSalaryK) + ' 下限');
      else if (floor < p.minSalaryK) misses.push('薪资下限 ' + fmtK(floor) + ' 低于期望 ' + fmtK(p.minSalaryK));
      else hits.push('薪资下限 ' + fmtK(floor) + ' 达到期望');
    }

    if (p.jobType === 'fulltime') {
      if (/实习|intern/i.test(title) || /兼职|part[\s-]?time/i.test(title)) misses.push('岗位为实习/兼职，不符合全职期望');
      else hits.push('未发现实习/兼职标记');
    } else if (p.jobType === 'internship') {
      if (/实习|intern/i.test(title + '\n' + desc)) hits.push('实习岗位');
      else unknown.push('未发现实习标记');
    } else if (p.jobType === 'parttime') {
      if (/兼职|part[\s-]?time/i.test(title + '\n' + desc)) hits.push('兼职岗位');
      else unknown.push('未发现兼职标记');
    }

    var configured = hasPreference(s);
    var level = misses.length ? 'unfit' : (hits.length ? 'fit' : 'unknown');
    if (!configured) { level = 'unknown'; hits = []; misses = []; unknown = []; }
    return {
      configured: configured,
      level: level,
      label: !configured ? '未设置' : level === 'fit' ? '符合偏好' : level === 'unfit' ? '不符合偏好' : '未判定',
      hits: hits,
      misses: misses,
      unknown: unknown,
    };
  }

  function maxJobsOf(raw) {
    return normalizeSettings(raw).records.maxJobs;
  }

  /** 导出设置（不含 AI 密钥 / 配对令牌 / 采集记录）。 */
  function exportSettings(raw, now) {
    return JSON.stringify({
      app: 'bossclaw-extension',
      kind: 'settings',
      version: 1,
      exportedAt: new Date(Number(now) || Date.now()).toISOString(),
      settings: normalizeSettings(raw),
    }, null, 2);
  }

  /** 导入设置：只接受本扩展导出的 kind=settings 文件，字段经 normalize 白名单清洗。 */
  function importSettings(text) {
    var parsed;
    try {
      parsed = JSON.parse(String(text == null ? '' : text));
    } catch (e) {
      return { ok: false, error: 'invalid_json' };
    }
    if (!parsed || typeof parsed !== 'object' || parsed.kind !== 'settings' ||
        !parsed.settings || typeof parsed.settings !== 'object') {
      return { ok: false, error: 'invalid_format' };
    }
    return { ok: true, settings: normalizeSettings(parsed.settings) };
  }

  var api = {
    LIMITS: LIMITS,
    JOB_TYPES: JOB_TYPES,
    MAX_JOBS_MIN: MAX_JOBS_MIN,
    MAX_JOBS_MAX: MAX_JOBS_MAX,
    MAX_JOBS_DEFAULT: MAX_JOBS_DEFAULT,
    WORK_DAYS_PER_MONTH: WORK_DAYS_PER_MONTH,
    cleanList: cleanList,
    thresholdsValid: thresholdsValid,
    thresholdsOf: thresholdsOf,
    normalizeSettings: normalizeSettings,
    defaultSettings: defaultSettings,
    validateSettingsInput: validateSettingsInput,
    hasPreference: hasPreference,
    parseSalaryMonthlyK: parseSalaryMonthlyK,
    evaluatePreference: evaluatePreference,
    maxJobsOf: maxJobsOf,
    exportSettings: exportSettings,
    importSettings: importSettings,
  };

  root.BossClawSettings = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
