// BossClaw 浏览器扩展 · 列表页岗位链接识别（纯函数）
//
// 用途：在四平台的职位列表/搜索页上，从页面锚点里识别「岗位详情链接」，供「采集本页列表」批量入库
// （只存 URL + 标题，JD 留待打开详情页后再补全）。不做翻页、不滚动加载、不点击页面。
// 纯函数、零依赖，可在 Node 离线回归。

(function (root) {
  'use strict';

  function parseUrl(url) {
    try {
      var u = new URL(String(url || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u;
    } catch (e) {
      return null;
    }
  }

  function hostIs(host, domain) {
    var h = String(host || '').toLowerCase();
    return h === domain || h.endsWith('.' + domain);
  }

  /** 平台识别：仅四家平台，其它站点不参与列表采集。 */
  function platformOf(url) {
    var u = parseUrl(url);
    if (!u) return '';
    var h = u.hostname.toLowerCase();
    if (hostIs(h, 'zhipin.com')) return 'boss';
    if (hostIs(h, 'liepin.com')) return 'liepin';
    if (hostIs(h, 'zhaopin.com')) return 'zhaopin';
    if (hostIs(h, '51job.com')) return 'job51';
    return '';
  }

  /**
   * 判断一个 URL 是否为「岗位详情页」链接；是则返回归一化后的 URL（去掉 hash 与常见跟踪参数），否则返回 ''。
   * 规则按平台路径特征匹配（不做站点 DOM 依赖）：
   *   BOSS：/job_detail/<id>.html
   *   猎聘：/job/<id>.shtml 或 /a/<id>.shtml
   *   智联：/jobdetail/<id>.htm 或 /jobs/<id>.htm
   *   51job：/job/<id>.html 或 jobs.51job.com/<path>/<id>.html
   */
  function matchJobLink(url) {
    var u = parseUrl(url);
    if (!u) return '';
    var p = platformOf(u.origin);
    if (!p) return '';
    var path = u.pathname.toLowerCase();
    var ok = false;
    if (p === 'boss') ok = /\/job_detail\/[a-z0-9_~-]+\.html?$/.test(path);
    else if (p === 'liepin') ok = /\/(?:job|a)\/\d+\.shtml$/.test(path);
    else if (p === 'zhaopin') {
      ok = /\/jobdetail\/[a-z0-9_-]+\.html?$/.test(path)
        || /\/jobs\/\d+\.html?$/.test(path)
        || (hostIs(u.hostname, 'jobs.zhaopin.com') && /\/\d+\.html?$/.test(path));
    }
    else if (p === 'job51') ok = /\/job\/\d+\.html?$/.test(path) || (hostIs(u.hostname, 'jobs.51job.com') && /\/\d+\.html?$/.test(path));
    if (!ok) return '';
    u.hash = '';
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from', 'ka', 'ref', 'securityId', 'lid'].forEach(function (k) {
      u.searchParams.delete(k);
    });
    return (u.origin + u.pathname + (u.search || '')).replace(/\/$/, '');
  }

  var TITLE_NOISE = /(?:招聘|急招|热招|高薪|诚聘|岗位详情|职位详情|BOSS直聘|猎聘|智联招聘|前程无忧)$/;

  /** 清洗列表里的标题文本。 */
  function cleanTitle(raw) {
    var t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    t = t.replace(/^[【\[（(]\s*|\s*[】\]）)]$/g, '');
    t = t.replace(TITLE_NOISE, '').trim();
    return t.slice(0, 80);
  }

  /** 候选标题优先级：锚文本 → title 属性 → aria-label；太短（<2）或纯数字/外链文本视为无效。 */
  function pickTitle(anchor) {
    var a = anchor && typeof anchor === 'object' ? anchor : {};
    var cands = [a.text, a.title, a.aria];
    for (var i = 0; i < cands.length; i += 1) {
      var t = cleanTitle(cands[i]);
      if (!t) continue;
      if (t.length < 2 || t.length > 80) continue;
      if (/^(?:查看|详情|查看详情|申请|投递|立即|立即投递|打开|更多|收藏|分享|>>|next|prev)$/i.test(t)) continue;
      if (/^https?:\/\//i.test(t)) continue;
      return t;
    }
    return '';
  }

  /**
   * 从页面锚点数组里解析岗位链接列表：按 URL 去重，保留首次出现的标题；最多 limit 条。
   * @param {Array<{href:string,text?:string,title?:string,aria?:string}>} anchors
   * @param {{limit?:number}} opts
   */
  function parseListAnchors(anchors, opts) {
    var limit = Math.max(1, Math.min(500, Number(opts && opts.limit) || 200));
    var list = Array.isArray(anchors) ? anchors : [];
    var seen = {};
    var out = [];
    var platform = '';
    for (var i = 0; i < list.length; i += 1) {
      var a = list[i] || {};
      var href = a.href || a.url || '';
      var url = matchJobLink(href);
      if (!url) continue;
      if (seen[url]) {
        // 后出现的同名链接若带有更完整的标题，补全空标题
        var prev = seen[url];
        if (!prev.title) {
          var t2 = pickTitle(a);
          if (t2) prev.title = t2;
        }
        continue;
      }
      var title = pickTitle(a);
      var item = { url: url, title: title };
      seen[url] = item;
      out.push(item);
      if (!platform) platform = platformOf(url);
      if (out.length >= limit) break;
    }
    return { platform: platform, items: out, total: out.length };
  }

  var api = {
    platformOf: platformOf,
    matchJobLink: matchJobLink,
    cleanTitle: cleanTitle,
    pickTitle: pickTitle,
    parseListAnchors: parseListAnchors,
  };
  root.BossClawListParse = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
