import { webModelApi, WEB_MODEL_PLACEHOLDER } from './lib/webModel';
import logo from './assets/bossclaw-icon.png';
import './web.css';

interface AnalysisTask {
  id: string;
  state: 'running' | 'done' | 'failed';
  kind: 'profile' | 'match';
  error?: string;
  revision: number;
  committed?: number;
}

interface Snapshot {
  task?: AnalysisTask;
  items: Record<string, string>;
  revisions: Record<string, number>;
  model?: string;
  context: number;
}

const root = document.getElementById('root')!;
const settings = 'bossclaw-settings-v2';
const synced = new Set(['bossclaw-data', settings, 'bossclaw-schedule']);

function post(path: string, body: unknown = {}) {
  const payload = JSON.stringify(body);
  return fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BossClaw': '1' },
    body: payload, redirect: 'error', cache: 'no-store',
    keepalive: path === 'state' && new Blob([payload]).size < 59000,
    signal: AbortSignal.timeout(20000),
  });
}

function signIn() {
  root.innerHTML = '<main class="bc-login"><form><header><img alt="" width="36" height="36"><strong>BossClaw</strong></header>' +
    '<label for="pass">访问密码</label><input type="password" id="pass" autocomplete="current-password" required>' +
    '<button>登录</button><output role="alert"></output></form></main>';
  root.querySelector('img')!.src = logo;
  const form = root.querySelector('form')!;
  const input = form.querySelector('input')!;
  const submit = form.querySelector('button')!;
  const notice = form.querySelector('output')!;
  input.focus();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const res = await post('login', { password: input.value });
      if (res.ok) { form.reset(); await boot(); return; }
      notice.textContent = res.status === 429 ? '尝试次数过多，请稍后重试' : res.status === 401 ? '密码不正确' : '登录失败，请检查服务地址';
    } catch { notice.textContent = '连接失败，请稍后重试'; }
    finally { submit.disabled = false; }
  };
}

// The original stores read synchronously at module load. Install a per-tab memory
// store before importing React; never put a resume or AI cache on shared devices.
function installStorage(snapshot: Snapshot) {
  const values = new Map(Object.entries(snapshot.items));
  const committed = new Map(values);
  const dirty = new Set<string>();
  let inFlight: Promise<void> | undefined;
  let conflict = false, retry = 0;
  const status = (label: string, failed = false) => {
    const target = document.getElementById('sync-status');
    if (target) { target.textContent = label; target.style.color = failed ? '#cc4337' : ''; }
  };
  function flush(): Promise<void> {
    if (conflict) return Promise.resolve();
    if (!inFlight) inFlight = drain().finally(() => {
      inFlight = undefined;
      if (dirty.size && !conflict && !retry) void flush();
    });
    return inFlight;
  }
  async function drain() {
    clearTimeout(retry);
    retry = 0;
    try {
      while (dirty.size) {
        const key = dirty.values().next().value!;
        const value = values.get(key) ?? null;
        if (value === (committed.get(key) ?? null)) { dirty.delete(key); continue; }
        status('正在保存…');
        const res = await post('state', { key, value, revision: snapshot.revisions[key] ?? 0 });
        if (!res.ok) {
          if (res.status >= 500) throw Error();
          conflict = true;
          status(res.status === 409 ? '其他窗口已更新，未保存' : res.status === 401 ? '登录已过期，未保存' : '保存被拒绝', true);
          window.alert('本页改动尚未保存。请先导出当前数据或复制改动，再重新加载。');
          return;
        }
        snapshot.revisions[key] = (await res.json()).revision;
        if (value === null) committed.delete(key); else committed.set(key, value);
      }
      status('Web · 已同步');
    } catch {
      status('连接中断，等待重试', true);
      retry = window.setTimeout(flush, 5000);
    }
  }
  function update(key: string, value: string | null) {
    if (key === settings && value !== null) {
      const parsed = JSON.parse(value);
      const config = parsed.state?.config;
      if (config) {
        delete config.model;
        delete config.modelProfiles;
        delete config.activeProfileId;
        config.executionMode = 'review';
        config.engineMode = 'webview';
      }
      value = JSON.stringify(parsed);
    }
    if (value === null) values.delete(key); else values.set(key, value);
    if (synced.has(key)) { dirty.add(key); void flush(); }
  }
  const memory: Storage = {
    get length() { return values.size; },
    key: i => [...values.keys()][i] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => update(key, String(value)),
    removeItem: key => update(key, null),
    clear: () => [...values.keys()].forEach(key => update(key, null)),
  };
  Object.defineProperty(window, 'localStorage', { value: memory });
  window.saveWebState = async () => {
    document.dispatchEvent(new Event('bossclaw:flush'));
    await flush();
    return !dirty.size;
  };
  const key = 'bossclaw-data';
  const errors: Record<string, string> = {
    busy: '服务器正在分析，请稍后再试。',
    stale: '简历、岗位或偏好已更新，旧分析未写回。请刷新后重试。',
    preserved: 'AI 未返回可用画像，已保留原画像。请稍后重试。',
    duplicate: '该岗位已在队列中。',
  };
  async function follow(task: AnalysisTask) {
    while (task.state === 'running') {
      status('服务端分析中 · 可以关页');
      await new Promise(resolve => setTimeout(resolve, 900));
      const response = await post('analysis/status', { id: task.id });
      if (!response.ok) throw Error('无法读取任务进度，请刷新查看服务器数据。');
      task = (await response.json()).task;
    }
    if (task.state !== 'done') throw Error(errors[task.error || ''] || '分析未完成，已保留原数据。');
    const res = await post('bootstrap');
    if (!res.ok) throw Error('无法同步分析结果，请刷新重试。');
    const latest: Snapshot = await res.json();
    document.dispatchEvent(new Event('bossclaw:flush'));
    if (dirty.has(key) || snapshot.revisions[key] !== task.revision || latest.revisions[key] !== task.committed) {
      throw Error('检测到其他更改，请保留当前编辑内容后刷新。');
    }
    const value = latest.items[key];
    const state = JSON.parse(value).state;
    snapshot.revisions[key] = latest.revisions[key];
    committed.set(key, value);
    values.set(key, value);
    status('Web · 已同步');
    return state;
  }
  window.analyzeWeb = async (kind, job, retryId) => {
    if (!await window.saveWebState!()) throw Error('请等待数据保存后再试。');
    const res = await post('analysis', { kind, job, retryId, revision: snapshot.revisions[key] });
    const result = await res.json();
    if (!res.ok) throw Error(errors[result.error] || '请检查简历和岗位信息。');
    try { return await follow(result.task); }
    catch (error) { status('Web · 请检查分析结果', true); throw error; }
  };
  if (snapshot.task) {
    void follow(snapshot.task).then(async state => {
      const { useDataStore } = await import('./store/useDataStore');
      if (snapshot.task?.kind === 'match') useDataStore.getState().setPending(state.pending);
      else {
        useDataStore.getState().setProfile(state.profile);
        useDataStore.getState().setProfileDraft(state.profileDraft);
      }
    }).catch(() => status('分析未同步，请刷新查看', true));
  }
  window.addEventListener('beforeunload', e => {
    document.dispatchEvent(new Event('bossclaw:flush'));
    if (dirty.size) { e.preventDefault(); e.returnValue = true; }
  });
  window.addEventListener('bossclaw:logout', async () => {
    if (!(await window.saveWebState!()) && !confirm('当前有未同步的内容，退出后会丢失。确定退出？')) return;
    try {
      const res = await post('logout');
      if (res.ok || res.status === 401) { dirty.clear(); location.reload(); return; }
    } catch { /* keep the current tab open */ }
    window.alert('退出失败，请检查网络。');
  });
}

async function boot() {
  const r = await post('bootstrap');
  if (r.status === 401) { signIn(); return; }
  if (!r.ok) throw Error();
  const snapshot: Snapshot = await r.json();
  installStorage(snapshot);
  window.electron = {
    ...webModelApi,
    on: () => () => {},
    readDoc: async () => ({ ok: true, text: [
      'BossClaw Web 预览版',
      '1. 在简历中心导入简历，生成并检查职业画像。模型由服务器配置，正文和岗位描述会发送给该模型。',
      '2. 在工作台点击「启动浏览器」。在招聘平台完成登录。打开具体岗位，点击「读取岗位」，核对内容后加入任务。',
      '3. 评分与待确认队列供人工参考。不会自动发消息或投递。页面截图在操作后更新，扫码后可点截图刷新。',
      '4. 同一时间在一处编辑，看到「已同步」再退出。冲突时请复制改动，刷新后合并。',
      '5. 关闭招聘浏览器可释放内存。退出 Web 不会注销招聘平台账号，请在平台页面单独退出。',
    ].join('\n\n') }),
  };
  const { useSettingsStore } = await import('./store/useSettingsStore');
  const store = useSettingsStore.getState();
  store.setConfig({ executionMode: 'review', engineMode: 'webview', hrAutoReply: false });
  if (snapshot.model) store.setModel({ ...WEB_MODEL_PLACEHOLDER, model: snapshot.model,
    contextWindow: snapshot.context, thinking: { enabled: false, effort: 'low' } });
  await import('./main');
}
void boot().catch(() => { root.textContent = '无法读取服务器数据，请检查连接并刷新。'; });
