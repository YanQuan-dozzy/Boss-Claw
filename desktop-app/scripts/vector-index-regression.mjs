// vector-index-regression.mjs —— 本地向量层回归（离线、零模型依赖）
//
// 用确定性 stub embedder 锁住这层最容易「静默坏掉」的行为：
//   ① BERT WordPiece 分词（中文按字、英文小写、## 续接、截断）—— 分错词 → 向量全乱但不报错；
//   ② 索引增量同步（只嵌入新增/变化条目、删除、跳过、checkpoint 分批落盘、维度变化整库重建）；
//   ③ 检索口径（点积 = 余弦、candidateIds 取交集、excludeId）；
//   ④ 服务层降级（未装包 / 无运行时一律返回 code:'not_installed'，不抛错）+ 安装/校验/删除；
//   ⑤ 渲染层纯函数（岗位文本口径、稳定哈希、RRF 融合、降级文案）。
//
// 用法：node scripts/vector-index-regression.mjs（EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

const dir = mkdtempSync(join(tmpdir(), 'bossclaw-vector-'));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

try {
  // ===== ① tokenizer =====
  const { createTokenizer, basicTokenize } = require('../electron/vector/bertTokenizer.cjs');
  {
    const vocabFile = join(dir, 'vocab.txt');
    const lines = Array.from({ length: 1000 }, (_, i) => `pad${i}`);
    lines[0] = '[PAD]';
    lines[100] = '[UNK]';
    lines[101] = '[CLS]';
    lines[102] = '[SEP]';
    lines[200] = 'hello';
    lines[201] = 'world';
    lines[202] = '##ing';
    lines[203] = ',';
    lines[204] = '!';
    writeFileSync(vocabFile, lines.join('\n') + '\n', 'utf8');
    const tk = createTokenizer(vocabFile);
    eq('词表行数按非空行读取', tk.vocabSize, 1000);
    eq('basic：小写 + 全角转半角 + 中文逐字 + 标点切开', basicTokenize('Hello，世界!'), ['hello', ',', '世', '界', '!']);
    eq('encode：CLS/SEP 包裹', tk.encode('hello world', 16), [101, 200, 201, 102]);
    eq('wordpiece：最长前缀 + ## 续接', tk.wordpiece('helloing'), [200, 202]);
    eq('wordpiece：未知词落 UNK', tk.encode('zzzz', 16), [101, 100, 102]);
    const long = tk.encode('hello '.repeat(30), 8);
    eq('截断：长度不超过 maxLen', long.length, 8);
    eq('截断：首 CLS 尾 SEP', [long[0], long[7]], [101, 102]);
    eq('空文本只有 CLS+SEP', tk.encode('', 16), [101, 102]);
    let bad = false;
    try { createTokenizer(join(dir, 'missing.txt')); } catch { bad = true; }
    ok('词表缺失抛错（上层转运行时不可用）', bad);
  }

  // ===== stub embedder（确定性） =====
  const FEATURES = [
    ['前端', 'react', 'vue', 'javascript', '浏览器', '页面'],
    ['后端', 'java', 'mysql', 'redis', '分布式', '基础架构', '架构', 'rust', 'go'],
    ['算法', '深度学习', '模型', 'pytorch', '推理'],
    ['产品', '竞品', '需求', '用户'],
    ['测试', '用例', '自动化'],
  ];
  function stubVec(text) {
    const s = String(text || '').toLowerCase();
    const v = new Float32Array(8);
    FEATURES.forEach((words, i) => {
      for (const w of words) if (s.includes(w)) v[i] += 1;
    });
    if (v.every((x) => x === 0)) v[7] = 1;
    let n = 0;
    for (let i = 0; i < v.length; i += 1) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i += 1) v[i] /= n;
    return v;
  }
  function makeStubEmbedder() {
    const e = {
      embedded: 0,
      calls: 0,
      embedMsgs: [],
      async probe() { return { ok: true, runtime: 'stub', version: 'test' }; },
      async embed(texts) {
        e.calls += 1;
        e.embedded += texts.length;
        e.embedMsgs.push(texts);
        return texts.map(stubVec);
      },
      shutdown() {},
    };
    return e;
  }

  // ===== ② / ③ 索引存储 =====
  const { createVectorStore, normalize } = require('../electron/vector/store.cjs');
  {
    const storeRoot = join(dir, 'store');
    const store = createVectorStore({ rootDir: storeRoot, modelId: 'stub-8', dim: 8, chunkSize: 3 });
    const stub = makeStubEmbedder();
    const jobs = [
      { id: 'a', hash: 'h1', text: '后端 基础架构 rust 分布式' },
      { id: 'b', hash: 'h1', text: '前端 react vue 浏览器' },
      { id: 'c', hash: 'h1', text: '算法 深度学习 模型' },
      { id: 'd', hash: 'h1', text: '产品 竞品 需求' },
    ];
    let plan = store.plan('jobs', jobs.map(({ id, hash }) => ({ id, hash })));
    eq('空库 plan：全部 missing', plan.missing, ['a', 'b', 'c', 'd']);
    eq('空库 plan：stale=false', plan.stale, false);

    const progress = [];
    let r = await store.sync('jobs', jobs, (t) => stub.embed(t), (p) => progress.push(p));
    eq('首次 sync：added=4', [r.added, r.updated, r.reused, r.removed, r.skipped], [4, 0, 0, 0, 0]);
    eq('首次 sync：dim=8', r.dim, 8);
    ok('索引文件落盘', existsSync(join(storeRoot, 'index', 'stub-8', 'jobs.f32')) && existsSync(join(storeRoot, 'index', 'stub-8', 'jobs.meta.json')));
    ok('sync 进度事件被回调', progress.length >= 2 && progress[progress.length - 1].phase === 'done');
    ok('进度按 chunk 分批（4 条 / chunk 3 → 2 批）', stub.calls === 2, `calls=${stub.calls}`);
    eq('库信息：4 条 / 8 维 / 128 字节', [store.info('jobs').count, store.info('jobs').dim, store.info('jobs').bytes], [4, 8, 4 * 8 * 4]);

    plan = store.plan('jobs', jobs.map(({ id, hash }) => ({ id, hash })));
    eq('内容未变 plan：missing 为空', plan.missing, []);
    stub.calls = 0;
    r = await store.sync('jobs', jobs, (t) => stub.embed(t));
    eq('二次 sync：全部复用（reused=4）', [r.reused, r.added, r.updated, stub.calls], [4, 0, 0, 0]);

    // 改一条文本 + 删一条 + 新增一条没给文本（应 skipped）
    const next = [
      { id: 'a', hash: 'h1', text: '后端 基础架构 rust 分布式' },
      { id: 'b', hash: 'h2', text: '前端 vue react 页面 浏览器' },
      { id: 'e', hash: 'h3' },
    ];
    plan = store.plan('jobs', next.map(({ id, hash }) => ({ id, hash })));
    eq('变化后 plan：missing=[b,e]', plan.missing.sort(), ['b', 'e']);
    eq('变化后 plan：removed=2（c,d）', plan.removed, 2);
    const embeddedBefore = stub.embedded;
    r = await store.sync('jobs', next, (t) => stub.embed(t));
    eq('增量 sync：updated=1 / skipped=1 / removed=2 / total=2', [r.updated, r.skipped, r.removed, r.total], [1, 1, 2, 2]);
    eq('增量 sync：只嵌入 1 条文本', stub.embedded - embeddedBefore, 1);

    // 检索：候选交交集 / excludeId
    const qv = stubVec('后端 分布式 架构');
    let sr = store.search('jobs', qv, { topK: 5 });
    eq('检索：候选为空时先返回 2 条', sr.hits.length, 2);
    sr = store.search('jobs', qv, { candidateIds: ['b'], topK: 5 });
    eq('candidateIds 取交集：只剩 b', sr.hits.map((h) => h.id), ['b']);
    sr = store.search('jobs', qv, { candidateIds: [], topK: 5 });
    eq('candidateIds 为空数组：0 条（不是不限）', sr.hits.length, 0);
    sr = store.search('jobs', qv, { excludeId: 'a', topK: 5 });
    eq('excludeId：排除 a', sr.hits.map((h) => h.id), ['b']);
    const qn = normalize(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0]));
    eq('零向量归一化返回 null', qn, null);
    sr = store.search('jobs', new Float32Array([0, 0, 0, 0, 0, 0, 0, 0]), { topK: 5 });
    eq('零查询向量：不打分，返回空', sr.hits.length, 0);
    sr = store.search('jobs', qv, { topK: 1 });
    eq('topK 截断：仍按默认最多 1 条', sr.hits.length, 1);
    sr = store.search('jobs', qv, { all: true });
    ok('all=true 返回全部候选（不受 topK 截断）', sr.hits.length === 2 && typeof sr.hits[0].score === 'number');

    // 维度变化：整库失效重建
    const store2 = createVectorStore({ rootDir: storeRoot, modelId: 'stub-8', dim: 16 });
    const planStale = store2.plan('jobs', jobs.map(({ id, hash }) => ({ id, hash })));
    eq('维度与索引不符：stale=true', planStale.stale, true);
    eq('stale 时全部 missing', planStale.missing.sort(), ['a', 'b', 'c', 'd']);
    const wide = makeStubEmbedder();
    const wideEmbed = wide.embed;
    wide.embed = async (texts) => (await wideEmbed(texts)).map((v) => { const o = new Float32Array(16); o.set(v); return o; });
    const rw = await store2.sync('jobs', jobs, (t) => wide.embed(t));
    eq('维度变化后重建：added=4 / dim=16', [rw.added, rw.dim], [4, 16]);
    eq('重建后旧维度不残留（16 维也 4 条）', store2.info('jobs').bytes, 4 * 16 * 4);
    store2.reset();
    eq('reset 清空集合文件', store2.info('jobs').count, 0);

    // 全量 checkpoint：>64 条时至少 2 次落盘，最终条数正确
    const many = Array.from({ length: 90 }, (_, i) => ({ id: `id-${i}`, hash: `h-${i}`, text: `后端 java 分布式 ${i}` }));
    const bigStub = makeStubEmbedder();
    let writes = 0;
    const big = await (async () => {
      const s = createVectorStore({ rootDir: join(dir, 'store-big'), modelId: 'stub-8', dim: 8, chunkSize: 32 });
      const rr = await s.sync('big', many, (t) => bigStub.embed(t));
      writes = bigStub.calls;
      return rr;
    })();
    eq('大集合 sync：90 条全部入库', big.total, 90);
    eq('大集合 sync：chunk 32 → 3 批', writes, 3);
    eq('大集合：文件条数一致', createVectorStore({ rootDir: join(dir, 'store-big'), modelId: 'stub-8', dim: 8 }).info('big').count, 90);
  }

  // ===== ④ 服务层：假模型包安装 / 状态 / 降级 / 残留 =====
  const { createVectorService } = require('../electron/vector/service.cjs');
  {
    const svcRoot = join(dir, 'svc');
    const srcDir = join(dir, 'fake-pack-src');
    mkdirSync(srcDir, { recursive: true });
    const modelContent = 'fake-onnx-model-bytes';
    const vocabContent = 'fake-vocab';
    writeFileSync(join(srcDir, 'model_quantized.onnx'), modelContent);
    writeFileSync(join(srcDir, 'vocab.txt'), vocabContent);
    const fakePack = {
      id: 'fake-embed',
      modelId: 'fake-embed',
      name: '假向量包',
      dim: 8,
      files: [
        { name: 'vocab.txt', bytes: Buffer.byteLength(vocabContent), sha256: sha256(vocabContent), required: true },
        { name: 'model_quantized.onnx', bytes: Buffer.byteLength(modelContent), sha256: sha256(modelContent), required: true },
      ],
    };
    const stub = makeStubEmbedder();
    const events = [];
    const svc = createVectorService({
      rootDir: svcRoot,
      pack: fakePack,
      embedderFactory: () => stub,
      onProgress: (p) => events.push(p),
    });

    let st = await svc.status();
    eq('未装包 status：installed=false', st.installed, false);
    eq('未装包 runtime：not_installed', st.runtime.code, 'not_installed');
    let sr = await svc.search({ collection: 'jobs', query: '后端' });
    eq('未装包 search：ok=false / code=not_installed', [sr.ok, sr.code], [false, 'not_installed']);
    let rk = await svc.rank({ collection: 'jobs', text: '后端' });
    eq('未装包 rank：ok=false / code=not_installed', [rk.ok, rk.code], [false, 'not_installed']);
    let sp = await svc.sync({ collection: 'jobs', plan: true, items: [{ id: 'a', hash: 'h' }] });
    eq('未装包 sync：ok=false / code=not_installed', [sp.ok, sp.code], [false, 'not_installed']);

    // 本地目录里篡改过哈希的文件必须被拒绝
    const badDir = join(dir, 'fake-pack-bad');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'model_quantized.onnx'), 'tampered');
    writeFileSync(join(badDir, 'vocab.txt'), vocabContent);
    let ins = await svc.install({ sourceDir: badDir });
    eq('本地安装：哈希不符被拒绝', ins.ok, false);
    ok('本地安装失败不留下 installed', !(await svc.status()).installed);

    ins = await svc.install({ sourceDir: srcDir });
    eq('本地安装：成功', ins.ok, true);
    st = await svc.status();
    eq('安装后 status：installed=true', st.installed, true);
    eq('安装后 runtime 就绪', st.runtime.ok, true);
    ok('安装进度事件包含 done', events.some((e) => e.phase === 'done'));

    const items = [
      { id: 'a', hash: 'h1', text: '后端 基础架构' },
      { id: 'b', hash: 'h1', text: '前端 react' },
      { id: 'c', hash: 'h1', text: '算法 深度学习' },
    ];
    sp = await svc.sync({ collection: 'jobs', plan: true, items: items.map(({ id, hash }) => ({ id, hash })) });
    eq('服务 plan：missing 3 条', sp.missing.length, 3);
    const sy = await svc.sync({ collection: 'jobs', items });
    eq('服务 sync：added=3', [sy.ok, sy.added, sy.total], [true, 3, 3]);
    sr = await svc.search({ collection: 'jobs', query: '后端 架构', topK: 2 });
    eq('服务 search：top1=a', sr.hits[0] && sr.hits[0].id, 'a');
    ok('服务 search：tookMs 为数字', typeof sr.tookMs === 'number');
    rk = await svc.rank({ collection: 'jobs', text: '后端 架构' });
    eq('服务 rank：返回全部 3 条候选（不截断 topK）', [rk.ok, rk.hits.length, rk.indexed], [true, 3, 3]);
    eq('服务 rank：按相似度降序', rk.hits.map((h) => h.id), ['a', 'b', 'c']);
    ok('服务 rank：每条含 id+score', rk.hits.every((h) => typeof h.id === 'string' && typeof h.score === 'number'));
    ok('sync 进度事件带 collection', events.some((e) => e.scope === 'index' && e.collection === 'jobs'));

    st = await svc.status();
    eq('status collections.jobs.count=3', st.collections.jobs.count, 3);
    eq('resetIndex 后 jobs 计数归零', (svc.resetIndex('jobs'), (await svc.status()).collections.jobs.count), 0);
    await svc.sync({ collection: 'jobs', items });
    eq('reset 后重新 sync 恢复', (await svc.status()).collections.jobs.count, 3);

    await svc.remove();
    st = await svc.status();
    eq('remove 后 installed=false', st.installed, false);
    eq('remove 后索引一并清除', st.collections.jobs.count, 0);
    ok('remove 后模型目录已删', !existsSync(join(svcRoot, 'models')));
    svc.shutdown();
  }

  // ===== ⑤ 渲染层纯函数 =====
  const outfile = join(dir, 'localVector.cjs');
  await build({
    stdin: {
      contents: "export { hashText, jobVectorText, bankQuestionVectorText, profileVectorText, semanticFitLevel, buildSemanticFitLevels, SEMANTIC_FIT_HIGH, SEMANTIC_FIT_MID, SEMANTIC_FIT_LABELS, cleanVectorText, rrfFuse, hitIds, vectorReady, vectorFallbackReason, formatVectorBytes, SEMANTIC_HIT_LABEL } from './src/lib/bossclaw/localVector.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@': join(root, 'src') },
  });
  const LV = require(outfile);
  {
    eq('hashText 稳定', LV.hashText('同一段文本'), LV.hashText('同一段文本'));
    ok('hashText 对改动敏感', LV.hashText('同一段文本') !== LV.hashText('同一段文本!'));
    const jobText = LV.jobVectorText({
      job: { title: '后端工程师', company: '某公司', location: '北京', salary: '30-40K', description: '负责分布式存储', welfare: ['双休'] },
    });
    ok('jobVectorText 含 JD 正文', jobText.includes('负责分布式存储'));
    ok('jobVectorText 不含分析/招呼语字段', !/analysis|greeting/i.test(jobText));
    eq('bankQuestionVectorText 去多余空白', LV.bankQuestionVectorText('  事件循环\n\n  是什么  '), '事件循环\n是什么');
    eq('formatVectorBytes MB', LV.formatVectorBytes(23 * 1024 * 1024), '23.0 MB');
    eq('rrfFuse：双列都靠前的高于单列第 1', LV.rrfFuse([['a', 'b'], ['b', 'c']]).map((x) => x.id), ['b', 'a', 'c']);
    eq('rrfFuse：列表内重复只计一次', LV.rrfFuse([['a', 'a', 'b']]).map((x) => x.id), ['a', 'b']);
    eq('hitIds：按分数降序 + 过滤非法', LV.hitIds([{ id: 'x', score: 0.2 }, { id: '', score: 9 }, { id: 'y', score: 0.8 }]), ['y', 'x']);
    eq('vectorReady：未装/运行时坏都是 false', [LV.vectorReady(null), LV.vectorReady({ ok: true, installed: true, installing: false, runtime: { ok: false } }), LV.vectorReady({ ok: true, installed: true, installing: false, runtime: { ok: true } })], [false, false, true]);
    ok('vectorFallbackReason 未装包文案', LV.vectorFallbackReason({ ok: true, installed: false, installing: false }).includes('未安装'));
    ok('vectorFallbackReason 运行时坏文案', LV.vectorFallbackReason({ ok: true, installed: true, installing: false, runtime: { ok: false, error: 'boom' } }).includes('boom'));
    eq('语义角标文案不含「分」字（避免被当匹配分）', LV.SEMANTIC_HIT_LABEL, '语义相关');

    // 岗位「大致匹配度」（本地向量）：画像/简历文本构造 + 三档映射
    eq('profileVectorText：空画像/空简历返回空串', LV.profileVectorText(null, '   '), '');
    const pText = LV.profileVectorText({
      summary: '本科，关注后端开发方向',
      primaryDirections: [{ name: '后端开发工程师', confidence: 0.9, evidence: [] }],
      searchKeywords: ['Java', 'MySQL'],
      facts: {
        education: ['某大学 计算机 本科'],
        experiences: ['某公司 后端实习：负责订单接口'],
        projects: ['订单系统：Spring Boot + Redis'],
        skills: ['Java', 'Spring Boot', 'Redis'],
        capabilities: ['缓存设计'],
        certificates: ['CET-6'],
      },
      hardConstraints: { locations: ['北京'], employmentTypes: [], salary: '20K', experience: '', degree: '' },
      secondaryDirections: [],
      excludeDirections: [],
    }, '  张三\n\n  简历正文   ');
    ok('profileVectorText 含画像摘要/方向/关键词/技能/项目', ['本科，关注后端开发方向', '后端开发工程师', 'Java、MySQL', 'Spring Boot', '订单系统', '简历正文'].every((s) => pText.includes(s)));
    ok('profileVectorText 不含硬性门槛/薪资期望（不参与能力语义）', !pText.includes('20K') && !pText.includes('北京'));
    ok('profileVectorText 清理多余空白', !/\n{2,}/.test(pText) && !/ {2,}/.test(pText));
    eq('semanticFitLevel 边界：high 阈值', LV.semanticFitLevel(LV.SEMANTIC_FIT_HIGH), 'high');
    eq('semanticFitLevel 边界：mid 阈值', LV.semanticFitLevel(LV.SEMANTIC_FIT_MID), 'mid');
    eq('semanticFitLevel 低于 mid 阈值 → low', LV.semanticFitLevel(LV.SEMANTIC_FIT_MID - 0.0001), 'low');
    eq('semanticFitLevel 非法分数 → low', [LV.semanticFitLevel(NaN), LV.semanticFitLevel(-1), LV.semanticFitLevel(0.99)], ['low', 'low', 'high']);
    const fit = LV.buildSemanticFitLevels([
      { id: 'a', score: 0.9 }, { id: 'b', score: 0.75 }, { id: 'c', score: 0.5 },
      { id: '', score: 0.95 }, { id: 'a', score: 0.1 },
    ]);
    eq('buildSemanticFitLevels：分档 + 忽略空 id + 重复 id 取首条', [fit.levels.a, fit.levels.b, fit.levels.c], ['high', 'mid', 'low']);
    eq('buildSemanticFitLevels：计数', fit.counts, { high: 1, mid: 1, low: 1 });
    eq('buildSemanticFitLevels：空输入不抛错', LV.buildSemanticFitLevels(null), { levels: {}, counts: { high: 0, mid: 0, low: 0 } });
    eq('大致匹配标签不含「分」字', Object.values(LV.SEMANTIC_FIT_LABELS), ['较高', '中等', '较低']);
  }

  // ===== ⑥ 打包裁剪（build/prune-ort.js） =====
  {
    const prune = require('../build/prune-ort.js');
    const appOut = join(dir, 'pack');
    const bin = join(appOut, 'resources', 'app', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
    for (const rel of ['win32/x64', 'win32/arm64', 'darwin/arm64', 'linux/x64']) {
      mkdirSync(join(bin, rel), { recursive: true });
      writeFileSync(join(bin, rel, 'onnxruntime.dll'), rel);
    }
    mkdirSync(join(bin, 'win32', 'x64', 'sub'), { recursive: true });
    writeFileSync(join(bin, 'win32', 'x64', 'sub', 'DirectML.dll'), 'x');
    await prune.default({ appOutDir: appOut, electronPlatformName: 'win32', arch: 1 });
    ok('裁剪后只留目标平台+架构', existsSync(join(bin, 'win32', 'x64')) && !existsSync(join(bin, 'win32', 'arm64')) && !existsSync(join(bin, 'darwin')) && !existsSync(join(bin, 'linux')));
    ok('裁剪保留目标架构内的全部文件', existsSync(join(bin, 'win32', 'x64', 'onnxruntime.dll')) && existsSync(join(bin, 'win32', 'x64', 'sub', 'DirectML.dll')));
    eq('Arch 枚举 x64 映射', prune._resolveTargetArch({ arch: 1 }), 'x64');
    eq('Arch 枚举 arm64 映射', prune._resolveTargetArch({ arch: 3 }), 'arm64');
    eq('Arch 枚举 universal 映射', prune._resolveTargetArch({ arch: 4 }), 'universal');

    // universal（mac 通用包）保留同平台两个架构；跨平台仍裁掉
    const bin2 = join(dir, 'pack2', 'bin', 'napi-v6');
    for (const rel of ['darwin/x64', 'darwin/arm64', 'win32/x64']) {
      mkdirSync(join(bin2, rel), { recursive: true });
      writeFileSync(join(bin2, rel, 'a.node'), 'x');
    }
    const r2 = prune.pruneOrtBinDir(join(dir, 'pack2', 'bin'), 'darwin', 'universal');
    ok('universal 保留 darwin/x64 + darwin/arm64', r2.ok && existsSync(join(bin2, 'darwin', 'x64')) && existsSync(join(bin2, 'darwin', 'arm64')) && !existsSync(join(bin2, 'win32')));
    ok('目录不存在时返回 ok=false 不抛错', prune.pruneOrtBinDir(join(dir, 'nope'), 'win32', 'x64').ok === false);
  }
} catch (e) {
  fails.push('脚本异常：' + String((e && e.stack) || e));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[本地向量回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
