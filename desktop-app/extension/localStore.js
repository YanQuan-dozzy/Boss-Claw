// BossClaw 浏览器扩展 · 本地采集库（独立模式，不依赖 BossClaw 桌面端也能工作）
//
// 纯函数模块：不碰 chrome.* API，浏览器侧由 background.js importScripts 后调用，
// Node 侧由 scripts/extension-standalone-regression.mjs 直接 require 做离线回归。
// 本机存储为 chrome.storage.local，已关联岗位的跟踪字段通过配对后的本机桥交换。

(function (root) {
  'use strict';

  var VALID_STATUS = ['new', 'applied', 'ignored'];
  var MAX_JOBS = 300;
  var MAX_JOBS_MIN = 100;
  var MAX_JOBS_MAX = 1000;

  /** 本机记录上限：扩展独立设置可调（100–1000），非法/缺省回落 300。 */
  function normalizeMaxJobs(v) {
    if (v === null || v === undefined || v === '') return MAX_JOBS;
    var n = Math.floor(Number(v));
    if (!Number.isFinite(n)) return MAX_JOBS;
    return Math.min(MAX_JOBS_MAX, Math.max(MAX_JOBS_MIN, n));
  }

  function cleanStr(v, max) {
    return String(v == null ? '' : v)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max || 200);
  }

  function cleanMultiline(v, max) {
    return String(v == null ? '' : v)
      .replace(/\r\n/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, max || 20000);
  }

  /** URL 归一化（与桌面端 extensionBridge.cjs::normalizeUrl 同口径：保留岗位路由和业务参数，移除页内锚点和跟踪参数）。 */
  function normalizeUrl(input) {
    var raw = String(input || '').trim();
    if (!raw) return '';
    try {
      var u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (!/^#!?\//.test(u.hash)) u.hash = '';
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from', 'ka', 'ref'].forEach(function (k) {
        u.searchParams.delete(k);
      });
      // 四平台列表链接会去掉这两个跟踪参数，详情页判重也要保持一致。
      if (/(^|\.)(zhipin\.com|liepin\.com|zhaopin\.com|51job\.com)$/.test(u.hostname)) {
        u.searchParams.delete('securityId');
        u.searchParams.delete('lid');
      }
      return u.origin + u.pathname.replace(/\/$/, '') + u.search + u.hash;
    } catch (e) {
      return '';
    }
  }

  function hashId(str) {
    var h1 = 0x811c9dc5;
    var h2 = 0x1000193 >>> 0;
    var s = String(str || '');
    for (var i = 0; i < s.length; i += 1) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
    }
    return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 14);
  }

  /** 由扩展上报的 payload 生成一条本地记录（字段缺失留空，不猜）。 */
  function makeJobRecord(payload, opts) {
    var o = opts || {};
    var p = payload && typeof payload === 'object' ? payload : {};
    var j = p.job && typeof p.job === 'object' ? p.job : {};
    var url = String(p.url || j.url || '').trim();
    var title = cleanStr(j.title, 200);
    var company = cleanStr(j.company, 120);
    var platformRaw = cleanStr(j.platform, 20).toLowerCase();
    var platform = ['boss', 'liepin', 'zhaopin', 'job51'].indexOf(platformRaw) >= 0 ? platformRaw : '';
    var ex = p.extract && typeof p.extract === 'object' ? p.extract : {};
    var id = 'ext-' + hashId(normalizeUrl(url) + '|' + title.toLowerCase() + '|' + company.toLowerCase());
    return {
      id: id,
      capturedAt: Number(o.now) || Date.now(),
      source: o.source === 'bridge' ? 'bridge' : 'local',
      status: 'new',
      url: /^https?:\/\//i.test(url) ? url : '',
      pageTitle: cleanStr(p.pageTitle, 200),
      job: {
        title: title,
        company: company,
        location: cleanStr(j.location, 120),
        salary: cleanStr(j.salary, 80),
        description: cleanMultiline(j.description, 20000),
        platform: platform,
        site: cleanStr(j.site, 120),
      },
      extract: {
        method: ['json-ld', 'site', 'heuristic', 'page', 'manual'].indexOf(ex.method) >= 0 ? ex.method : 'page',
        confidence: Number.isFinite(Number(ex.confidence)) ? Math.max(0, Math.min(1, Number(ex.confidence))) : 0,
      },
    };
  }

  function isSameJob(a, b) {
    var ua = normalizeUrl(a && a.url);
    var ub = normalizeUrl(b && b.url);
    if (ua && ub) return ua === ub;
    var ta = cleanStr(a && a.job && a.job.title, 200).toLowerCase();
    var tb = cleanStr(b && b.job && b.job.title, 200).toLowerCase();
    var ca = cleanStr(a && a.job && a.job.company, 120).toLowerCase();
    var cb = cleanStr(b && b.job && b.job.company, 120).toLowerCase();
    return Boolean(ta && ta === tb && ca && ca === cb);
  }

  /** 是否「待补 JD」：列表页批量采集只有链接/标题，或描述为空/过短。 */
  function isIncomplete(rec) {
    if (!rec) return true;
    // 口径以「JD 是否有实际内容」为准：补齐描述后即使旧标记还在也不再算待补
    var d = cleanMultiline(rec.job && rec.job.description, 20000);
    return d.length < 20;
  }

  /**
   * 合并记录：只把新记录里「有值而旧记录为空」的字段补进去（不覆盖旧记录已有内容与状态）。
   * 用于：列表页先入库 URL/标题 → 打开详情页「读取当前岗位」后补全 JD/公司/地点/薪资。
   */
  function mergeRecord(existing, incoming) {
    var a = Object.assign({}, existing, { job: Object.assign({}, existing && existing.job) });
    var b = incoming || {};
    var bj = b.job || {};
    var changed = false;
    var fill = function (obj, key, val) {
      if ((obj[key] === '' || obj[key] == null) && val != null && String(val) !== '') {
        obj[key] = val;
        changed = true;
      }
    };
    fill(a, 'url', b.url);
    fill(a, 'pageTitle', b.pageTitle);
    if (a.job.title === '（未识别标题）' && bj.title && bj.title !== a.job.title) {
      a.job.title = bj.title;
      changed = true;
    } else {
      fill(a.job, 'title', bj.title);
    }
    fill(a.job, 'company', bj.company);
    fill(a.job, 'location', bj.location);
    fill(a.job, 'salary', bj.salary);
    fill(a.job, 'platform', bj.platform);
    fill(a.job, 'site', bj.site);
    // 重复导入只恢复本机从未设置过的跟进字段，显式清空也算一次编辑。
    ['starred', 'note', 'followUp'].forEach(function (key) {
      if (a[key] === undefined && b[key] !== undefined) {
        a[key] = b[key];
        changed = true;
      }
    });
    if (b.history?.length) {
      var history = cleanHistory([...(a.history || []), ...b.history]);
      if (JSON.stringify(history) !== JSON.stringify(a.history || [])) {
        a.history = history;
        changed = true;
      }
    }
    var incomingDesc = cleanMultiline(bj.description, 20000);
    var existingDesc = cleanMultiline(a.job.description, 20000);
    if (existingDesc.length < 20 && incomingDesc.length > existingDesc.length) {
      a.job.description = incomingDesc;
      changed = true;
    }
    if (b.extract && typeof b.extract === 'object' && (!a.extract || Number(b.extract.confidence) > Number(a.extract.confidence || 0))) {
      a.extract = b.extract;
      changed = true;
    }
    if (a.incomplete === true && isIncomplete(a) === false) {
      a.incomplete = false;
      changed = true;
    }
    return { record: stampTracking(existing, a), changed: changed };
  }

  /**
   * 入库去重：URL 相同，或缺链接时「标题 + 公司」相同即视为同一条；默认不重复添加。
   * opts.merge=true 时，重复记录会用新数据补全空字段（返回 updated=true 时调用方应写回）。
   */
  function upsertJob(list, record, opts) {
    var arr = Array.isArray(list) ? list.slice() : [];
    var merge = Boolean(opts && opts.merge);
    var max = normalizeMaxJobs(opts && opts.maxJobs);
    for (var i = 0; i < arr.length; i += 1) {
      if (isSameJob(arr[i], record)) {
        if (!merge) return { list: arr, record: arr[i], duplicate: true, updated: false };
        var m = mergeRecord(arr[i], record);
        if (m.changed) {
          arr[i] = m.record;
          return { list: arr, record: m.record, duplicate: true, updated: true };
        }
        return { list: arr, record: arr[i], duplicate: true, updated: false };
      }
    }
    if (opts && opts.restore) {
      // 备份按显示顺序写出。恢复时保留本机记录，且不颠倒备份。
      if (arr.length >= max) return { list: arr, skipped: true };
      arr.push(record);
    } else arr.unshift(record);
    if (arr.length > max) arr.length = max;
    return { list: arr, record: record, duplicate: false, updated: false };
  }

  function localDay(date) {
    var d = date || new Date();
    return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  }

  function validDay(day) {
    if (typeof day !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) return false;
    var d = new Date(day + 'T12:00:00');
    return Number.isFinite(d.getTime()) && localDay(d) === day;
  }

  function isDue(record, today) {
    return record.status !== 'ignored' && validDay(record.followUp) && record.followUp <= (today || localDay());
  }

  function trackingFields(input) {
    var fields = {};
    if (typeof input.note === 'string') fields.note = cleanMultiline(input.note, 1000);
    if (typeof input.starred === 'boolean') fields.starred = input.starred;
    if (input.followUp === '' || validDay(input.followUp)) fields.followUp = input.followUp;
    return fields;
  }

  function cleanHistory(input) {
    if (!Array.isArray(input)) return [];
    var seen = new Set();
    return input.slice(0, 100).flatMap(function (entry) {
      if (!entry || !['desktop', 'extension'].includes(entry.origin) ||
          !Number.isSafeInteger(entry.at) || entry.at <= 0 || entry.at > Date.now() + 60000 ||
          typeof entry.text !== 'string') return [];
      var text = cleanMultiline(entry.text, 200);
      var key = entry.origin + '-' + entry.at;
      if (!text || seen.has(key)) return [];
      seen.add(key);
      return [{ origin: entry.origin, at: entry.at, text: text }];
    }).sort(function (a, b) { return b.at - a.at || a.origin.localeCompare(b.origin); }).slice(0, 20);
  }

  function trackingSnapshot(rec) {
    var clocks = rec.trackingClocks || {
      starred: rec.starred ? 1 : 0, note: rec.note ? 1 : 0,
      status: rec.status === 'new' ? 0 : 1, followUp: rec.followUp ? 1 : 0,
    };
    return {
      starred: Boolean(rec.starred), note: rec.note || '', status: rec.status || 'new',
      followUp: rec.followUp || '', history: cleanHistory(rec.history), clocks: { ...clocks },
      appliedAt: rec.status === 'applied' ? rec.appliedAt || rec.capturedAt : 0,
      appliedBy: rec.status === 'applied' && rec.appliedBy === 'page_signal' ? 'page_signal' : '',
    };
  }

  function stampTracking(old, next) {
    var now = Date.now();
    var clocks = trackingSnapshot(old).clocks;
    var changed = old.history !== next.history;
    for (var field of ['starred', 'note', 'status', 'followUp']) {
      if (old[field] === next[field]) continue;
      clocks[field] = Math.max(now, clocks[field] + 1);
      changed = true;
    }
    if (!changed) return next;
    return { ...next, trackingClocks: clocks, trackingChangedAt: Math.max(now, (old.trackingChangedAt || 0) + 1), syncRevision: 0 };
  }

  function syncRequest(record) {
    if (!record.bridgeId || !record.syncedAt || !normalizeUrl(record.url)) return null;
    var request = { id: record.bridgeId, url: normalizeUrl(record.url), revision: record.syncRevision || 0 };
    if (!request.revision) request.data = trackingSnapshot(record);
    return request;
  }

  function applySyncReply(current, sent, reply) {
    // 请求期间有本地编辑、删除或重新关联时，保留当前记录，下一次带新值重试。
    if (!reply || !current || reply.id !== sent.bridgeId || current.bridgeId !== sent.bridgeId ||
        current.id !== sent.id || current.syncedAt !== sent.syncedAt || current.trackingChangedAt !== sent.trackingChangedAt) return current;
    if (reply.missing) return current.syncMissing ? current : { ...current, syncMissing: true };
    if (!Number.isSafeInteger(reply.revision) || reply.revision < 1) return current;
    var data = reply.data;
    if (!data) return current.syncMissing ? { ...current, syncMissing: false } : current;
    if (!VALID_STATUS.includes(data.status) || !data.clocks ||
        !['starred', 'note', 'status', 'followUp'].every(k => Number.isSafeInteger(data.clocks[k]) && data.clocks[k] >= 0)) return current;
    var next = {
      ...current, ...trackingFields(data), history: cleanHistory(data.history),
      status: data.status, trackingClocks: data.clocks, syncRevision: reply.revision, syncMissing: false,
    };
    delete next.appliedAt;
    delete next.appliedBy;
    if (data.status === 'applied') {
      next.appliedAt = data.appliedAt;
      if (data.appliedBy === 'page_signal') next.appliedBy = 'page_signal';
    }
    return next;
  }

  function setJobTracking(list, id, patch) {
    var fields = trackingFields(patch || {});
    if (patch && patch.followUp !== undefined && fields.followUp === undefined) return { ok: false, error: 'invalid_date' };
    var idx = list.findIndex(function (rec) { return rec.id === id; });
    if (idx < 0) return { ok: false, error: 'missing_job' };
    var next = list.slice();
    var entry = typeof patch?.entry === 'string' ? cleanMultiline(patch.entry, 200) : '';
    if (entry) {
      var history = cleanHistory(list[idx].history);
      var at = Math.max(Date.now(), (history[0]?.at || 0) + 1);
      fields.history = [{ origin: 'extension', at: at, text: entry }, ...history].slice(0, 20);
    }
    next[idx] = stampTracking(list[idx], Object.assign({}, list[idx], fields));
    return { ok: true, list: next };
  }

  /** 从导出过的 JSON 备份导入：校验字段 → 去重合并 → 返回新列表与统计。 */
  function importJobsJson(list, text, opts) {
    var parsed = null;
    try {
      parsed = JSON.parse(String(text || ''));
    } catch (e) {
      return { ok: false, error: 'invalid_json', list: Array.isArray(list) ? list : [], added: 0, merged: 0, invalid: 0 };
    }
    var items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
    if (!items) return { ok: false, error: 'invalid_format', list: Array.isArray(list) ? list : [], added: 0, merged: 0, invalid: 0 };
    var out = Array.isArray(list) ? list.slice() : [];
    var max = normalizeMaxJobs(opts && opts.maxJobs);
    var added = 0;
    var merged = 0;
    var invalid = 0;
    var skipped = Math.max(0, items.length - 2000);
    for (var i = 0; i < items.length && i < 2000; i += 1) {
      var it = items[i];
      if (!it || typeof it !== 'object') { invalid += 1; continue; }
      var j = it.job && typeof it.job === 'object' ? it.job : {};
      var rec = makeJobRecord({ url: it.url || j.url || '', pageTitle: it.pageTitle, job: j, extract: it.extract }, { now: Number(it.capturedAt) || Date.now(), source: it.source === 'bridge' ? 'bridge' : 'local' });
      if (!rec.job.title && !rec.url) { invalid += 1; continue; }
      if (VALID_STATUS.indexOf(it.status) >= 0) rec.status = it.status;
      Object.assign(rec, trackingFields(it));
      if (it.appliedBy === 'page_signal' && rec.status === 'applied') rec.appliedBy = 'page_signal';
      if (rec.status === 'applied') rec.appliedAt = Number.isSafeInteger(it.appliedAt) && it.appliedAt > 0 && it.appliedAt <= Date.now() ? it.appliedAt : Date.now();
      if (Number.isFinite(it.editedAt) && it.editedAt > 0) rec.editedAt = it.editedAt;
      // 备份恢复不继承另一设备的桥接身份。需要时可从记录页主动关联。
      if (it.history) rec.history = cleanHistory(it.history);
      rec.incomplete = it.incomplete === true || isIncomplete(rec);
      var up = upsertJob(out, rec, { merge: true, restore: true, maxJobs: max });
      if (up.skipped) { skipped += 1; continue; }
      out = up.list;
      if (!up.duplicate) added += 1;
      else if (up.updated) merged += 1;
    }
    return { ok: true, list: out, added: added, merged: merged, invalid: invalid, skipped: skipped, total: out.length };
  }

  function setJobStatus(list, id, status) {
    var st = VALID_STATUS.indexOf(status) >= 0 ? status : 'new';
    var changed = false;
    var arr = (Array.isArray(list) ? list : []).map(function (it) {
      if (it && it.id === id && it.status !== st) {
        changed = true;
        var record = Object.assign({}, it, { status: st });
        delete record.appliedBy;
        if (st === 'applied') record.appliedAt = Date.now();
        else delete record.appliedAt;
        return stampTracking(it, record);
      }
      return it;
    });
    return { list: arr, changed: changed };
  }

  function removeJob(list, id) {
    var arr = Array.isArray(list) ? list : [];
    var next = arr.filter(function (it) { return it && it.id !== id; });
    return { list: next, removed: arr.length - next.length };
  }

  function clearJobs() {
    return [];
  }

  /** 只允许唯一的岗位链接触发自动标记，不用标题猜测。 */
  function markApplied(list, signal) {
    var arr = Array.isArray(list) ? list : [];
    var url = normalizeUrl(signal && signal.url);
    var matches = url ? arr.filter(function (it) { return normalizeUrl(it.url) === url; }) : [];
    if (matches.length !== 1 || matches[0].status !== 'new') return { list: arr, changed: false, marked: 0 };
    var next = arr.slice();
    next[arr.indexOf(matches[0])] = stampTracking(matches[0], { ...matches[0],
      status: 'applied', appliedAt: Date.now(), appliedBy: 'page_signal',
    });
    return { list: next, changed: true, marked: 1 };
  }

  function statsOf(list) {
    var arr = Array.isArray(list) ? list : [];
    var out = { total: arr.length, new: 0, applied: 0, ignored: 0 };
    arr.forEach(function (it) {
      var s = it && VALID_STATUS.indexOf(it.status) >= 0 ? it.status : 'new';
      out[s] += 1;
    });
    return out;
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v).replace(/\r?\n/g, ' ');
    if (/^\s*[=+@-]/.test(s)) s = "'" + s;
    if (/[",]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function formatTime(ts) {
    var n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
      return new Date(n).toISOString().replace('T', ' ').slice(0, 16);
    } catch (e) {
      return '';
    }
  }

  var STATUS_CN = { new: '新采集', applied: '已投', ignored: '已忽略' };

  function exportJobsCsv(list) {
    var rows = [['采集时间', '状态', '岗位', '公司', '地点', '薪资', '平台', '来源URL', 'JD摘要', '收藏', '跟进日期', '备注', '投递时间', '跟进记录']];
    (Array.isArray(list) ? list : []).forEach(function (it) {
      if (!it) return;
      var j = it.job || {};
      rows.push([
        formatTime(it.capturedAt),
        STATUS_CN[it.status] || '新采集',
        j.title || '',
        j.company || '',
        j.location || '',
        j.salary || '',
        j.platform || j.site || '',
        it.url || '',
        String(j.description || '').slice(0, 80),
        it.starred ? '是' : '否', it.followUp || '', it.note || '', formatTime(it.appliedAt),
        cleanHistory(it.history).map(e => formatTime(e.at) + ' ' + e.text).join(' | '),
      ]);
    });
    return '\ufeff' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }

  function exportJobsJson(list) {
    return JSON.stringify({ version: 1, exportedAt: Date.now(), items: Array.isArray(list) ? list : [] }, null, 2);
  }

  var api = {
    VALID_STATUS: VALID_STATUS,
    MAX_JOBS: MAX_JOBS,
    normalizeMaxJobs: normalizeMaxJobs,
    STATUS_CN: STATUS_CN,
    normalizeUrl: normalizeUrl,
    makeJobRecord: makeJobRecord,
    isSameJob: isSameJob,
    upsertJob: upsertJob,
    mergeRecord: mergeRecord,
    isIncomplete: isIncomplete,
    importJobsJson: importJobsJson,
    localDay: localDay,
    isDue: isDue,
    syncRequest: syncRequest,
    applySyncReply: applySyncReply,
    setJobTracking: setJobTracking,
    setJobStatus: setJobStatus,
    removeJob: removeJob,
    clearJobs: clearJobs,
    markApplied: markApplied,
    statsOf: statsOf,
    exportJobsCsv: exportJobsCsv,
    exportJobsJson: exportJobsJson,
    formatTime: formatTime,
  };

  root.BossClawLocalStore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
