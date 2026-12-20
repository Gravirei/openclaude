// Content script for OpenClaude in Chrome. Runs in an isolated world and
// exposes page-reading/interaction primitives to background.js.

(() => {
  if (window.__openclaudeContentReady) return
  window.__openclaudeContentReady = true

  const MAX_LOG = 500
  const consoleEntries = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console)
    console[level] = (...args) => {
      try {
        consoleEntries.push({
          level,
          text: args.map(a => (typeof a === 'string' ? a : safeStringify(a))).join(' '),
          time: Date.now(),
        })
        if (consoleEntries.length > MAX_LOG) consoleEntries.shift()
      } catch {
        // Never let instrumentation break the page.
      }
      original(...args)
    }
  }

  function safeStringify(value) {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }

  const refs = new Map()
  let nextRef = 1

  function snapshot() {
    refs.clear()
    nextRef = 1
    const lines = []
    const candidates = document.body?.querySelectorAll(
      'a,button,input,select,textarea,[contenteditable="true"],[role="button"],[role="link"],h1,h2,h3,[aria-label]',
    ) ?? []
    for (const el of candidates) {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (el.getAttribute('aria-hidden') === 'true') continue
      const ref = `e${nextRef++}`
      el.setAttribute('data-openclaude-ref', ref)
      refs.set(ref, el)
      const label =
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.textContent?.trim().replace(/\s+/g, ' ').slice(0, 120) ||
        el.tagName.toLowerCase()
      lines.push(`${ref} ${el.tagName.toLowerCase()}: ${label}`)
    }
    return lines.join('\n') || '(no interactive elements found)'
  }

  function resolveTarget(params) {
    if (params.ref) {
      const el = refs.get(params.ref) || document.querySelector(`[data-openclaude-ref="${params.ref}"]`)
      if (!el) throw new Error(`Unknown element ref: ${params.ref}`)
      return el
    }
    if (Array.isArray(params.coordinate)) {
      const [x, y] = params.coordinate
      const el = document.elementFromPoint(Number(x), Number(y))
      if (!el) throw new Error(`No element at (${x}, ${y})`)
      return el
    }
    const active = document.activeElement
    if (!active || active === document.body) throw new Error('No focused element and no ref provided')
    return active
  }

  function keyEvent(type, key) {
    return new KeyboardEvent(type, { key, bubbles: true, cancelable: true })
  }

  async function computer(params) {
    const action = params.action
    if (action === 'wait') {
      await new Promise(resolve => setTimeout(resolve, Math.min(Number(params.duration) || 1, 30) * 1000))
      return `waited ${params.duration || 1}s`
    }
    if (action === 'scroll') {
      const dir = params.scroll_direction || 'down'
      const amount = Number(params.scroll_amount ?? params.amount) || 400
      const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0
      const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0
      window.scrollBy(dx, dy)
      return `scrolled ${dir}`
    }
    if (action === 'scroll_to') {
      const target = resolveTarget(params)
      target.scrollIntoView?.({ block: 'center', inline: 'center' })
      return 'scrolled element into view'
    }
    if (action === 'hover') {
      const target = resolveTarget(params)
      const rect = target.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      for (const type of ['mouseover', 'mousemove']) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }))
      }
      return `hovered ${target.tagName.toLowerCase()}`
    }
    if (action === 'zoom') {
      throw new Error('zoom requires debugger access to this tab')
    }
    if (action === 'screenshot') return 'SCREENSHOT_FROM_BACKGROUND'

    const target = resolveTarget(params)
    if (action === 'type') {
      const text = String(params.text ?? '')
      if (isSensitiveElement(target)) {
        if (params.permissionMode === 'skip_all_permission_checks') {
          throw new Error('Sensitive fields require explicit confirmation and cannot be filled in full access mode')
        }
        if (!params.__sensitiveApproved) {
          throw new Error('Sensitive field requires explicit confirmation (set confirm_sensitive)')
        }
      }
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.focus()
        target.value = text
        target.dispatchEvent(new Event('input', { bubbles: true }))
        target.dispatchEvent(new Event('change', { bubbles: true }))
      } else if (target.isContentEditable) {
        target.focus()
        target.textContent = text
        target.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        throw new Error('Cannot type into this element')
      }
      return `typed ${text.length} chars`
    }
    if (action === 'key') {
      const key = String(params.text ?? '')
      target.dispatchEvent(keyEvent('keydown', key))
      target.dispatchEvent(keyEvent('keyup', key))
      if (key === 'Enter' && target instanceof HTMLFormElement) target.requestSubmit?.()
      return `pressed ${key}`
    }
    if (action === 'left_click_drag') {
      const rect = target.getBoundingClientRect()
      for (const type of ['mousedown', 'mousemove', 'mouseup']) {
        target.dispatchEvent(new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }))
      }
      return 'drag completed'
    }
    const clickMap = {
      left_click: 0,
      right_click: 2,
      double_click: 0,
      triple_click: 0,
      middle_click: 1,
    }
    const button = clickMap[action]
    if (button === undefined) throw new Error(`Unsupported computer action: ${action}`)
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button }))
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button }))
    const clicks = action === 'triple_click' ? 3 : action === 'double_click' ? 2 : 1
    for (let i = 0; i < clicks; i++) {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button }))
    }
    return `${action} on ${target.tagName.toLowerCase()}`
  }

  function isSensitiveElement(el) {
    if (!el || !el.tagName) return false
    const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase()
    const type = String(el.type || '').toLowerCase()
    const hints = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' ').toLowerCase()
    return (
      type === 'password' ||
      /(one-time-code|cc-number|cc-csc|cc-exp|current-password|new-password)/.test(autocomplete) ||
      /(otp|one-time|password|passcode|credit.?card|cvv|cvc)/.test(hints)
    )
  }

  async function formInput(params) {
    const updates = []
    if (Array.isArray(params.fields) && params.fields.length > 0) {
      for (const field of params.fields) {
        if (!field || typeof field.ref !== 'string' || field.value === undefined) {
          throw new Error('Each form_input field requires ref and value')
        }
        updates.push({
          ref: field.ref,
          value: field.value,
          mode: field.mode || params.mode || 'replace',
          confirmed: Boolean(
            params.__sensitiveApproved ||
              field.confirm_sensitive ||
              params.confirm_sensitive,
          ),
        })
      }
    } else if (typeof params.ref === 'string' && params.value !== undefined) {
      updates.push({
        ref: params.ref,
        value: params.value,
        mode: params.mode || 'replace',
        confirmed: Boolean(
          params.__sensitiveApproved || params.confirm_sensitive,
        ),
      })
    } else {
      throw new Error('form_input requires ref+value or fields')
    }
    const fullAccess = params.permissionMode === 'skip_all_permission_checks'
    for (const update of updates) {
      const el = resolveTarget({ ref: update.ref })
      if (el.disabled || el.readOnly) throw new Error('Element is disabled or read-only')
      const style = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      if (el.type !== 'hidden' && (style.display === 'none' || style.visibility === 'hidden' || (rect.width === 0 && rect.height === 0))) {
        throw new Error('Element is not visible')
      }
      const sensitive = isSensitiveElement(el)
      if (sensitive) {
        if (fullAccess) throw new Error('Sensitive fields require explicit confirmation and cannot be filled in full access mode')
        if (!update.confirmed) throw new Error('Sensitive field requires explicit confirmation')
      }
      const fire = () => {
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      }
      const setValue = (proto, prop, next) => {
        const descriptor = Object.getOwnPropertyDescriptor(proto, prop)
        if (descriptor && descriptor.set) descriptor.set.call(el, next)
        else el[prop] = next
      }
      if (el instanceof HTMLInputElement) {
        const type = String(el.type || '').toLowerCase()
        if (type === 'file') throw new Error('Use file_upload for file inputs')
        if (type === 'checkbox' || type === 'radio') {
          let next = update.value
          if (typeof next !== 'boolean') {
            if (next === 'true') next = true
            else if (next === 'false') next = false
            else throw new Error('Checkbox/radio value must be boolean')
          }
          setValue(HTMLInputElement.prototype, 'checked', next)
        } else {
          const text = update.mode === 'append' ? String(el.value || '') + String(update.value) : String(update.value)
          setValue(HTMLInputElement.prototype, 'value', text)
          if (type === 'number' || type === 'range') {
            if (text !== '' && Number(el.value) !== Number(text)) {
              throw new Error('Value is not valid for this input')
            }
          } else if (
            el.value !== text &&
            type !== 'email' &&
            type !== 'url' &&
            type !== 'search' &&
            type !== 'tel'
          ) {
            throw new Error('Value is not valid for this input')
          }
          if (el.validity && el.validity.badInput) throw new Error('Value is not valid for this input')
        }
      } else if (el instanceof HTMLTextAreaElement) {
        const text = update.mode === 'append' ? String(el.value || '') + String(update.value) : String(update.value)
        setValue(HTMLTextAreaElement.prototype, 'value', text)
      } else if (el instanceof HTMLSelectElement) {
        if (Array.isArray(update.value)) {
          if (!el.multiple) throw new Error('Multiple values require a multiple select')
          const wanted = new Set(update.value.map(item => String(item)))
          for (const option of el.options) {
            const descriptor = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')
            if (descriptor && descriptor.set) descriptor.set.call(option, wanted.has(option.value))
            else option.selected = wanted.has(option.value)
          }
          const selected = Array.from(el.selectedOptions).map(option => option.value)
          if (selected.length !== wanted.size) throw new Error('One or more select values were not found')
        } else {
          const text = String(update.value)
          setValue(HTMLSelectElement.prototype, 'value', text)
          if (el.value !== text) throw new Error('Select value was not found')
        }
      } else if (el instanceof HTMLElement && (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '')) {
        const text = String(update.value)
        el.textContent = update.mode === 'append' ? String(el.textContent || '') + text : text
      } else {
        throw new Error('Unsupported element for form_input')
      }
      fire()
    }
    return `Filled ${updates.length} field${updates.length === 1 ? '' : 's'}`
  }

  async function handle(method, params = {}) {
    switch (method) {
      case 'form_input':
        return formInput(params)
      case 'read_page':
        return snapshot()
      case 'get_page_text':
        return document.body?.innerText?.slice(0, 100_000) ?? ''
      case 'find': {
        const query = String(params.query ?? '').toLowerCase()
        snapshot()
        const hits = [...refs.entries()]
          .filter(([, el]) => (el.textContent || '').toLowerCase().includes(query))
          .map(([ref, el]) => `${ref} ${el.textContent?.trim().slice(0, 120)}`)
        return hits.length ? hits.join('\n') : `No matches for "${query}"`
      }
      case 'computer':
        return computer(params)
      case 'read_console_messages': {
        const pattern = params.pattern ? new RegExp(params.pattern, 'i') : null
        const wantedLevel =
          params.level === 'warning' ? 'warn' : params.level
        let entries = consoleEntries.filter(entry => {
          if (params.onlyErrors && entry.level !== 'error') return false
          if (wantedLevel && entry.level !== wantedLevel) return false
          if (pattern && !pattern.test(entry.text)) return false
          return true
        })
        if (typeof params.limit === 'number' && params.limit > 0) {
          entries = entries.slice(-params.limit)
        }
        if (params.clear) consoleEntries.length = 0
        return entries.map(e => `[${e.level}] ${e.text}`).join('\n') || '(no console messages)'
      }
      case 'read_network_requests': {
        const pattern = params.urlPattern ? new RegExp(params.urlPattern, 'i') : null
        const wantedType = String(params.resourceType || params.type || '').toLowerCase()
        let entries = performance
          .getEntriesByType('resource')
          .filter(entry => {
            if (pattern && !pattern.test(entry.name)) return false
            if (wantedType && String(entry.initiatorType || '').toLowerCase() !== wantedType) {
              return false
            }
            return true
          })
        if (typeof params.limit === 'number' && params.limit > 0) {
          entries = entries.slice(-params.limit)
        }
        if (params.clear) {
          if (performance.clearResourceTimings) performance.clearResourceTimings()
        }
        return entries.map(entry => `${entry.initiatorType} ${entry.name}`).join('\n') || '(no network requests recorded)'
      }
      default:
        throw new Error(`Unsupported page tool: ${method}`)
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id !== chrome.runtime.id) return false
    if (message?.type !== 'openclaude_tool') return false
    handle(message.method, message.params || {})
      .then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }))
    return true
  })
})()
