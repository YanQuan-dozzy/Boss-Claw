// outbound-text.cjs —— 出站文本校验（唯一闸门，主进程侧强制执行）
//
// 为什么需要它：事故 A2 —— AI 返回结构化对象，渲染层把对象直接透传给桥，
// 结果 20+ HR 收到字面量 `[object Object]`。事后在渲染层加了一层取值，但那只覆盖一条路径：
// 任何绕过它的新调用点（新通道、脚本、MCP）都会重演。校验放在主进程 camoufox-call 入口，
// 是唯一所有人都必经的地方。
//
// 设计原则：
//   · 只做「确定性拒绝」，不做风格判断（不判好坏、不改写内容）；
//   · 发现对象形态时尽力取值（text/content/reply/message），取不到才拒；
//   · 拒绝返回统一结构 { ok:false, code, message }，调用方不需要理解原因细节。
'use strict';

const MAX_TEXT = 800;   // BOSS 聊天输入框上限量级；超长一定不是正常回复
const MIN_TEXT = 2;     // 单字回复（「嗯」「好」）一律按异常处理

const FIELDS = ['text', 'content', 'reply', 'message', 'body'];

function extractText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    for (const k of FIELDS) {
      if (typeof v[k] === 'string') return v[k];
    }
    // 再往里找一层：{ message: { text } } 这种包装很常见（IPC 载荷套了一层），
    // 不递归就会把整包当「不是文本」拒掉，表面看是闸门太严，实际是漏了正确路径。
    for (const k of FIELDS) {
      const inner = v[k];
      if (inner && typeof inner === 'object') {
        for (const k2 of FIELDS) {
          if (typeof inner[k2] === 'string') return inner[k2];
        }
      }
    }
  }
  return null;
}

function fail(code, message, text) {
  return { ok: false, code, message, text };
}

/** 校验一条即将发出的文本。返回值里的 text 是「应当真正发出的文本」（可能是从对象里取出的字段）。 */
function validateOutboundText(raw) {
  const extracted = extractText(raw);
  if (extracted === null) {
    return fail('NOT_TEXT', '出站内容不是文本（既不是字符串，也没有 text/content/reply 字段）', '');
  }
  const text = extracted.replace(/\r\n/g, '\n').trim();
  if (!text) return fail('EMPTY', '出站内容为空', '');
  if (text.includes('[object Object]')) {
    return fail('OBJECT_STRINGIFIED', '出站内容是对象被字符串化后的 [object Object]，拒绝发送', text);
  }
  if (/^[{[][\s\S]*[}\]]$/.test(text)) {
    try { JSON.parse(text); return fail('JSON_TEXT', '出站内容是 JSON 文本，拒绝发送', text); }
    catch { /* 不是合法 JSON，按普通文本继续 */ }
  }
  if (/(^|[\s:：])undefined([\s,，。!！?？]|$)|(^|[\s:：])null([\s,，。!！?？]|$)/i.test(text)) {
    return fail('NULLISH', '出站内容里含 undefined/null 字面量，拒绝发送', text);
  }
  if (text.includes('{{') || text.includes('}}')) {
    return fail('TEMPLATE_LEFT', '出站内容里还有未替换的模板占位符，拒绝发送', text);
  }
  if (text.length < MIN_TEXT) return fail('TOO_SHORT', '出站内容过短（<2 字），拒绝发送', text);
  if (text.length > MAX_TEXT) {
    return fail('TOO_LONG', `出站内容过长（${text.length} 字 > ${MAX_TEXT}），拒绝发送`, text);
  }
  return { ok: true, text };
}

module.exports = { validateOutboundText, extractText, MAX_TEXT, MIN_TEXT };
