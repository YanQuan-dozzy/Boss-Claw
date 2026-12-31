// BossClaw 求职助手 · 岗位采集、记录、网申审阅与本地资料
const $ = (id) => document.getElementById(id);
const el = Object.fromEntries(Array.from(document.querySelectorAll('[id]'), node => [node.id, node]));
const store = globalThis.BossClawLocalStore;
const settingsMod = globalThis.BossClawSettings;
const PAGE_SIZE = 25;

const state = {
  connected: false,
  tokenSet: false,
  port: 17651,
  payload: null,
  editing: null,
  dirty: false,
  view: 'capture',
  returnView: 'capture',
  limit: PAGE_SIZE,
  revision: 0,
  saved: false,
  jobs: [],
  settings: settingsMod ? settingsMod.normalizeSettings(null) : null,
  maxJobs: settingsMod ? settingsMod.maxJobsOf(null) : 300,
  profile: {
    skills: '', years: '', city: '', degree: '', direction: '', resumeText: '',
    name: '', phone: '', email: '', gender: '', birthday: '', school: '', major: '',
    graduationDate: '', workYears: '', currentCompany: '', currentTitle: '', qa: [],
  },
  afToken: '',
  afPlan: null,
  afEnabled: false,
  ai: null,
};

function showView(view, target, filter) {
  if (view === 'settings' && state.view !== view) state.returnView = state.view;
  state.view = view;
  document.querySelectorAll('[data-panel]').forEach(node => { node.hidden = node.dataset.panel !== view; });
  document.querySelectorAll('nav button, #settingsBtn').forEach(btn => {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  if (view === 'library' && filter) {
    el.jobSearch.value = '';
    el.jobFilter.value = filter;
    resetResults();
  }
  window.scrollTo(0, 0);
  if (target) {
    const section = $(target);
    if (section instanceof HTMLDetailsElement) section.open = true;
    section.scrollIntoView({ block: 'start' });
  }
}

document.querySelectorAll('[data-view]').forEach(btn => {
  btn.addEventListener('click', () => showView(btn.dataset.view, btn.dataset.target, btn.dataset.filter));
});
el.backBtn.addEventListener('click', () => showView(state.returnView));

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message || 'extension_error' });
          return;
        }
        resolve(resp || { ok: false, error: 'no_response' });
      });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

function setStatus(text, kind) {
  el.statusLine.textContent = text || '';
  el.statusLine.className = 'hint' + (kind ? ' ' + kind : '');
}

function setConnHint(text, kind) {
  el.connHint.textContent = text || '';
  el.connHint.className = 'hint' + (kind ? ' ' + kind : '');
}

const ERROR_TEXT = {
  bridge_offline: '连接不上本机 BossClaw：请确认桌面端已启动，并在「设置 → 浏览器扩展」开启本地接收',
  unpaired: '尚未配对：请在桌面端生成 8 位配对码后重试',
  unauthorized: '令牌已失效（桌面端可能已解除配对）：请重新配对',
  code_invalid: '配对码不正确',
  code_expired: '配对码已过期，请在桌面端重新生成',
  code_missing: '配对码已失效，请在桌面端重新生成',
  too_many_attempts: '试错次数过多，请在桌面端重新生成配对码',
  inject_failed: '请在目标网页重新点工具栏的 BossClaw 图标再试。浏览器内置页和扩展商店不支持读取。',
  ambiguous_job: '页面包含多个岗位，请打开目标岗位详情页，或手动选取 JD 并核对标题。',
  invalid_date: '请填写有效的日期。',
  missing_job: '记录已移除，请返回记录页。',
  stale_job: '岗位已在其他侧栏更新，请重新打开后编辑。',
  extract_failed: '没提取到有效 JD：可点「手动选取 JD」在页面上框选正文区域',
  empty_selection: '选中的区域没有可用文字，请重新框选 JD 正文',
  description_too_short: 'JD 正文太短（至少 20 字），请补充或换一个页面',
  missing_title: '岗位名称不能为空',
  sync_unsupported: '请更新桌面端以启用双向同步。',
  sync_unavailable: '工作台暂不可用，稍后自动重试。',
  invalid_sync: '同步数据异常，请检查两端版本。',
  bad_url: '当前页面地址不是 http/https',
  bad_json: '请求格式错误',
  bad_code: '请输入 8 位字母或数字配对码',
  storage_error: '本机存储失败，请先备份记录并检查可用空间。',
  bad_port: '端口需在 1024–65535 之间',
  no_tab: '没有找到当前标签页',
  matcher_unavailable: '桌面端尚未启用匹配服务（请重启 BossClaw 到最新版本）',
  matcher_timeout: '桌面端计算超时，请稍后重试',
  matcher_failed: '匹配计算失败，请确认桌面端已打开且画像/简历已填',
  settings_module_missing: '设置模块未加载，请重开侧栏',
  match_thresholds: '阈值需满足：推荐最低分 > 匹配最低分 > 谨慎最低分，且都在 0–100 之间',
  records_max: '本机记录上限需在 100–1000 之间',
  min_salary: '期望月薪下限需在 0–500 之间',
  job_type: '求职类型不在可选范围内',
  resume_too_short: '简历文本至少 30 字，再点「AI 解析简历」',
};

function errText(code, fallback) {
  return ERROR_TEXT[code] || fallback || code || '操作失败';
}

function renderConn() {
  const paired = state.connected && state.tokenSet;
  el.connDot.className = paired ? 'dot on' : 'dot';
  el.modeText.textContent = paired ? '已连接' : '独立模式';
  el.pairRow.hidden = state.tokenSet;
  el.pairedRow.hidden = !state.tokenSet;
  el.pairedInfo.textContent = paired ? '已配对' : '已保留配对信息';
  el.portInput.value = String(state.port);
  el.connText.textContent = state.connected
    ? (paired ? '已连接' : '已发现桌面端') + ' · 127.0.0.1:' + state.port
    : '独立模式';
  setConnHint(paired
    ? '已关联岗位双向同步收藏、备注、投递状态和跟进。侧栏打开时自动更新，列表链接仅存本机。'
    : state.tokenSet ? '桌面端当前离线。请开启本机接收后点「重新检测」，或继续独立采集。'
    : '可独立采集和匹配。需要同步时，在桌面端「设置 → 浏览器扩展」开启本机接收，输入 5 分钟内有效的配对码。配对后会同步已关联岗位的收藏、备注、状态和跟进。');
  el.profileTip.hidden = paired || Boolean(state.profile.skills || state.profile.resumeText);
  updateSaveButton();
  renderJobs();
}

function updateSaveButton() {
  const saved = state.editing ? !state.dirty : state.saved;
  el.captureBtn.disabled = saved;
  el.captureBtn.textContent = saved ? '已保存 ✓'
    : state.editing ? '更新本机记录'
    : state.connected && state.tokenSet ? '保存并同步到工作台' : '保存到本机';
}

let pingId = 0;
async function refresh(pairedOnly = false) {
  const id = ++pingId;
  el.connText.textContent = '检测本机服务中…';
  const r = await send({ type: 'PING', pairedOnly });
  if (id !== pingId) return;
  state.connected = Boolean(r.connected);
  state.tokenSet = Boolean(r.tokenSet);
  state.port = Number(r.port) || state.port;
  if (pairedOnly && !state.tokenSet) {
    renderConn();
    return;
  }
  state.saved = false;
  renderConn();
  if (state.tokenSet && state.connected) void syncJobs();
  if (state.payload) void requestMatch();
}

function resetMatch() {
  state.revision++;
  el.matchBox.hidden = !state.payload;
  el.matchScore.textContent = '';
  el.matchBadge.textContent = '待评估';
  el.matchBadge.className = 'badge';
  el.matchSeniority.textContent = '';
  el.matchHint.textContent = '';
  el.matchHint.className = 'hint';
  el.matchGreeting.value = '';
  el.matchPreference.hidden = true;
  el.matchPreference.textContent = '';
  el.aiResult.replaceChildren();
  for (const node of [el.matchEvidenceWrap, el.matchGapsWrap, el.matchBlocksWrap, el.matchGreetingWrap, el.matchProfileBtn, el.aiResult]) node.hidden = true;
}

function canLeavePreview() {
  return !state.dirty || window.confirm('岗位信息有未保存的修改，确定放弃吗？');
}

function clearPreview() {
  state.editing = null;
  state.dirty = false;
  state.payload = null;
  state.saved = false;
  el.preview.hidden = true;
  for (const input of el.preview.querySelectorAll('input, textarea')) input.value = '';
  el.saveStatus.textContent = '';
  el.metaLine.textContent = '';
  resetMatch();
  updateSaveButton();
  setStatus('');
}

el.closePreview.addEventListener('click', () => {
  if (!canLeavePreview()) return;
  const previous = state.editing;
  clearPreview();
  if (previous) {
    showView('library');
    window.scrollTo(0, previous.scroll);
    return;
  }
  window.scrollTo(0, 0);
});

el.preview.addEventListener('input', e => {
  if (!['fTitle', 'fCompany', 'fLoc', 'fSalary', 'fDesc'].includes(e.target.id)) return;
  state.dirty = true;
  state.saved = false;
  el.saveStatus.textContent = '';
  updateSaveButton();
  resetMatch();
  renderPreference();
  el.matchHint.textContent = '岗位信息已修改，点击「重新评估」更新匹配参考。';
});

function fillPreview(payload, editing = null) {
  if (!payload || !payload.job) return;
  const j = payload.job;
  el.fTitle.value = String(j.title || '');
  el.fCompany.value = String(j.company || '');
  el.fLoc.value = String(j.location || '');
  el.fSalary.value = String(j.salary || '');
  el.fDesc.value = String(j.description || '');
  const m = payload.extract || {};
  const label = { 'json-ld': 'JSON-LD 结构化数据', site: '站点规则', heuristic: '启发式识别', page: '整页兜底', manual: '手动选取' }[m.method] || m.method || '未知';
  el.metaLine.textContent = label + ' · ' + (store.normalizeUrl(payload.url) ? new URL(payload.url).hostname : '当前网页');
  state.editing = editing;
  state.dirty = false;
  el.closePreview.textContent = editing ? '返回记录' : '关闭预览';
  el.previewTitle.textContent = editing ? '编辑与匹配' : '核对岗位信息';
  if (editing) el.metaLine.textContent = '修改仅保存在本机，不覆盖工作台中的岗位。';
  el.preview.hidden = false;
  state.payload = payload;
  state.saved = Boolean(editing);
  el.saveStatus.textContent = '';
  el.scanResultBtn.hidden = true;
  updateSaveButton();
  renderPreference();
  void requestMatch();
}

function currentJobDraft() {
  const base = state.payload && state.payload.job ? state.payload.job : {};
  return {
    title: el.fTitle.value.trim(),
    company: el.fCompany.value.trim(),
    location: el.fLoc.value.trim(),
    salary: el.fSalary.value.trim(),
    description: el.fDesc.value.trim(),
    platform: base.platform || '',
    site: base.site || '',
    url: (state.payload && state.payload.url) || '',
  };
}

function renderMatch(match) {
  el.matchBox.hidden = false;
  const level = String(match.fitLevel || '');
  const label = String(match.fitLabel || '—');
  el.matchBadge.textContent = label;
  el.matchBadge.className = `badge lv-${level || 'unknown'}`;
  const scored = match.score != null;
  el.matchScore.textContent = scored ? match.score + ' 分' : '暂无评分';
  const sen = match.seniority;
  el.matchSeniority.textContent = sen ? '职级定位 · ' + sen.label + (sen.note ? ' · ' + sen.note : '') : '';
  el.matchProfileBtn.hidden = !match.standalone || scored;
  for (const [box, items, cls] of [
    [el.matchEvidence, match.evidence, ''],
    [el.matchGaps, match.gaps, ''],
    [el.matchBlocks, match.hardBlocks, 'chip-warn'],
  ]) {
    box.parentElement.hidden = !Array.isArray(items) || !items.length;
    box.replaceChildren(...chipList(Array.isArray(items) ? items : [], cls).children);
  }

  const greeting = String(match.greeting || '').trim();
  el.matchGreetingWrap.hidden = !greeting;
  el.matchGreeting.value = greeting;

  el.matchHint.textContent = match.standalone
    ? '独立模式 · ' + (scored ? '关键词命中 ' + match.keywordMatched + ' / ' + match.keywordTotal + '，分数仅供参考。' : '需要技能或简历，以及可识别的岗位关键词。')
    : '桌面端画像与简历匹配，仅供参考。';
  renderPreference();
}

// 求职偏好评估（独立设置）：预览区与记录卡片共用同一口径；缺字段不判不符。
function renderPreference() {
  if (!el.matchPreference || !settingsMod) return;
  if (!state.payload) {
    el.matchPreference.hidden = true;
    el.matchPreference.textContent = '';
    return;
  }
  const pref = settingsMod.evaluatePreference(currentJobDraft(), state.settings);
  if (!pref.configured) {
    el.matchPreference.className = 'hint';
    el.matchPreference.textContent = '求职偏好未设置：可在「设置 → 求职偏好与匹配」填写目标城市、关键词或薪资后标记。';
  } else if (pref.level === 'unfit') {
    el.matchPreference.className = 'hint warn';
    el.matchPreference.textContent = '偏好 · 不符合：' + pref.misses.join('；');
  } else if (pref.level === 'fit') {
    el.matchPreference.className = 'hint ok';
    el.matchPreference.textContent = '偏好 · 符合偏好' + (pref.hits.length ? '（' + pref.hits.join('；') + '）' : '');
  } else {
    el.matchPreference.className = 'hint';
    el.matchPreference.textContent = '偏好 · 未判定' + (pref.unknown.length ? '：' + pref.unknown.join('；') : '');
  }
  el.matchPreference.hidden = false;
}

async function requestMatch() {
  resetMatch();
  renderPreference();
  const id = state.revision;
  const job = currentJobDraft();
  if (!job.title || job.description.length < 20) {
    el.matchHint.textContent = '补充岗位名称和至少 20 字的 JD 后，点击「重新评估」。';
    return;
  }
  el.matchBadge.textContent = '计算中…';
  const r = await send({ type: 'MATCH', job, bridgePort: state.connected && state.tokenSet ? state.port : null });
  if (id !== state.revision) return;
  if (r.bridgeError === 'unauthorized' || r.bridgeError === 'bridge_offline') {
    if (r.bridgeError === 'unauthorized') state.tokenSet = false;
    else state.connected = false;
    renderConn();
  }
  if (!r || !r.ok) {
    if (r && r.error === 'unauthorized') state.tokenSet = false;
    el.matchBadge.textContent = '—';
    el.matchBadge.className = 'badge';
    el.matchHint.textContent = errText(r && r.error, '匹配参考暂不可用');
    el.matchHint.className = 'hint err';
    return;
  }
  if (!r.match || typeof r.match !== 'object') {
    el.matchHint.textContent = '没有拿到匹配结果，请重试';
    el.matchHint.className = 'hint err';
    return;
  }
  renderMatch(r.match);
}

// 同一组操作互斥，保留按钮图标和业务逻辑设置的禁用状态。
function withBusy(btn, fn) {
  return async () => {
    if (btn.ariaBusy === 'true') return;
    const group = btn.closest('[data-panel]');
    if (group.inert) return;
    btn.ariaBusy = 'true';
    group.inert = true;
    try {
      await fn();
    } finally {
      btn.ariaBusy = 'false';
      group.inert = false;
    }
  };
}

el.retryBtn.addEventListener('click', withBusy(el.retryBtn, refresh));

el.pairBtn.addEventListener('click', withBusy(el.pairBtn, async () => {
  const code = String(el.codeInput.value || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) { setConnHint(ERROR_TEXT.bad_code, 'err'); return; }
  const r = await send({ type: 'PAIR', code });
  if (r && r.ok) {
    el.codeInput.value = '';
    state.tokenSet = true;
    setConnHint('配对成功，可以开始采集岗位。', 'ok');
    await refresh();
  } else {
    setConnHint(errText(r && r.error, '配对失败'), 'err');
  }
}));

el.codeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el.pairBtn.click();
});

el.unpairBtn.addEventListener('click', withBusy(el.unpairBtn, async () => {
  const r = await send({ type: 'UNPAIR' });
  if (!r.ok) { setConnHint('解除失败，请重试。', 'err'); return; }
  ++pingId;
  state.saved = false;
  state.tokenSet = false;
  renderConn();
  setConnHint('本浏览器已断开连接，可继续独立采集。重新同步需再次配对。');
  if (state.payload) void requestMatch();
}));

el.savePortBtn.addEventListener('click', withBusy(el.savePortBtn, async () => {
  ++pingId;
  const port = Number(el.portInput.value);
  const r = await send({ type: 'SET_PORT', port });
  if (!r || !r.ok) { setConnHint(errText(r && r.error, '端口保存失败'), 'err'); return; }
  await refresh();
}));

el.extractBtn.addEventListener('click', withBusy(el.extractBtn, async () => {
  if (!canLeavePreview()) return;
  clearPreview();
  el.scanResultBtn.hidden = true;
  setStatus('正在读取当前页…');
  const r = await send({ type: 'INJECT_EXTRACT' });
  if (!r || !r.ok) {
    setStatus(errText(r && r.error, '读取失败'), 'err');
    return;
  }
  fillPreview(r.payload);
  setStatus('');
}));

el.pickBtn.addEventListener('click', withBusy(el.pickBtn, async () => {
  if (!canLeavePreview()) return;
  clearPreview();
  el.scanResultBtn.hidden = true;
  setStatus('请在页面上点击要作为 JD 正文的区域（Esc 取消）…');
  const r = await send({ type: 'INJECT_PICK' });
  if (!r || !r.ok) {
    if (r && r.cancelled) { setStatus('已取消手动选取'); return; }
    setStatus(errText(r && r.error, '手动选取失败'), 'err');
    return;
  }
  fillPreview(r.payload);
  setStatus('');
}));

el.rematchBtn.addEventListener('click', withBusy(el.rematchBtn, async () => { await requestMatch(); }));

el.copyGreetingBtn.addEventListener('click', async () => {
  const text = String(el.matchGreeting.value || '').trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    el.copyGreetingBtn.textContent = '已复制 ✓';
    setTimeout(() => { el.copyGreetingBtn.textContent = '复制招呼语'; }, 1500);
  } catch {
    el.matchGreeting.select();
    el.matchHint.textContent = '自动复制失败：请手动全选上方文本复制。';
    el.matchHint.className = 'hint warn';
  }
});

el.captureBtn.addEventListener('click', withBusy(el.captureBtn, async () => {
  const { url, ...job } = currentJobDraft();
  const payload = { ...state.payload, url, job };
  const feedback = (message, kind = '') => {
    el.saveStatus.className = 'hint ' + kind;
    el.saveStatus.textContent = message;
  };
  if (!state.editing && !url) return feedback('请重新读取岗位。', 'err');
  if (!state.editing && !store.normalizeUrl(url)) return feedback(ERROR_TEXT.bad_url, 'err');
  if (!job.title) return feedback(ERROR_TEXT.missing_title, 'err');
  if (job.description.length < 20) return feedback(ERROR_TEXT.description_too_short, 'err');
  if (state.editing) {
    const { id, editedAt } = state.editing;
    const result = await send({ type: 'LOCAL_EDIT', id, editedAt, job });
    if (!result.ok) return feedback(errText(result.error, '无法更新本机记录。'), 'err');
    state.editing.editedAt = result.editedAt;
    state.saved = true;
    state.dirty = false;
    updateSaveButton();
    feedback('本机记录已更新。', 'ok');
    await loadLocal();
    return;
  }
  if (state.jobs.length >= state.maxJobs && !state.jobs.some(j => store.isSameJob(j, payload))
    && !window.confirm('本机记录已满（上限 ' + state.maxJobs + ' 条），继续保存会移除最早的记录。是否继续？')) return;
  feedback('正在保存…');
  const rev = state.revision;
  const r = await send({ type: 'CAPTURE', payload, bridgePort: state.connected && state.tokenSet ? state.port : null });
  if (rev !== state.revision) return;
  if (!r.ok) return feedback(errText(r.error, '保存失败'), 'err');
  const b = r.bridge || {};
  const result = !r.duplicate ? '已保存到本机' : r.updated ? '已补全原记录' : '本机已有这条记录';
  if (b.error === 'unauthorized') state.tokenSet = false;
  if (b.error === 'bridge_offline' || b.offline) state.connected = false;
  state.saved = !b.error && !b.offline;
  state.dirty = false;
  renderConn();
  const sync = b.sent ? '，已同步到工作台「待确认」。'
    : b.error === 'unauthorized' ? '。配对失效，请重新配对后再同步。'
    : b.error || b.offline ? '。桌面端同步失败，请检查连接后重试。' : '。';
  feedback(result + sync, b.error || b.offline ? 'warn' : 'ok');
  await loadLocal();
  if (b.sent) void syncJobs();
}));

// ===== 本地采集列表（独立模式）=====
function fmtTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

const STATUS_LABEL = { new: '新采集', applied: '已投', ignored: '已忽略' };

async function loadLocal() {
  const r = await send({ type: 'LOCAL_LIST' });
  if (!r || !r.ok) return;
  state.jobs = Array.isArray(r.jobs) ? r.jobs : [];
  renderJobs();
}

let syncMessage = '';
let syncFailed = false;
let syncBusy = false;
let syncAgain = false;
function renderSyncBar() {
  const linked = state.jobs.filter(it => it.bridgeId);
  el.syncBar.hidden = !state.tokenSet || !linked.length;
  el.syncNow.disabled = syncBusy;
  const waiting = linked.filter(it => !it.syncRevision && !it.syncMissing).length;
  const missing = linked.filter(it => it.syncMissing).length;
  const pending = waiting || missing || !state.connected || syncFailed;
  el.syncDot.className = 'dot ' + (pending ? 'pending' : 'on');
  el.syncSummary.textContent = syncBusy ? '正在同步…' : syncMessage ||
    (waiting ? waiting + ' 个岗位待同步' : missing ? missing + ' 个岗位未在工作台找到' : '已关联 ' + linked.length + ' 个岗位');
}

async function syncJobs() {
  if (!state.tokenSet || !state.jobs.some(it => it.bridgeId)) return;
  if (syncBusy) { syncAgain = true; return; }
  syncBusy = true;
  renderSyncBar();
  const result = await send({ type: 'SYNC_TRACKING', port: state.port });
  syncBusy = false;
  if (!state.tokenSet) return;
  syncFailed = !result.ok;
  if (result.ok) {
    if (!state.connected) { state.connected = true; renderConn(); }
    const time = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    syncMessage = result.missing ? result.missing + ' 个岗位未在工作台找到' : '已同步 ' + result.total + ' 个岗位 · ' + time;
  } else if (result.error === 'unauthorized' || result.error === 'unpaired' || result.status === 401) {
    state.tokenSet = false;
    syncMessage = '';
    renderConn();
    setLocalHint('已断开配对，修改保存在本机。请在设置中重新配对。', 'warn');
  } else {
    const offline = result.error === 'bridge_offline';
    if (offline && state.connected) { state.connected = false; renderConn(); }
    syncMessage = offline ? '桌面端离线，重连后自动同步' : errText(result.error, '同步失败，稍后重试');
  }
  renderSyncBar();
  if (syncAgain) { syncAgain = false; void syncJobs(); }
}

el.syncNow.addEventListener('click', () => void syncJobs());
document.addEventListener('visibilitychange', () => { if (!document.hidden) void syncJobs(); });
setInterval(() => { if (!document.hidden) void syncJobs(); }, 15000);

function resetResults() {
  state.limit = PAGE_SIZE;
  renderJobs();
}

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function jobCard(record) {
  const j = record.job || {};
  const status = record.status || 'new';
  const item = element('article', 'card jobitem' + (status === 'ignored' ? ' dim' : ''));
  item.dataset.id = record.id;
  const head = element('div', 'row job-line');
  head.append(element('span', 'job-title', j.title || '未命名岗位'), element('span', 'status s-' + status, STATUS_LABEL[status]));
  const incomplete = store.isIncomplete(record);
  if (incomplete) head.append(element('span', 'status s-incomplete', '待补 JD'));
  const pref = settingsMod && state.settings ? settingsMod.evaluatePreference(j, state.settings) : null;
  if (pref && pref.configured && pref.level === 'fit') head.append(element('span', 'status s-pref-fit', '符合偏好'));
  if (pref && pref.configured && pref.level === 'unfit') {
    const tag = element('span', 'status s-pref-unfit', '不符合偏好');
    tag.title = pref.misses.join('；');
    head.append(tag);
  }
  const star = el.starTemplate.content.firstElementChild.cloneNode(true);
  star.dataset.id = record.id;
  star.setAttribute('aria-pressed', String(!!record.starred));
  star.title = record.starred ? '取消收藏' : '收藏岗位';
  head.append(star);
  item.append(head);
  const meta = element('div', 'small job-meta');
  const employer = [j.company, j.location].filter(Boolean).join(' · ');
  if (employer) meta.append(element('span', '', employer));
  if (j.salary) meta.append(element('span', 'job-pay', j.salary));
  if (meta.childElementCount) item.append(meta);
  if (pref && pref.configured && pref.level === 'unfit' && pref.misses.length) {
    item.append(element('p', 'hint job-pref', '不符合偏好：' + pref.misses.join('；')));
  }
  const review = element('div', 'row job-review');
  const foot = element('div', 'row job-actions');
  const addBtn = (label, act, cls = '', parent = foot) => {
    const b = element('button', 'link ' + cls, label);
    b.dataset.act = act;
    b.dataset.id = record.id;
    parent.append(b);
  };
  if (incomplete) {
    review.append(element('span', 'spacer'));
  } else {
    const details = element('details');
    details.append(element('summary', '', '查看 JD'), element('p', 'description', j.description));
    review.append(details);
  }
  addBtn(incomplete ? '补充 JD' : '编辑与匹配', 'review', '', review);
  const date = record.followUp;
  const due = store.isDue(record);
  const label = !date ? '备注与跟进' : date === store.localDay() && due ? '今天跟进'
    : (due ? '已逾期 · ' : '跟进 · ') + date;
  addBtn(label, 'track', due ? 'due' : '', review);
  item.append(review);
  if (record.note) item.append(element('p', 'job-note', record.note));
  const when = status === 'applied' && record.appliedAt
    ? (record.appliedBy === 'page_signal' ? '网页提示已投 ' : '标为已投 ') + fmtTime(record.appliedAt)
    : '采集 ' + fmtTime(record.capturedAt);
  const sync = !record.bridgeId ? '仅本机' : !state.tokenSet ? '同步暂停' : record.syncMissing
    ? '工作台未找到' : !record.syncRevision ? '待同步' : '跟踪已同步';
  const metaRow = element('div', 'row job-sync');
  metaRow.append(element('p', 'hint', when + ' · ' + sync));
  if (!incomplete && record.url && state.tokenSet && (!record.bridgeId || record.syncMissing)) {
    addBtn(record.syncMissing ? '重新关联' : '同步到桌面', 'link', '', metaRow);
  }
  if (record.history?.length) addBtn('跟进记录 ' + record.history.length, 'log', '', metaRow);
  item.append(metaRow);
  if (record.url) addBtn('打开原网页', 'open');
  if (status !== 'applied') addBtn('标为已投', 'applied');
  if (status !== 'ignored') addBtn('忽略', 'ignored');
  if (status !== 'new') addBtn('恢复', 'new');
  foot.append(element('span', 'spacer'));
  addBtn('删除', 'remove', 'danger');
  item.append(foot);
  return item;
}

let lastDay;
function renderJobs() {
  renderSyncBar();
  const jobs = state.jobs;
  lastDay = store.localDay();
  const due = jobs.filter(j => store.isDue(j, lastDay));
  const overdue = due.filter(j => j.followUp < lastDay).length;
  el.dueBanner.hidden = !due.length;
  el.dueLabel.textContent = due.length + ' 个岗位待跟进' + (overdue ? '，其中 ' + overdue + ' 个已逾期' : '');
  el.freshCount.textContent = jobs.filter(j => (j.status || 'new') === 'new').length;
  el.todoCount.textContent = jobs.filter(store.isIncomplete).length;
  el.appliedCount.textContent = jobs.filter(j => j.status === 'applied').length;
  el.recentJobs.replaceChildren();
  for (const job of jobs.slice(0, 3)) {
    const btn = element('button');
    btn.append(element('span', '', job.job.title), element('span', 'small', fmtTime(job.capturedAt)));
    btn.addEventListener('click', () => {
      showView('library', null, 'all');
      const card = Array.from(el.jobList.children).find(node => node.dataset.id === job.id);
      if (card) {
        const details = card.querySelector('details');
        if (details) details.open = true;
        card.scrollIntoView({ block: 'center' });
      }
    });
    el.recentJobs.append(btn);
  }
  if (!jobs.length) el.recentJobs.append(element('p', 'empty', '保存岗位后，最近的记录会出现在这里'));
  el.maxJobs.textContent = state.maxJobs;
  el.exportJsonBtn.disabled = el.exportCsvBtn.disabled = el.clearJobsBtn.disabled = !jobs.length;
  const filter = el.jobFilter.value;
  const words = el.jobSearch.value.toLowerCase().split(/\s+/).filter(Boolean);
  const results = jobs.filter(record => {
    if (filter === 'incomplete' && !store.isIncomplete(record)) return false;
    if (filter === 'starred' && !record.starred) return false;
    if (filter === 'due' && !store.isDue(record, lastDay)) return false;
    if (filter === 'planned' && (!record.followUp || record.status === 'ignored')) return false;
    if (store.VALID_STATUS.includes(filter) && (record.status || 'new') !== filter) return false;
    if (filter === 'fit' || filter === 'unfit') {
      const pref = settingsMod ? settingsMod.evaluatePreference(record.job || {}, state.settings) : null;
      if (!pref || pref.level !== filter) return false;
    }
    if (!words.length) return true;
    const j = record.job;
    const corpus = [j.title, j.company, j.location, j.salary, j.description, record.note, ...(record.history || []).map(e => e.text)].join(' ').toLowerCase();
    return words.every(word => corpus.includes(word));
  });
  if (filter === 'due' || filter === 'planned') results.sort((a, b) => a.followUp.localeCompare(b.followUp));
  el.localStats.textContent = results.length === jobs.length ? '共 ' + jobs.length + ' 条' : results.length + ' / ' + jobs.length + ' 条';
  el.localEmpty.hidden = !!results.length;
  el.emptyText.textContent = jobs.length ? '没有符合条件的岗位' : '还没有采集记录';
  if (jobs.length && (filter === 'fit' || filter === 'unfit') && settingsMod && !settingsMod.hasPreference(state.settings)) {
    el.emptyText.textContent = '请先在「设置 → 求职偏好与匹配」填写求职偏好';
  }
  el.emptyAction.textContent = jobs.length ? '清除筛选' : '去采集';
  el.jobList.replaceChildren(...results.slice(0, state.limit).map(jobCard));
  el.moreJobs.hidden = results.length <= state.limit;
  el.moreJobs.textContent = '查看更多（剩余 ' + Math.max(0, results.length - state.limit) + ' 条）';
}

function refreshDay() {
  if (!document.hidden && lastDay !== store.localDay()) renderJobs();
}
document.addEventListener('visibilitychange', refreshDay);
setInterval(refreshDay, 60000);

function shortcutDay(days) {
  const date = new Date();
  date.setDate(date.getDate() + Number(days));
  return store.localDay(date);
}

function highlightDate() {
  for (const b of el.trackDialog.querySelectorAll('[data-days]')) {
    b.classList.toggle('selected', shortcutDay(b.dataset.days) === el.trackDate.value);
  }
}
el.trackDialog.addEventListener('click', e => {
  const b = e.target.closest('button[data-days], #clearDate');
  if (!b) return;
  el.trackDate.value = b === el.clearDate ? '' : shortcutDay(b.dataset.days);
  highlightDate();
});
el.trackDate.addEventListener('input', highlightDate);
el.trackCancel.addEventListener('click', () => el.trackDialog.close());
let trackingDraft;
el.trackSave.addEventListener('click', async () => {
  if (!el.trackDate.reportValidity()) return;
  const id = el.trackDialog.dataset.id;
  const patch = {};
  if (el.trackNote.value !== trackingDraft.note) patch.note = el.trackNote.value;
  if (el.trackDate.value !== trackingDraft.followUp) patch.followUp = el.trackDate.value;
  if (el.trackEntry.value.trim()) patch.entry = el.trackEntry.value.trim();
  if (!Object.keys(patch).length) return el.trackDialog.close();
  el.trackSave.disabled = true;
  const r = await send({ type: 'LOCAL_TRACK', id, patch });
  el.trackSave.disabled = false;
  if (!r.ok) {
    el.trackError.textContent = errText(r.error, '保存失败，请重试。');
    return;
  }
  el.trackDialog.close();
  await loadLocal();
  void syncJobs();
});

el.jobSearch.addEventListener('input', resetResults);
el.jobFilter.addEventListener('change', resetResults);
el.emptyAction.addEventListener('click', () => showView(state.jobs.length ? 'library' : 'capture', null, 'all'));
el.moreJobs.addEventListener('click', () => {
  state.limit += PAGE_SIZE;
  renderJobs();
});

el.jobList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const { id, act } = btn.dataset;
  const job = state.jobs.find(x => x.id === id);
  if (!job) return;
  if (act === 'link') {
    if (!window.confirm('将此岗位详情同步到工作台，并双向同步收藏、备注、投递状态和跟进记录？')) return;
    btn.disabled = true;
    const result = await send({ type: 'LINK_JOB', id, bridgePort: state.port });
    btn.disabled = false;
    if (!result.ok || !result.bridge?.sent) {
      setLocalHint(errText(result.error || result.bridge?.error, '无法关联，请检查桌面端连接。'), 'err');
      return;
    }
    setLocalHint('岗位已发送到工作台。', 'ok');
    await loadLocal();
    void syncJobs();
    return;
  }
  if (act === 'track' || act === 'log') {
    el.trackDialog.dataset.id = id;
    el.trackTitle.textContent = [job.job.title, job.job.company].filter(Boolean).join(' · ');
    el.trackError.textContent = '';
    el.trackEntry.value = '';
    const history = job.history || [];
    el.trackLog.hidden = !history.length;
    el.trackLog.open = act === 'log';
    el.trackCount.textContent = '跟进记录 · ' + history.length;
    el.trackEntries.replaceChildren(...history.map(entry => {
      const line = element('li');
      const origin = entry.origin === 'desktop' ? '桌面端' : '浏览器';
      line.append(element('div', 'small', fmtTime(entry.at) + ' · ' + origin), entry.text);
      return line;
    }));
    el.trackScope.textContent = (job.bridgeId && state.tokenSet ? '与工作台双向同步。' : '当前仅保存在本机。') + '保留最近 20 条跟进，导出时包含备注与记录。';
    trackingDraft = { note: job.note || '', followUp: job.followUp || '' };
    el.trackNote.value = trackingDraft.note;
    el.trackDate.value = trackingDraft.followUp;
    highlightDate();
    el.trackDialog.showModal();
    if (act === 'log') el.trackLog.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (act === 'star') {
    const result = await send({ type: 'LOCAL_TRACK', id, patch: { starred: !job.starred } });
    if (!result.ok) return setLocalHint(errText(result.error, '收藏操作失败。'), 'err');
    await loadLocal();
    void syncJobs();
    return;
  }
  if (act === 'review') {
    if (el.captureSection.inert || !canLeavePreview()) return;
    const scroll = window.scrollY;
    clearPreview();
    fillPreview({ job: job.job, url: job.url, extract: job.extract }, { id, scroll, editedAt: job.editedAt });
    showView('capture', store.isIncomplete(job) ? 'fDesc' : 'matchBox');
    if (store.isIncomplete(job)) el.fDesc.focus();
    return;
  }
  if (act === 'open') {
    if (job.url) chrome.tabs.create({ url: job.url });
    return;
  }
  if (act === 'remove' && !window.confirm('删除本机的「' + job.job.title + '」记录？工作台不受影响。')) return;
  const r = await send(act === 'remove' ? { type: 'LOCAL_REMOVE', id } : { type: 'LOCAL_SET_STATUS', id, status: act });
  if (!r.ok) return setLocalHint(errText(r.error, '操作失败，请重试。'), 'err');
  if (act === 'remove') {
    if (state.editing?.id === id) clearPreview();
    state.saved = false;
    updateSaveButton();
  }
  await loadLocal();
  if (act !== 'remove') void syncJobs();
});

el.clearJobsBtn.addEventListener('click', withBusy(el.clearJobsBtn, async () => {
  if (!state.jobs.length || !window.confirm('清空本机全部 ' + state.jobs.length + ' 条采集记录？包含筛选外的记录，此操作不可撤销。')) return;
  const r = await send({ type: 'LOCAL_CLEAR' });
  if (!r.ok) return setLocalHint('清空失败，请重试。', 'err');
  state.jobs = [];
  if (state.editing) clearPreview();
  state.saved = false;
  updateSaveButton();
  showView('library', null, 'all');
  setLocalHint('采集记录已清空。', 'ok');
}));

function download(name, text, mime) {
  try {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch {
    setLocalHint('导出失败，请检查下载设置。', 'err');
  }
}

function exportText(kind) {
  const jobs = state.jobs || [];
  const stamp = new Date().toISOString().slice(0, 10);
  if (kind === 'csv') {
    if (!globalThis.BossClawLocalStore) return;
    download(`bossclaw-jobs-${stamp}.csv`, globalThis.BossClawLocalStore.exportJobsCsv(jobs), 'text/csv;charset=utf-8');
  } else {
    if (!globalThis.BossClawLocalStore) return;
    download(`bossclaw-jobs-${stamp}.json`, globalThis.BossClawLocalStore.exportJobsJson(jobs), 'application/json;charset=utf-8');
  }
}
el.exportJsonBtn.addEventListener('click', () => exportText('json'));
el.exportCsvBtn.addEventListener('click', () => exportText('csv'));

// ===== 本地资料（独立模式匹配用）=====
function fillProfileInputs(p) {
  el.pSkills.value = String(p.skills || '');
  el.pYears.value = String(p.years || '');
  el.pCity.value = String(p.city || '');
  el.pDegree.value = String(p.degree || '');
  el.pDirection.value = String(p.direction || '');
  el.pResume.value = String(p.resumeText || '');
  el.pName.value = String(p.name || '');
  el.pPhone.value = String(p.phone || '');
  el.pEmail.value = String(p.email || '');
  el.pGender.value = String(p.gender || '');
  el.pBirthday.value = String(p.birthday || '');
  el.pGraduationDate.value = String(p.graduationDate || '');
  el.pSchool.value = String(p.school || '');
  el.pMajor.value = String(p.major || '');
  el.pCurrentCompany.value = String(p.currentCompany || '');
  el.pCurrentTitle.value = String(p.currentTitle || '');
}

async function loadProfile() {
  const r = await send({ type: 'LOCAL_PROFILE_GET' });
  if (!r || !r.ok || !r.profile) return;
  state.profile = r.profile;
  el.profileTip.hidden = Boolean(r.profile.skills || r.profile.resumeText || (state.tokenSet && state.connected));
  fillProfileInputs(r.profile);
  renderQa();
}

// ===== 网申问答库编辑（预置 10 条 + 自定义）=====
function renderQa() {
  if (!el.qaList || !globalThis.BossClawQaBank) return;
  const bank = globalThis.BossClawQaBank.normalizeBank(state.draftQa || state.profile.qa);
  state.draftQa = bank;
  el.qaList.textContent = '';
  for (const q of bank) {
    const wrap = document.createElement('label');
    wrap.className = 'field qa-item';
    const title = document.createElement('span');
    title.textContent = q.question + (q.preset ? '' : '（自定义）');
    if (!q.preset) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'link danger qa-del';
      del.textContent = '删除';
      del.dataset.qaDelete = q.id;
      title.appendChild(del);
    }
    wrap.appendChild(title);
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.maxLength = 1000;
    ta.className = 'qa-answer';
    ta.dataset.qaId = q.id;
    ta.placeholder = q.placeholder || '';
    ta.value = q.answer || '';
    wrap.appendChild(ta);
    el.qaList.appendChild(wrap);
  }
  const addRow = document.createElement('div');
  addRow.className = 'row qa-add';
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.id = 'qaNewQuestion';
  inp.maxLength = 100;
  inp.placeholder = '添加自定义问题（如：是否接受外派）';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link';
  btn.id = 'qaAddBtn';
  btn.textContent = '添加';
  addRow.appendChild(inp);
  addRow.appendChild(btn);
  el.qaList.appendChild(addRow);
}

function collectQaFromDom() {
  const answers = {};
  el.qaList.querySelectorAll('textarea.qa-answer').forEach((ta) => {
    answers[ta.dataset.qaId] = ta.value.trim();
  });
  const bank = globalThis.BossClawQaBank.normalizeBank(state.draftQa).map((q) => (
    Object.prototype.hasOwnProperty.call(answers, q.id) ? { ...q, answer: answers[q.id] } : q
  ));
  return bank;
}

if (el.qaList) {
  el.qaList.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    if (target.id === 'qaAddBtn') {
      const inp = $('qaNewQuestion');
      const question = String((inp && inp.value) || '').trim();
      if (!question) return;
      state.draftQa = collectQaFromDom();
      const id = 'qa-custom-' + Date.now().toString(36);
      state.draftQa.push({ id, key: id, question: question.slice(0, 100), aliases: [], placeholder: '', answer: '', preset: false });
      renderQa();
      return;
    }
    if (target.dataset && target.dataset.qaDelete) {
      const id = target.dataset.qaDelete;
      state.draftQa = collectQaFromDom().filter((q) => q.preset || q.id !== id);
      renderQa();
    }
  });
}

el.profileDetails.addEventListener('input', () => { el.profileHint.textContent = ''; });

el.saveProfileBtn.addEventListener('click', withBusy(el.saveProfileBtn, async () => {
  if (!el.pYears.validity.valid) {
    el.profileHint.className = 'hint err';
    el.profileHint.textContent = '请填写 0 至 40 之间的整数工作年限，或留空。';
    return;
  }
  const profile = {
    skills: el.pSkills.value.trim(),
    years: el.pYears.value.trim(),
    city: el.pCity.value.trim(),
    degree: el.pDegree.value.trim(),
    direction: el.pDirection.value.trim(),
    resumeText: el.pResume.value.trim(),
    name: el.pName.value.trim(),
    phone: el.pPhone.value.trim(),
    email: el.pEmail.value.trim(),
    gender: el.pGender.value.trim(),
    birthday: el.pBirthday.value.trim(),
    graduationDate: el.pGraduationDate.value.trim(),
    school: el.pSchool.value.trim(),
    major: el.pMajor.value.trim(),
    currentCompany: el.pCurrentCompany.value.trim(),
    currentTitle: el.pCurrentTitle.value.trim(),
    qa: collectQaFromDom(),
  };
  const r = await send({ type: 'LOCAL_PROFILE_SET', profile });
  if (r && r.ok) {
    state.profile = r.profile;
    el.profileTip.hidden = Boolean(r.profile.skills || r.profile.resumeText || (state.tokenSet && state.connected));
    if (state.afPlan) resetPlan('资料已更新，请重新扫描表单。');
    el.profileHint.textContent = '已保存到此浏览器。';
    el.profileHint.className = 'hint ok';
    if (state.payload) void requestMatch();
  } else {
    el.profileHint.textContent = errText(r && r.error, '保存失败');
    el.profileHint.className = 'hint err';
  }
}));

// ===== A2 网申辅助填写（通用启发式 · 审阅后填 · 不提交）=====
const AF_REASON = {
  too_long: '内容超过字段长度限制',
  not_empty: '已有内容未覆盖',
  verify_failed: '回读不一致',
  protected_field: '受保护字段已拒绝',
  option_not_found: '选项不存在',
  field_detached: '页面已变化请重扫',
  field_not_found: '找不到字段请重扫',
  stale_scan: '页面已变化请重新扫描',
  empty_value: '值为空',
  error: '执行出错已停止',
};
const AF_ERROR = {
  af_disabled: '网申辅助已关闭，请启用后重新扫描。',
  no_tab: '没有找到当前标签页',
};

function afErrorText(code, fallback) {
  return AF_ERROR[code] || errText(code, fallback || '操作失败');
}

function afUpdateFillBtn() {
  const items = collectFillItems();
  if (state.afPlan) {
    const s = state.afPlan.summary;
    el.afStatus.textContent = '识别 ' + s.total + ' 项 · 已选 ' + items.length + ' 项 · 需人工处理 ' + (s.blocked + s.manual + s.unresolved) + ' 项';
  }
  el.afReview.hidden = !state.afPlan || !state.afPlan.fields.some(f => !f.blocked);
  el.afFillBtn.disabled = items.length === 0;
  el.afFillBtn.textContent = items.length ? `填入所选字段（${items.length}）` : '填入所选字段';
}

function collectFillItems() {
  const plan = state.afPlan;
  if (!plan || !Array.isArray(plan.fields)) return [];
  const items = [];
  for (const f of plan.fields) {
    if (f.blocked || !f.checked) continue;
    const meta = { index: f.index, label: f.label, source: f.source || 'manual', overwrite: !f.empty };
    if (f.tag === 'select' || f.tag === 'radio-group') {
      if (f.optionIndex === null || f.optionIndex === undefined) continue;
      items.push({ ...meta, optionIndex: f.optionIndex, value: f.value || '' });
    } else {
      const v = String(f.value || '').trim();
      if (!v) continue;
      items.push({ ...meta, value: v });
    }
  }
  return items;
}

const SOURCE_LABEL = { manual: '手动编辑', profile: '本地资料', qa: '问答库', rule: '规则词典', '': '—' };

function renderAfList(plan) {
  el.afList.textContent = '';
  const fields = Array.isArray(plan.fields) ? plan.fields : [];
  if (!fields.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '页面上没有找到可填写的表单字段（可能页面未加载完成，或此页不是网申表单）。';
    el.afList.appendChild(p);
    return;
  }
  for (const f of fields) {
    const row = document.createElement('div');
    row.className = 'af-row' + (f.blocked ? ' blocked' : '');
    row.dataset.index = String(f.index);
    const head = document.createElement('label');
    head.className = 'row af-head';
    let cb = null;
    if (!f.blocked) {
      cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'af-check';
      cb.checked = Boolean(f.checked);
      cb.addEventListener('change', () => { f.checked = cb.checked; afUpdateFillBtn(); });
      head.appendChild(cb);
    }
    const lbl = document.createElement('span');
    lbl.className = 'af-label';
    lbl.textContent = (f.label || '（无标签字段）') + (f.required ? ' *' : '');
    lbl.title = lbl.textContent;
    head.appendChild(lbl);
    row.appendChild(head);

    function onEdit() {
      f.source = 'manual';
      row.querySelector('.af-meta').textContent = '手动编辑' + (f.empty ? '' : ' · 已有内容，勾选后将覆盖');
      afUpdateFillBtn();
    }
    if (f.blocked) {
      const why = document.createElement('div');
      why.className = 'small af-blocked';
      why.textContent = f.reason || '受保护字段';
      row.appendChild(why);
    } else if (Array.isArray(f.options) && f.options.length) {
      const sel = document.createElement('select');
      sel.className = 'af-select';
      sel.setAttribute('aria-label', f.label);
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '（不填 / 请选择）';
      sel.appendChild(noneOpt);
      for (const o of f.options) {
        const opt = document.createElement('option');
        opt.value = String(o.index);
        opt.textContent = o.label || o.value || `选项 ${o.index + 1}`;
        sel.appendChild(opt);
      }
      if (f.optionIndex !== null && f.optionIndex !== undefined) sel.value = String(f.optionIndex);
      sel.addEventListener('change', () => {
        if (sel.value === '') { f.optionIndex = null; f.value = ''; }
        else { f.optionIndex = Number(sel.value); const o = f.options.find((x) => x.index === f.optionIndex); f.value = o ? (o.label || o.value) : ''; }
        onEdit();
      });
      row.appendChild(sel);
    } else {
      const inp = document.createElement(f.tag === 'textarea' ? 'textarea' : 'input');
      inp.setAttribute('aria-label', f.label);
      inp.className = 'af-input';
      inp.value = String(f.value || '');
      inp.placeholder = f.empty ? '可手动填写或留空' : '已有内容（勾选后才覆盖）';
      inp.addEventListener('input', () => { f.value = inp.value; onEdit(); });
      row.appendChild(inp);
    }

    if (!f.blocked) {
      const meta = document.createElement('div');
      meta.className = 'small af-meta';
      const parts = [];
      if (f.source) parts.push(SOURCE_LABEL[f.source] || f.source);
      if (f.confidence) parts.push(`置信度 ${Math.round(f.confidence * 100)}%`);
      if (!f.empty) parts.push('已有内容，勾选后将覆盖');
      else if (f.unresolved || f.confidence < 0.85) parts.push(f.reason);
      meta.textContent = parts.join(' · ');
      row.appendChild(meta);
    }
    el.afList.appendChild(row);
  }
}

function resetPlan(message = '') {
  state.afToken = '';
  state.afPlan = null;
  el.afList.replaceChildren();
  el.afStatus.className = 'hint';
  el.afStatus.textContent = message;
  afUpdateFillBtn();
}

async function loadHistory() {
  const r = await send({ type: 'AF_HISTORY' });
  const entries = r.entries || [];
  el.afHistory.replaceChildren();
  el.clearHistoryBtn.hidden = entries.length === 0;
  if (!entries.length) {
    el.afHistory.append(element('p', 'hint', r.ok ? '暂无填写记录' : '无法读取填写记录'));
  }
  for (const entry of entries) {
    const row = element('div', 'history-row');
    const result = entry.ok ? '已核对' : AF_REASON[entry.reason] || '未填入';
    row.append(element('strong', entry.ok ? '' : 'err', entry.label + ' · ' + result));
    row.append(element('div', 'small', fmtTime(entry.at) + ' · ' + (SOURCE_LABEL[entry.source] || '手动编辑')));
    el.afHistory.append(row);
  }
}

el.clearHistoryBtn.addEventListener('click', withBusy(el.clearHistoryBtn, async () => {
  if (!window.confirm('清空本机填写记录？已保存的资料和问答不受影响。')) return;
  const r = await send({ type: 'AF_HISTORY_CLEAR' });
  if (r.ok) await loadHistory();
  else el.afHistory.prepend(element('p', 'hint err', '清空失败，请重试。'));
}));

el.afEnabled.addEventListener('change', async () => {
  state.afEnabled = el.afEnabled.checked;
  el.afBody.hidden = !state.afEnabled;
  resetPlan();
  el.afEnabled.disabled = true;
  try {
    await chrome.storage.local.set({ bc_af_enabled: state.afEnabled });
    el.afToggleHint.textContent = '';
  } catch {
    state.afEnabled = !state.afEnabled;
    el.afEnabled.checked = state.afEnabled;
    el.afBody.hidden = !state.afEnabled;
    el.afToggleHint.textContent = '未能保存开关状态，请检查本机存储。';
  } finally { el.afEnabled.disabled = false; }
});

el.afScanBtn.addEventListener('click', withBusy(el.afScanBtn, async () => {
  if (!state.afEnabled) return;
  resetPlan('正在扫描当前页表单…');
  const r = await send({ type: 'AF_SCAN' });
  if (!r.ok) {
    el.afStatus.textContent = afErrorText(r.error, '扫描失败，请在网申页重新打开侧栏。');
    el.afStatus.className = 'hint err';
    return;
  }
  const plan = globalThis.BossClawFillProfile.buildFillPlan(r.fields || [], state.profile);
  state.afToken = r.token;
  state.afPlan = plan;
  renderAfList(plan);
  afUpdateFillBtn();
}));

function showFillResults(items, results) {
  const selected = new Set(items.map(item => item.index));
  for (const row of el.afList.children) {
    row.querySelectorAll('input, select, textarea').forEach(control => { control.disabled = true; });
    const index = Number(row.dataset.index);
    if (!selected.has(index)) continue;
    const result = results.find(x => x.index === index);
    const message = !result ? '已停止，未执行' : result.ok ? '已填入并核对' : AF_REASON[result.reason] || '未填入';
    row.classList.toggle('failed', Boolean(result && !result.ok));
    row.append(element('strong', 'hint ' + (!result ? 'warn' : result.ok ? 'ok' : 'err'), message));
  }
}

el.afFillBtn.addEventListener('click', withBusy(el.afFillBtn, async () => {
  const items = collectFillItems();
  if (!state.afEnabled || !items.length) return;
  const replace = items.filter(x => x.overwrite);
  if (replace.length && !window.confirm('将覆盖 ' + replace.length + ' 个已有内容的字段：\n' +
    replace.map(x => x.label).join('、') + '\n确认覆盖并填入所选字段？取消将不写入任何字段。')) return;
  el.afStatus.textContent = '正在填入并核对 ' + items.length + ' 个字段…';
  const r = await send({ type: 'AF_FILL', token: state.afToken, items });
  state.afPlan = null;
  state.afToken = '';
  afUpdateFillBtn();
  const results = r.results || [];
  showFillResults(items, results);
  const okCount = results.filter(x => x.ok).length;
  const error = !r.ok ? AF_REASON[r.error] || afErrorText(r.error, '未能确认填写结果，请检查原网页。')
    : r.stopped ? '遇到异常已停止，请检查标红字段。' : '表单未提交，请在原网页核对。';
  el.afStatus.textContent = '已核对 ' + okCount + ' / ' + items.length + ' 项。' + error + (r.historyError ? '填写记录未能保存。' : '');
  el.afStatus.className = okCount === items.length && !r.historyError ? 'hint ok' : 'hint warn';
  el.afStatus.scrollIntoView({ block: 'center' });
  await loadHistory();
}));

function afInitToggle() {
  chrome.storage.local.get(['bc_af_enabled'], v => {
    state.afEnabled = Boolean(v && v.bc_af_enabled);
    el.afEnabled.checked = state.afEnabled;
    el.afBody.hidden = !state.afEnabled;
  });
}

// ===== AI 分析（可选 · OpenAI 兼容接口）与内置 Skill =====
const AI_ERROR = {
  ai_base_url: 'Base URL 不是有效的 http(s) 地址',
  ai_model: '请填写模型名',
  ai_key: '非本机地址需要填写 API Key',
  ai_auth: 'API Key 无效或无权限（401/403）',
  ai_not_found: '接口地址或模型不存在（404）',
  ai_rate_limit: '请求过于频繁或额度不足（429）',
  ai_timeout: '请求超时（45 秒）',
  ai_network: '网络不可达，或该域名未获授权（点「保存」并在弹窗中允许访问）',
  ai_empty: '模型返回为空',
  ai_parse_failed: '模型返回格式无法解析，请重试',
  ai_greeting_invalid: '生成的招呼语不符合口吻/格式要求（已丢弃），可重试或换模型',
  ai_module_missing: 'AI 模块未加载，请重开侧栏',
  ai_http_500: '模型服务返回 5xx 错误',
};

function aiErrorText(code, fallback) {
  return AI_ERROR[code] || fallback || code || 'AI 请求失败';
}

function aiHint(text, kind) {
  if (!el.aiSettingHint) return;
  el.aiSettingHint.textContent = text || '';
  el.aiSettingHint.className = 'hint' + (kind ? ' ' + kind : '');
}

function currentAiFormConfig() {
  const raw = {
    provider: el.aiProvider ? el.aiProvider.value : 'custom',
    baseUrl: el.aiBaseUrl ? el.aiBaseUrl.value : '',
    apiKey: el.aiKey ? el.aiKey.value : '',
    model: el.aiModel ? el.aiModel.value : '',
    customSkill: el.aiCustomSkill ? el.aiCustomSkill.value : '',
  };
  return globalThis.BossClawAi ? globalThis.BossClawAi.normalizeAiConfig(raw) : raw;
}

function fillAiInputs(cfg) {
  if (!el.aiProvider || !globalThis.BossClawAi) return;
  el.aiProvider.textContent = '';
  for (const p of BossClawAi.PROVIDERS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    el.aiProvider.appendChild(opt);
  }
  el.aiProvider.value = cfg.provider || 'custom';
  el.aiBaseUrl.value = cfg.baseUrl || '';
  el.aiModel.value = cfg.model || '';
  el.aiKey.value = cfg.apiKey || '';
  el.aiCustomSkill.value = cfg.customSkill || '';
}

function renderAiActions() {
  const ready = BossClawAi.configReady(state.ai).ok;
  el.aiActions.hidden = !ready;
  el.setupAi.hidden = ready;
  el.aiState.textContent = ready ? '已配置' : '可选';
  el.aiDestination.textContent = ready ? '使用 ' + new URL(state.ai.baseUrl).host + ' 分析当前岗位与本地资料、简历。' : '';
}

async function loadAi() {
  if (!globalThis.BossClawAi) return;
  const r = await send({ type: 'AI_CONFIG_GET' });
  const cfg = (r && r.ok && r.config) || {};
  state.ai = BossClawAi.normalizeAiConfig(cfg);
  fillAiInputs(state.ai);
  renderAiActions();
}

if (el.aiProvider) {
  el.aiProvider.addEventListener('change', () => {
    if (!globalThis.BossClawAi) return;
    const preset = BossClawAi.PROVIDERS.find((p) => p.id === el.aiProvider.value);
    el.aiKey.value = '';
    if (preset) {
      el.aiBaseUrl.value = preset.baseUrl;
      el.aiModel.value = preset.model;
      aiHint(preset.id === 'ollama' ? '请填写本机已安装的模型名称，无需 Key。'
        : preset.id === 'custom' ? '填写兼容接口的地址和模型名。'
        : '已填入预设，请填写对应的 API Key 后保存。');
    }
  });
}

// 更换服务地址时，避免把原服务的密钥用于新的主机。
el.aiBaseUrl.addEventListener('input', () => {
  if (!el.aiKey.value || el.aiKey.value !== state.ai?.apiKey) return;
  try {
    if (new URL(el.aiBaseUrl.value).origin === new URL(state.ai.baseUrl).origin) return;
  } catch { /* 地址编辑中，旧密钥不沿用 */ }
  el.aiKey.value = '';
  aiHint('接口地址已更改，请重新填写对应的 API Key。');
});

el.aiSaveBtn.addEventListener('click', withBusy(el.aiSaveBtn, async () => {
  if (!globalThis.BossClawAi) { aiHint('AI 模块未加载', 'err'); return; }
  const cfg = currentAiFormConfig();
  const ready = BossClawAi.configReady(cfg);
  if (!ready.ok) { aiHint(aiErrorText(ready.error), 'err'); return; }
  // 可选主机权限：只针对用户填写的这一个域名申请（不申请 <all_urls> 常驻）
  let granted = true;
  try {
    const origin = new URL(cfg.baseUrl).origin + '/*';
    if (chrome.permissions && chrome.permissions.request) {
      granted = await new Promise((resolve) => {
        try {
          chrome.permissions.request({ origins: [origin] }, (g) => {
            void chrome.runtime.lastError;
            resolve(Boolean(g));
          });
        } catch {
          resolve(false);
        }
      });
    }
  } catch {
    granted = false;
  }
  const r = await send({ type: 'AI_CONFIG_SET', config: cfg });
  if (!r || !r.ok) { aiHint('保存失败：' + ((r && r.error) || '未知错误'), 'err'); return; }
  state.ai = r.config;
  renderAiActions();
  aiHint(granted ? '已保存。可点「测试连接」验证。' : '已保存，但未获得该域名访问授权（浏览器可能拦截请求）；再点一次「保存」并在弹窗里允许。', granted ? 'ok' : 'warn');
}));

el.aiTestBtn.addEventListener('click', withBusy(el.aiTestBtn, async () => {
  if (!globalThis.BossClawAi) { aiHint('AI 模块未加载', 'err'); return; }
  const cfg = currentAiFormConfig();
  const ready = BossClawAi.configReady(cfg);
  if (!ready.ok) { aiHint(aiErrorText(ready.error), 'err'); return; }
  aiHint('正在测试连接…');
  const r = await send({ type: 'AI_TEST', config: cfg });
  if (r && r.ok) aiHint(`连接正常（${r.ms}ms）：${r.reply || 'OK'}`, 'ok');
  else aiHint(aiErrorText(r && r.error), 'err');
}));

function aiShow(text) {
  if (!el.aiResult) return;
  el.aiResult.hidden = false;
  el.aiResult.textContent = '';
  const p = document.createElement('div');
  p.className = 'hint';
  p.textContent = text;
  el.aiResult.appendChild(p);
}

function chipList(items, cls) {
  const box = document.createElement('div');
  box.className = 'chips';
  for (const t of items) {
    const c = document.createElement('span');
    c.className = 'chip' + (cls ? ' ' + cls : '');
    c.textContent = String(t);
    box.appendChild(c);
  }
  return box;
}

function renderAiAnalysis(analysis, elapsedMs) {
  if (!el.aiResult) return;
  el.aiResult.hidden = false;
  el.aiResult.textContent = '';
  const title = document.createElement('div');
  title.className = 'ai-title';
  title.textContent = `AI 分析 · ${analysis.fitLabel}${analysis.score !== null && analysis.score !== undefined ? ' · ' + analysis.score + ' 分' : ''}${elapsedMs ? ' · ' + (elapsedMs / 1000).toFixed(1) + 's' : ''}`;
  el.aiResult.appendChild(title);
  if (analysis.reason) {
    const reason = document.createElement('div');
    reason.className = 'small';
    reason.textContent = analysis.reason;
    el.aiResult.appendChild(reason);
  }
  if (Array.isArray(analysis.evidence) && analysis.evidence.length) {
    const l = document.createElement('div');
    l.className = 'small label';
    l.textContent = 'AI 识别优势';
    el.aiResult.appendChild(l);
    el.aiResult.appendChild(chipList(analysis.evidence));
  }
  if (Array.isArray(analysis.gaps) && analysis.gaps.length) {
    const l = document.createElement('div');
    l.className = 'small label';
    l.textContent = 'AI 识别缺口';
    el.aiResult.appendChild(l);
    el.aiResult.appendChild(chipList(analysis.gaps, 'chip-warn'));
  }
  if (analysis.greeting) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wide';
    el.aiResult.append(element('p', 'hint', analysis.greeting));
    btn.textContent = '采用 AI 招呼语';
    btn.addEventListener('click', () => {
      el.matchGreeting.value = analysis.greeting;
      el.matchGreetingWrap.hidden = false;
      el.matchHint.textContent = '已采用 AI 生成招呼语；请核对事实后自行复制发送（扩展不会代发）。';
      el.matchHint.className = 'hint ok';
      btn.disabled = true;
      btn.textContent = '已采用 ✓';
    });
    el.aiResult.appendChild(btn);
  }
}

el.aiAnalyzeBtn.addEventListener('click', withBusy(el.aiAnalyzeBtn, async () => {
  if (!globalThis.BossClawAi) { aiShow('AI 模块未加载，请重开侧栏'); return; }
  const cfg = state.ai || {};
  const ready = BossClawAi.configReady(cfg);
  if (!ready.ok) { aiShow('请先在「设置 → AI 分析设置」保存接口信息。' + aiErrorText(ready.error)); return; }
  const job = currentJobDraft();
  if (!job.title || job.description.length < 20) { aiShow('请先读取岗位（标题 + 至少 20 字 JD）再让 AI 分析'); return; }
  aiShow('正在分析岗位…');
  const rev = state.revision;
  const r = await send({
    type: 'AI_ANALYZE',
    job,
    profile: state.profile,
    resumeText: state.profile.resumeText || '',
    customSkill: (cfg.customSkill || '').trim(),
  });
  if (rev !== state.revision) return;
  if (!r || !r.ok) { aiShow('AI 分析失败：' + aiErrorText(r && r.error)); return; }
  renderAiAnalysis(r.analysis, r.elapsedMs);
}));

el.aiGreetingBtn.addEventListener('click', withBusy(el.aiGreetingBtn, async () => {
  if (!globalThis.BossClawAi) { aiShow('AI 模块未加载，请重开侧栏'); return; }
  const cfg = state.ai || {};
  const ready = BossClawAi.configReady(cfg);
  if (!ready.ok) { aiShow('请先在「设置 → AI 分析设置」保存接口信息。' + aiErrorText(ready.error)); return; }
  const job = currentJobDraft();
  if (!job.title || job.description.length < 20) { aiShow('请先读取岗位（标题 + 至少 20 字 JD）再重写招呼语'); return; }
  aiShow('正在重写招呼语…');
  const rev = state.revision;
  const r = await send({ type: 'AI_GREETING', job, profile: state.profile, resumeText: state.profile.resumeText || '' });
  if (rev !== state.revision) return;
  if (!r || !r.ok) { aiShow('AI 招呼语失败：' + aiErrorText(r && r.error)); return; }
  el.matchGreeting.value = r.greeting;
  el.matchGreetingWrap.hidden = false;
  el.matchHint.textContent = 'AI 招呼语已写入草稿，请核对事实后自行复制发送。';
  el.matchHint.className = 'hint ok';
  aiShow('AI 招呼语已生成并填入上方草稿。');
}));

// ===== 独立设置（求职偏好 / 匹配阈值 / 记录上限 / 设置备份 / 页面诊断）=====
function setSettingsHint(text, kind) {
  if (!el.settingsHint) return;
  el.settingsHint.textContent = text || '';
  el.settingsHint.className = 'hint' + (kind ? ' ' + kind : '');
}

function fillSettingsInputs(raw) {
  if (!settingsMod || !el.prefDetails) return;
  const cfg = settingsMod.normalizeSettings(raw);
  el.prefCities.value = cfg.preference.cities.join('、');
  el.prefJobType.value = cfg.preference.jobType;
  el.prefMinSalary.value = cfg.preference.minSalaryK ? String(cfg.preference.minSalaryK) : '';
  el.prefInclude.value = cfg.preference.includeTerms.join('、');
  el.prefExclude.value = cfg.preference.excludeTerms.join('、');
  el.prefCompanies.value = cfg.preference.excludeCompanies.join('、');
  el.matchStrongMin.value = String(cfg.match.strongMin);
  el.matchMin.value = String(cfg.match.matchMin);
  el.matchCautiousMin.value = String(cfg.match.cautiousMin);
  el.recordsMaxJobs.value = String(cfg.records.maxJobs);
  el.prefState.textContent = settingsMod.hasPreference(cfg) ? '已设置' : '未设置';
}

function settingsFormValues() {
  return {
    preference: {
      cities: el.prefCities.value,
      jobType: el.prefJobType.value,
      minSalaryK: el.prefMinSalary.value,
      includeTerms: el.prefInclude.value,
      excludeTerms: el.prefExclude.value,
      excludeCompanies: el.prefCompanies.value,
    },
    match: {
      strongMin: el.matchStrongMin.value,
      matchMin: el.matchMin.value,
      cautiousMin: el.matchCautiousMin.value,
    },
    records: { maxJobs: el.recordsMaxJobs.value },
  };
}

// 设置生效：回填表单 → 刷新预览偏好与记录标记/筛选 → 按新阈值重算匹配参考。
function applySettings(raw) {
  if (!settingsMod) return;
  state.settings = settingsMod.normalizeSettings(raw);
  state.maxJobs = state.settings.records.maxJobs;
  fillSettingsInputs(state.settings);
  renderPreference();
  renderJobs();
  if (state.payload) void requestMatch();
}

async function loadSettings() {
  if (!settingsMod) return;
  const r = await send({ type: 'SETTINGS_GET' });
  applySettings(r && r.ok && r.settings ? r.settings : state.settings);
}

el.settingsSaveBtn.addEventListener('click', withBusy(el.settingsSaveBtn, async () => {
  if (!settingsMod) { setSettingsHint(errText('settings_module_missing'), 'err'); return; }
  const raw = settingsFormValues();
  const check = settingsMod.validateSettingsInput(raw);
  if (!check.ok) { setSettingsHint(errText(check.error, '设置内容不合法'), 'err'); return; }
  const r = await send({ type: 'SETTINGS_SET', settings: raw });
  if (!r || !r.ok) { setSettingsHint('保存失败：' + errText(r && r.error, '请重试'), 'err'); return; }
  applySettings(r.settings);
  setSettingsHint('设置已保存。' + (state.payload ? '匹配参考已按新阈值更新。' : ''), 'ok');
}));

el.settingsResetBtn.addEventListener('click', withBusy(el.settingsResetBtn, async () => {
  if (!window.confirm('恢复默认设置？求职偏好、匹配阈值和记录上限会重置；采集记录、本地资料与 AI 配置不受影响。')) return;
  const r = await send({ type: 'SETTINGS_RESET' });
  if (!r || !r.ok) { setSettingsHint('恢复失败，请重试。', 'err'); return; }
  applySettings(r.settings);
  setSettingsHint('已恢复默认设置。', 'ok');
}));

el.settingsExportBtn.addEventListener('click', () => {
  if (!settingsMod) return;
  const stamp = new Date().toISOString().slice(0, 10);
  download(`bossclaw-settings-${stamp}.json`, settingsMod.exportSettings(state.settings), 'application/json;charset=utf-8');
  setSettingsHint('设置已导出（不含 AI 密钥、配对信息与采集记录）。', 'ok');
});

el.settingsImportBtn.addEventListener('click', () => {
  try { el.settingsImportInput.value = ''; el.settingsImportInput.click(); } catch { /* ignore */ }
});

el.settingsImportInput.addEventListener('change', async () => {
  const file = el.settingsImportInput.files && el.settingsImportInput.files[0];
  if (!file || !settingsMod) return;
  try {
    const parsed = settingsMod.importSettings(await file.text());
    if (!parsed.ok) {
      setSettingsHint(parsed.error === 'invalid_json' ? '导入失败：文件不是有效的 JSON。' : '导入失败：不是 BossClaw 扩展设置备份。', 'err');
      return;
    }
    const r = await send({ type: 'SETTINGS_SET', settings: parsed.settings });
    if (!r || !r.ok) { setSettingsHint('导入失败：' + errText(r && r.error, '请重试'), 'err'); return; }
    applySettings(r.settings);
    setSettingsHint('设置已导入并生效。', 'ok');
  } catch {
    setSettingsHint('读取文件失败，请重试。', 'err');
  }
});

const DIAG_METHOD = { 'json-ld': 'JSON-LD 结构化数据', site: '站点规则', heuristic: '启发式识别', page: '整页兜底', manual: '手动选取' };
const DIAG_PLATFORM = { boss: 'BOSS 直聘', liepin: '猎聘', zhaopin: '智联招聘', job51: '前程无忧' };

el.diagBtn.addEventListener('click', withBusy(el.diagBtn, async () => {
  el.diagResult.textContent = '正在检测当前页面…';
  const r = await send({ type: 'DIAGNOSE_PAGE' });
  if (!r || !r.ok) {
    el.diagResult.textContent = '检测失败：' + errText(r && r.error, '请在招聘岗位详情页重试');
    return;
  }
  const rep = r.report || {};
  const lines = [
    '页面：' + (rep.host || '未知') + (rep.platform ? '（' + (DIAG_PLATFORM[rep.platform] || rep.platform) + '）' : ''),
    '提取方式：' + (DIAG_METHOD[rep.method] || rep.method || '未知') + (rep.confidence ? ' · 置信度 ' + Math.round(rep.confidence * 100) + '%' : ''),
    '岗位：' + (rep.title || '未识别') + (rep.company ? ' · ' + rep.company : ''),
    'JD 正文：' + (rep.descLen || 0) + ' 字' + (rep.descLen >= 20 ? '（可采集）' : '（过短，可能不是详情页，可手动选取 JD）'),
    '薪资：' + (rep.hasSalary ? '已识别' : '未识别') + ' · 地点：' + (rep.hasLocation ? '已识别' : '未识别'),
    '列表页批量采集：' + (rep.listCapable ? '支持' : '不支持'),
  ];
  el.diagResult.textContent = lines.join('\n');
}));

// 资料页：AI 从简历文本提取字段，只补全空白项，由用户核对后手动保存。
el.resumeParseBtn.addEventListener('click', withBusy(el.resumeParseBtn, async () => {
  if (!globalThis.BossClawAi) { el.resumeParseHint.className = 'hint err'; el.resumeParseHint.textContent = 'AI 模块未加载，请重开侧栏'; return; }
  const ready = BossClawAi.configReady(state.ai || {});
  if (!ready.ok) {
    el.resumeParseHint.className = 'hint err';
    el.resumeParseHint.textContent = '请先在「设置 → AI 分析设置」保存接口信息。' + aiErrorText(ready.error);
    return;
  }
  const resumeText = el.pResume.value.trim();
  if (resumeText.length < 30) {
    el.resumeParseHint.className = 'hint err';
    el.resumeParseHint.textContent = errText('resume_too_short');
    return;
  }
  el.resumeParseHint.className = 'hint';
  el.resumeParseHint.textContent = '正在解析简历…';
  const r = await send({ type: 'AI_RESUME_PARSE', resumeText });
  if (!r || !r.ok) {
    el.resumeParseHint.className = 'hint err';
    el.resumeParseHint.textContent = '解析失败：' + aiErrorText(r && r.error, '请稍后重试');
    return;
  }
  const p = r.profile || {};
  const filled = [];
  if (Array.isArray(p.skills) && p.skills.length && !el.pSkills.value.trim()) { el.pSkills.value = p.skills.join('、'); filled.push('技能'); }
  if (p.years !== null && p.years !== undefined && !el.pYears.value.trim()) { el.pYears.value = String(p.years); filled.push('工作年限'); }
  if (p.direction && !el.pDirection.value.trim()) { el.pDirection.value = p.direction; filled.push('意向方向'); }
  if (p.city && !el.pCity.value.trim()) { el.pCity.value = p.city; filled.push('目标城市'); }
  if (p.degree && !el.pDegree.value.trim()) { el.pDegree.value = p.degree; filled.push('学历'); }
  if (!filled.length) {
    el.resumeParseHint.className = 'hint warn';
    el.resumeParseHint.textContent = '简历里没有识别到可补全的空白字段（已填写的字段不会覆盖），请手动核对资料。';
    return;
  }
  el.profileHint.textContent = '';
  el.resumeParseHint.className = 'hint ok';
  el.resumeParseHint.textContent = '已按简历补全：' + filled.join('、') + '。已填写的字段未覆盖，请核对后点「保存本地资料」。';
}));

// ===== 列表页批量采集 / 备份导入 / 一键清除 =====
function setLocalHint(text, kind) {
  if (!el.localHint) return;
  el.localHint.textContent = text || '';
  el.localHint.className = 'hint' + (kind ? ' ' + kind : '');
}

el.listScanBtn.addEventListener('click', withBusy(el.listScanBtn, async () => {
  el.scanResultBtn.hidden = true;
  const free = Math.max(0, state.maxJobs - state.jobs.length);
  if (free < 200 && !window.confirm('单次最多保存 200 条，本机还可存 ' + free + ' 条。超出容量会移除最早的记录，建议先导出备份。继续采集？')) return;
  setStatus('正在识别当前页的岗位链接…');
  const r = await send({ type: 'LS_SCAN' });
  if (!r.ok) return setStatus(errText(r.error, '列表扫描失败，请在招聘列表页重新打开侧栏。'), 'err');
  if (!r.found) return setStatus('未找到岗位链接。请打开 BOSS 直聘、猎聘、智联或 51job 的列表页。', 'warn');
  await loadLocal();
  setStatus('识别 ' + r.found + ' 个链接，新增 ' + r.added + ' 条，补全 ' + r.merged + ' 条。列表只存标题和链接，打开详情页再采集可补全 JD。', 'ok');
  el.scanResultBtn.hidden = !state.jobs.some(store.isIncomplete);
}));

if (el.importJsonBtn && el.importFileInput) {
  el.importJsonBtn.addEventListener('click', () => {
    try { el.importFileInput.value = ''; el.importFileInput.click(); } catch { /* ignore */ }
  });
  el.importFileInput.addEventListener('change', async () => {
    const file = el.importFileInput.files && el.importFileInput.files[0];
    if (!file) return;
    setLocalHint('正在导入 JSON 备份…');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const count = Array.isArray(parsed) ? parsed.length : parsed?.items?.length;
      if (state.jobs.length + count > state.maxJobs &&
          !window.confirm('本机最多保存 ' + state.maxJobs + ' 条。导入时保留本机记录，超出容量的新增项将跳过。继续导入？')) {
        setLocalHint('已取消导入。');
        return;
      }
      const r = await send({ type: 'LOCAL_IMPORT_JSON', text });
      if (!r || !r.ok) {
        setLocalHint(errText(r.error, '文件不是有效的 BossClaw 采集备份。'), 'err');
        return;
      }
      await loadLocal();
      setLocalHint(`导入完成：新增 ${r.added} 条，合并补全 ${r.merged} 条，无效 ${r.invalid} 条，跳过 ${r.skipped} 条。本机共 ${r.total} 条。`, r.skipped ? 'warn' : 'ok');
    } catch (e) {
      setLocalHint(e instanceof SyntaxError ? '文件不是有效的 JSON 备份。' : '读取文件失败，请重试。', 'err');
    }
  });
}

el.wipeAllBtn.addEventListener('click', withBusy(el.wipeAllBtn, async () => {
  if (!window.confirm('清除本机的采集记录、资料、问答、填写记录、网申开关、AI 配置和独立设置？此操作不可撤销。保留配对与端口，不影响工作台。')) return;
  const r = await send({ type: 'LOCAL_WIPE' });
  el.wipeHint.textContent = r.ok ? '本机数据已清除。' : '清除失败，请重试。';
  if (!r.ok) return;
  clearPreview();
  resetPlan();
  state.afEnabled = false;
  el.afEnabled.checked = false;
  el.afBody.hidden = true;
  el.scanResultBtn.hidden = true;
  el.profileHint.textContent = '';
  el.resumeParseHint.textContent = '';
  el.diagResult.textContent = '';
  el.settingsHint.textContent = '';
  el.jobSearch.value = '';
  el.jobFilter.value = 'all';
  state.draftQa = null;
  setLocalHint('');
  aiHint('');
  await Promise.all([loadLocal(), loadProfile(), loadAi(), loadHistory(), loadSettings()]);
}));

afInitToggle();
// 本地数据先于连接探测可用，重新检测不会重置未保存的表单。
const initialJobs = loadLocal();
void Promise.all([initialJobs, loadProfile(), loadAi(), loadHistory(), loadSettings()]);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.bc_token && !changes.bc_token.newValue && state.tokenSet) {
    state.tokenSet = false;
    syncMessage = '';
    renderConn();
    setLocalHint('配对已断开，修改保存在本机。', 'warn');
  }
  if (area === 'local' && changes.bc_jobs) {
    state.jobs = changes.bc_jobs.newValue || [];
    syncMessage = '';
    renderJobs();
  }
  // 另一个侧栏改了设置或清空本机数据时同步刷新（与本次保存一致则跳过）。
  if (area === 'local' && changes.bc_settings && settingsMod) {
    const next = settingsMod.normalizeSettings(changes.bc_settings.newValue || null);
    if (JSON.stringify(next) !== JSON.stringify(state.settings)) applySettings(next);
  }
});
void initialJobs.then(() => refresh(true));
