// MV3 service worker: native messaging bridge + tool dispatcher.

import { CdpManager } from './cdp.js'

const NATIVE_HOST = 'com.openclaude.browser_extension'
const PROTOCOL_VERSION = 2
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024
const MAX_UPLOAD_CHUNK_SIZE = 512 * 1024
const MAX_SCREENSHOT_BASE64 = 850_000
const PENDING_UPLOAD_TTL_MS = 2 * 60 * 1000
const MAX_COMPLETED_UPLOADS = 5
const COMPLETED_UPLOAD_TTL_MS = 10 * 60 * 1000
const PAGE_TOOLS = new Set([
  'read_page',
  'get_page_text',
  'find',
  'computer',
  'javascript_tool',
  'read_console_messages',
  'read_network_requests',
])

let nativePort = null
let reconnectTimer = null
let connectedOnce = false
let requestCounter = 0
let permissionMode = 'ask'
const pendingUploads = new Map()
const completedUploads = new Map()

function log(...args) {
  console.log('[OpenClaude in Chrome]', ...args)
}

const cdp = new CdpManager({ log })

function detectBrowserName() {
  const ua = navigator.userAgent || ''
  if (/Edg\//.test(ua)) return 'edge'
  if (/OPR\//.test(ua)) return 'opera'
  if (/Vivaldi\//.test(ua)) return 'vivaldi'
  if (/Chromium\//.test(ua) && !/Chrome\//.test(ua)) return 'chromium'
  try {
    if (navigator.userAgentData?.brands?.some(b => /Brave/i.test(b.brand))) {
      return 'brave'
    }
  } catch {
    // Ignore optional userAgentData APIs.
  }
  return 'chrome'
}

async function getOrCreateDeviceId() {
  const stored = await chrome.storage.local.get({ openClaudeDeviceId: '' })
  if (stored.openClaudeDeviceId) return stored.openClaudeDeviceId
  const deviceId = crypto.randomUUID()
  await chrome.storage.local.set({ openClaudeDeviceId: deviceId })
  return deviceId
}

async function sendIdentity() {
  if (!nativePort) return
  try {
    const deviceId = await getOrCreateDeviceId()
    if (!nativePort) return
    nativePort.postMessage({
      type: 'identity',
      protocolVersion: PROTOCOL_VERSION,
      extensionVersion: chrome.runtime.getManifest?.().version || '0.0.0',
      deviceId,
      browser: detectBrowserName(),
      capabilities: ['upload'],
    })
  } catch (error) {
    log('failed to send identity:', String(error))
  }
}

function connectNative() {
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST)
    connectedOnce = true
    log('connected to native host')
    nativePort.onMessage.addListener(onNativeMessage)
    nativePort.onDisconnect.addListener(() => {
      nativePort = null
      log('native host disconnected:', chrome.runtime.lastError?.message || '')
      scheduleReconnect()
    })
    void sendIdentity()
  } catch (error) {
    log('connectNative failed:', String(error))
    scheduleReconnect()
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectNative()
  }, 3000)
}

if (!connectedOnce) connectNative()

function base64ToBytes(data) {
  const binary = atob(String(data || ''))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function bytesToHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return bytesToHex(new Uint8Array(digest))
}

function pruneCompletedUploads() {
  const now = Date.now()
  for (const [id, entry] of completedUploads) {
    if (now - entry.createdAt > COMPLETED_UPLOAD_TTL_MS) {
      completedUploads.delete(id)
    }
  }
  while (completedUploads.size > MAX_COMPLETED_UPLOADS) {
    const oldest = completedUploads.keys().next().value
    if (!oldest) break
    completedUploads.delete(oldest)
  }
}

function sendUploadResult(uploadId, result) {
  nativePort?.postMessage({ type: 'upload_result', uploadId, ...result })
}

function clearUploadState() {
  for (const pending of pendingUploads.values()) {
    if (pending.timer) clearTimeout(pending.timer)
  }
  pendingUploads.clear()
  completedUploads.clear()
}

function failUpload(uploadId, error) {
  const pending = pendingUploads.get(uploadId)
  if (pending?.timer) clearTimeout(pending.timer)
  pendingUploads.delete(uploadId)
  sendUploadResult(uploadId, { ok: false, error })
}

function handleUploadBegin(message) {
  const { uploadId, size, name, mime, sha256 } = message || {}
  if (typeof uploadId !== 'string' || !uploadId) {
    log('upload_begin missing uploadId')
    return
  }
  if (
    !Number.isInteger(size) ||
    size < 0 ||
    size > MAX_UPLOAD_SIZE ||
    typeof name !== 'string'
  ) {
    sendUploadResult(uploadId, { ok: false, error: 'Invalid upload metadata' })
    return
  }
  if (pendingUploads.has(uploadId) || completedUploads.has(uploadId)) {
    sendUploadResult(uploadId, { ok: false, error: 'Duplicate uploadId' })
    return
  }
  pruneCompletedUploads()
  const pending = {
    size,
    name,
    mime: typeof mime === 'string' ? mime : undefined,
    sha256: typeof sha256 === 'string' ? sha256 : undefined,
    chunks: new Map(),
    received: 0,
    createdAt: Date.now(),
    timer: null,
  }
  pending.timer = setTimeout(() => {
    if (pendingUploads.get(uploadId) === pending) {
      pendingUploads.delete(uploadId)
      sendUploadResult(uploadId, { ok: false, error: 'Upload timed out' })
    }
  }, PENDING_UPLOAD_TTL_MS)
  pendingUploads.set(uploadId, pending)
}

function handleUploadChunk(message) {
  const { uploadId, index, dataBase64 } = message || {}
  if (typeof uploadId !== 'string') return
  const pending = pendingUploads.get(uploadId)
  if (!pending) {
    sendUploadResult(uploadId, { ok: false, error: 'No such upload' })
    return
  }
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    typeof dataBase64 !== 'string' ||
    pending.chunks.has(index)
  ) {
    failUpload(uploadId, 'Invalid upload chunk')
    return
  }
  let bytes
  try {
    bytes = base64ToBytes(dataBase64)
  } catch {
    failUpload(uploadId, 'Invalid base64 chunk data')
    return
  }
  if (bytes.length > MAX_UPLOAD_CHUNK_SIZE) {
    failUpload(uploadId, 'Upload chunk exceeds 512KB limit')
    return
  }
  if (
    pending.received + bytes.length > pending.size ||
    pending.received + bytes.length > MAX_UPLOAD_SIZE
  ) {
    failUpload(uploadId, 'Upload exceeds declared size')
    return
  }
  pending.chunks.set(index, bytes)
  pending.received += bytes.length
  nativePort?.postMessage({ type: 'upload_ack', uploadId, index })
}

async function handleUploadComplete(message) {
  const { uploadId } = message || {}
  if (typeof uploadId !== 'string') return
  const pending = pendingUploads.get(uploadId)
  if (!pending) {
    sendUploadResult(uploadId, { ok: false, error: 'No such upload' })
    return
  }
  if (pending.received !== pending.size) {
    failUpload(uploadId, `Upload incomplete: received ${pending.received} of ${pending.size} bytes`)
    return
  }
  const chunks = []
  for (let index = 0; index < pending.chunks.size; index++) {
    const chunk = pending.chunks.get(index)
    if (!chunk) {
      failUpload(uploadId, `Missing upload chunk ${index}`)
      return
    }
    chunks.push(chunk)
  }
  const bytes = concatBytes(chunks)
  if (bytes.length !== pending.size) {
    failUpload(uploadId, 'Upload size mismatch')
    return
  }
  let digest
  try {
    digest = await sha256Hex(bytes)
  } catch {
    // crypto.subtle may be unavailable in some contexts; size was verified.
  }
  if (pending.sha256 && digest && pending.sha256 !== digest) {
    failUpload(uploadId, 'Upload checksum mismatch')
    return
  }
  completedUploads.set(uploadId, {
    name: pending.name,
    mime: pending.mime,
    bytes,
    sha256: digest,
    size: bytes.length,
    createdAt: Date.now(),
  })
  if (pending.timer) clearTimeout(pending.timer)
  pendingUploads.delete(uploadId)
  pruneCompletedUploads()
  sendUploadResult(uploadId, {
    ok: true,
    size: bytes.length,
    ...(digest && { sha256: digest }),
  })
}

async function onNativeMessage(message) {
  if (!message || typeof message !== 'object') return
  switch (message.type) {
    case 'ping':
      nativePort?.postMessage({ type: 'pong', timestamp: Date.now() })
      return
    case 'get_status':
      nativePort?.postMessage({ type: 'status_response', native_host_version: '0.1.0' })
      return
    case 'upload_begin':
      handleUploadBegin(message)
      return
    case 'upload_chunk':
      handleUploadChunk(message)
      return
    case 'upload_complete':
      await handleUploadComplete(message)
      return
    case 'permission_response':
      log('received permission response', message.requestId, message.decision)
      return
    case 'session_reset':
      log('received session reset')
      void cdp.detachAll()
      return
    case 'mcp_disconnected':
      clearUploadState()
      void cdp.detachAll()
      return
    case 'tool_request': {
      const { requestId, method, params } = message
      try {
        const result = await handleTool(method, params || {})
        const content =
          result && typeof result === 'object' && Array.isArray(result.content)
            ? result.content
            : [{ type: 'text', text: String(result) }]
        nativePort?.postMessage({ type: 'tool_response', requestId, content })
      } catch (error) {
        nativePort?.postMessage({
          type: 'tool_response',
          requestId,
          content: [{ type: 'text', text: String(error?.message || error) }],
          isError: true,
        })
      }
      return
    }
    default:
      log('unknown native message', message.type)
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error('No active tab')
  return tab
}

function resolveTab(params) {
  if (params.tabId) return chrome.tabs.get(Number(params.tabId))
  return activeTab()
}

function originFromUrl(url) {
  try {
    return new URL(url || '').origin
  } catch {
    return ''
  }
}

async function allowedFor(tab) {
  const { allowedOrigins = [], allowAll = false } =
    await chrome.storage.local.get({ allowedOrigins: [], allowAll: false })
  if (allowAll) return true
  const origin = originFromUrl(tab.url)
  return Boolean(origin) && allowedOrigins.includes(origin)
}

function permissionError(tab) {
  return new Error(
    `Site ${tab.url} is not allowed. Open the extension options, allow this origin, then retry.`,
  )
}

function isMutatingAction(method, params) {
  if (method === 'javascript_tool') return true
  if (method === 'computer') {
    return !['screenshot', 'wait', 'zoom'].includes(params.action)
  }
  return false
}

// In ask / follow_a_plan mode the user must opt a site into interactive
// actions. Only CLI full access (skip_all_permission_checks) bypasses this.
async function assertActionAllowed(
  origin,
  mode = permissionMode,
) {
  if (mode === 'skip_all_permission_checks') return
  const { allowedActionOrigins = [] } = await chrome.storage.local.get({
    allowedActionOrigins: [],
  })
  if (origin && allowedActionOrigins.includes(origin)) return
  throw new Error(
    `Interactive actions on ${origin || 'this site'} are blocked in "${mode}" mode. Allow actions for this site in the extension options, or switch OpenClaude to full access.`,
  )
}

async function ensureContentScript(tabId) {
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Boolean(window.__openclaudeContentReady),
    })
    if (injected?.result) return
  } catch {
    // Fall through to injection.
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
}

async function pageTool(tabId, method, params) {
  await ensureContentScript(tabId)
  let response
  try {
    response = await chrome.tabs.sendMessage(tabId, {
      type: 'openclaude_tool',
      method,
      params,
    })
  } catch (error) {
    if (!String(error).includes('Receiving end does not exist')) throw error
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
    response = await chrome.tabs.sendMessage(tabId, {
      type: 'openclaude_tool',
      method,
      params,
    })
  }
  if (!response?.ok) throw new Error(response?.error || 'Page tool failed')
  return response.result
}

function executeJavascript(tabId, code) {
  return chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: source => {
      // eslint-disable-next-line no-new-func
      const result = Function(source)()
      if (result === undefined) return '(no result)'
      if (typeof result === 'string') return result
      try {
        return JSON.stringify(result)
      } catch {
        return String(result)
      }
    },
    args: [String(code)],
  }).then(results => results?.[0]?.result ?? '(no result)')
}

function bytesToBase64(bytes) {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

async function capImageDataUrl(dataUrl, maxBase64 = MAX_SCREENSHOT_BASE64) {
  const match = /^data:([^;]+);base64,(.*)$/.exec(String(dataUrl))
  const mimeType = match?.[1] || 'image/png'
  const data = match ? match[2] : String(dataUrl)
  if (data.length <= maxBase64) return { data, mimeType }
  if (
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  ) {
    throw new Error('Screenshot is too large to transfer over the browser bridge')
  }
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }))
  let scale = Math.sqrt(maxBase64 / data.length) * 0.9
  for (let attempt = 0; attempt < 7; attempt++) {
    const width = Math.max(1, Math.floor(bitmap.width * scale))
    const height = Math.max(1, Math.floor(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context) break
    context.drawImage(bitmap, 0, 0, width, height)
    const blob = await canvas.convertToBlob({ type: mimeType })
    const buffer = await blob.arrayBuffer()
    const encoded = bytesToBase64(new Uint8Array(buffer))
    if (encoded.length <= maxBase64) {
      return { data: encoded, mimeType: blob.type || mimeType }
    }
    scale *= 0.7
  }
  throw new Error('Screenshot is too large to transfer over the browser bridge')
}

async function handleTool(method, params) {
  if (PAGE_TOOLS.has(method)) {
    const tab = await resolveTab(params)
    if (!(await allowedFor(tab))) throw permissionError(tab)
    if (isMutatingAction(method, params)) {
      await assertActionAllowed(
        originFromUrl(tab.url),
        params.permissionMode || permissionMode,
      )
    }
    if (method === 'javascript_tool') {
      return executeJavascript(tab.id, params.text)
    }
    if (method === 'computer' && (params.action === 'screenshot' || params.action === 'zoom')) {
      try {
        const result = await cdp.handlePageTool(tab.id, method, params)
        if (result != null) return result
      } catch (error) {
        if (params.action === 'zoom') throw error
        log('CDP screenshot failed, falling back:', String(error))
      }
      if (params.action === 'zoom') {
        throw new Error('zoom requires debugger access to this tab')
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: 'png',
      })
      const capped = await capImageDataUrl(dataUrl)
      return {
        content: [
          {
            type: 'image',
            data: capped.data,
            mimeType: capped.mimeType,
          },
        ],
      }
    }
    const cdpResult = await cdp.handlePageTool(tab.id, method, params)
    if (cdpResult != null) return cdpResult
    return pageTool(tab.id, method, params)
  }

  switch (method) {
    case 'tabs_context_mcp': {
      const tabs = await chrome.tabs.query({})
      return JSON.stringify(
        tabs.map(tab => ({
          tabId: tab.id,
          title: tab.title,
          url: tab.url,
          active: tab.active,
          windowId: tab.windowId,
        })),
      )
    }
    case 'tabs_create_mcp': {
      if (params.url) {
        let targetOrigin = ''
        try {
          targetOrigin = new URL(String(params.url)).origin
        } catch {
          // Non-URL schemes have no origin and cannot be allowed for actions.
        }
        await assertActionAllowed(
          targetOrigin,
          params.permissionMode || permissionMode,
        )
      }
      const tab = await chrome.tabs.create(params.url ? { url: params.url } : {})
      return `Created tab ${tab.id}`
    }
    case 'navigate': {
      const tab = await resolveTab(params)
      const action = String(params.action || 'goto')
      if (!['goto', 'back', 'forward', 'reload'].includes(action)) {
        throw new Error(`Unsupported navigation action: ${action}`)
      }
      if (action === 'goto' && !params.url) {
        throw new Error('navigate requires a url for goto')
      }
      let targetOrigin = originFromUrl(tab.url)
      if (action === 'goto') {
        try {
          targetOrigin = new URL(String(params.url), tab.url || undefined).origin
        } catch {
          // Non-URL schemes have no origin and cannot be allowed for actions.
          targetOrigin = ''
        }
      }
      await assertActionAllowed(
        targetOrigin,
        params.permissionMode || permissionMode,
      )
      const cdpWait = await cdp.prepareLoadWait(tab.id)
      const tabWait = prepareTabLoadWait(tab.id)
      try {
        if (action === 'goto') {
          await chrome.tabs.update(tab.id, { url: String(params.url) })
        } else if (action === 'back') {
          await chrome.tabs.goBack(tab.id)
        } else if (action === 'forward') {
          await chrome.tabs.goForward(tab.id)
        } else {
          await chrome.tabs.reload(tab.id)
        }
        const waits = [tabWait.promise]
        if (cdpWait) waits.push(cdpWait.promise)
        await Promise.race(waits)
      } finally {
        cdpWait?.cancel?.()
        tabWait.cancel()
      }
      const finalTab = await chrome.tabs.get(tab.id)
      const finalUrl = finalTab.url || String(params.url || '')
      const titleLine = finalTab.title ? `\nTitle: ${finalTab.title}` : ''
      return `Navigated tab ${tab.id} to ${finalUrl}${titleLine}`
    }
    case 'resize_window': {
      const tab = await resolveTab(params)
      await chrome.windows.update(tab.windowId, {
        width: Number(params.width),
        height: Number(params.height),
      })
      return `Resized window to ${params.width}x${params.height}`
    }
    case 'set_permission_mode': {
      permissionMode = String(params.mode || 'ask')
      return `Permission mode set to ${permissionMode}`
    }
    default:
      throw new Error(`Unknown browser tool: ${method}`)
  }
}

function prepareTabLoadWait(tabId, timeoutMs = 15_000) {
  let settled = false
  let timer = null
  let listener = null
  let resolvePromise
  const promise = new Promise(resolve => {
    resolvePromise = ok => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (listener) chrome.tabs.onUpdated.removeListener(listener)
      resolve(ok)
    }
    listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') {
        resolvePromise(true)
      }
    }
    chrome.tabs.onUpdated.addListener(listener)
    timer = setTimeout(() => resolvePromise(false), timeoutMs)
  })
  return { promise, cancel: () => resolvePromise(false) }
}

// Prompt notifications from the popup are forwarded over native messaging;
// the CLI's usePromptsFromOpenClaudeInChrome hook enqueues them as user prompts.
function sendPrompt(prompt, tabId) {
  if (!nativePort) throw new Error('Native host is not connected')
  nativePort.postMessage({
    type: 'notification',
    method: 'notifications/message',
    params: { prompt, tabId },
  })
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'openclaude_prompt') {
    try {
      sendPrompt(message.prompt, message.tabId)
      sendResponse({ ok: true })
    } catch (error) {
      sendResponse({ ok: false, error: String(error?.message || error) })
    }
    return true
  }
  if (message?.type === 'openclaude_status') {
    sendResponse({ connected: Boolean(nativePort) })
    return true
  }
  return false
})
