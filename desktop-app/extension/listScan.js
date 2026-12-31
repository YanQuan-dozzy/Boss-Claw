// BossClaw 浏览器扩展 · 列表页岗位链接扫描（按需注入）
//
// 只在用户点「采集本页列表」时由 background 注入（files: ['listParse.js', 'listScan.js']）。
// 纯读取：遍历页面锚点 → 识别四平台岗位详情链接 → 去重返回（URL + 标题），不点击、不翻页、不滚动、不改页面。
// 批量入库与去重由 background（localStore.upsertJob）完成；JD 留待用户打开详情页后再「读取当前岗位」补全。

(() => {
  if (window.__bossclawListScan) return;
  window.__bossclawListScan = true;

  function collect() {
    const lp = globalThis.BossClawListParse;
    if (!lp) return { ok: false, error: 'list_parser_missing' };
    let anchors = [];
    try {
      const all = document.querySelectorAll('a[href]');
      const max = Math.min(all.length, 3000);
      for (let i = 0; i < max; i += 1) {
        const a = all[i];
        anchors.push({
          href: a.href || a.getAttribute('href') || '',
          text: String(a.innerText || a.textContent || '').trim().slice(0, 120),
          title: String(a.getAttribute('title') || '').trim().slice(0, 120),
          aria: String(a.getAttribute('aria-label') || '').trim().slice(0, 120),
        });
      }
    } catch {
      anchors = [];
    }
    const res = lp.parseListAnchors(anchors, { limit: 200 });
    return { ok: true, platform: res.platform, items: res.items, total: res.total, pageUrl: location.href, pageTitle: String(document.title || '').slice(0, 200) };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (String((msg && msg.type) || '') !== 'LS_SCAN') return false;
    try {
      sendResponse(collect());
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
    return false;
  });
})();
