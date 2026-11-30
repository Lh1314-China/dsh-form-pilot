/**
 * lib/dom.mjs —— 在页面里跑的两段脚本
 *
 * 扫描：给每个可填控件打上 data-dsh-fp-ref，返回“标签 → 控件”的清单；
 *       标签优先用 <label>、aria-label、placeholder，表格里拼“行首文字 / 列头文字”。
 * 填写：按 ref 找控件；文本框用原生 setter 赋值，单选/复选框按 checked 处理；
 *       dryRun=true 时填完读回、再把原状态放回去。
 *
 * 两段脚本都不碰提交按钮、不读密码框、不发网络请求。
 */

export const SCAN_JS = `(() => {
  const out = []
  let n = 0
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'
  }
  const labelOf = (el) => {
    if (el.labels && el.labels.length) {
      const t = norm([...el.labels].map((l) => l.innerText).join(' '))
      if (t) return t
    }
    const aria = norm(el.getAttribute('aria-label'))
    if (aria) return aria
    const ph = norm(el.getAttribute('placeholder'))
    if (ph) return ph
    const title = norm(el.getAttribute('title'))
    if (title) return title
    const td = el.closest('td, th')
    if (td) {
      const tr = td.parentElement
      const table = el.closest('table')
      const idx = tr ? [...tr.children].indexOf(td) : -1
      let rowLabel = ''
      if (tr) rowLabel = norm(tr.cells && tr.cells[0] ? tr.cells[0].innerText : '')
      let colLabel = ''
      if (table && idx >= 0) {
        const head = table.querySelector('thead tr') || table.querySelector('tr')
        if (head && head !== tr && head.cells && head.cells[idx]) colLabel = norm(head.cells[idx].innerText)
      }
      if (rowLabel || colLabel) return [rowLabel, colLabel].filter(Boolean).join(' / ')
    }
    let p = el.previousElementSibling
    while (p && !norm(p.innerText)) p = p.previousElementSibling
    if (p) return norm(p.innerText).slice(0, 80)
    if (el.parentElement) {
      const t = norm(el.parentElement.innerText)
      if (t) return t.slice(0, 80)
    }
    return norm(el.name || el.id || '')
  }
  const selector = document.querySelectorAll('input:not([type=hidden]), select, textarea, [contenteditable="true"]')
  for (const el of selector) {
    if (!visible(el)) continue
    const tag = el.tagName.toLowerCase()
    const type = (el.getAttribute('type') || '').toLowerCase()
    const sensitive = type === 'password' || type === 'file' || /password|验证码|captcha|otp|验证码/i.test(norm(labelOf(el)))
    const ref = String(++n)
    el.setAttribute('data-dsh-fp-ref', ref)
    const isChoice = tag === 'input' && (type === 'radio' || type === 'checkbox')
    out.push({
      ref,
      tag,
      type,
      name: el.getAttribute('name') || '',
      id: el.id || '',
      label: labelOf(el),
      value: sensitive ? '[sensitive]' : String(el.value ?? el.innerText ?? '').slice(0, 300),
      checked: isChoice ? !!el.checked : undefined,
      required: !!el.required,
      disabled: !!el.disabled,
      sensitive,
      options: tag === 'select' ? [...el.options].map((o) => norm(o.text)).slice(0, 40) : undefined,
    })
  }
  return { url: location.href, title: document.title, fields: out }
})()`

export const FILL_JS = `(async (plan, dryRun) => {
  const results = []
  const isChoice = (el) => el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')
  const read = (el) => isChoice(el) ? String(!!el.checked) : String(el.value ?? el.innerText ?? '')
  const apply = (el, value) => {
    if (isChoice(el)) {
      const v = String(value).toLowerCase()
      const on = v === 'true' || v === '1' || v === 'on' || v === 'yes' || v === String(el.value).toLowerCase()
      if (el.type === 'radio' && on) {
        for (const o of document.querySelectorAll('input[type="radio"]')) {
          if (o !== el && o.name === el.name) o.checked = false
        }
      }
      el.checked = on
      return
    }
    if (el.tagName === 'SELECT') { el.value = String(value); return }
    if (el.isContentEditable) { el.innerText = String(value); return }
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && desc.set) desc.set.call(el, String(value))
    else el.value = String(value)
  }
  const fire = (el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    el.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
  }
  for (const item of plan) {
    const el = document.querySelector('[data-dsh-fp-ref="' + String(item.ref) + '"]')
    if (!el) { results.push({ ref: item.ref, ok: false, reason: '页面里找不到这一格（可能重新渲染了）' }); continue }
    const before = read(el)
    try {
      apply(el, item.value)
      fire(el)
      results.push({ ref: item.ref, ok: true, before, after: read(el) })
    } catch (e) {
      results.push({ ref: item.ref, ok: false, reason: String(e && e.message ? e.message : e), before })
    }
  }
  if (dryRun) {
    for (let i = results.length - 1; i >= 0; i--) {
      const r = results[i]
      if (!r.ok) continue
      const el = document.querySelector('[data-dsh-fp-ref="' + String(r.ref) + '"]')
      if (!el) continue
      try { apply(el, r.before); fire(el) } catch {}
    }
  }
  return { dryRun: !!dryRun, results }
})`
