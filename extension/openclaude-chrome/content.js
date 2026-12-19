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

  async function handle(method, params = {}) {
    switch (method) {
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

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'openclaude_tool') return false
    handle(message.method, message.params || {})
      .then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }))
    return true
  })
})()
