// extension-autofill-regression.mjs —— A2 网申辅助填写「映射引擎 + 问答库」回归
//
// 锁四件事：
//   ① 问答库：预置 10 条（D6）、答案归一化、按别名匹配且只匹配已填答案的条目；
//   ② 映射引擎：本地资料 → 问答库 → 规则词典的优先级、下拉/单选选项映射；
//   ③ 安全默认：密码/验证码/证件/勾选框/文件拦截；已有内容的字段默认不勾选；低置信度/缺资料不勾选；
//   ④ 静态口径：侧栏「审阅后填、不提交」，autofill.js 无提交/点击，background 仅按需注入。
//
// 用法：node scripts/extension-autofill-regression.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const qa = require(join(root, 'extension', 'qaBank.js'));
const fp = require(join(root, 'extension', 'fillProfile.js'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; return; }
  fails.push(name + (detail ? `  → ${detail}` : ''));
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)} / got ${JSON.stringify(a)}`);
}

// ===== ① 问答库 =====
{
  const bank = qa.defaults();
  eq('预置 10 条', bank.length, 10);
  ok('全部为预置且答案为空', bank.every((q) => q.preset === true && q.answer === ''));
  const qs = bank.map((q) => q.question).join('|');
  for (const k of ['到岗时间', '期望薪资', '出差', '加班', '离职原因', '职业规划', '为什么选择我司', '统招', '社保', '紧急联系人']) {
    ok(`预置含「${k}」`, qs.includes(k), qs);
  }
  eq('未填答案时 matchQA 不命中', qa.matchQA('到岗时间', bank), null);
  let bank2 = qa.setAnswer(bank, 'qa-arrival', '一周内到岗');
  eq('setAnswer 不改原数组', bank.find((q) => q.id === 'qa-arrival').answer, '');
  eq('setAnswer 写入', bank2.find((q) => q.id === 'qa-arrival').answer, '一周内到岗');
  const hit = qa.matchQA('你最快什么时候可以到岗？', bank2);
  ok('按别名命中到岗时间', hit && hit.id === 'qa-arrival' && hit.answer === '一周内到岗', JSON.stringify(hit));
  eq('无关问题不命中', qa.matchQA('你的业余爱好是什么', bank2), null);
  // 最长别名优先：紧急联系人电话 → emergencyContact 而不是其它
  let b3 = qa.setAnswer(bank2, 'qa-email', 'a@b.com');
  b3 = qa.setAnswer(b3, 'qa-emergency', '张三 13800000000');
  const em = qa.matchQA('紧急联系人电话', b3);
  ok('最长别名优先命中紧急联系人', em && em.id === 'qa-emergency', JSON.stringify(em));
  // 自定义问题
  const withCustom = qa.normalizeBank([...b3, { id: 'qa-custom-1', question: '是否接受外派', answer: '接受短期外派' }]);
  eq('保留自定义条目', withCustom.length, 11);
  ok('自定义问题可按问题文本命中', (qa.matchQA('请问是否接受外派？', withCustom) || {}).id === 'qa-custom-1');
  // 缺预置时自动补齐
  const partial = qa.normalizeBank([{ id: 'qa-arrival', answer: '随时' }]);
  ok('缺预置自动补齐且保留答案', partial.length === 10 && partial.find((q) => q.id === 'qa-salary').answer === '' && partial.find((q) => q.id === 'qa-arrival').answer === '随时');
}

// ===== ② 映射引擎 =====
const profile = {
  name: '张三',
  phone: '13800000000',
  email: 'zhangsan@example.com',
  gender: '男',
  birthday: '1998-06',
  school: '某某大学',
  major: '计算机科学与技术',
  degree: '本科',
  graduationDate: '2024-06',
  currentCompany: '示例科技',
  currentTitle: '前端开发',
  workYears: '3',
  qa: qa.normalizeBank([
    qa.setAnswer(qa.defaults(), 'qa-arrival', '一周内到岗').find((q) => q.id === 'qa-arrival'),
    qa.setAnswer(qa.defaults(), 'qa-travel', '接受出差').find((q) => q.id === 'qa-travel'),
    qa.setAnswer(qa.defaults(), 'qa-why', '贵司的产品与我的技术方向一致，希望做出有用户价值的产品。').find((q) => q.id === 'qa-why'),
    qa.setAnswer(qa.defaults(), 'qa-unified', '是').find((q) => q.id === 'qa-unified'),
  ]),
};
const fields = [
  { index: 0, tag: 'input', type: 'text', name: 'realname', id: 'f-name', labelText: '姓名', required: true, empty: true },
  { index: 1, tag: 'input', type: 'text', name: 'mobile', id: 'f-phone', labelText: '手机号', required: true, empty: true },
  { index: 2, tag: 'input', type: 'email', name: 'email', id: 'f-email', labelText: '邮箱', required: true, empty: false },
  { index: 3, tag: 'input', type: 'text', name: 'school', id: 'f-school', labelText: '毕业院校', empty: true },
  { index: 4, tag: 'select', name: 'degree', id: 'f-degree', labelText: '最高学历', empty: true, options: [
    { index: 0, value: '', label: '请选择' },
    { index: 1, value: 'dazhuan', label: '大专' },
    { index: 2, value: 'benke', label: '本科' },
    { index: 3, value: 'shuoshi', label: '硕士' },
  ] },
  { index: 5, tag: 'radio-group', type: 'radio', name: 'gender', labelText: '性别', empty: true, options: [
    { index: 0, value: 'm', label: '男' },
    { index: 1, value: 'f', label: '女' },
  ] },
  { index: 6, tag: 'select', name: 'onboard', id: 'f-onboard', labelText: '到岗时间', empty: true, options: [
    { index: 0, value: '', label: '请选择' },
    { index: 1, value: 'now', label: '随时' },
    { index: 2, value: 'week', label: '一周内' },
    { index: 3, value: 'month', label: '一个月内' },
  ] },
  { index: 7, tag: 'textarea', name: 'reason', id: 'f-why', labelText: '为什么选择我司', empty: true },
  { index: 8, tag: 'select', name: 'travel', id: 'f-travel', labelText: '是否接受出差', empty: true, options: [
    { index: 0, value: '', label: '请选择' },
    { index: 1, value: '1', label: '是' },
    { index: 2, value: '0', label: '否' },
  ] },
  { index: 9, tag: 'input', type: 'text', name: 'unified', id: 'f-unified', labelText: '是否统招全日制', empty: true },
  { index: 10, tag: 'input', type: 'password', name: 'pwd', id: 'f-pwd', labelText: '密码', empty: true },
  { index: 11, tag: 'input', type: 'text', name: 'captcha', id: 'f-cap', labelText: '验证码', empty: true },
  { index: 12, tag: 'input', type: 'text', name: 'idcard', id: 'f-id', labelText: '身份证号', empty: true },
  { index: 13, tag: 'input', type: 'checkbox', name: 'agree', id: 'f-agree', labelText: '我已阅读并同意隐私政策', empty: true },
  { index: 14, tag: 'input', type: 'file', name: 'resumeFile', id: 'f-file', labelText: '上传简历附件', empty: true },
  { index: 15, tag: 'input', type: 'text', name: 'hobby', id: 'f-hobby', labelText: '兴趣爱好', empty: true },
  { index: 16, tag: 'input', type: 'text', name: 'major', id: 'f-major', labelText: '专业', empty: true },
];

const plan = fp.buildFillPlan(fields, profile);
const at = (i) => plan.fields.find((f) => f.index === i);

ok('计划字段数与输入一致', plan.fields.length === fields.length, String(plan.fields.length));
eq('姓名来自本地资料并默认勾选', [at(0).value, at(0).source, at(0).checked], ['张三', 'profile', true]);
eq('手机来自本地资料', [at(1).value, at(1).checked], ['13800000000', true]);
ok('已有内容的邮箱默认不勾选且不覆盖', at(2).checked === false && at(2).empty === false && /已有内容/.test(at(2).reason), JSON.stringify(at(2)));
eq('学校来自本地资料', at(3).value, '某某大学');
ok('学历下拉映射到「本科」选项', at(4).value === '本科' && at(4).optionIndex === 2 && at(4).checked === true, JSON.stringify(at(4)));
ok('单选性别映射到「男」', at(5).value === '男' && at(5).optionIndex === 0 && at(5).checked === true, JSON.stringify(at(5)));
ok('到岗时间来自问答库并映射周内选项', at(6).source === 'qa' && at(6).value === '一周内' && at(6).optionIndex === 2 && at(6).checked === true, JSON.stringify(at(6)));
eq('长文本问答命中「为什么选择我司」', [at(7).source, at(7).checked], ['qa', true]);
ok('是非题「接受出差」映射为「是」', at(8).value === '是' && at(8).optionIndex === 1 && at(8).checked === true, JSON.stringify(at(8)));
eq('统招全日制来自问答库', at(9).value, '是');

for (const [i, reason] of [[10, '密码'], [11, '验证码'], [12, '证件'], [13, '勾选'], [14, '附件']]) {
  const e = at(i);
  ok(`拦截字段 #${i}（${reason}）`, e.blocked === true && e.checked === false && e.reason.includes(reason), JSON.stringify(e));
  ok(`拦截字段 #${i} 不携带建议值`, e.value === '', JSON.stringify(e));
}
ok('未识别字段不勾选并提示人工', at(15).checked === false && at(15).unresolved === true && /未识别/.test(at(15).reason), JSON.stringify(at(15)));
eq('专业来自本地资料', at(16).value, '计算机科学与技术');
for (const autocomplete of ['one-time-code', 'cc-number', 'cc-csc']) {
  const item = fp.buildFillPlan([{ ...fields[1], autocomplete }], profile).fields[0];
  ok(`敏感属性 ${autocomplete} 优先于手机等普通标签`, item.blocked && !item.value && !item.checked);
}
ok('支付字段即使是文本框也拦截', fp.classifyBlocked({ tag: 'input', type: 'text', labelText: '支付账号' })?.blocked);

// 缺资料：不给值、不勾选
{
  const p2 = fp.buildFillPlan([fields[0]], {});
  ok('缺姓名资料 → 不勾选且提示未配置', p2.fields[0].checked === false && p2.fields[0].value === '' && /还没有对应答案/.test(p2.fields[0].reason), JSON.stringify(p2.fields[0]));
}
// 选项不匹配：不猜
{
  const p3 = fp.buildFillPlan([{ index: 0, tag: 'select', name: 'onboard', labelText: '到岗时间', empty: true, options: [{ index: 0, value: '', label: '请选择' }, { index: 1, value: 'x', label: '两周后' }] }], profile);
  ok('选项不匹配 → 未解决且不勾选', p3.fields[0].unresolved === true && p3.fields[0].checked === false && /找不到匹配项/.test(p3.fields[0].reason), JSON.stringify(p3.fields[0]));
}
// 低置信度不默认勾选：仅自定义问答命中（泛匹配 0.85 边界）→ 用带答案的自定义问题且字段无法识别
{
  const p4 = profile.qa.concat([{ id: 'qa-custom-x', key: 'x', question: '业余爱好', aliases: [], placeholder: '', answer: '跑步', preset: false }]);
  const p5 = fp.buildFillPlan([{ index: 0, tag: 'input', type: 'text', name: 'hobby', labelText: '业余爱好', empty: true }], { ...profile, qa: p4 });
  ok('泛问答命中已填自定义问题', p5.fields[0].value === '跑步' && p5.fields[0].source === 'qa' && p5.fields[0].checked === true, JSON.stringify(p5.fields[0]));
}
{
  // 泛匹配但无答案的自定义问题 → 仍未识别
  const p6 = fp.buildFillPlan([{ index: 0, tag: 'input', name: 'hobby', labelText: '兴趣爱好', empty: true }], profile);
  ok('无答案时留空', p6.fields[0].value === '' && p6.fields[0].checked === false, JSON.stringify(p6.fields[0]));
}
// 摘要计数自洽
{
  const checked = plan.fields.filter((f) => f.checked).length;
  const blocked = plan.fields.filter((f) => f.blocked && !/附件/.test(f.reason)).length;
  const manual = plan.fields.filter((f) => f.blocked && /附件/.test(f.reason)).length;
  ok('summary.checked 自洽', plan.summary.checked === checked, `${plan.summary.checked} vs ${checked}`);
  ok('summary.blocked / manual 自洽', plan.summary.blocked === blocked && plan.summary.manual === manual, JSON.stringify(plan.summary));
  ok('summary.total 自洽', plan.summary.total === fields.length);
}

// pickOption 细节
{
  const opts = [{ index: 0, value: '', label: '请选择' }, { index: 1, value: '1', label: '是' }, { index: 2, value: '0', label: '否' }];
  eq('pickOption 否定语义选「否」', (fp.pickOption(opts, '不接受出差', 'travel') || {}).index, 2);
  eq('pickOption 肯定语义选「是」', (fp.pickOption(opts, '可接受', 'travel') || {}).index, 1);
  eq('pickOption 学历硕士映射', (fp.pickOption([{ index: 0, value: '', label: '请选择' }, { index: 1, value: 'b', label: '本科' }, { index: 2, value: 'm', label: '硕士研究生' }], '硕士', 'degree') || {}).index, 2);
}

// ===== ③ 静态口径 =====
{
  const af = readFileSync(join(root, 'extension', 'autofill.js'), 'utf8');
  ok('autofill 无 form.submit / requestSubmit', !/\.\s*submit\s*\(/.test(af) && !/requestSubmit\s*\(/.test(af));
  ok('autofill 无模拟点击', !/\.click\s*\(/.test(af));
  ok('autofill 填充时二次拒绝受保护字段', af.includes("type === 'password'") && af.includes("type === 'file'") && af.includes('protected_field'));
  ok('autofill 不覆盖已有内容（not_empty）', af.includes("it.overwrite") && af.includes('not_empty'));
  ok('autofill 失败即停（stopped = true）', af.includes('stopped = true'));
  ok('autofill 回读核对', af.includes('verify_failed'));

  const bg = readFileSync(join(root, 'extension', 'background.js'), 'utf8');
  ok('background 含 AF_SCAN / AF_FILL 且按需注入 autofill.js', bg.includes("type === 'AF_SCAN'") && bg.includes("type === 'AF_FILL'") && bg.includes("files: ['fillProfile.js', 'autofill.js']"));
  ok('background 不自动注入 autofill（只在消息处理里）', bg.indexOf("files: ['fillProfile.js', 'autofill.js']") > bg.indexOf('async function ensureAutofill'));

  const html = readFileSync(join(root, 'extension', 'sidepanel.html'), 'utf8');
  ok('侧栏含网申辅助卡片与默认关闭开关', html.includes('id="autofillBox"') && /<input id="afEnabled" type="checkbox"/.test(html));
  ok('侧栏写明不提交/不填敏感字段', html.includes('不提交') && html.includes('不填写'));
  ok('侧栏加载 qaBank / fillProfile', html.includes('qaBank.js') && html.includes('fillProfile.js'));

  const side = readFileSync(join(root, 'extension', 'sidepanel.js'), 'utf8');
  ok('侧栏调用 buildFillPlan 并展示审阅列表', side.includes('buildFillPlan') && side.includes('renderAfList'));
  ok('侧栏展示拦截与来源/置信度', side.includes('SOURCE_LABEL') && side.includes('置信度'));
  ok('侧栏无提交表单调用', !/\.\s*submit\s*\(/.test(side) && !/requestSubmit\s*\(/.test(side));

  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  ok('版本 0.3.x', /^0\.3\./.test(manifest.version), manifest.version);
  ok('权限仍为最小集（无新权限）', manifest.permissions.every((p) => ['storage', 'activeTab', 'sidePanel', 'scripting'].includes(p)), JSON.stringify(manifest.permissions));
  ok('host_permissions 仍仅 127.0.0.1', (manifest.host_permissions || []).every((h) => /^http:\/\/(127\.0\.0\.1|localhost)/.test(h)));
}

console.log(`\n[网申辅助填写回归] 通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length) {
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过：问答库 / 字段映射 / 安全默认 / 审阅后填口径');
