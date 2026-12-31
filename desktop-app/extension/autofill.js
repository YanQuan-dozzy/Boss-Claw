// BossClaw 浏览器扩展 · 网申辅助填写：页面扫描与「审阅后填」（A2）
//
// 与 content.js（只读采集）刻意分开：本文件**只在用户点击「扫描网申表单 / 填入所选」时按需注入**。
// 权限边界（与方案红线一致）：
//   · 绝不提交表单：不调用 submit / requestSubmit / 点击任何按钮；不触发页面跳转；
//   · 不改动勾选框 / 密码 / 验证码 / 证件 / 文件上传字段（扫描即拦截，填充时二次拒绝）；
//   · 只写用户明确勾选、且当前为空（或用户确认覆盖）的文本/下拉/单选字段；
//   · 失败即停，不重试；回读核对；返回值不回传用户输入内容，只回传是否成功。
// 静态回归（extension-bridge-regression / extension-autofill-regression）会扫描本文件，确认无提交/点击动作。

(() => {
  if (window.__bossclawAutofill) return;
  window.__bossclawAutofill = true;

  const SKIP_TYPES = new Set(['submit', 'button', 'reset', 'image', 'hidden']);
  let state = { token: '', controls: [] };

  function textOf(el) {
    if (!el) return '';
    const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 80 ? t.slice(0, 80) : t;
  }

  function clean(s, max) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max || 120);
  }

  function isVisible(el) {
    try {
      if (!el) return false;
      if (el.disabled || el.hidden || el.readOnly || el.matches(':disabled')) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    } catch {
      return true;
    }
  }

  function safeEscape(s) {
    try {
      if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(String(s));
    } catch {
      /* ignore */
    }
    return String(s).replace(/["\\]/g, '\\$&');
  }

  function labelFromBy(el) {
    const ids = String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return '';
    return ids.map((id) => textOf(document.getElementById(id))).filter(Boolean).join(' ');
  }

  /** 取字段的人类可读标签：label[for] → 包裹 label → aria-label → aria-labelledby → 同行前置文字 → 占位符 */
  function labelFor(el) {
    try {
      const id = el.id;
      if (id) {
        const l = document.querySelector('label[for="' + safeEscape(id) + '"]');
        if (l && textOf(l)) return clean(textOf(l), 80);
      }
      const wrap = el.closest('label');
      if (wrap && textOf(wrap)) return clean(textOf(wrap), 80);
      const aria = el.getAttribute('aria-label');
      if (aria) return clean(aria, 80);
      const by = labelFromBy(el);
      if (by) return clean(by, 80);
      // 同一表单项容器里的前置文字（常见 div.field > span.label + input）
      let p = el.parentElement;
      for (let depth = 0; depth < 3 && p; depth += 1) {
        const prev = el.previousElementSibling;
        if (prev && !/^(input|textarea|select|button|script|style)$/i.test(prev.tagName)) {
          const t = textOf(prev);
          if (t && t.length <= 40) return clean(t, 80);
        }
        // 容器内其它非控件文字（不含输入值）
        const texts = [];
        for (const child of Array.from(p.children || [])) {
          if (child === el || child.contains(el)) continue;
          if (/^(input|textarea|select|button|script|style|option)$/i.test(child.tagName)) continue;
          const t = textOf(child);
          if (t) texts.push(t);
        }
        if (texts.length) {
          const joined = texts.join(' ');
          if (joined.length <= 40) return clean(joined, 80);
        }
        if (p.tagName === 'FORM' || p.tagName === 'BODY') break;
        p = p.parentElement;
      }
      return '';
    } catch {
      return '';
    }
  }

  function optionTextOf(opt) {
    return clean(opt ? opt.label || opt.textContent || opt.value || '' : '', 60);
  }

  function isSelectEmpty(sel) {
    try {
      const v = String(sel.value || '').trim();
      if (!v) return true;
      const opt = sel.options[sel.selectedIndex];
      if (!opt) return true;
      if (opt.disabled) return true;
      return sel.selectedIndex === 0 && /请选择|选择|please|select/i.test(optionTextOf(opt));
    } catch {
      return false;
    }
  }

  /** 只读扫描当前页面的表单控件，返回描述数组（不含任何用户已填内容，只含是否为空）。 */
  function scanFields() {
    const controls = [];
    const out = [];
    const nodes = Array.from(document.querySelectorAll('input, textarea, select'));
    const radioHandled = new Set();

    for (const el of nodes) {
      if (!(el instanceof HTMLElement)) continue;
      if (!isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
      if (tag === 'input' && SKIP_TYPES.has(type)) continue;
      if (tag === 'input' && type === 'radio') {
        if (!el.name || radioHandled.has(el)) continue;
        const group = nodes.filter(x => x instanceof HTMLInputElement && x.type === 'radio' && x.name === el.name && x.form === el.form);
        group.forEach(x => radioHandled.add(x));
        if (!group.length) continue;
        const options = group.map((r, i) => ({ index: i, value: r.value || '', label: clean(labelFor(r) || r.value || '', 60) }));
        const checked = group.some((r) => r.checked);
        let labelText = '';
        try {
          const fs = el.closest('fieldset');
          const legend = fs ? fs.querySelector('legend') : null;
          labelText = clean(legend ? textOf(legend) : '', 80);
        } catch { labelText = ''; }
        if (!labelText) labelText = labelFor(el) || clean(el.getAttribute('aria-label') || el.name || '', 80);
        const idx = out.length;
        controls[idx] = { kind: 'radio', group };
        out.push({
          index: idx,
          tag: 'radio-group',
          type: 'radio',
          name: clean(el.name, 60),
          id: '',
          autocomplete: '',
          placeholder: '',
          ariaLabel: clean(el.getAttribute('aria-label') || '', 80),
          labelText,
          required: group.some((r) => r.required) || false,
          empty: !checked,
          options,
        });
        continue;
      }

      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const ctrl = el;
        let empty = true;
        let options;
        if (tag === 'select') {
          options = Array.from(ctrl.options).map((o, i) => ({ index: i, value: o.value || '', label: optionTextOf(o) }));
          empty = isSelectEmpty(ctrl);
        } else {
          empty = String(ctrl.value || '').trim() === '';
        }
        const idx = out.length;
        controls[idx] = { kind: 'single', control: ctrl, tag };
        out.push({
          index: idx,
          tag,
          type,
          name: clean(ctrl.getAttribute('name') || '', 60),
          id: clean(ctrl.id || '', 60),
          autocomplete: clean(ctrl.getAttribute('autocomplete') || '', 60),
          placeholder: clean(ctrl.getAttribute('placeholder') || '', 80),
          ariaLabel: clean(ctrl.getAttribute('aria-label') || '', 80),
          labelText: labelFor(ctrl),
          required: Boolean(ctrl.required),
          empty,
          maxLength: ctrl.maxLength > 0 ? ctrl.maxLength : 0,
          ...(options ? { options } : {}),
        });
      }
    }

    const token = 'af-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    state = { token, controls, fields: out, href: location.href };
    return { ok: true, token, fields: out };
  }

  function setNativeValue(el, value) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea') {
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
    } else {
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
    }
  }

  function emitEvents(el, kind) {
    try {
      const inputEvt = new Event('input', { bubbles: true, cancelable: false });
      el.dispatchEvent(inputEvt);
    } catch { /* ignore */ }
    try {
      const changeEvt = new Event('change', { bubbles: true, cancelable: false });
      el.dispatchEvent(changeEvt);
    } catch { /* ignore */ }
    try {
      if (kind === 'input') el.dispatchEvent(new Event('blur', { bubbles: false }));
    } catch { /* ignore */ }
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 同一页面也可能被 SPA 复用。只向扫描时的原控件写入，拒绝变化的字段或选项。
  function sameField(ctrl, field) {
    return ctrl.isConnected && isVisible(ctrl)
      && clean(ctrl.name, 60) === field.name && clean(ctrl.id, 60) === field.id
      && clean(ctrl.getAttribute('autocomplete'), 60) === field.autocomplete
      && clean(ctrl.getAttribute('placeholder'), 80) === field.placeholder
      && clean(ctrl.getAttribute('aria-label'), 80) === field.ariaLabel
      && labelFor(ctrl) === field.labelText;
  }

  async function writeOne(entry, field, it) {
    if (globalThis.BossClawFillProfile.classifyBlocked(field)) return 'protected_field';
    if (it.overwrite && field.empty) return 'stale_scan';
    const optIdx = it.optionIndex;
    if (entry.kind === 'radio') {
      const group = entry.group;
      const target = group[optIdx];
      if (!target || !Number.isInteger(optIdx)) return 'option_not_found';
      if (!target.isConnected || !isVisible(target) || target.type !== 'radio'
        || group.some(r => !r.isConnected || r.name !== target.name || r.form !== target.form)
        || clean(target.name, 60) !== field.name || target.value !== field.options[optIdx].value
        || clean(labelFor(target) || target.value, 60) !== field.options[optIdx].label) return 'stale_scan';
      if (!it.overwrite && group.some(r => r.checked)) return 'not_empty';
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
      desc.set.call(target, true);
      emitEvents(target, 'radio');
      await wait(40);
      return target.isConnected && target.checked ? '' : 'verify_failed';
    }
    const ctrl = entry.control;
    const type = entry.tag === 'input' ? String(ctrl.getAttribute('type') || 'text').toLowerCase() : '';
    if (type === 'password' || type === 'file' || type === 'checkbox' || type === 'radio' || SKIP_TYPES.has(type)) return 'protected_field';
    if (type !== field.type || !sameField(ctrl, field)) return 'field_detached';
    if (entry.tag === 'select') {
      if (!it.overwrite && !isSelectEmpty(ctrl)) return 'not_empty';
      const opt = ctrl.options[optIdx];
      const scanned = field.options[optIdx];
      if (!Number.isInteger(optIdx) || !opt || opt.disabled || !scanned
        || opt.value !== scanned.value || optionTextOf(opt) !== scanned.label) return 'option_not_found';
      ctrl.selectedIndex = optIdx;
      emitEvents(ctrl, 'select');
      await wait(40);
      return ctrl.isConnected && ctrl.selectedIndex === optIdx && ctrl.value === scanned.value ? '' : 'verify_failed';
    }
    if (!it.overwrite && String(ctrl.value || '').trim()) return 'not_empty';
    const value = String(it.value || '');
    if (!value.trim()) return 'empty_value';
    if (value.length > 2000 || (ctrl.maxLength >= 0 && value.length > ctrl.maxLength)) return 'too_long';
    setNativeValue(ctrl, value);
    emitEvents(ctrl, 'input');
    await wait(50);
    return ctrl.isConnected && ctrl.value.trim() === value.trim() ? '' : 'verify_failed';
  }

  async function fillFields(token, items) {
    if (!token || token !== state.token || state.href !== location.href) return { ok: false, error: 'stale_scan' };
    const scan = state;
    scan.token = ''; // 一次审阅仅允许执行一次
    const results = [];
    let stopped = false;
    for (const it of Array.isArray(items) ? items : []) {
      const index = it.index;
      const entry = scan.controls[index];
      let reason;
      try {
        if (!entry) reason = 'field_not_found';
        else if (scan !== state || scan.href !== location.href) reason = 'stale_scan';
        else reason = await writeOne(entry, scan.fields[index], it);
        if (scan !== state || scan.href !== location.href) reason = 'stale_scan';
      } catch {
        reason = 'error';
      }
      results.push({ index, ok: !reason, reason });
      if (reason) {
        stopped = true;
        break;
      }
    }
    return { ok: true, results, stopped, token };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const type = String((msg && msg.type) || '');
    if (type === 'AF_SCAN') {
      try { sendResponse(scanFields()); } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (type === 'AF_FILL') {
      fillFields(String(msg.token || ''), msg.items)
        .then((r) => sendResponse(r))
        .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
    return false;
  });
})();
