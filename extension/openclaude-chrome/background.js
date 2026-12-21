// MV3 service worker: native messaging bridge + tool dispatcher.

import { CdpManager } from './cdp.js'
import {
  encodeGif,
  MAX_GIF_DURATION_MS,
  MAX_GIF_FRAMES,
  MAX_GIF_MEMORY_BYTES,
} from './gif.js'
import {
  classifyChromeOrigin,
  normalizeOrigin,
  normalizeSecurityConfig,
} from './policy.js'
import {
  formatShortcutList,
  MAX_BATCH_CALLS,
  MAX_SHORTCUT_STEPS,
  normalizeShortcuts,
  replaySteps,
} from './steps.js'

const NATIVE_HOST = 'com.openclaude.browser_extension'
const PROTOCOL_VERSION = 2
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024
const MAX_UPLOAD_CHUNK_SIZE = 512 * 1024
const MAX_SCREENSHOT_BASE64 = 850_000
const DOWNLOAD_CHUNK_SIZE = 512 * 1024
const PENDING_UPLOAD_TTL_MS = 2 * 60 * 1000
const MAX_COMPLETED_UPLOADS = 5
const COMPLETED_UPLOAD_TTL_MS = 10 * 60 * 1000
const MAX_COMPLETED_DOWNLOADS = 5
const COMPLETED_DOWNLOAD_TTL_MS = 10 * 60 * 1000
const PERMISSION_REQUEST_TIMEOUT_MS = 60_000
const SHORTCUT_STORAGE_KEY = 'openClaudeShortcuts'
const PAGE_TOOLS = new Set([
  'read_page',
  'get_page_text',
  'find',
  'computer',
  'javascript_tool',
  'read_console_messages',
  'read_network_requests',
  'form_input',
  'file_upload',
])

let nativePort = null
let reconnectTimer = null
let reconnectAttempts = 0
let connectedOnce = false
let requestCounter = 0
let permissionMode = 'ask'
const pendingUploads = new Map()
const completedUploads = new Map()
const completedDownloads = new Map()
const gifRecordings = new Map()
const activeGifByTab = new Map()
let sessionTabGroupId = null
let ownedTabs = new Set()
let sessionStateLoaded = false
let nextPermissionRequestId = 1
const pendingPermissionRequests = new Map()
const sessionPermissions = {
  read: { grants: new Set(), denies: new Set() },
  action: { grants: new Set(), denies: new Set() },
}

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
    sendSessionState()
  } catch (error) {
    log('failed to send identity:', String(error))
  }
}

function sessionStateSnapshot() {
  return {
    type: 'session_state',
    permissionMode,
    sessionGrants: {
      read: [...sessionPermissions.read.grants],
      action: [...sessionPermissions.action.grants],
    },
    sessionDenies: {
      read: [...sessionPermissions.read.denies],
      action: [...sessionPermissions.action.denies],
    },
    extensionVersion: chrome.runtime.getManifest?.().version || '0.0.0',
    protocolVersion: PROTOCOL_VERSION,
  }
}

function sendSessionState() {
  if (!nativePort) return
  try {
    nativePort.postMessage(sessionStateSnapshot())
  } catch {
    // Port closed; reconnect path will resend state.
  }
}

function connectNative() {
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST)
    nativePort = port
    connectedOnce = true
    log('connected to native host')
    port.onMessage.addListener(message => {
      reconnectAttempts = 0
      onNativeMessage(message)
    })
    port.onDisconnect.addListener(() => {
      if (nativePort !== port) return
      nativePort = null
      log('native host disconnected:', chrome.runtime.lastError?.message || '')
      clearSessionPermissionState()
      scheduleReconnect()
    })
    void sendIdentity()
  } catch (error) {
    log('connectNative failed:', String(error))
    scheduleReconnect()
  }
}

function reconnectNativeNow() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  reconnectAttempts = 0
  const previous = nativePort
  nativePort = null
  clearSessionPermissionState()
  try {
    previous?.disconnect?.()
  } catch {
    // Ignore disconnect errors from a stale port.
  }
  connectNative()
}

function scheduleReconnect() {
  if (reconnectTimer) return
  const delay = Math.min(3000 * 2 ** reconnectAttempts, 30_000)
  reconnectAttempts = Math.min(reconnectAttempts + 1, 4)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectNative()
  }, delay)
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

function pruneCompletedDownloads() {
  const now = Date.now()
  for (const [id, entry] of completedDownloads) {
    if (now - entry.createdAt > COMPLETED_DOWNLOAD_TTL_MS) {
      completedDownloads.delete(id)
    }
  }
  while (completedDownloads.size > MAX_COMPLETED_DOWNLOADS) {
    const oldest = completedDownloads.keys().next().value
    if (!oldest) break
    completedDownloads.delete(oldest)
  }
}

function sendUploadResult(uploadId, result) {
  nativePort?.postMessage({ type: 'upload_result', uploadId, ...result })
}

function clearDownloadState() {
  completedDownloads.clear()
}

function clearGifState() {
  gifRecordings.clear()
  activeGifByTab.clear()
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

async function loadSessionState() {
  if (sessionStateLoaded) return
  sessionStateLoaded = true
  try {
    const stored = await chrome.storage.session?.get?.({
      openClaudeTabGroupId: null,
      openClaudeOwnedTabs: [],
    })
    if (stored) {
      sessionTabGroupId = stored.openClaudeTabGroupId ?? null
      ownedTabs = new Set(
        Array.isArray(stored.openClaudeOwnedTabs) ? stored.openClaudeOwnedTabs : [],
      )
    }
  } catch {
    // storage.session may be unavailable in older/custom builds.
  }
}

async function saveSessionState() {
  try {
    await chrome.storage.session?.set?.({
      openClaudeTabGroupId: sessionTabGroupId,
      openClaudeOwnedTabs: [...ownedTabs],
    })
  } catch {
    // Ignore storage failures.
  }
}

async function trackOwnedTab(tabId) {
  await loadSessionState()
  ownedTabs.add(tabId)
  if (chrome.tabs?.group && chrome.tabGroups) {
    try {
      let groupId = sessionTabGroupId
      if (groupId != null) {
        try {
          await chrome.tabGroups.get(groupId)
        } catch {
          groupId = null
          sessionTabGroupId = null
        }
      }
      groupId = await chrome.tabs.group(
        groupId != null ? { tabIds: [tabId], groupId } : { tabIds: [tabId] },
      )
      if (groupId != null) {
        sessionTabGroupId = groupId
        await chrome.tabGroups
          .update(groupId, { title: 'OpenClaude', color: 'blue' })
          .catch(() => {})
      }
    } catch (error) {
      log('failed to add tab to session group:', String(error?.message || error))
    }
  }
  await saveSessionState()
}

async function sessionGroupTabIds() {
  await loadSessionState()
  if (sessionTabGroupId == null) return []
  try {
    const tabs = await chrome.tabs.query({})
    return tabs
      .filter(tab => tab.groupId === sessionTabGroupId)
      .map(tab => tab.id)
      .filter(id => typeof id === 'number')
  } catch {
    return []
  }
}

async function cleanupEmptyGroup() {
  if (sessionTabGroupId == null) return
  const ids = await sessionGroupTabIds()
  if (ids.length === 0) sessionTabGroupId = null
}

async function closeEmptyOwnedTabs() {
  await loadSessionState()
  for (const tabId of [...ownedTabs]) {
    try {
      const tab = await chrome.tabs.get(tabId)
      const url = tab.url || tab.pendingUrl || ''
      const isEmpty =
        !url || url === 'about:blank' || url.startsWith('chrome://newtab')
      if (!isEmpty) continue
      await chrome.tabs.remove(tabId).catch(() => {})
      ownedTabs.delete(tabId)
    } catch {
      ownedTabs.delete(tabId)
    }
  }
  await cleanupEmptyGroup()
  await saveSessionState()
}

async function closeAllOwnedTabs() {
  await loadSessionState()
  const ids = [...ownedTabs]
  ownedTabs.clear()
  for (const tabId of ids) {
    await chrome.tabs.remove(tabId).catch(() => {})
  }
  await cleanupEmptyGroup()
  await saveSessionState()
}

async function loadShortcuts() {
  try {
    const stored = await chrome.storage.local.get({
      [SHORTCUT_STORAGE_KEY]: [],
    })
    return normalizeShortcuts(stored[SHORTCUT_STORAGE_KEY])
  } catch {
    return []
  }
}

async function loadPlans() {
  try {
    const stored = await chrome.storage.session?.get?.({
      openClaudePlans: {},
    })
    return stored?.openClaudePlans &&
      typeof stored.openClaudePlans === 'object' &&
      !Array.isArray(stored.openClaudePlans)
      ? stored.openClaudePlans
      : {}
  } catch {
    return {}
  }
}

async function savePlans(plans) {
  try {
    await chrome.storage.session?.set?.({ openClaudePlans: plans })
  } catch {
    // Ignore storage failures.
  }
}

async function clearSessionPlans() {
  try {
    await chrome.storage.session?.set?.({ openClaudePlans: {} })
  } catch {
    // Ignore storage failures.
  }
}

async function decodeImageToRgba(dataBase64, mimeType) {
  if (
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  ) {
    throw new Error('GIF frame decoding is not available in this browser')
  }
  const bytes = base64ToBytes(dataBase64)
  const bitmap = await createImageBitmap(
    new Blob([bytes], { type: mimeType || 'image/jpeg' }),
  )
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('GIF frame canvas is unavailable')
  context.drawImage(bitmap, 0, 0)
  const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height)
  const frame = {
    width: bitmap.width,
    height: bitmap.height,
    data: new Uint8ClampedArray(imageData.data),
  }
  bitmap.close?.()
  return frame
}

function appendGifFrame(recording, frame) {
  if (recording.frames.length >= MAX_GIF_FRAMES) {
    throw new Error(`GIF recording exceeds ${MAX_GIF_FRAMES} frames`)
  }
  if (Date.now() - recording.startedAt > MAX_GIF_DURATION_MS) {
    throw new Error('GIF recording exceeds the 60 second limit')
  }
  const frameBytes = frame.width * frame.height * 4
  if (recording.totalBytes + frameBytes > MAX_GIF_MEMORY_BYTES) {
    throw new Error('GIF recording memory limit reached')
  }
  if (
    recording.frames.length > 0 &&
    (recording.frames[0].width !== frame.width ||
      recording.frames[0].height !== frame.height)
  ) {
    throw new Error('GIF frame dimensions changed during recording')
  }
  recording.frames.push(frame)
  recording.totalBytes += frameBytes
}

function gifCaptureOptions(recording, overrides = {}) {
  return {
    format:
      overrides.format === 'png' || overrides.format === 'jpeg'
        ? overrides.format
        : recording.format,
    quality: overrides.quality ?? recording.quality,
    maxDimension: overrides.max_dimension ?? recording.maxDimension,
  }
}

function findRecording(params) {
  if (params.recording_id || params.recordingId) {
    const recording =
      gifRecordings.get(String(params.recording_id || params.recordingId)) ||
      null
    if (
      recording &&
      params.tabId != null &&
      recording.tabId !== Number(params.tabId)
    ) {
      return null
    }
    return recording
  }
  if (params.tabId != null) {
    const tabId = Number(params.tabId)
    const id = activeGifByTab.get(tabId)
    if (id && gifRecordings.has(id)) return gifRecordings.get(id)
    let latest = null
    for (const recording of gifRecordings.values()) {
      if (recording.tabId !== tabId) continue
      if (!latest || recording.startedAt >= latest.startedAt) latest = recording
    }
    return latest
  }
  let latest = null
  for (const recording of gifRecordings.values()) {
    if (!latest || recording.startedAt >= latest.startedAt) latest = recording
  }
  return latest
}

async function handleGifCreator(params) {
  const action = params.action
  if (action === 'start') {
    const tab = await resolveTab(params)
    await ensureSitePermission({
      origin: siteOrigin(tab.url),
      category: 'action',
      toolName: 'gif_creator',
      actionSummary: 'Record a GIF of this tab',
      params,
      planSensitive: true,
    })
    const id = String(params.recording_id || params.recordingId || `gif-${Date.now()}`)
    if (gifRecordings.has(id)) {
      throw new Error(`GIF recording already exists: ${id}`)
    }
    const requestedDelay = Number(params.frame_delay_ms ?? params.delay_ms)
    const recording = {
      id,
      tabId: tab.id,
      name: params.name || 'recording.gif',
      label: params.label || '',
      format: params.format === 'png' ? 'png' : 'jpeg',
      quality: params.quality,
      maxDimension: params.max_dimension,
      frameDelayMs:
        Number.isFinite(requestedDelay) && requestedDelay > 0
          ? Math.round(requestedDelay)
          : undefined,
      frames: [],
      startedAt: Date.now(),
      stopped: false,
      totalBytes: 0,
    }
    const shot = await cdp.captureGifFrame(tab.id, gifCaptureOptions(recording))
    appendGifFrame(recording, await decodeImageToRgba(shot.data, shot.mimeType))
    gifRecordings.set(id, recording)
    activeGifByTab.set(tab.id, id)
    return `GIF recording ${id} started for tab ${tab.id} (1 frame)`
  }
  if (action === 'add_frame') {
    const recording = findRecording(params)
    if (!recording) {
      throw new Error('No active GIF recording; call gif_creator with action "start" first')
    }
    if (recording.stopped) {
      throw new Error(`GIF recording ${recording.id} is stopped`)
    }
    const tab = await chrome.tabs.get(recording.tabId)
    await ensureSitePermission({
      origin: siteOrigin(tab.url),
      category: 'action',
      toolName: 'gif_creator',
      actionSummary: 'Capture another GIF frame',
      params,
      planSensitive: true,
    })
    const shot = await cdp.captureGifFrame(
      recording.tabId,
      gifCaptureOptions(recording, params),
    )
    appendGifFrame(recording, await decodeImageToRgba(shot.data, shot.mimeType))
    return `Added frame ${recording.frames.length} to GIF recording ${recording.id}`
  }
  if (action === 'stop') {
    const recording = findRecording(params)
    if (!recording) throw new Error('No active GIF recording')
    recording.stopped = true
    if (activeGifByTab.get(recording.tabId) === recording.id) {
      activeGifByTab.delete(recording.tabId)
    }
    return `Stopped GIF recording ${recording.id} with ${recording.frames.length} frames`
  }
  if (action === 'export') {
    const recording = findRecording(params)
    if (!recording) throw new Error('No GIF recording to export')
    if (recording.frames.length === 0) throw new Error('GIF recording has no frames')
    recording.stopped = true
    const bytes = encodeGif(recording.frames, {
      delayMs:
        Number(params.frame_delay_ms ?? params.delay_ms ?? recording.frameDelayMs ?? 500) ||
        500,
    })
    const downloadId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    pruneCompletedDownloads()
    const name = params.name || recording.name || 'recording.gif'
    completedDownloads.set(downloadId, {
      bytes,
      name,
      mimeType: 'image/gif',
      createdAt: Date.now(),
    })
    const labelSuffix = recording.label ? ` (${recording.label})` : ''
    return {
      content: [
        {
          type: 'text',
          text: `Exported GIF recording ${recording.id}${labelSuffix}: ${recording.frames.length} frames, ${bytes.length} bytes`,
        },
      ],
      download: {
        downloadId,
        size: bytes.length,
        name,
        mimeType: 'image/gif',
        chunks: Math.ceil(bytes.length / DOWNLOAD_CHUNK_SIZE),
      },
    }
  }
  throw new Error(`Unsupported gif_creator action: ${action}`)
}

function handleDownloadChunk(params) {
  const downloadId = String(params.downloadId || '')
  const entry = completedDownloads.get(downloadId)
  if (!entry) {
    throw new Error(`Download ${downloadId} not found or expired`)
  }
  const totalChunks = Math.ceil(entry.bytes.length / DOWNLOAD_CHUNK_SIZE)
  const index = Number(params.index)
  if (!Number.isInteger(index) || index < 0 || index >= totalChunks) {
    throw new Error(`Invalid download chunk index: ${params.index}`)
  }
  const start = index * DOWNLOAD_CHUNK_SIZE
  const chunk = entry.bytes.subarray(
    start,
    Math.min(entry.bytes.length, start + DOWNLOAD_CHUNK_SIZE),
  )
  return { content: [{ type: 'text', text: bytesToBase64(chunk) }] }
}

function normalizeUploadFiles(uploads) {
  if (!Array.isArray(uploads) || uploads.length === 0) {
    throw new Error('No uploaded files provided')
  }
  return uploads.map(item => {
    const uploadId = typeof item === 'string' ? item : item?.uploadId
    const entry = completedUploads.get(String(uploadId || ''))
    if (!entry) {
      throw new Error(`Upload ${uploadId} was not found or has expired`)
    }
    return {
      uploadId: String(uploadId),
      name: entry.name,
      mimeType:
        (typeof item === 'object' && item?.mimeType) ||
        entry.mime ||
        'application/octet-stream',
      dataBase64: bytesToBase64(entry.bytes),
    }
  })
}

async function fallbackUploadFiles(tab, params, files) {
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: (inputFiles, ref, coordinate) => {
      const list = inputFiles.map(file => {
        const binary = atob(String(file.dataBase64 || ''))
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index++) {
          bytes[index] = binary.charCodeAt(index)
        }
        return new File([bytes], file.name || 'upload.bin', {
          type: file.mimeType || 'application/octet-stream',
        })
      })
      let el = null
      if (ref) {
        el = document.querySelector(
          `[data-openclaude-ref="${String(ref).replace(/"/g, '')}"]`,
        )
      }
      if (!el && Array.isArray(coordinate)) {
        el = document.elementFromPoint(Number(coordinate[0]), Number(coordinate[1]))
      }
      if (!el) el = document.querySelector('input[type="file"]')
      if (!el) throw new Error('No file input or drop target found on the page')
      if (typeof DataTransfer !== 'function') {
        throw new Error('DataTransfer is not available on this page')
      }
      const dataTransfer = new DataTransfer()
      for (const file of list) dataTransfer.items.add(file)
      if (el instanceof HTMLInputElement && el.type === 'file') {
        if (el.disabled) throw new Error('File input is disabled')
        const descriptor = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'files',
        )
        if (descriptor && descriptor.set) descriptor.set.call(el, dataTransfer.files)
        else el.files = dataTransfer.files
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return { ok: true, files: el.files ? el.files.length : list.length }
      }
      for (const type of ['dragenter', 'dragover', 'drop']) {
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        )
      }
      return { ok: true, files: list.length }
    },
    args: [
      files.map(file => ({
        name: file.name,
        mimeType: file.mimeType,
        dataBase64: file.dataBase64,
      })),
      params.ref || null,
      Array.isArray(params.coordinate) ? params.coordinate : null,
    ],
  })
  const result = results?.[0]?.result
  if (!result?.ok) throw new Error(result?.error || 'File upload failed')
  return {
    content: [
      { type: 'text', text: `Uploaded ${result.files} file(s) to the page` },
    ],
  }
}

async function handleFileUpload(tab, params) {
  const uploads = Array.isArray(params.uploads)
    ? params.uploads
    : params.uploadId
      ? [{ uploadId: params.uploadId }]
      : []
  const files = normalizeUploadFiles(uploads)
  const result = await cdp.uploadFiles(tab.id, params, files)
  const finalResult =
    result == null ? await fallbackUploadFiles(tab, params, files) : result
  for (const file of files) completedUploads.delete(file.uploadId)
  return finalResult
}

async function handleBrowserBatch(params) {
  return replaySteps(params.calls, {
    maxSteps: MAX_BATCH_CALLS,
    continueOnError: Boolean(params.continueOnError ?? params.continue_on_error),
    rejectTools: ['browser_batch', 'shortcuts_execute', 'set_permission_mode'],
    executeStep: (tool, input) =>
      handleTool(tool, {
        ...input,
        tabId: input.tabId ?? params.tabId,
        permissionMode: params.permissionMode || permissionMode,
        securityPolicy: params.securityPolicy,
        clientTypeId: params.clientTypeId,
      }),
  })
}

async function handleShortcutsExecute(params) {
  const shortcutId = String(params.shortcut_id ?? params.shortcutId ?? '')
  if (!shortcutId) {
    throw new Error('shortcuts_execute requires shortcut_id')
  }
  const shortcuts = await loadShortcuts()
  const shortcut = shortcuts.find(item => item.id === shortcutId)
  if (!shortcut) {
    throw new Error(
      `Shortcut not found: ${shortcutId} (use shortcuts_list to see available shortcuts)`,
    )
  }
  if (shortcut.steps.length === 0) {
    throw new Error(`Shortcut ${shortcutId} has no steps`)
  }
  if (shortcut.steps.length > MAX_SHORTCUT_STEPS) {
    throw new Error(
      `Shortcut ${shortcutId} has too many steps (${shortcut.steps.length} > ${MAX_SHORTCUT_STEPS})`,
    )
  }
  return replaySteps(shortcut.steps, {
    maxSteps: MAX_SHORTCUT_STEPS,
    continueOnError: Boolean(params.continueOnError ?? params.continue_on_error),
    rejectTools: ['shortcuts_execute', 'browser_batch', 'set_permission_mode'],
    executeStep: (tool, input) =>
      handleTool(tool, {
        ...input,
        tabId: input.tabId ?? params.tabId,
        permissionMode: params.permissionMode || permissionMode,
        securityPolicy: params.securityPolicy,
        clientTypeId: params.clientTypeId,
      }),
  })
}

async function handleUpdatePlan(params) {
  if (typeof params.plan !== 'string') {
    throw new Error('update_plan requires plan text')
  }
  const tab =
    params.tabId != null
      ? await chrome.tabs.get(Number(params.tabId))
      : await activeTab()
  const plans = await loadPlans()
  const steps = Array.isArray(params.steps) ? params.steps : []
  plans[String(tab.id)] = {
    plan: params.plan,
    steps,
    updatedAt: Date.now(),
  }
  await savePlans(plans)
  return `Plan updated for tab ${tab.id} (${steps.length} steps)`
}

async function handleTabsContext(params) {
  await loadSessionState()
  let groupIds = new Set(await sessionGroupTabIds())
  const wantsCreate = params.createIfEmpty || params.create_if_empty
  if (wantsCreate && groupIds.size === 0) {
    if (permissionModeFor(params) === 'follow_a_plan') {
      await ensureSitePermission({
        origin: '',
        category: 'action',
        toolName: 'tabs_context_mcp',
        actionSummary: 'Create a session tab',
        params,
        planSensitive: true,
      })
    }
    const created = await chrome.tabs.create({})
    if (created?.id != null) {
      await trackOwnedTab(created.id)
      groupIds = new Set(await sessionGroupTabIds())
    }
  }
  const rawTabs = await chrome.tabs.query({})
  const readAccessByOrigin = new Map()
  const visibleTabs = []
  for (const tab of rawTabs) {
    const origin = siteOrigin(tab.url)
    if (!origin || origin === 'about:blank') {
      visibleTabs.push(tab)
      continue
    }
    let allowed = readAccessByOrigin.get(origin)
    if (allowed === undefined) {
      const risk = classifyChromeOrigin(origin, getSecurityConfig(params))
      if (risk.level === 'blocked') {
        allowed = false
      } else {
        try {
          await ensureSitePermission({
            origin,
            category: 'read',
            toolName: 'tabs_context_mcp',
            actionSummary: 'List browser tab metadata',
            params,
          })
          allowed = true
        } catch {
          allowed = false
        }
      }
      readAccessByOrigin.set(origin, allowed)
    }
    if (allowed) visibleTabs.push(tab)
  }
  return JSON.stringify({
    tabs: visibleTabs.map(tab => ({
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      active: tab.active,
      windowId: tab.windowId,
      owned: ownedTabs.has(tab.id),
      inSessionGroup: groupIds.has(tab.id),
    })),
    sessionGroup:
      sessionTabGroupId != null
        ? { id: sessionTabGroupId, title: 'OpenClaude' }
        : null,
  })
}

async function handleTabsClose(params) {
  await loadSessionState()
  const tabId = Number(params.tabId)
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error('tabs_close_mcp requires a tabId')
  }
  let tab
  try {
    tab = await chrome.tabs.get(tabId)
  } catch {
    throw new Error(`Tab ${tabId} not found`)
  }
  if (!ownedTabs.has(tabId)) {
    await ensureSitePermission({
      origin: siteOrigin(tab.url),
      category: 'action',
      toolName: 'tabs_close_mcp',
      actionSummary: 'Close browser tab',
      params,
    })
  }
  await chrome.tabs.remove(tabId)
  ownedTabs.delete(tabId)
  if (ownedTabs.size === 0) {
    sessionTabGroupId = null
  } else {
    await cleanupEmptyGroup()
  }
  await saveSessionState()
  return `Closed tab ${tabId}`
}

async function onNativeMessage(message) {
  if (!message || typeof message !== 'object') return
  switch (message.type) {
    case 'ping':
      nativePort?.postMessage({ type: 'pong', timestamp: Date.now() })
      return
    case 'get_status':
      nativePort?.postMessage({ type: 'status_response', native_host_version: '1.0.0' })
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
      handlePermissionResponse(message)
      return
    case 'reconnect':
      log('received reconnect request')
      reconnectNativeNow()
      return
    case 'session_reset':
      log('received session reset')
      clearSessionPermissionState()
      clearUploadState()
      clearDownloadState()
      clearGifState()
      void clearSessionPlans()
      void cdp.detachAll()
      void closeAllOwnedTabs()
      return
    case 'mcp_disconnected':
      clearSessionPermissionState()
      clearUploadState()
      clearDownloadState()
      clearGifState()
      void clearSessionPlans()
      void cdp.detachAll()
      void closeEmptyOwnedTabs()
      return
    case 'tool_request': {
      const { requestId, method, params } = message
      try {
        const result = await handleTool(method, params || {})
        const resultObject =
          result && typeof result === 'object' ? result : null
        const content =
          resultObject && Array.isArray(resultObject.content)
            ? resultObject.content
            : [{ type: 'text', text: String(result) }]
        nativePort?.postMessage({
          type: 'tool_response',
          requestId,
          content,
          ...(resultObject?.isError === true && { isError: true }),
          ...(resultObject?.download && { download: resultObject.download }),
        })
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

function siteOrigin(url) {
  return normalizeOrigin(url) || originFromUrl(url)
}

function normalizeOriginList(list) {
  if (!Array.isArray(list)) return []
  const normalized = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const value = normalizeOrigin(item) || item.trim().toLowerCase()
    if (value && !normalized.includes(value)) normalized.push(value)
  }
  return normalized
}

function getSecurityConfig(params = {}) {
  return normalizeSecurityConfig(params.securityPolicy)
}

function permissionModeFor(params = {}) {
  return params.permissionMode || permissionMode
}

function permissionDeniedError(origin, category, toolName, reason) {
  return new Error(
    `Site ${origin || 'this site'} is not allowed for ${category} access (${toolName}): ${reason}.`,
  )
}

function clearSessionPermissionState() {
  for (const pending of pendingPermissionRequests.values()) {
    clearTimeout(pending.timer)
    pending.resolve('deny')
  }
  pendingPermissionRequests.clear()
  for (const category of ['read', 'action']) {
    sessionPermissions[category].grants.clear()
    sessionPermissions[category].denies.clear()
  }
  sendSessionState()
}

function requestExtensionPermission(request) {
  if (!nativePort) return Promise.resolve('deny')
  const requestId = nextPermissionRequestId++
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingPermissionRequests.delete(requestId)
      resolve('deny')
    }, PERMISSION_REQUEST_TIMEOUT_MS)
    pendingPermissionRequests.set(requestId, { resolve, timer })
    try {
      nativePort.postMessage({
        type: 'permission_request',
        requestId,
        origin: request.origin,
        category: request.category,
        toolName: request.toolName,
        ...(request.risk && { risk: request.risk }),
        ...(request.actionSummary && { actionSummary: request.actionSummary }),
      })
    } catch {
      clearTimeout(timer)
      pendingPermissionRequests.delete(requestId)
      resolve('deny')
    }
  })
}

function handlePermissionResponse(message) {
  const pending = pendingPermissionRequests.get(message?.requestId)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingPermissionRequests.delete(message.requestId)
  const decision = String(message.decision || 'deny')
  const valid = [
    'allow_once',
    'allow_site_session',
    'allow_site_persistent',
    'deny',
    'deny_site_session',
  ]
  pending.resolve(valid.includes(decision) ? decision : 'deny')
}

async function persistOriginGrant(category, origin) {
  if (!origin) return
  const key = category === 'read' ? 'allowedOrigins' : 'allowedActionOrigins'
  const stored = await chrome.storage.local.get({ [key]: [] })
  const existing = normalizeOriginList(stored[key])
  if (existing.includes(origin)) return
  await chrome.storage.local.set({ [key]: [...existing, origin] })
}

/**
 * Enforces read/action site consent plus the local security policy. Returns
 * when allowed and throws a clear permission error when denied.
 */
async function ensureSitePermission({
  origin,
  category,
  toolName,
  actionSummary,
  params = {},
  planSensitive = false,
  sensitive = false,
}) {
  const normalizedOrigin = normalizeOrigin(origin) || ''
  const riskInfo = classifyChromeOrigin(normalizedOrigin, getSecurityConfig(params))
  if (riskInfo.level === 'blocked') {
    throw new Error(
      `Site ${normalizedOrigin || 'this site'} is blocked by OpenClaude in Chrome security policy (${riskInfo.reason || 'blocked origin'}).`,
    )
  }
  const mode = permissionModeFor(params)
  if (mode === 'skip_all_permission_checks') {
    if (sensitive) {
      throw new Error(
        'Sensitive fields require explicit confirmation and cannot be changed in full access mode',
      )
    }
    return
  }
  if (mode === 'skip_site_check' && !sensitive) return
  if (mode === 'follow_a_plan' && !planSensitive && !sensitive) return

  const stored = await chrome.storage.local.get({
    allowedOrigins: [],
    allowedActionOrigins: [],
    allowAll: false,
  })
  const persistentList =
    category === 'read' ? stored.allowedOrigins : stored.allowedActionOrigins
  const persistent = normalizeOriginList(persistentList)
  const state =
    category === 'read' ? sessionPermissions.read : sessionPermissions.action
  const highRiskAction = category === 'action' && riskInfo.level === 'high'
  const planPrompt = Boolean(planSensitive && mode === 'follow_a_plan')
  const oneTimeOnly = sensitive || highRiskAction || planPrompt

  if (normalizedOrigin && state.denies.has(normalizedOrigin)) {
    throw permissionDeniedError(
      normalizedOrigin,
      category,
      toolName,
      'denied for this session',
    )
  }
  if (!oneTimeOnly) {
    if (normalizedOrigin && state.grants.has(normalizedOrigin)) return
    if (category === 'read' && stored.allowAll === true) return
    if (normalizedOrigin && persistent.includes(normalizedOrigin)) return
  }

  const promptRisk = sensitive
    ? 'sensitive'
    : highRiskAction
      ? `high-risk:${riskInfo.category || 'configured'}`
      : planPrompt
        ? 'plan'
        : undefined
  const decision = await requestExtensionPermission({
    origin: normalizedOrigin,
    category,
    toolName,
    risk: promptRisk,
    actionSummary:
      actionSummary ||
      `${category === 'read' ? 'Read from' : 'Act on'} ${normalizedOrigin || 'browser'}`,
  })
  if (decision === 'deny_site_session') {
    if (normalizedOrigin) state.denies.add(normalizedOrigin)
    sendSessionState()
    throw permissionDeniedError(
      normalizedOrigin,
      category,
      toolName,
      'denied for this session',
    )
  }
  if (decision === 'deny') {
    throw permissionDeniedError(
      normalizedOrigin,
      category,
      toolName,
      'permission declined, timed out, or requires interactive approval (pre-approve the origin in extension options for non-interactive sessions)',
    )
  }
  if (decision === 'allow_site_session') {
    if (!oneTimeOnly && normalizedOrigin) {
      state.grants.add(normalizedOrigin)
      sendSessionState()
    }
    return
  }
  if (decision === 'allow_site_persistent') {
    if (!oneTimeOnly && normalizedOrigin) {
      await persistOriginGrant(category, normalizedOrigin)
    }
    return
  }
  return
}

function getToolPermissionDescriptor(method, params = {}) {
  if (method === 'computer') {
    const readActions = new Set(['screenshot', 'wait'])
    const action = String(params.action || 'action')
    return {
      category: readActions.has(action) ? 'read' : 'action',
      actionSummary: readActions.has(action)
        ? `Computer ${action}`
        : `Perform ${action} on page`,
    }
  }
  switch (method) {
    case 'read_page':
      return { category: 'read', actionSummary: 'Read page content' }
    case 'get_page_text':
      return { category: 'read', actionSummary: 'Read page text' }
    case 'find':
      return { category: 'read', actionSummary: 'Find page elements' }
    case 'read_console_messages':
      return { category: 'read', actionSummary: 'Read page console' }
    case 'read_network_requests':
      return { category: 'read', actionSummary: 'Read page network requests' }
    case 'form_input':
      return { category: 'action', actionSummary: 'Fill page form fields' }
    case 'file_upload':
      return { category: 'action', actionSummary: 'Upload a file to the page' }
    case 'javascript_tool':
      return { category: 'action', actionSummary: 'Run JavaScript on page' }
    default:
      return { category: 'read', actionSummary: `Use ${method}` }
  }
}

async function ensurePageToolPermission(tab, method, params = {}) {
  const descriptor = getToolPermissionDescriptor(method, params)
  await ensureSitePermission({
    origin: siteOrigin(tab.url),
    category: descriptor.category,
    toolName: method,
    actionSummary: descriptor.actionSummary,
    params,
  })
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
      const code = String(source ?? '')
      const expression = code.trim().replace(/;+\s*$/, '')
      let compiled
      try {
        compiled = Function(`return (${expression}\n)`)
      } catch (error) {
        if (error?.name !== 'SyntaxError') throw error
        compiled = Function(code)
      }
      // Execute only after compilation succeeds so a runtime SyntaxError
      // thrown by the script itself is never re-run as statement source.
      const result = compiled()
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

function sanitizeToolParams(params = {}) {
  const sanitized = { ...params }
  delete sanitized.__sensitiveApproved
  delete sanitized.confirm_sensitive
  if (Array.isArray(sanitized.fields)) {
    sanitized.fields = sanitized.fields.map(field => {
      if (!field || typeof field !== 'object') return field
      const copy = { ...field }
      delete copy.__sensitiveApproved
      delete copy.confirm_sensitive
      return copy
    })
  }
  return sanitized
}

async function detectSensitiveTarget(tabId, method, params) {
  try {
    if (method === 'form_input') {
      return Boolean(await cdp.hasSensitiveFormTarget(tabId, params))
    }
    if (method === 'computer' && params.action === 'type') {
      return Boolean(await cdp.isSensitiveTarget(tabId, params))
    }
  } catch {
    // Fall back to the page scripts' own sensitive-field guards.
  }
  return false
}

function isSensitiveGuardError(error) {
  const message = String(error?.message || error).toLowerCase()
  return (
    message.includes('sensitive field requires explicit confirmation') ||
    message.includes('sensitive fields require explicit confirmation')
  )
}

async function runPageToolFallback(tabId, method, params) {
  try {
    return await pageTool(tabId, method, params)
  } catch (error) {
    if (
      !isSensitiveGuardError(error) ||
      (method !== 'form_input' &&
        !(method === 'computer' && params.action === 'type'))
    ) {
      throw error
    }
    const tab = await chrome.tabs.get(tabId)
    await ensureSitePermission({
      origin: siteOrigin(tab.url),
      category: 'action',
      toolName: method,
      actionSummary:
        method === 'form_input'
          ? 'Fill a sensitive form field'
          : 'Type into a sensitive field',
      params,
      sensitive: true,
    })
    return pageTool(tabId, method, { ...params, __sensitiveApproved: true })
  }
}

async function handleTool(method, rawParams) {
  const params = sanitizeToolParams(rawParams)
  if (PAGE_TOOLS.has(method)) {
    const tab = await resolveTab(params)
    let toolParams = params
    const sensitive = await detectSensitiveTarget(tab.id, method, toolParams)
    if (sensitive) {
      await ensureSitePermission({
        origin: siteOrigin(tab.url),
        category: 'action',
        toolName: method,
        actionSummary:
          method === 'form_input'
            ? 'Fill a sensitive form field'
            : 'Type into a sensitive field',
        params: toolParams,
        sensitive: true,
      })
      toolParams = { ...toolParams, __sensitiveApproved: true }
    } else {
      await ensurePageToolPermission(tab, method, toolParams)
    }
    if (method === 'javascript_tool') {
      return executeJavascript(tab.id, toolParams.text)
    }
    if (method === 'file_upload') {
      return handleFileUpload(tab, toolParams)
    }
    if (method === 'computer' && (toolParams.action === 'screenshot' || toolParams.action === 'zoom')) {
      try {
        const result = await cdp.handlePageTool(tab.id, method, toolParams)
        if (result != null) return result
      } catch (error) {
        if (toolParams.action === 'zoom') throw error
        log('CDP screenshot failed, falling back:', String(error))
      }
      if (toolParams.action === 'zoom') {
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
    let cdpResult
    try {
      cdpResult = await cdp.handlePageTool(tab.id, method, toolParams)
    } catch (error) {
      if (
        !isSensitiveGuardError(error) ||
        (method !== 'form_input' &&
          !(method === 'computer' && toolParams.action === 'type'))
      ) {
        throw error
      }
      const currentTab = await chrome.tabs.get(tab.id)
      await ensureSitePermission({
        origin: siteOrigin(currentTab.url),
        category: 'action',
        toolName: method,
        actionSummary:
          method === 'form_input'
            ? 'Fill a sensitive form field'
            : 'Type into a sensitive field',
        params: toolParams,
        sensitive: true,
      })
      toolParams = { ...toolParams, __sensitiveApproved: true }
      cdpResult = await cdp.handlePageTool(tab.id, method, toolParams)
    }
    if (cdpResult != null) return cdpResult
    return runPageToolFallback(tab.id, method, toolParams)
  }

  switch (method) {
    case 'tabs_context_mcp':
      return handleTabsContext(params)
    case 'tabs_close_mcp':
      return handleTabsClose(params)
    case 'browser_batch':
      return handleBrowserBatch(params)
    case 'shortcuts_list':
      return formatShortcutList(await loadShortcuts())
    case 'shortcuts_execute':
      return handleShortcutsExecute(params)
    case 'update_plan':
      return handleUpdatePlan(params)
    case 'gif_creator':
      return handleGifCreator(params)
    case 'get_download_chunk':
      return handleDownloadChunk(params)
    case 'tabs_create_mcp': {
      let targetOrigin = ''
      if (params.url) {
        try {
          targetOrigin = siteOrigin(new URL(String(params.url)).origin)
        } catch {
          // Non-URL schemes have no origin and cannot be allowed for actions.
        }
      }
      if (params.url || permissionModeFor(params) === 'follow_a_plan') {
        await ensureSitePermission({
          origin: targetOrigin,
          category: 'action',
          toolName: 'tabs_create_mcp',
          actionSummary: params.url ? 'Open a new browser tab' : 'Create a new tab',
          params,
          planSensitive: true,
        })
      }
      const tab = await chrome.tabs.create(params.url ? { url: params.url } : {})
      if (tab?.id != null) {
        await trackOwnedTab(tab.id)
      }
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
      let targetOrigin = siteOrigin(tab.url)
      if (action === 'goto') {
        try {
          targetOrigin = siteOrigin(
            new URL(String(params.url), tab.url || undefined).origin,
          )
        } catch {
          // Non-URL schemes have no origin and cannot be allowed for actions.
          targetOrigin = ''
        }
      }
      await ensureSitePermission({
        origin: targetOrigin,
        category: 'action',
        toolName: 'navigate',
        actionSummary: `Navigate tab (${action})`,
        params,
      })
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
      sendSessionState()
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) return false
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
    const manifest = chrome.runtime.getManifest?.() || {}
    sendResponse({
      connected: Boolean(nativePort),
      extensionVersion: manifest.version || '0.0.0',
      protocolVersion: PROTOCOL_VERSION,
      permissionMode,
      sessionGrants: sessionStateSnapshot().sessionGrants,
      sessionDenies: sessionStateSnapshot().sessionDenies,
      permissions: Array.isArray(manifest.permissions)
        ? manifest.permissions
        : [],
    })
    return true
  }
  if (message?.type === 'openclaude_reconnect') {
    reconnectNativeNow()
    sendResponse({ ok: true, connected: Boolean(nativePort) })
    return true
  }
  return false
})
