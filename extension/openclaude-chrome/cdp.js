// CDP-backed page interaction for OpenClaude in Chrome.
//
// Uses chrome.debugger (DevTools protocol 1.3) for trusted input, accessibility
// snapshots, screenshots, console/network capture, and navigation waiting. When
// the debugger cannot attach (for example because DevTools is open) callers get
// `null` and fall back to the content-script implementation.
//
// Pure helpers are exported for unit tests; Chrome APIs are only touched from
// CdpManager.

export const DEBUGGER_VERSION = '1.3'
export const MAX_CONSOLE_ENTRIES = 1000
export const MAX_NETWORK_ENTRIES = 1000
export const MAX_SCREENSHOT_BASE64 = 850_000
export const IDLE_DETACH_MS = 5 * 60 * 1000
export const NAV_TIMEOUT_MS = 15_000

const MAX_REFS = 400
const MAX_REF_CANDIDATES = 350
const MAX_SCREENSHOT_ATTEMPTS = 8
const MAX_TOOL_TEXT_CHARS = 200_000

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'disclosuretriangle',
])

const NON_REF_ROLES = new Set([
  'statictext',
  'inlinetextbox',
  'rootwebarea',
  'iframe',
  'iframepresentational',
  'none',
  'presentation',
])

const CDP_PAGE_TOOLS = new Set([
  'read_page',
  'find',
  'computer',
  'read_console_messages',
  'read_network_requests',
  'form_input',
])

const SENSITIVE_ELEMENT_FN = `function() {
  const el = this;
  if (!el || !el.tagName) return false;
  const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
  const type = String(el.type || '').toLowerCase();
  const hints = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' ').toLowerCase();
  return type === 'password' || /(one-time-code|cc-number|cc-csc|cc-exp|current-password|new-password)/.test(autocomplete) || /(otp|one-time|password|passcode|credit.?card|cvv|cvc)/.test(hints);
}`

const FORM_INPUT_FN = `function(value, mode, confirmed, fullAccess) {
  const el = this;
  if (!el || !el.tagName) throw new Error('Target is not an element');
  if (el.disabled || el.readOnly) throw new Error('Element is disabled or read-only');
  const style = window.getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  if (el.type !== 'hidden' && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || (rect.width === 0 && rect.height === 0))) {
    throw new Error('Element is not visible');
  }
  const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
  const type = String(el.type || '').toLowerCase();
  const hints = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].filter(Boolean).join(' ').toLowerCase();
  const sensitive = type === 'password' || /(one-time-code|cc-number|cc-csc|cc-exp|current-password|new-password)/.test(autocomplete) || /(otp|one-time|password|passcode|credit.?card|cvv|cvc)/.test(hints);
  if (sensitive) {
    if (fullAccess) throw new Error('Sensitive fields require explicit confirmation and cannot be filled in full access mode');
    if (!confirmed) throw new Error('Sensitive field requires explicit confirmation (set confirm_sensitive)');
  }
  const nativeSetter = (proto, prop, next) => {
    const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
    if (descriptor && descriptor.set) descriptor.set.call(el, next);
    else el[prop] = next;
  };
  const fire = () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (el instanceof HTMLInputElement) {
    if (type === 'file') throw new Error('Use file_upload for file inputs');
    if (type === 'checkbox' || type === 'radio') {
      let next = value;
      if (typeof next !== 'boolean') {
        if (next === 'true') next = true;
        else if (next === 'false') next = false;
        else throw new Error('Checkbox/radio value must be boolean');
      }
      nativeSetter(HTMLInputElement.prototype, 'checked', next);
      fire();
      return { ok: true, kind: type };
    }
    const text = mode === 'append' ? String(el.value || '') + String(value) : String(value);
    nativeSetter(HTMLInputElement.prototype, 'value', text);
    if (type === 'number' || type === 'range') {
      if (text !== '' && Number(el.value) !== Number(text)) throw new Error('Value is not valid for this input');
    } else if (el.value !== text && type !== 'email' && type !== 'url' && type !== 'search' && type !== 'tel') {
      throw new Error('Value is not valid for this input');
    }
    if (el.validity && el.validity.badInput) throw new Error('Value is not valid for this input');
    fire();
    return { ok: true, kind: type || 'text' };
  }
  if (el instanceof HTMLTextAreaElement) {
    const text = mode === 'append' ? String(el.value || '') + String(value) : String(value);
    nativeSetter(HTMLTextAreaElement.prototype, 'value', text);
    fire();
    return { ok: true, kind: 'textarea' };
  }
  if (el instanceof HTMLSelectElement) {
    if (Array.isArray(value)) {
      if (!el.multiple) throw new Error('Multiple values require a multiple select');
      const wanted = new Set(value.map(item => String(item)));
      const optionSetter = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected');
      for (const option of el.options) {
        const selected = wanted.has(option.value);
        if (optionSetter && optionSetter.set) optionSetter.set.call(option, selected);
        else option.selected = selected;
      }
      const selectedValues = Array.from(el.selectedOptions).map(option => option.value);
      if (selectedValues.length !== wanted.size || selectedValues.some(item => !wanted.has(item))) {
        throw new Error('One or more select values were not found');
      }
    } else {
      const text = String(value);
      nativeSetter(HTMLSelectElement.prototype, 'value', text);
      if (el.value !== text) throw new Error('Select value was not found');
    }
    fire();
    return { ok: true, kind: 'select' };
  }
  if (el instanceof HTMLElement && (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '')) {
    const text = String(value);
    el.textContent = mode === 'append' ? String(el.textContent || '') + text : text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, kind: 'contenteditable' };
  }
  throw new Error('Unsupported element for form_input');
}`

const UPLOAD_FILES_FN = `function(files) {
  const list = (files || []).map(file => {
    const binary = atob(String(file.dataBase64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], file.name || 'upload.bin', { type: file.mimeType || 'application/octet-stream' });
  });
  if (typeof DataTransfer !== 'function') throw new Error('DataTransfer is not available on this page');
  const dataTransfer = new DataTransfer();
  for (const file of list) dataTransfer.items.add(file);
  const el = this;
  if (el instanceof HTMLInputElement && el.type === 'file') {
    if (el.disabled) throw new Error('File input is disabled');
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
    if (descriptor && descriptor.set) descriptor.set.call(el, dataTransfer.files);
    else el.files = dataTransfer.files;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, files: el.files ? el.files.length : list.length };
  }
  el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }));
  el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
  el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  return { ok: true, files: list.length };
}`

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'api-key',
])

const MODIFIER_BITS = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
}

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  spacebar: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

const PUNCTUATION_KEYS = {
  '-': { code: 'Minus', vk: 189 },
  '=': { code: 'Equal', vk: 187 },
  '[': { code: 'BracketLeft', vk: 219 },
  ']': { code: 'BracketRight', vk: 221 },
  '\\': { code: 'Backslash', vk: 220 },
  ';': { code: 'Semicolon', vk: 186 },
  "'": { code: 'Quote', vk: 222 },
  ',': { code: 'Comma', vk: 188 },
  '.': { code: 'Period', vk: 190 },
  '/': { code: 'Slash', vk: 191 },
  '`': { code: 'Backquote', vk: 192 },
}

export function boundsFromBoxModel(boxModel) {
  const model = boxModel?.model || boxModel
  const quad = model?.border || model?.padding || model?.content
  if (!Array.isArray(quad) || quad.length < 8) return null
  const xs = [quad[0], quad[2], quad[4], quad[6]]
  const ys = [quad[1], quad[3], quad[5], quad[7]]
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  const width = Math.max(...xs) - x
  const height = Math.max(...ys) - y
  if (!(width > 0) || !(height > 0)) return null
  return { x, y, width, height }
}

export function centerOfBounds(bounds) {
  return [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2]
}

function axString(node, field) {
  const value = node?.[field]
  if (value && typeof value === 'object' && 'value' in value) {
    const inner = value.value
    return inner == null ? '' : String(inner)
  }
  return value == null ? '' : String(value)
}

function nodeRole(node) {
  return axString(node, 'role').toLowerCase()
}

export function isInteractiveRole(role) {
  return INTERACTIVE_ROLES.has(String(role || '').toLowerCase())
}

function hasFocusableProp(node) {
  const properties = node?.properties
  if (!Array.isArray(properties)) return false
  return properties.some(
    prop =>
      String(prop?.name || '').toLowerCase() === 'focusable' &&
      (prop?.value?.value === true || prop?.value === true),
  )
}

export function isInteractiveAxNode(node) {
  if (!node || node.ignored) return false
  return isInteractiveRole(nodeRole(node)) || hasFocusableProp(node)
}

export function isRefWorthyAxNode(node) {
  if (!node || node.ignored || !node.backendDOMNodeId) return false
  const role = nodeRole(node)
  if (NON_REF_ROLES.has(role)) return false
  if (INTERACTIVE_ROLES.has(role)) return true
  if (role === 'heading' || role === 'image' || role === 'img' || role === 'figure') {
    return true
  }
  if (hasFocusableProp(node)) return true
  const name = axString(node, 'name')
  if (name && role !== 'document') {
    return true
  }
  return false
}

function lookupBounds(boundsByBackendId, node) {
  if (!node?.backendDOMNodeId) return null
  const composite = `${node.framePath || ''}::${node.backendDOMNodeId}`
  if (boundsByBackendId instanceof Map) {
    return (
      boundsByBackendId.get(composite) ||
      boundsByBackendId.get(node.backendDOMNodeId) ||
      null
    )
  }
  return (
    boundsByBackendId?.[composite] ||
    boundsByBackendId?.[node.backendDOMNodeId] ||
    null
  )
}

export function collectSubtreeNodeIds(nodes, rootNodeIds) {
  const nodeById = new Map(nodes.map(node => [node.nodeId, node]))
  const ids = new Set()
  const stack = [...rootNodeIds]
  while (stack.length > 0) {
    const id = stack.pop()
    if (ids.has(id)) continue
    ids.add(id)
    const node = nodeById.get(id)
    if (!node) continue
    for (const childId of node.childIds || []) stack.push(childId)
  }
  return ids
}

function makeRefEntry(node, ref, bounds) {
  return {
    ref,
    nodeId: node.nodeId,
    backendNodeId: node.backendDOMNodeId,
    role: axString(node, 'role'),
    name: axString(node, 'name'),
    value: axString(node, 'value'),
    description: axString(node, 'description'),
    bounds,
    frameId: node.frameId || null,
    framePath: node.framePath || '',
    frameUrl: node.frameUrl || '',
    cdpSessionId: node.cdpSessionId || null,
  }
}

/**
 * Assigns snapshot-scoped element refs to ref-worthy accessibility nodes.
 * Returns a map of ref -> entry and a nodeId -> ref lookup.
 */
export function assignRefsToNodes(nodes, options = {}) {
  const {
    boundsByBackendId = new Map(),
    existingRefs = new Map(),
    nextRefStart = 1,
    maxRefs = MAX_REFS,
    includeNodeIds = null,
    skipNodeIds = null,
  } = options
  const refs = new Map(existingRefs)
  const nodeToRef = new Map()
  for (const entry of refs.values()) {
    if (entry?.nodeId) nodeToRef.set(entry.nodeId, entry.ref)
  }
  const existingByNodeId = new Map()
  for (const entry of refs.values()) {
    if (entry?.nodeId) existingByNodeId.set(entry.nodeId, entry)
  }
  let nextRef = nextRefStart
  for (const node of nodes) {
    if (skipNodeIds?.has(node.nodeId)) continue
    if (
      !isRefWorthyAxNode(node) &&
      !(includeNodeIds && includeNodeIds.has(node.nodeId))
    ) {
      continue
    }
    if (!node.backendDOMNodeId) continue
    const existing = existingByNodeId.get(node.nodeId)
    if (existing) {
      nodeToRef.set(node.nodeId, existing.ref)
      continue
    }
    if (refs.size >= maxRefs) continue
    const ref = `e${nextRef++}`
    const entry = makeRefEntry(node, ref, lookupBounds(boundsByBackendId, node))
    refs.set(ref, entry)
    existingByNodeId.set(node.nodeId, entry)
    nodeToRef.set(node.nodeId, ref)
  }
  return { refs, nextRef, nodeToRef }
}

function truncateAxText(text, maxLength) {
  const compact = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (compact.length <= maxLength) return compact
  return `${compact.slice(0, maxLength - 3)}...`
}

function shouldEmitAxNode(node, filter) {
  if (!node || node.ignored) return false
  const role = nodeRole(node)
  if (filter === 'interactive') return isInteractiveAxNode(node)
  if (!role) return false
  if (role === 'inlinetextbox') return false
  if (
    (role === 'none' || role === 'presentation' || role === 'generic' || role === 'genericcontainer') &&
    !axString(node, 'name') &&
    !axString(node, 'value')
  ) {
    return false
  }
  return true
}

/**
 * Builds a readable accessibility tree plus refs from AX nodes.
 * options: {depth, filter, boundsByBackendId, existingRefs, nextRefStart,
 * rootNodeIds, includeNodeIds, maxRefs}
 */
export function buildAxSnapshot(nodes, options = {}) {
  const {
    depth = 8,
    filter = 'all',
    boundsByBackendId = new Map(),
    existingRefs = new Map(),
    nextRefStart = 1,
    rootNodeIds = null,
    includeNodeIds = null,
    maxRefs = MAX_REFS,
  } = options
  const nodeById = new Map()
  const childIds = new Set()
  for (const node of nodes) {
    if (node?.nodeId == null) continue
    nodeById.set(node.nodeId, node)
    for (const childId of node.childIds || []) childIds.add(childId)
  }
  const roots =
    rootNodeIds && rootNodeIds.length > 0
      ? rootNodeIds
      : [...nodeById.keys()].filter(id => !childIds.has(id))
  const { refs, nextRef, nodeToRef } = assignRefsToNodes(nodes, {
    boundsByBackendId,
    existingRefs,
    nextRefStart,
    maxRefs,
    includeNodeIds,
  })

  const maxDepth = Number.isFinite(depth) && depth >= 0 ? depth : Infinity
  const lines = []
  const visited = new Set()

  const visit = (nodeId, level) => {
    if (visited.has(nodeId)) return
    visited.add(nodeId)
    const node = nodeById.get(nodeId)
    if (!node) return
    if (shouldEmitAxNode(node, filter)) {
      const role = axString(node, 'role') || 'node'
      const name = truncateAxText(axString(node, 'name'), 120)
      const value = truncateAxText(axString(node, 'value'), 80)
      const ref = nodeToRef.get(node.nodeId)
      const parts = []
      if (ref) parts.push(`[${ref}]`)
      parts.push(role)
      if (name) parts.push(JSON.stringify(name))
      if (value) parts.push(`value=${JSON.stringify(value)}`)
      lines.push(`${'  '.repeat(level)}${parts.join(' ')}`)
    }
    if (level >= maxDepth) return
    for (const child of node.childIds || []) visit(child, level + 1)
  }

  for (const rootId of roots) visit(rootId, 0)

  return {
    text: lines.join('\n') || '(no accessible elements found)',
    refs,
    nextRef,
    nodeToRef,
  }
}

export function scoreAxNodeMatch(node, query) {
  const q = String(query || '')
    .trim()
    .toLowerCase()
  if (!q) return 0
  const name = axString(node, 'name').toLowerCase()
  const role = nodeRole(node)
  const value = axString(node, 'value').toLowerCase()
  const description = axString(node, 'description').toLowerCase()
  let score = 0
  if (name === q) score = Math.max(score, 100)
  else if (name.startsWith(q)) score = Math.max(score, 85)
  else if (name.includes(q)) score = Math.max(score, 70)
  if (role === q) score = Math.max(score, 60)
  else if (role.includes(q)) score = Math.max(score, 40)
  if (value === q) score = Math.max(score, 80)
  else if (value.includes(q)) score = Math.max(score, 50)
  if (description.includes(q)) score = Math.max(score, 35)
  return score
}

export function rankAxMatches(nodes, query, limit = 20) {
  const scored = []
  nodes.forEach((node, index) => {
    if (!node || node.ignored) return
    const score = scoreAxNodeMatch(node, query)
    if (score > 0) scored.push({ node, score, index })
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.slice(0, limit).map(entry => entry.node)
}

function parseRegex(pattern) {
  if (!pattern) return null
  try {
    return new RegExp(pattern, 'i')
  } catch {
    return null
  }
}

export function normalizeConsoleLevel(level) {
  const value = String(level || '').toLowerCase()
  if (value === 'warning' || value === 'warn') return 'warn'
  if (value === 'verbose') return 'debug'
  if (value === 'assert') return 'error'
  if (value === 'trace' || value === 'log') return 'log'
  if (value === 'info' || value === 'error' || value === 'debug') return value
  return value || 'log'
}

export function filterConsoleEntries(entries, params = {}) {
  const { pattern, onlyErrors, level, limit = 200, verbose } = params
  const re = parseRegex(pattern)
  const wantedLevel = level ? normalizeConsoleLevel(level) : null
  let filtered = entries.filter(entry => {
    const entryLevel = normalizeConsoleLevel(entry.level)
    if (onlyErrors && entryLevel !== 'error') return false
    if (wantedLevel && entryLevel !== wantedLevel) return false
    if (re && !re.test(entry.text || '')) return false
    return true
  })
  if (typeof limit === 'number' && limit > 0) {
    filtered = filtered.slice(-limit)
  }
  if (filtered.length === 0) return '(no console messages)'
  return filtered
    .map(entry => {
      const entryLevel = normalizeConsoleLevel(entry.level)
      let line = `[${entryLevel}] ${entry.text || ''}`
      if (entry.url) {
        line += ` (${entry.url}${
          typeof entry.line === 'number' ? `:${entry.line + 1}` : ''
        })`
      }
      if (verbose && entry.stack) line += `\n${entry.stack}`
      return line
    })
    .join('\n')
}

export function redactHeaders(headers) {
  const result = {}
  if (!headers || typeof headers !== 'object') return result
  for (const [name, value] of Object.entries(headers)) {
    result[name] = SENSITIVE_HEADER_NAMES.has(name.toLowerCase())
      ? '[REDACTED]'
      : value
  }
  return result
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

function matchesStatus(entryStatus, wanted) {
  if (wanted === undefined || wanted === null || wanted === '') return true
  if (typeof wanted === 'number') return entryStatus === wanted
  const text = String(wanted).trim().toLowerCase()
  const wildcard = /^(\d)xx$/.exec(text)
  if (wildcard) {
    return (
      typeof entryStatus === 'number' &&
      Math.floor(entryStatus / 100) === Number(wildcard[1])
    )
  }
  return String(entryStatus) === text
}

export function filterNetworkEntries(entries, params = {}) {
  const {
    urlPattern,
    method,
    status,
    resourceType,
    type,
    limit = 100,
  } = params
  const re = parseRegex(urlPattern)
  const wantedMethod = method ? String(method).toUpperCase() : null
  const wantedType = String(resourceType || type || '').toLowerCase()
  let filtered = entries.filter(entry => {
    if (re && !re.test(entry.url || '')) return false
    if (wantedMethod && String(entry.method || 'GET').toUpperCase() !== wantedMethod) {
      return false
    }
    if (!matchesStatus(entry.status, status)) return false
    if (
      wantedType &&
      String(entry.type || '').toLowerCase() !== wantedType
    ) {
      return false
    }
    return true
  })
  if (typeof limit === 'number' && limit > 0) {
    filtered = filtered.slice(-limit)
  }
  if (filtered.length === 0) return '(no network requests recorded)'
  return filtered
    .map(entry => {
      const parts = [entry.method || 'GET', entry.url || '']
      if (entry.type) parts.push(`[${entry.type}]`)
      if (typeof entry.status === 'number' && entry.status > 0) {
        parts.push(String(entry.status))
      }
      if (typeof entry.durationMs === 'number') {
        parts.push(`${Math.round(entry.durationMs)}ms`)
      }
      const size = formatBytes(entry.size)
      if (size) parts.push(size)
      if (entry.failed) {
        parts.push(`FAILED${entry.failure ? ` (${entry.failure})` : ''}`)
      }
      return parts.join(' ')
    })
    .join('\n')
}

export function parseKeyCombo(combo) {
  const raw = String(combo ?? '')
  let keyToken = raw
  let modifierTokens = []
  if (raw !== '+' && raw.includes('+')) {
    const tokens = raw.split('+')
    keyToken = tokens.pop() || ''
    modifierTokens = tokens
  }
  let modifiers = 0
  for (const token of modifierTokens) {
    const bit = MODIFIER_BITS[token.toLowerCase()]
    if (bit) modifiers |= bit
  }
  const lower = keyToken.toLowerCase()
  let key
  let code
  let vk
  let text
  if (NAMED_KEYS[lower]) {
    const named = NAMED_KEYS[lower]
    key = named.key
    code = named.code
    vk = named.vk
    text = named.text
  } else if (/^f([1-9]|1[0-2])$/.test(lower)) {
    const number = Number(lower.slice(1))
    key = `F${number}`
    code = key
    vk = 111 + number
  } else if (/^[a-z]$/.test(lower)) {
    const upper = lower.toUpperCase()
    key = modifiers & 8 ? upper : lower
    code = `Key${upper}`
    vk = upper.charCodeAt(0)
    text = key
  } else if (/^[0-9]$/.test(lower)) {
    key = lower
    code = `Digit${lower}`
    vk = lower.charCodeAt(0)
    text = lower
  } else if (PUNCTUATION_KEYS[keyToken]) {
    key = keyToken
    code = PUNCTUATION_KEYS[keyToken].code
    vk = PUNCTUATION_KEYS[keyToken].vk
    text = keyToken
  } else {
    key = keyToken
    code = keyToken
    vk = 0
  }
  if (modifiers & (1 | 2 | 4)) {
    // Ctrl/Meta/Alt shortcuts should not also type text.
    text = undefined
  }
  return { key, code, windowsVirtualKeyCode: vk, modifiers, text }
}

export function buildKeyEvents(combo) {
  const parsed = parseKeyCombo(combo)
  const hasText = typeof parsed.text === 'string' && parsed.text.length > 0
  const down = {
    type: hasText ? 'keyDown' : 'rawKeyDown',
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
    modifiers: parsed.modifiers,
  }
  if (hasText) {
    down.text = parsed.text
    down.unmodifiedText = parsed.text
  }
  const up = {
    type: 'keyUp',
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
    modifiers: parsed.modifiers,
  }
  return [down, up]
}

const MOUSE_BUTTON_BITS = { left: 1, right: 2, middle: 4 }

export function buildMouseClickSequence(x, y, options = {}) {
  const { button = 'left', clickCount = 1 } = options
  const bit = MOUSE_BUTTON_BITS[button] || 1
  const events = [
    { type: 'mouseMoved', x, y, button: 'none', buttons: 0 },
  ]
  for (let count = 1; count <= clickCount; count++) {
    events.push({
      type: 'mousePressed',
      x,
      y,
      button,
      buttons: bit,
      clickCount: count,
    })
    events.push({
      type: 'mouseReleased',
      x,
      y,
      button,
      buttons: 0,
      clickCount: count,
    })
  }
  return events
}

export function buildScrollDelta(direction, amount = 400) {
  const distance = Math.max(1, Number(amount) || 400)
  switch (direction) {
    case 'up':
      return { deltaX: 0, deltaY: -distance }
    case 'left':
      return { deltaX: -distance, deltaY: 0 }
    case 'right':
      return { deltaX: distance, deltaY: 0 }
    case 'down':
    default:
      return { deltaX: 0, deltaY: distance }
  }
}

export function pageClipFromBounds(bounds, metrics, scale = 1) {
  const pageX = metrics?.visualViewport?.pageX || 0
  const pageY = metrics?.visualViewport?.pageY || 0
  return {
    x: bounds.x + pageX,
    y: bounds.y + pageY,
    width: bounds.width,
    height: bounds.height,
    scale,
  }
}

export function viewportClipFromMetrics(metrics, scale = 1) {
  const viewport = metrics?.visualViewport || {}
  return {
    x: viewport.pageX || 0,
    y: viewport.pageY || 0,
    width: viewport.clientWidth || 0,
    height: viewport.clientHeight || 0,
    scale,
  }
}

/**
 * Screenshot pixels are CSS pixels in our capture path (clip scale maps CSS
 * px to output px). This helper converts a screenshot-space point to viewport
 * coordinates, accounting for devicePixelRatio if an image was captured at
 * native resolution.
 */
export function viewportPointFromScreenshot(point, devicePixelRatio = 1) {
  const ratio = Number(devicePixelRatio) > 0 ? Number(devicePixelRatio) : 1
  return [Number(point[0]) / ratio, Number(point[1]) / ratio]
}

function remoteObjectToString(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '')
  if (typeof arg.value === 'string') return arg.value
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value)
    } catch {
      return String(arg.value)
    }
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue)
  if (arg.description) return String(arg.description)
  return String(arg.type || '')
}

function formatStackTrace(stackTrace) {
  const frames = stackTrace?.callFrames
  if (!Array.isArray(frames) || frames.length === 0) return undefined
  return frames
    .slice(0, 6)
    .map(
      frame =>
        `  at ${frame.functionName || '(anonymous)'} (${frame.url || '<anonymous>'}:${
          (frame.lineNumber ?? 0) + 1
        }:${(frame.columnNumber ?? 0) + 1})`,
    )
    .join('\n')
}

async function runWithConcurrency(items, limit, worker) {
  let index = 0
  const runners = []
  const count = Math.min(limit, items.length)
  for (let i = 0; i < count; i++) {
    runners.push(
      (async () => {
        while (index < items.length) {
          const current = items[index++]
          await worker(current)
        }
      })(),
    )
  }
  await Promise.all(runners)
}

function parseCoordinate(value) {
  if (Array.isArray(value) && value.length >= 2) {
    const x = Number(value[0])
    const y = Number(value[1])
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y]
  }
  if (value && typeof value === 'object') {
    const x = Number(value.x)
    const y = Number(value.y)
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y]
  }
  return null
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function clampToolText(text) {
  const value = String(text ?? '')
  if (value.length <= MAX_TOOL_TEXT_CHARS) return value
  return `${value.slice(0, MAX_TOOL_TEXT_CHARS)}\n... (truncated)`
}

function extractPageError(result) {
  const details = result?.exceptionDetails
  if (!details) return null
  const description =
    details.exception?.description || details.text || 'Page operation failed'
  const match = /Error:\s*([^\n]*)/.exec(String(description))
  return match ? match[1] : String(description).split('\n')[0]
}

export class CdpManager {
  constructor(options = {}) {
    this.log = options.log || (() => {})
    this.sessions = new Map()
    this.attaching = new Map()
    this.nestedPending = new Map()
    this.nextNestedId = 1
    this.onEvent = (source, method, params) => {
      const tabId = source?.tabId
      if (typeof tabId !== 'number') return
      const session = this.sessions.get(tabId)
      if (!session) return
      this.touch(session)
      this.handleCdpEvent(session, method, params || {})
    }
    this.onDetach = source => {
      const tabId = source?.tabId
      if (typeof tabId !== 'number') return
      this.cleanupSession(tabId)
    }
    if (typeof chrome !== 'undefined' && chrome.debugger) {
      chrome.debugger.onEvent.addListener(this.onEvent)
      chrome.debugger.onDetach.addListener(this.onDetach)
    }
    if (
      typeof chrome !== 'undefined' &&
      chrome.tabs?.onRemoved?.addListener
    ) {
      chrome.tabs.onRemoved.addListener(tabId => {
        void this.detach(tabId)
      })
    }
  }

  touch(session) {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      void this.detach(session.tabId, 'idle')
    }, IDLE_DETACH_MS)
  }

  cleanupSession(tabId) {
    const session = this.sessions.get(tabId)
    if (!session) return
    if (session.idleTimer) clearTimeout(session.idleTimer)
    for (const waiter of session.loadWaiters) waiter.resolve(false)
    session.loadWaiters.clear()
    for (const [id, pending] of [...this.nestedPending]) {
      if (pending.root !== session) continue
      clearTimeout(pending.timer)
      this.nestedPending.delete(id)
      pending.reject(new Error('Debugger detached'))
    }
    for (const child of [...session.childSessions.values()]) {
      session
        .send('Target.detachFromTarget', { sessionId: child.sessionId })
        .catch(() => {})
    }
    session.childSessions.clear()
    session.childSessionsBySessionId.clear()
    this.sessions.delete(tabId)
  }

  async attach(tabId) {
    const existing = this.sessions.get(tabId)
    if (existing) {
      this.touch(existing)
      return existing
    }
    if (this.attaching.has(tabId)) return this.attaching.get(tabId)
    const promise = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION)
      } catch (error) {
        this.log(
          'debugger attach failed for tab',
          tabId,
          String(error?.message || error),
        )
        return null
      }
      const session = {
        tabId,
        send: (method, params) =>
          params === undefined
            ? chrome.debugger.sendCommand({ tabId }, method)
            : chrome.debugger.sendCommand({ tabId }, method, params),
        refs: new Map(),
        nextRef: 1,
        console: [],
        network: new Map(),
        loadWaiters: new Set(),
        lastAxNodes: [],
        lastAxNodeById: new Map(),
        nodeToRef: new Map(),
        childSessions: new Map(),
        childSessionsBySessionId: new Map(),
        childRefresh: null,
        idleTimer: null,
      }
      this.sessions.set(tabId, session)
      for (const method of [
        'Page.enable',
        'Runtime.enable',
        'Log.enable',
        'Network.enable',
        'DOM.enable',
        'Accessibility.enable',
      ]) {
        await session.send(method).catch(() => {})
      }
      await session
        .send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: false,
        })
        .catch(() => {})
      this.touch(session)
      return session
    })()
    this.attaching.set(tabId, promise)
    try {
      return await promise
    } finally {
      this.attaching.delete(tabId)
    }
  }

  async detach(tabId, reason) {
    const session = this.sessions.get(tabId)
    if (!session) return
    this.cleanupSession(tabId)
    try {
      await chrome.debugger.detach({ tabId })
      if (reason) this.log('debugger detached from tab', tabId, reason)
    } catch {
      // The debugger may already be detached.
    }
  }

  async detachAll() {
    const tabIds = [...this.sessions.keys()]
    await Promise.all(tabIds.map(tabId => this.detach(tabId)))
  }

  getChildSession(rootSession, cdpSessionId) {
    if (!cdpSessionId) return rootSession
    return rootSession.childSessionsBySessionId?.get(cdpSessionId) || rootSession
  }

  async sendNested(rootSession, sessionId, method, params) {
    const id = this.nextNestedId++
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.nestedPending.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, 10_000)
      this.nestedPending.set(id, {
        root: rootSession,
        sessionId,
        timer,
        resolve: value => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: error => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
    // Responses can reject while Target.sendMessageToTarget is still awaiting;
    // mark the promise handled so that rejection doesn't surface early.
    void promise.catch(() => {})
    const message = { id, method }
    if (params !== undefined) message.params = params
    try {
      await rootSession.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify(message),
      })
    } catch (error) {
      const pending = this.nestedPending.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        this.nestedPending.delete(id)
        pending.reject(error)
      }
      return promise
    }
    return promise
  }

  async detachChildSessions(rootSession) {
    const children = [...rootSession.childSessions.values()]
    rootSession.childSessions.clear()
    rootSession.childSessionsBySessionId.clear()
    const detachedIds = new Set(children.map(child => child.sessionId))
    for (const [id, pending] of [...this.nestedPending]) {
      if (pending.root !== rootSession || !detachedIds.has(pending.sessionId)) {
        continue
      }
      clearTimeout(pending.timer)
      this.nestedPending.delete(id)
      pending.reject(new Error('CDP child session detached'))
    }
    for (const child of children) {
      await rootSession
        .send('Target.detachFromTarget', { sessionId: child.sessionId })
        .catch(() => {})
    }
  }

  registerChildSession(rootSession, sessionId, targetInfo) {
    if (rootSession.childSessionsBySessionId.has(sessionId)) {
      return rootSession.childSessionsBySessionId.get(sessionId)
    }
    if (targetInfo?.targetId && rootSession.childSessions.has(targetInfo.targetId)) {
      return rootSession.childSessions.get(targetInfo.targetId)
    }
    const child = {
      tabId: rootSession.tabId,
      sessionId,
      targetId: targetInfo?.targetId || sessionId,
      targetUrl: targetInfo?.url || '',
      parentSession: rootSession,
      isChild: true,
      send: (method, params) =>
        this.sendNested(rootSession, sessionId, method, params),
      ready: null,
    }
    child.ready = Promise.all(
      [
        'Page.enable',
        'Runtime.enable',
        'Log.enable',
        'Network.enable',
        'DOM.enable',
        'Accessibility.enable',
      ].map(method => child.send(method).catch(() => {})),
    )
    rootSession.childSessions.set(child.targetId, child)
    rootSession.childSessionsBySessionId.set(sessionId, child)
    return child
  }

  async ensureChildSessions(rootSession) {
    if (rootSession.childRefresh) return rootSession.childRefresh
    rootSession.childRefresh = (async () => {
      let targets = []
      try {
        const result = await rootSession.send('Target.getTargets')
        targets = result?.targetInfos || result?.targets || []
      } catch {
        // Target domain may be unavailable; auto-attach events still populate.
      }
      for (const target of targets) {
        if (!target || target.type !== 'iframe' || !target.targetId) continue
        if (rootSession.childSessions.has(target.targetId)) continue
        if (
          [...rootSession.childSessionsBySessionId.values()].some(
            child => child.targetId === target.targetId,
          )
        ) {
          continue
        }
        let attached
        try {
          attached = await rootSession.send('Target.attachToTarget', {
            targetId: target.targetId,
            flatten: false,
          })
        } catch (error) {
          this.log(
            'failed to attach OOPIF target',
            target.targetId,
            String(error?.message || error),
          )
          continue
        }
        const sessionId = attached?.sessionId
        if (!sessionId) continue
        if (rootSession.childSessions.has(target.targetId)) {
          rootSession
            .send('Target.detachFromTarget', { sessionId })
            .catch(() => {})
          continue
        }
        this.registerChildSession(rootSession, sessionId, target)
      }
      await Promise.all(
        [...rootSession.childSessions.values()].map(child =>
          Promise.resolve(child.ready).catch(() => {}),
        ),
      )
    })().finally(() => {
      rootSession.childRefresh = null
    })
    return rootSession.childRefresh
  }

  async prepareLoadWait(tabId, timeoutMs = NAV_TIMEOUT_MS) {
    const session = await this.attach(tabId)
    if (!session) return null
    this.touch(session)
    let timer = null
    let settled = false
    let resolvePromise
    const waiter = {
      resolve: ok => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.loadWaiters.delete(waiter)
        resolvePromise(ok)
      },
    }
    const promise = new Promise(resolve => {
      resolvePromise = resolve
      session.loadWaiters.add(waiter)
      timer = setTimeout(() => waiter.resolve(false), timeoutMs)
    })
    return { promise, cancel: () => waiter.resolve(false) }
  }

  async handlePageTool(tabId, method, params = {}) {
    if (!CDP_PAGE_TOOLS.has(method)) return null
    const session = await this.attach(tabId)
    if (!session) return null
    this.touch(session)
    let result
    switch (method) {
      case 'read_page':
        result = await this.snapshot(session, params)
        break
      case 'find':
        result = await this.find(session, params)
        break
      case 'computer':
        result = await this.computer(session, params)
        break
      case 'read_console_messages':
        result = this.readConsole(session, params)
        break
      case 'read_network_requests':
        result = this.readNetwork(session, params)
        break
      case 'form_input':
        result = await this.formInput(session, params)
        break
      default:
        return null
    }
    return typeof result === 'string' ? clampToolText(result) : result
  }

  handleCdpEvent(session, method, params) {
    switch (method) {
      case 'Page.frameNavigated': {
        const frame = params.frame
        if (frame && !frame.parentId) {
          session.refs.clear()
          session.nextRef = 1
          session.nodeToRef.clear()
          session.lastAxNodes = []
          session.lastAxNodeById = new Map()
          session.console.length = 0
          session.network.clear()
          void this.detachChildSessions(session)
        }
        return
      }
      case 'Target.attachedToTarget': {
        const sessionId = params.sessionId
        const targetInfo = params.targetInfo
        if (typeof sessionId !== 'string') return
        if (
          targetInfo?.type === 'iframe' &&
          typeof targetInfo.targetId === 'string'
        ) {
          this.registerChildSession(session, sessionId, targetInfo)
        }
        return
      }
      case 'Target.receivedMessageFromTarget': {
        const sessionId = params.sessionId
        if (typeof sessionId !== 'string' || typeof params.message !== 'string') {
          return
        }
        let parsed
        try {
          parsed = JSON.parse(params.message)
        } catch {
          return
        }
        if (!parsed || typeof parsed !== 'object') return
        if (typeof parsed.id === 'number') {
          const pending = this.nestedPending.get(parsed.id)
          if (!pending) return
          this.nestedPending.delete(parsed.id)
          if (parsed.error) {
            pending.reject(
              new Error(parsed.error.message || 'CDP command failed'),
            )
          } else {
            pending.resolve(parsed.result || {})
          }
          return
        }
        if (typeof parsed.method === 'string') {
          const child = session.childSessionsBySessionId.get(sessionId)
          if (!child) return
          if (
            [
              'Runtime.consoleAPICalled',
              'Log.entryAdded',
              'Network.requestWillBeSent',
              'Network.responseReceived',
              'Network.loadingFinished',
              'Network.loadingFailed',
            ].includes(parsed.method)
          ) {
            this.handleCdpEvent(session, parsed.method, parsed.params || {})
          }
        }
        return
      }
      case 'Target.detachedFromTarget': {
        const sessionId = params.sessionId
        if (typeof sessionId !== 'string') return
        const child = session.childSessionsBySessionId.get(sessionId)
        if (!child) return
        session.childSessionsBySessionId.delete(sessionId)
        session.childSessions.delete(child.targetId)
        return
      }
      case 'DOM.documentUpdated':
        session.refs.clear()
        session.nextRef = 1
        session.nodeToRef.clear()
        session.lastAxNodes = []
        session.lastAxNodeById = new Map()
        return
      case 'Page.loadEventFired':
        for (const waiter of [...session.loadWaiters]) waiter.resolve(true)
        return
      case 'Runtime.consoleAPICalled': {
        const text = (params.args || []).map(remoteObjectToString).join(' ')
        session.console.push({
          level: normalizeConsoleLevel(params.type),
          text,
          time: Date.now(),
          stack: formatStackTrace(params.stackTrace),
        })
        if (session.console.length > MAX_CONSOLE_ENTRIES) {
          session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES)
        }
        return
      }
      case 'Log.entryAdded': {
        const entry = params.entry || {}
        session.console.push({
          level: normalizeConsoleLevel(entry.level),
          text: String(entry.text ?? ''),
          url: entry.url,
          line: entry.lineNumber,
          time: Date.now(),
        })
        if (session.console.length > MAX_CONSOLE_ENTRIES) {
          session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES)
        }
        return
      }
      case 'Network.requestWillBeSent': {
        const request = params.request || {}
        session.network.set(params.requestId, {
          id: params.requestId,
          url: request.url || '',
          method: request.method || 'GET',
          type: params.type || '',
          startedAt: params.timestamp,
          requestHeaders: redactHeaders(request.headers),
        })
        if (session.network.size > MAX_NETWORK_ENTRIES) {
          const oldest = session.network.keys().next().value
          if (oldest !== undefined) session.network.delete(oldest)
        }
        return
      }
      case 'Network.responseReceived': {
        const entry = session.network.get(params.requestId)
        if (!entry) return
        const response = params.response || {}
        entry.status = response.status
        entry.statusText = response.statusText
        entry.mimeType = response.mimeType
        entry.type = params.type || entry.type
        entry.responseHeaders = redactHeaders(response.headers)
        return
      }
      case 'Network.loadingFinished': {
        const entry = session.network.get(params.requestId)
        if (!entry) return
        entry.durationMs =
          typeof entry.startedAt === 'number' && typeof params.timestamp === 'number'
            ? (params.timestamp - entry.startedAt) * 1000
            : undefined
        entry.size = params.encodedDataLength
        return
      }
      case 'Network.loadingFailed': {
        const entry = session.network.get(params.requestId)
        if (!entry) return
        entry.failed = true
        entry.failure = params.errorText || (params.canceled ? 'canceled' : 'failed')
        entry.durationMs =
          typeof entry.startedAt === 'number' && typeof params.timestamp === 'number'
            ? (params.timestamp - entry.startedAt) * 1000
            : undefined
        return
      }
      default:
    }
  }

  async collectAxNodesFrom(cdpSession, initialPath, cdpSessionId) {
    const frames = []
    const frameTree = await cdpSession.send('Page.getFrameTree').catch(() => null)
    const walk = (node, parentPath, index) => {
      if (!node?.frame) return
      const framePath =
        parentPath === null ? initialPath : `${parentPath}>iframe[${index}]`
      frames.push({
        frameId: node.frame.id,
        framePath,
        frameUrl: node.frame.url || '',
      })
      const children = node.childFrames || []
      children.forEach((child, childIndex) => walk(child, framePath, childIndex))
    }
    if (frameTree?.frameTree) walk(frameTree.frameTree, null, 0)
    if (frames.length === 0) {
      frames.push({ frameId: undefined, framePath: initialPath, frameUrl: '' })
    }
    const combined = []
    for (const frame of frames) {
      let result
      try {
        result = frame.frameId
          ? await cdpSession.send('Accessibility.getFullAXTree', {
              frameId: frame.frameId,
            })
          : await cdpSession.send('Accessibility.getFullAXTree')
      } catch (error) {
        if (frame.framePath === initialPath) throw error
        continue
      }
      const prefix = `${frame.framePath}::`
      const mapId = id => `${prefix}${id}`
      for (const node of result?.nodes || []) {
        if (!node || node.nodeId == null) continue
        combined.push({
          ...node,
          nodeId: mapId(node.nodeId),
          childIds: (node.childIds || []).map(mapId),
          parentId: node.parentId != null ? mapId(node.parentId) : undefined,
          frameId: node.frameId || frame.frameId || null,
          framePath: frame.framePath,
          frameUrl: frame.frameUrl,
          cdpSessionId: cdpSessionId || null,
        })
      }
    }
    return combined
  }

  async collectAxNodes(session) {
    const combined = await this.collectAxNodesFrom(session, 'main', null)
    await this.ensureChildSessions(session)
    const children = [...session.childSessions.values()].sort((a, b) =>
      `${a.targetUrl}|${a.targetId}`.localeCompare(`${b.targetUrl}|${b.targetId}`),
    )
    let childIndex = 0
    for (const child of children) {
      const key = String(child.targetId || child.sessionId || childIndex).slice(
        0,
        10,
      )
      const prefix = `oopif[${childIndex}:${key}]`
      try {
        const nodes = await this.collectAxNodesFrom(
          child,
          prefix,
          child.sessionId,
        )
        combined.push(...nodes)
      } catch (error) {
        this.log(
          'failed to read OOPIF accessibility tree',
          String(error?.message || error),
        )
      }
      childIndex++
    }
    return combined
  }

  async fetchBounds(rootSession, nodes) {
    const tasks = new Map()
    for (const node of nodes) {
      if (!node?.backendDOMNodeId) continue
      const composite = `${node.framePath || ''}::${node.backendDOMNodeId}`
      if (tasks.has(composite)) continue
      tasks.set(composite, {
        backendNodeId: node.backendDOMNodeId,
        targetSession: this.getChildSession(rootSession, node.cdpSessionId),
      })
    }
    const entries = [...tasks.entries()].slice(0, MAX_REF_CANDIDATES)
    const bounds = new Map()
    await runWithConcurrency(entries, 16, async ([composite, task]) => {
      try {
        const box = await task.targetSession.send('DOM.getBoxModel', {
          backendNodeId: task.backendNodeId,
        })
        const computed = boundsFromBoxModel(box)
        if (computed) bounds.set(composite, computed)
      } catch {
        // Nodes without a layout box (hidden, offscreen, detached) are skipped.
      }
    })
    return bounds
  }

  async snapshot(session, params = {}) {
    const nodes = await this.collectAxNodes(session)
    let rootNodeIds = null
    let existingRefs = new Map()
    let nextRefStart = 1
    let scopedNodes = nodes
    if (params.ref_id) {
      const entry = session.refs.get(String(params.ref_id))
      if (!entry) throw new Error(`Unknown element ref: ${params.ref_id}`)
      let nodeId = entry.nodeId
      if (!nodes.some(node => node.nodeId === nodeId)) {
        const match = nodes.find(
          node =>
            node.backendDOMNodeId === entry.backendNodeId &&
            (!entry.framePath || node.framePath === entry.framePath),
        )
        if (!match) throw new Error(`Unknown element ref: ${params.ref_id}`)
        nodeId = match.nodeId
      }
      rootNodeIds = [nodeId]
      existingRefs = session.refs
      nextRefStart = session.nextRef
      const subtreeIds = collectSubtreeNodeIds(nodes, rootNodeIds)
      scopedNodes = nodes.filter(node => subtreeIds.has(node.nodeId))
    }
    const candidates = scopedNodes.filter(
      node =>
        isRefWorthyAxNode(node) ||
        (params.filter === 'interactive' && isInteractiveAxNode(node)),
    )
    const boundsByBackendId = await this.fetchBounds(session, candidates)
    const result = buildAxSnapshot(nodes, {
      depth: params.depth ?? 8,
      filter: params.filter || 'all',
      boundsByBackendId,
      existingRefs,
      nextRefStart,
      rootNodeIds,
      maxRefs: MAX_REFS,
    })
    session.refs = result.refs
    session.nextRef = result.nextRef
    session.nodeToRef = new Map(
      [...result.refs.values()].map(entry => [entry.nodeId, entry.ref]),
    )
    session.lastAxNodes = nodes
    session.lastAxNodeById = new Map(nodes.map(node => [node.nodeId, node]))
    return result.text
  }

  async find(session, params = {}) {
    const query = String(params.query ?? '')
    const nodes = await this.collectAxNodes(session)
    const matches = rankAxMatches(nodes, query, 20)
    if (matches.length === 0) {
      return `No matches for "${query}"`
    }
    const includeNodeIds = new Set(matches.map(node => node.nodeId))
    const candidates = [
      ...nodes.filter(
        node => isRefWorthyAxNode(node) || includeNodeIds.has(node.nodeId),
      ),
      ...[...session.refs.values()]
        .filter(entry => entry.backendNodeId)
        .map(entry => ({
          framePath: entry.framePath || '',
          backendDOMNodeId: entry.backendNodeId,
          cdpSessionId: entry.cdpSessionId || null,
        })),
    ]
    const boundsByBackendId = await this.fetchBounds(session, candidates)
    const { refs, nextRef, nodeToRef } = assignRefsToNodes(nodes, {
      boundsByBackendId,
      existingRefs: session.refs,
      nextRefStart: session.nextRef,
      includeNodeIds,
      maxRefs: MAX_REFS,
    })
    session.refs = refs
    session.nextRef = nextRef
    session.nodeToRef = nodeToRef
    session.lastAxNodes = nodes
    session.lastAxNodeById = new Map(nodes.map(node => [node.nodeId, node]))
    return matches
      .map(node => {
        const role = axString(node, 'role') || 'node'
        const name = truncateAxText(
          axString(node, 'name') ||
            axString(node, 'value') ||
            axString(node, 'description'),
          120,
        )
        const ref = nodeToRef.get(node.nodeId)
        return `${ref ? `[${ref}] ` : ''}${role}${name ? ` ${JSON.stringify(name)}` : ''}`
      })
      .join('\n')
  }

  async getVisualMetrics(session) {
    const metrics = await session.send('Page.getLayoutMetrics')
    const vv = metrics.cssVisualViewport || metrics.visualViewport || {}
    const content = metrics.cssContentSize || metrics.contentSize || {}
    return {
      visualViewport: {
        pageX: vv.pageX ?? vv.scrollX ?? 0,
        pageY: vv.pageY ?? vv.scrollY ?? 0,
        clientWidth: vv.clientWidth ?? metrics.layoutViewport?.clientWidth ?? 0,
        clientHeight: vv.clientHeight ?? metrics.layoutViewport?.clientHeight ?? 0,
      },
      contentSize: {
        width: content.width ?? 0,
        height: content.height ?? 0,
      },
    }
  }

  async resolveTarget(session, params) {
    if (params.ref) {
      let entry = session.refs.get(String(params.ref))
      if (!entry) {
        await this.snapshot(session, {})
        entry = session.refs.get(String(params.ref))
      }
      if (!entry) throw new Error(`Unknown element ref: ${params.ref}`)
      if (!entry.backendNodeId) {
        throw new Error(`Element ${params.ref} has no backend node id`)
      }
      let targetSession = this.getChildSession(session, entry.cdpSessionId)
      if (entry.cdpSessionId && targetSession === session) {
        await this.snapshot(session, {})
        entry = session.refs.get(String(params.ref))
        if (!entry?.backendNodeId) {
          throw new Error(`Unknown element ref: ${params.ref}`)
        }
        targetSession = this.getChildSession(session, entry.cdpSessionId)
      }
      await targetSession
        .send('DOM.scrollIntoViewIfNeeded', {
          backendNodeId: entry.backendNodeId,
        })
        .catch(() => {})
      const box = await targetSession.send('DOM.getBoxModel', {
        backendNodeId: entry.backendNodeId,
      })
      const bounds = boundsFromBoxModel(box)
      if (!bounds) {
        throw new Error(`Element ref ${params.ref} has no visible bounds`)
      }
      const [x, y] = centerOfBounds(bounds)
      return {
        x,
        y,
        bounds,
        backendNodeId: entry.backendNodeId,
        ref: entry.ref,
        cdpSession: targetSession,
      }
    }
    const point = parseCoordinate(params.coordinate)
    if (point) {
      return {
        x: point[0],
        y: point[1],
        bounds: null,
        backendNodeId: null,
        cdpSession: session,
      }
    }
    return null
  }

  async resolveStartTarget(session, params, fallbackTarget) {
    if (params.start_ref) {
      return this.resolveTarget(session, { ref: params.start_ref })
    }
    const startPoint = parseCoordinate(params.start_coordinate)
    if (startPoint) {
      return {
        x: startPoint[0],
        y: startPoint[1],
        bounds: null,
        backendNodeId: null,
        cdpSession: session,
      }
    }
    return fallbackTarget
  }

  async dispatchClick(session, x, y, button = 'left', clickCount = 1) {
    const events = buildMouseClickSequence(x, y, { button, clickCount })
    for (const event of events) {
      await session.send('Input.dispatchMouseEvent', event)
    }
  }

  async focusTarget(session, params) {
    const target = await this.resolveTarget(session, params)
    if (!target) return null
    const targetSession = target.cdpSession || session
    if (target.backendNodeId) {
      try {
        await targetSession.send('DOM.focus', {
          backendNodeId: target.backendNodeId,
        })
        return target
      } catch {
        // Fall through to a trusted click.
      }
    }
    await this.dispatchClick(targetSession, target.x, target.y, 'left', 1)
    return target
  }

  async computer(session, params = {}) {
    const action = params.action
    if (action === 'wait') {
      const duration = Math.max(
        0,
        Math.min(Number(params.duration ?? 1) || 0, 30),
      )
      await sleep(duration * 1000)
      return `Waited ${duration}s`
    }
    if (action === 'screenshot' || action === 'zoom') {
      return this.captureScreenshot(session, params)
    }
    if (action === 'scroll') {
      const direction = params.scroll_direction || 'down'
      const amount = params.scroll_amount ?? params.amount ?? 400
      const delta = buildScrollDelta(direction, amount)
      let x
      let y
      let scrollSession = session
      const target = await this.resolveTarget(session, params)
      if (target) {
        x = target.x
        y = target.y
        scrollSession = target.cdpSession || session
      } else {
        const metrics = await this.getVisualMetrics(session)
        x = (metrics.visualViewport.clientWidth || 800) / 2
        y = (metrics.visualViewport.clientHeight || 600) / 2
      }
      await scrollSession.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: delta.deltaX,
        deltaY: delta.deltaY,
      })
      return `Scrolled ${direction} at (${Math.round(x)}, ${Math.round(y)})`
    }
    if (action === 'scroll_to') {
      if (params.ref) {
        let entry = session.refs.get(String(params.ref))
        if (!entry) {
          await this.snapshot(session, {})
          entry = session.refs.get(String(params.ref))
        }
        if (!entry?.backendNodeId) {
          throw new Error(`Unknown element ref: ${params.ref}`)
        }
        const targetSession = this.getChildSession(session, entry.cdpSessionId)
        await targetSession.send('DOM.scrollIntoViewIfNeeded', {
          backendNodeId: entry.backendNodeId,
        })
        return `Scrolled to ${params.ref}`
      }
      const point = parseCoordinate(params.coordinate)
      if (!point) throw new Error('scroll_to requires a ref or coordinate')
      await session
        .send('Runtime.evaluate', {
          expression: `(() => { const el = document.elementFromPoint(${point[0]}, ${point[1]}); if (el) el.scrollIntoView({ block: 'center', inline: 'center' }); })()`,
          returnByValue: true,
        })
        .catch(() => {})
      return `Scrolled to (${point[0]}, ${point[1]})`
    }
    if (action === 'type') {
      const text = String(params.text ?? '')
      const target = await this.focusTarget(session, params)
      const inputSession = target?.cdpSession || session
      const sensitive = await this.isActiveElementSensitive(inputSession)
      if (sensitive) {
        if (params.permissionMode === 'skip_all_permission_checks') {
          throw new Error(
            'Sensitive fields require explicit confirmation and cannot be filled in full access mode',
          )
        }
        if (!params.__sensitiveApproved) {
          throw new Error(
            'Sensitive field requires explicit confirmation (set confirm_sensitive)',
          )
        }
      }
      await inputSession.send('Input.insertText', { text })
      return `Typed ${text.length} characters`
    }
    if (action === 'key') {
      const combo = String(params.text ?? '')
      if (!combo) throw new Error('key action requires text (for example "Enter" or "Meta+A")')
      const target = await this.focusTarget(session, params)
      const inputSession = target?.cdpSession || session
      for (const event of buildKeyEvents(combo)) {
        await inputSession.send('Input.dispatchKeyEvent', event)
      }
      return `Pressed ${combo}`
    }
    if (action === 'hover') {
      const target = await this.resolveTarget(session, params)
      if (!target) throw new Error('hover requires a ref or coordinate')
      await (target.cdpSession || session).send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: target.x,
        y: target.y,
        button: 'none',
        buttons: 0,
      })
      return `Hovered at (${Math.round(target.x)}, ${Math.round(target.y)})`
    }
    if (action === 'left_click_drag') {
      const hasStart = Boolean(
        params.start_ref || parseCoordinate(params.start_coordinate),
      )
      const start = hasStart
        ? await this.resolveStartTarget(session, params, null)
        : await this.resolveTarget(session, params)
      if (!start) throw new Error('left_click_drag requires a ref or coordinate')
      const startSession = start.cdpSession || session
      await startSession.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: start.x,
        y: start.y,
        button: 'none',
        buttons: 0,
      })
      await startSession.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: start.x,
        y: start.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      const end = hasStart ? await this.resolveTarget(session, params) : start
      if (!end) throw new Error('left_click_drag requires a ref or coordinate')
      const endSession = end.cdpSession || session
      const steps = 6
      for (let step = 1; step <= steps; step++) {
        await endSession.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: start.x + ((end.x - start.x) * step) / steps,
          y: start.y + ((end.y - start.y) * step) / steps,
          button: 'left',
          buttons: 1,
        })
      }
      await endSession.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: end.x,
        y: end.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
      return `Dragged from (${Math.round(start.x)}, ${Math.round(start.y)}) to (${Math.round(end.x)}, ${Math.round(end.y)})`
    }
    const clicks = {
      left_click: { button: 'left', clickCount: 1 },
      right_click: { button: 'right', clickCount: 1 },
      middle_click: { button: 'middle', clickCount: 1 },
      double_click: { button: 'left', clickCount: 2 },
      triple_click: { button: 'left', clickCount: 3 },
    }
    if (clicks[action]) {
      const target = await this.resolveTarget(session, params)
      if (!target) throw new Error(`${action} requires a ref or coordinate`)
      const { button, clickCount } = clicks[action]
      await this.dispatchClick(
        target.cdpSession || session,
        target.x,
        target.y,
        button,
        clickCount,
      )
      const suffix = target.backendNodeId
        ? ` [${target.backendNodeId}]`
        : ''
      return `${action} at (${Math.round(target.x)}, ${Math.round(target.y)})${suffix}`
    }
    throw new Error(`Unsupported computer action: ${action}`)
  }

  async resolveRefEntry(session, ref) {
    let entry = session.refs.get(String(ref))
    if (!entry) {
      await this.snapshot(session, {})
      entry = session.refs.get(String(ref))
    }
    if (!entry?.backendNodeId) throw new Error(`Unknown element ref: ${ref}`)
    const targetSession = this.getChildSession(session, entry.cdpSessionId)
    return { entry, targetSession }
  }

  async captureScreenshot(session, params = {}) {
    const action = params.action
    const format = params.format === 'jpeg' ? 'jpeg' : 'png'
    const quality = Math.max(
      1,
      Math.min(100, Number(params.quality ?? 80) || 80),
    )
    let targetSession = session
    let clip = null
    let baseScale = 1
    let fullPage = false

    if (action === 'zoom') {
      const clipParam = Array.isArray(params.clip) ? params.clip : null
      if (clipParam && clipParam.length >= 4) {
        const metrics = await this.getVisualMetrics(targetSession)
        clip = pageClipFromBounds(
          {
            x: Number(clipParam[0]),
            y: Number(clipParam[1]),
            width: Number(clipParam[2]),
            height: Number(clipParam[3]),
          },
          metrics,
          1,
        )
      } else if (params.ref) {
        const resolved = await this.resolveRefEntry(session, params.ref)
        targetSession = resolved.targetSession
        const backendNodeId = resolved.entry.backendNodeId
        await targetSession
          .send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
          .catch(() => {})
        const box = await targetSession.send('DOM.getBoxModel', { backendNodeId })
        const bounds = boundsFromBoxModel(box)
        if (!bounds) {
          throw new Error(`Element ref ${params.ref} has no visible bounds`)
        }
        let metrics
        try {
          metrics = await this.getVisualMetrics(targetSession)
        } catch (error) {
          if (targetSession === session) throw error
          targetSession = session
          metrics = await this.getVisualMetrics(session)
          clip = viewportClipFromMetrics(metrics, 1)
          baseScale = 1
        }
        if (!clip) clip = pageClipFromBounds(bounds, metrics, 1)
      } else {
        const point = parseCoordinate(params.coordinate)
        if (!point) throw new Error('zoom requires a ref, coordinate, or clip')
        const metrics = await this.getVisualMetrics(targetSession)
        const viewport = metrics.visualViewport
        const size = Math.max(50, Number(params.zoom_size ?? 320) || 320)
        const width = Math.min(size, Math.max(50, viewport.clientWidth || size))
        const height = Math.min(size, Math.max(50, viewport.clientHeight || size))
        const region = {
          x: Math.max(
            0,
            Math.min(point[0] - width / 2, (viewport.clientWidth || width) - width),
          ),
          y: Math.max(
            0,
            Math.min(point[1] - height / 2, (viewport.clientHeight || height) - height),
          ),
          width,
          height,
        }
        clip = pageClipFromBounds(region, metrics, 1)
      }
      baseScale = 2
    } else if (params.full_page) {
      fullPage = true
      targetSession = session
      const metrics = await this.getVisualMetrics(session)
      const viewport = metrics.visualViewport
      const contentSize = metrics.contentSize
      const width = contentSize.width || viewport.clientWidth || 800
      const height = contentSize.height || viewport.clientHeight || 600
      clip = { x: 0, y: 0, width, height, scale: 1 }
      const area = width * height
      if (area > 1_200_000) {
        baseScale = Math.sqrt(1_200_000 / area)
      }
    } else if (params.ref) {
      const resolved = await this.resolveRefEntry(session, params.ref)
      targetSession = resolved.targetSession
      const backendNodeId = resolved.entry.backendNodeId
      await targetSession
        .send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
        .catch(() => {})
      const box = await targetSession.send('DOM.getBoxModel', { backendNodeId })
      const bounds = boundsFromBoxModel(box)
      if (!bounds) {
        throw new Error(`Element ref ${params.ref} has no visible bounds`)
      }
      let metrics
      try {
        metrics = await this.getVisualMetrics(targetSession)
      } catch (error) {
        if (targetSession === session) throw error
        targetSession = session
        metrics = await this.getVisualMetrics(session)
        clip = viewportClipFromMetrics(metrics, 1)
      }
      if (!clip) clip = pageClipFromBounds(bounds, metrics, 1)
    } else if (Array.isArray(params.clip) && params.clip.length >= 4) {
      const metrics = await this.getVisualMetrics(targetSession)
      clip = pageClipFromBounds(
        {
          x: Number(params.clip[0]),
          y: Number(params.clip[1]),
          width: Number(params.clip[2]),
          height: Number(params.clip[3]),
        },
        metrics,
        1,
      )
    } else {
      const metrics = await this.getVisualMetrics(targetSession)
      clip = viewportClipFromMetrics(metrics, 1)
    }

    let scale = baseScale
    for (let attempt = 0; attempt < MAX_SCREENSHOT_ATTEMPTS; attempt++) {
      const requestClip = { ...clip, scale: Number(scale.toFixed(4)) }
      let result
      try {
        result = await targetSession.send('Page.captureScreenshot', {
          format,
          ...(format === 'jpeg' ? { quality } : {}),
          clip: requestClip,
          fromSurface: true,
          captureBeyondViewport:
            fullPage || Boolean(params.clip || params.ref || action === 'zoom'),
        })
      } catch (error) {
        if (targetSession === session) throw error
        targetSession = session
        const metrics = await this.getVisualMetrics(session)
        clip = viewportClipFromMetrics(metrics, 1)
        scale = 1
        continue
      }
      const data = result?.data || ''
      if (data.length <= MAX_SCREENSHOT_BASE64) {
        const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png'
        const description = fullPage
          ? `full page ${Math.round(clip.width)}x${Math.round(clip.height)} CSS px`
          : `${Math.round(clip.width)}x${Math.round(clip.height)} CSS px`
        return {
          content: [
            { type: 'image', data, mimeType },
            {
              type: 'text',
              text: `Captured ${format} screenshot of ${description} (scale ${Number(scale.toFixed(3))})`,
            },
          ],
        }
      }
      scale *= 0.7
    }
    throw new Error('Screenshot is too large to transfer over the browser bridge')
  }

  async formInput(session, params = {}) {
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
          confirmSensitive: Boolean(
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
        confirmSensitive: Boolean(
          params.__sensitiveApproved || params.confirm_sensitive,
        ),
      })
    } else {
      throw new Error('form_input requires ref+value or fields')
    }
    const fullAccess = params.permissionMode === 'skip_all_permission_checks'
    for (const update of updates) {
      let entry = session.refs.get(String(update.ref))
      if (!entry) {
        await this.snapshot(session, {})
        entry = session.refs.get(String(update.ref))
      }
      if (!entry?.backendNodeId) {
        throw new Error(`Unknown element ref: ${update.ref}`)
      }
      const targetSession = this.getChildSession(session, entry.cdpSessionId)
      try {
        await targetSession.send('DOM.focus', {
          backendNodeId: entry.backendNodeId,
        })
      } catch {
        // Focus is best-effort; the value setter still works for most inputs.
      }
      const resolved = await targetSession.send('DOM.resolveNode', {
        backendNodeId: entry.backendNodeId,
      })
      const objectId = resolved?.object?.objectId
      if (!objectId) throw new Error(`Could not resolve element ref: ${update.ref}`)
      const result = await targetSession.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: FORM_INPUT_FN,
        arguments: [
          { value: update.value },
          { value: update.mode },
          { value: update.confirmSensitive },
          { value: fullAccess },
        ],
        awaitPromise: true,
        returnByValue: true,
      })
      const pageError = extractPageError(result)
      if (pageError) throw new Error(pageError)
      if (!result?.result?.value?.ok) {
        throw new Error(`form_input failed for ref ${update.ref}`)
      }
    }
    return `Filled ${updates.length} field${updates.length === 1 ? '' : 's'}`
  }

  async isActiveElementSensitive(targetSession) {
    const evaluate = async session => {
      const result = await session.send('Runtime.evaluate', {
        expression: `(${SENSITIVE_ELEMENT_FN}).call(document.activeElement)`,
        returnByValue: true,
      })
      if (
        result?.exceptionDetails ||
        typeof result?.result?.value !== 'boolean'
      ) {
        throw new Error('sensitive element evaluation failed')
      }
      return result.result.value
    }

    let sensitive
    try {
      sensitive = await evaluate(targetSession)
    } catch (error) {
      throw new Error(
        `Unable to verify focused field safety: ${String(error?.message || error)}`,
      )
    }
    if (sensitive) return true

    let activeTag
    try {
      const tagResult = await targetSession.send('Runtime.evaluate', {
        expression: `String(document.activeElement?.tagName || '')`,
        returnByValue: true,
      })
      if (typeof tagResult?.result?.value !== 'string') {
        throw new Error('active element tag evaluation failed')
      }
      activeTag = tagResult.result.value.toUpperCase()
    } catch {
      throw new Error('Unable to verify focused field safety')
    }
    if (activeTag !== 'IFRAME') return false

    const root = targetSession.isChild
      ? targetSession.parentSession
      : targetSession
    await this.ensureChildSessions(root).catch(() => {})
    const children = [...(root?.childSessions?.values?.() || [])]
    if (children.length === 0) {
      throw new Error('Unable to verify focused field safety inside iframe')
    }
    for (const child of children) {
      try {
        if (await evaluate(child)) return true
      } catch {
        throw new Error('Unable to verify focused field safety inside iframe')
      }
    }
    return false
  }

  async isSensitiveTarget(tabId, params = {}) {
    const session = await this.attach(tabId)
    if (!session) return false
    this.touch(session)
    try {
      const target = await this.resolveTarget(session, params)
      const targetSession = target?.cdpSession || session
      let objectId = null
      if (target?.backendNodeId) {
        const resolved = await targetSession.send('DOM.resolveNode', {
          backendNodeId: target.backendNodeId,
        })
        objectId = resolved?.object?.objectId || null
      } else {
        const expression = target
          ? `document.elementFromPoint(${target.x}, ${target.y})`
          : 'document.activeElement'
        const evaluated = await targetSession.send('Runtime.evaluate', {
          expression,
        })
        objectId = evaluated?.result?.objectId || null
      }
      if (!objectId) return false
      const result = await targetSession.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: SENSITIVE_ELEMENT_FN,
        returnByValue: true,
      })
      return Boolean(result?.result?.value)
    } catch {
      return false
    }
  }

  async hasSensitiveFormTarget(tabId, params = {}) {
    const updates = []
    if (Array.isArray(params.fields) && params.fields.length > 0) {
      for (const field of params.fields) {
        if (!field || typeof field.ref !== 'string') continue
        updates.push({ ref: field.ref })
      }
    } else if (typeof params.ref === 'string') {
      updates.push({ ref: params.ref })
    }
    if (updates.length === 0) return false
    const session = await this.attach(tabId)
    if (!session) return false
    this.touch(session)
    for (const update of updates) {
      try {
        let entry = session.refs.get(String(update.ref))
        if (!entry) {
          await this.snapshot(session, {})
          entry = session.refs.get(String(update.ref))
        }
        if (!entry?.backendNodeId) continue
        const targetSession = this.getChildSession(session, entry.cdpSessionId)
        const resolved = await targetSession.send('DOM.resolveNode', {
          backendNodeId: entry.backendNodeId,
        })
        const objectId = resolved?.object?.objectId
        if (!objectId) continue
        const result = await targetSession.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: SENSITIVE_ELEMENT_FN,
          returnByValue: true,
        })
        if (result?.result?.value) return true
      } catch {
        // Let the actual form_input call report element errors.
      }
    }
    return false
  }

  async uploadFiles(tabId, params = {}, files = []) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('No files to upload')
    }
    const session = await this.attach(tabId)
    if (!session) return null
    this.touch(session)
    let targetSession = session
    let objectId = null
    if (params.ref) {
      let entry = session.refs.get(String(params.ref))
      if (!entry) {
        await this.snapshot(session, {})
        entry = session.refs.get(String(params.ref))
      }
      if (!entry?.backendNodeId) {
        throw new Error(`Unknown element ref: ${params.ref}`)
      }
      targetSession = this.getChildSession(session, entry.cdpSessionId)
      const resolved = await targetSession.send('DOM.resolveNode', {
        backendNodeId: entry.backendNodeId,
      })
      objectId = resolved?.object?.objectId || null
      if (!objectId) {
        throw new Error(`Could not resolve element ref: ${params.ref}`)
      }
    } else {
      const point = parseCoordinate(params.coordinate)
      const findExpr = point
        ? `(() => { const el = document.elementFromPoint(${point[0]}, ${point[1]}); window.__openclaudeUploadTarget = el || null; return Boolean(el) })()`
        : `(() => { const active = document.activeElement; let el = active && active.tagName === 'INPUT' && active.type === 'file' ? active : null; if (!el) el = document.querySelector('input[type="file"]'); window.__openclaudeUploadTarget = el || null; return Boolean(el) })()`
      const found = await session.send('Runtime.evaluate', {
        expression: findExpr,
        returnByValue: true,
      })
      if (!found?.result?.value) {
        throw new Error('No file input or drop target found on the page; pass a ref')
      }
      const targetEval = await session.send('Runtime.evaluate', {
        expression: 'window.__openclaudeUploadTarget',
      })
      objectId = targetEval?.result?.objectId || null
      if (!objectId) {
        throw new Error('No file input or drop target found on the page; pass a ref')
      }
    }
    const result = await targetSession.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: UPLOAD_FILES_FN,
      arguments: [
        {
          value: files.map(file => ({
            name: file.name,
            mimeType: file.mimeType || 'application/octet-stream',
            dataBase64: file.dataBase64,
          })),
        },
      ],
      awaitPromise: true,
      returnByValue: true,
    })
    const pageError = extractPageError(result)
    if (pageError) throw new Error(pageError)
    const value = result?.result?.value
    if (!value?.ok) throw new Error('File upload did not complete')
    return {
      content: [
        { type: 'text', text: `Uploaded ${value.files} file(s) to the page` },
      ],
    }
  }

  async captureGifFrame(tabId, options = {}) {
    const session = await this.attach(tabId)
    if (!session) {
      throw new Error('GIF recording requires debugger access to this tab')
    }
    this.touch(session)
    const metrics = await this.getVisualMetrics(session)
    const viewport = metrics.visualViewport
    const width = viewport.clientWidth || 800
    const height = viewport.clientHeight || 600
    const maxDimension = Math.max(
      64,
      Number(options.maxDimension ?? 800) || 800,
    )
    const quality = Math.max(
      1,
      Math.min(100, Number(options.quality ?? 70) || 70),
    )
    const format = options.format === 'png' ? 'png' : 'jpeg'
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg'
    const baseClip = viewportClipFromMetrics(metrics, 1)
    let scale = Math.min(1, maxDimension / Math.max(width, height))
    for (let attempt = 0; attempt < 7; attempt++) {
      const params = {
        format,
        clip: { ...baseClip, scale: Number(scale.toFixed(4)) },
        fromSurface: true,
        captureBeyondViewport: false,
      }
      if (format === 'jpeg') params.quality = quality
      const result = await session.send('Page.captureScreenshot', params)
      const data = result?.data || ''
      if (data.length <= MAX_SCREENSHOT_BASE64) {
        return {
          data,
          mimeType,
          width: Math.max(1, Math.round(baseClip.width * scale)),
          height: Math.max(1, Math.round(baseClip.height * scale)),
        }
      }
      scale *= 0.75
    }
    throw new Error('GIF frame is too large to capture')
  }

  readConsole(session, params = {}) {
    const text = filterConsoleEntries(session.console, params)
    if (params.clear) session.console.length = 0
    return text
  }

  readNetwork(session, params = {}) {
    const text = filterNetworkEntries([...session.network.values()], params)
    if (params.clear) session.network.clear()
    return text
  }
}
