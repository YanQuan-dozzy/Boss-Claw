// BossClaw 浏览器扩展 · content script（只读）
//
// 做什么：
//   · 从当前招聘页提取 标题 / 公司 / 地点 / 薪资 / JD 正文 / URL（四层降级：
//     JSON-LD JobPosting → 站点规则 → 启发式容器评分 → 整页兜底；另支持用户手动选取）；
//   · 只读：不改页面、不写输入框、不点按钮、不提交表单（静态回归扫描 + 人工审阅双保险）。
//   · 通过 chrome.tabs.sendMessage 回给 background，再由 background 发往本机 BossClaw。

(() => {
  if (window.__bossclawReaderReady) return;
  window.__bossclawReaderReady = true;

  const SITE_RULES = {
    boss: {
      title: ['.job-name', '.job-banner .name', '.info-primary .name', '.job-title'],
      company: ['.company-info .name', '.company-name', '.sider-company .name', '[class*="company-name"]'],
      location: ['.text-city', '.job-banner .text-city', '.location-address', '.job-address .location-address'],
      salary: ['.salary', '.job-banner .salary', '.info-primary .salary', '[class*="salary"]'],
      desc: ['.job-sec-text', '.job-detail-section .job-sec-text', '.job-detail'],
    },
    liepin: {
      title: ['.name-box .name', '.job-title-box .name', '.job-title', 'h1'],
      company: ['.company-name', '.company-info .name', '[class*="company-name"]'],
      location: ['.job-dq-box .ellipsis-1', '.text-city', '.job-qualifications'],
      salary: ['.job-salary', '.salary', '.job-salary-box'],
      desc: ['.job-intro-container', '.job-description', '.job-intro', '[class*="job-intro"]'],
    },
    zhaopin: {
      title: ['.summary-plane__title', '.jobs-detail-heading__title', '.job-title', 'h1'],
      company: ['.company__title', '.company-title', '.company__name', '[class*="company-name"]'],
      location: ['.summary-plane__location', '.job-address', '[class*="location"]'],
      salary: ['.summary-plane__salary', '.salary', '[class*="salary"]'],
      desc: ['.describtion__detail-content', '.describtion-content', '.describtion', '[class*="describtion"]'],
    },
    job51: {
      title: ['.cn h1', '.job-title', '.bmsg h1', 'h1'],
      company: ['.cname a', '.cname', '.com-name', '.company-name'],
      location: ['.bmsg .ltype', '.job-location', '.lname'],
      salary: ['.bmsg .cn strong', '.job-salary', '[class*="salary"]'],
      desc: ['.bmsg.job_msg', '.job_msg', '.tCompany_center .job_msg', '.job-detail'],
    },
  };

  const PLATFORM_BY_HOST = [
    ['zhipin.com', 'boss'],
    ['liepin.com', 'liepin'],
    ['zhaopin.com', 'zhaopin'],
    ['51job.com', 'job51'],
  ];

  const NOISE_LINES = new Set([
    '立即沟通', '继续沟通', '立即投递', '投递简历', '收藏', '举报', '分享', '微信', '朋友圈',
    '查看更多', '展开全部', '展开', '收起', '查看全部', '申请职位', '在线沟通', '感兴趣', '不感兴趣',
  ]);

  function platformOf(host) {
    const h = String(host || '').toLowerCase();
    for (const [domain, id] of PLATFORM_BY_HOST) {
      if (h === domain || h.endsWith('.' + domain)) return id;
    }
    return '';
  }

  function cleanDesc(raw) {
    const lines = String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .split('\n')
      .map((l) => l.replace(/\t+/g, ' ').replace(/[ ]{2,}/g, ' ').trim())
      .filter((l) => l && !NOISE_LINES.has(l));
    const out = [];
    for (const l of lines) {
      if (out[out.length - 1] === l) continue;
      out.push(l);
    }
    return out.join('\n').slice(0, 20000);
  }

  function textOf(el) {
    if (!el) return '';
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function q(selectors, root) {
    const scope = root || document;
    for (const sel of selectors || []) {
      try {
        const el = scope.querySelector(sel);
        if (el && textOf(el)) return el;
      } catch {
        /* 非法选择器忽略 */
      }
    }
    return null;
  }

  function htmlToText(html) {
    try {
      const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
      doc.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
      doc.querySelectorAll('p,li,div,h1,h2,h3,h4,h5,tr').forEach((el) => el.append('\n'));
      return cleanDesc(doc.body ? doc.body.textContent : '');
    } catch {
      return cleanDesc(String(html || '').replace(/<[^>]+>/g, '\n'));
    }
  }

  // ===== 第 1 层：JSON-LD JobPosting =====
  const asList = value => Array.isArray(value) ? value : value == null ? [] : [value];

  function jobLocation(item) {
    const places = new Set();
    const name = field => typeof field === 'string' ? field : field?.name;
    for (const place of asList(item.jobLocation)) {
      const a = place?.address || place;
      if (!a) continue;
      const parts = typeof a === 'string' ? [a]
        : [a.addressLocality, a.addressRegion, a.streetAddress, a.addressCountry].map(name);
      const text = [...new Set(parts.filter(Boolean))].join(' ') || name(place);
      if (text) places.add(text);
    }
    if (asList(item.jobLocationType).some(t => String(t).toUpperCase() === 'TELECOMMUTE')) {
      const limits = asList(item.applicantLocationRequirements).map(name).filter(Boolean);
      places.add(limits.length ? '远程（' + limits.join('、') + '）' : '远程');
    }
    return Array.from(places).join(' / ').slice(0, 120);
  }

  function jobSalary(base) {
    if (!base || typeof base !== 'object') return String(base ?? '');
    const v = base.value && typeof base.value === 'object' ? base.value : base;
    const number = x => typeof x === 'string' || typeof x === 'number' ? String(x).trim() : '';
    const amount = [number(v.minValue), number(v.maxValue)].filter(Boolean).join('–') || number(v.value);
    if (!amount) return '';
    const unit = String(v.unitText || base.unitText || '').toUpperCase();
    const period = { HOUR: '小时', DAY: '天', WEEK: '周', MONTH: '月', YEAR: '年' }[unit];
    return (amount + (base.currency ? ' ' + base.currency : '') + (period ? '/' + period : '')).slice(0, 80);
  }

  function fromJsonLd() {
    const postings = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(script.textContent || ''); } catch { continue; }
      for (const root of asList(data)) {
        for (const item of [root, ...asList(root?.['@graph'])]) {
          if (asList(item?.['@type']).some(t => /^(?:https?:\/\/schema\.org\/)?JobPosting$/i.test(t))) postings.push(item);
        }
      }
    }
    if (!postings.length) return null;
    // 推荐位也可能带完整 JobPosting。多条时只接收唯一指向当前页的对象。
    let item = postings[0];
    if (postings.length > 1) {
      const matches = postings.filter(post => {
        const link = post.url || post.mainEntityOfPage?.['@id'] || post['@id'];
        if (typeof link !== 'string' || !link.trim()) return false;
        try {
          const u = new URL(link, location.href);
          return u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && u.hash === location.hash;
        } catch { return false; }
      });
      if (matches.length !== 1) return { ambiguous: true };
      item = matches[0];
    }
    const org = item.hiringOrganization;
    return {
      title: String(item.title || '').trim(),
      company: String(typeof org === 'string' ? org : org?.name || '').trim(),
      location: jobLocation(item),
      salary: jobSalary(item.baseSalary),
      description: htmlToText(item.description || ''),
    };
  }

  // ===== 第 3 层：启发式容器评分 =====
  function heuristicDesc() {
    const kws = ['岗位职责', '工作职责', '职位描述', '职位详情', '任职要求', '任职资格', '岗位要求', '工作内容', 'job description', 'responsibilities', 'requirements'];
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll('article, main, section, div, [class*="job"], [class*="desc"], [class*="detail"]')).slice(0, 600);
    } catch {
      return '';
    }
    let best = '';
    let bestScore = 0;
    for (const el of nodes) {
      if (el.closest('script,style,noscript,header,nav,footer,form')) continue;
      const raw = el.innerText || '';
      const len = raw.trim().length;
      if (len < 150 || len > 12000) continue;
      const low = raw.toLowerCase();
      let hits = 0;
      for (const k of kws) if (low.includes(k)) hits += 1;
      if (!hits) continue;
      let links = 0;
      try { links = el.querySelectorAll('a').length; } catch { links = 0; }
      const score = hits * 120 + Math.min(len, 4000) / 40 - links * 10;
      if (score > bestScore) {
        bestScore = score;
        best = raw;
      }
    }
    return best ? cleanDesc(best) : '';
  }

  function guessTitle() {
    const og = q(['meta[property="og:title"]']) || document.querySelector('meta[property="og:title"]');
    const candidates = [];
    if (og && og.getAttribute('content')) candidates.push(String(og.getAttribute('content')));
    if (document.title) candidates.push(String(document.title));
    const noise = /招聘|求职|直聘|猎聘|智联|前程无忧|人才网|首页|搜索|职位列表|校园/;
    for (const raw of candidates) {
      const parts = raw.split(/\s*[-_|｜–—]\s*/).map((x) => x.trim()).filter(Boolean);
      for (const p of parts) {
        if (p.length >= 2 && p.length <= 40 && !noise.test(p)) return p;
      }
    }
    return '';
  }

  function wholePageDesc() {
    const main = document.querySelector('main, article, [role="main"]');
    const body = document.body;
    const t = main ? main.innerText : (body ? body.innerText : '');
    return cleanDesc(t || '').slice(0, 20000);
  }

  function extractJob() {
    const platform = platformOf(location.hostname);
    const rules = platform ? SITE_RULES[platform] : null;
    const fields = { title: '', company: '', location: '', salary: '', description: '' };
    let method = '';
    let confidence = 0;

    // 1) JSON-LD
    const ld = fromJsonLd();
    if (ld?.ambiguous) return { ok: false, error: 'ambiguous_job', platform };
    const hasStructuredJd = Boolean(ld && ld.description.length >= 20);
    if (ld) {
      for (const k of Object.keys(fields)) {
        if (ld[k]) fields[k] = String(ld[k]).slice(0, k === 'description' ? 20000 : 200);
      }
      if (ld.title || ld.description) { method = 'json-ld'; confidence = 0.85; }
    }

    // 2) 站点规则（保留可用的结构化 JD，避免把推荐岗位拼进来）
    if (rules) {
      let siteHit = false;
      const tEl = q(rules.title);
      if (!fields.title && tEl) { fields.title = textOf(tEl).slice(0, 200); siteHit = true; }
      const cEl = q(rules.company);
      if (!fields.company && cEl) { fields.company = textOf(cEl).slice(0, 120); siteHit = true; }
      const lEl = q(rules.location);
      if (!fields.location && lEl) { fields.location = textOf(lEl).slice(0, 120); siteHit = true; }
      const sEl = q(rules.salary);
      if (!fields.salary && sEl) { fields.salary = textOf(sEl).slice(0, 80); siteHit = true; }
      const dEl = q(rules.desc);
      if (dEl && !hasStructuredJd) {
        const d = cleanDesc(dEl.innerText || dEl.textContent || '');
        if (d.length >= 80 && d.length > fields.description.length) { fields.description = d.slice(0, 20000); siteHit = true; }
      }
      if (siteHit && !method) { method = 'site'; confidence = 0.75; }
    }

    // 3) 启发式容器评分
    if (!hasStructuredJd && fields.description.length < 80) {
      const h = heuristicDesc();
      if (h.length >= 80) {
        fields.description = h;
        if (!method) { method = 'heuristic'; confidence = 0.55; }
      }
    }

    // 4) 整页兜底
    if (!hasStructuredJd && fields.description.length < 80) {
      const w = wholePageDesc();
      if (w.length >= 80) {
        fields.description = w;
        if (!method) { method = 'page'; confidence = 0.3; }
      }
    }

    if (!fields.title) {
      fields.title = guessTitle().slice(0, 200);
      if (fields.title && method === 'page') confidence = Math.max(confidence, 0.35);
    }
    if (!fields.company) fields.company = '';
    if (!fields.location) fields.location = '';
    if (!fields.salary) fields.salary = '';

    fields.description = cleanDesc(fields.description).slice(0, 20000);
    if (fields.description.length < 20 || !fields.title) {
      return { ok: false, error: 'extract_failed', platform };
    }
    return {
      ok: true,
      platform,
      method: method || 'page',
      confidence,
      payload: {
        url: location.href,
        pageTitle: String(document.title || '').slice(0, 200),
        job: {
          title: fields.title,
          company: fields.company,
          location: fields.location,
          salary: fields.salary,
          description: fields.description,
          platform,
          site: location.hostname,
        },
        extract: { method: method || 'page', confidence },
      },
    };
  }

  // ===== 第 5 层：手动选取（点页面上的 JD 区域，Esc 取消）=====
  function pickJd() {
    return new Promise((resolve) => {
      let lastEl = null;
      let prevOutline = '';
      const onOver = (e) => {
        const t = e.target;
        if (!(t instanceof Element) || t === lastEl) return;
        if (lastEl) lastEl.style.outline = prevOutline;
        lastEl = t;
        prevOutline = t.style.outline;
        t.style.outline = '2px solid #2563eb';
      };
      const cleanup = () => {
        if (lastEl) lastEl.style.outline = prevOutline;
        document.removeEventListener('mouseover', onOver, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cleanup();
          resolve({ ok: false, cancelled: true });
        }
      };
      const onClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = e.target instanceof Element ? e.target : null;
        const t = el ? cleanDesc(el.innerText || '') : '';
        cleanup();
        if (t.length < 20) { resolve({ ok: false, error: 'empty_selection' }); return; }
        const base = extractJob();
        const platform = platformOf(location.hostname);
        const payload = {
          url: location.href,
          pageTitle: String(document.title || '').slice(0, 200),
          job: {
            title: (base && base.ok && base.payload.job.title) || guessTitle().slice(0, 200) || '未命名岗位',
            company: (base && base.ok && base.payload.job.company) || '',
            location: (base && base.ok && base.payload.job.location) || '',
            salary: (base && base.ok && base.payload.job.salary) || '',
            description: t.slice(0, 20000),
            platform,
            site: location.hostname,
          },
          extract: { method: 'manual', confidence: 0.9 },
        };
        resolve({ ok: true, platform, method: 'manual', confidence: 0.9, payload });
      };
      document.addEventListener('mouseover', onOver, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKey, true);
    });
  }

  // 按钮或提交事件只启动短时观察。只有同页新增、可见的明确成功提示才上报。
  const APPLY_ACTION = /^(?:投递(?:简历|职位)?|投简历|申请职位|立即申请|提交申请|提交简历|发送简历|(?:立即|确认|一键)投递|投个简历|apply(?: now)?|submit application)$/i;
  const SUCCESS = /^(?:(?:您的?)?(?:简历)?(?:已)?(?:投递成功|成功投递)|简历已投递|(?:职位)?申请(?:已提交|提交成功|成功)|application (?:successfully submitted|submitted(?: successfully)?|received)|your application has been (?:submitted|received))[。！!.\s]*$/i;
  let stopWatching;
  function watchApplication(target) {
    const label = String(target?.innerText || target?.value || target?.getAttribute('aria-label') || '').trim();
    if (!APPLY_ACTION.test(label) || !document.body) return;
    if (stopWatching) stopWatching();
    const url = location.href;
    const observer = new MutationObserver(changes => {
      if (location.href !== url) return stopWatching();
      for (const change of changes) {
        const nodes = change.type === 'characterData' ? [change.target] : change.addedNodes;
        for (const node of nodes) {
          const el = node instanceof Element ? node : node.parentElement;
          if (!el || !el.isConnected || el === document.body) continue;
          const text = el.textContent.trim();
          if (text.length > 100 || !SUCCESS.test(text.replace(/\s+/g, ' '))) continue;
          if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible' || !(el.innerText || '').trim()) continue;
          stopWatching();
          try {
            chrome.runtime.sendMessage({ type: 'PAGE_APPLY_SIGNAL', reason: 'success', url },
              () => { void chrome.runtime.lastError; });
          } catch { /* 扩展已重新加载 */ }
          return;
        }
      }
    });
    const timeout = setTimeout(() => stopWatching(), 15000);
    stopWatching = () => {
      observer.disconnect();
      clearTimeout(timeout);
      stopWatching = null;
    };
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }
  document.addEventListener('submit', e => {
    if (e.isTrusted) watchApplication(e.submitter);
  }, true);
  document.addEventListener('click', e => {
    if (e.isTrusted && e.target instanceof Element) {
      watchApplication(e.target.closest('button, input[type="submit"], [role="button"], a'));
    }
  }, true);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const type = String((msg && msg.type) || '');
    if (type === 'EXTRACT_JOB') {
      try { sendResponse(extractJob()); } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (type === 'PICK_JD') {
      pickJd().then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
    return false;
  });
})();
