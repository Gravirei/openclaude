// MV3 service worker: native messaging bridge + tool dispatcher.

const NATIVE_HOST = 'com.openclaude.browser_extension'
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

function log(...args) {
  console.log('[OpenClaude in Chrome]', ...args)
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

async function onNativeMessage(message) {
  if (!message || typeof message !== 'object') return
  switch (message.type) {
    case 'ping':
      nativePort?.postMessage({ type: 'pong', timestamp: Date.now() })
      return
    case 'get_status':
      nativePort?.postMessage({ type: 'status_response', native_host_version: '0.1.0' })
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
    return params.action !== 'screenshot' && params.action !== 'wait'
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
    if (
      method === 'computer' &&
      params.action === 'screenshot'
    ) {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: 'png',
      })
      return {
        content: [
          {
            type: 'image',
            data: String(dataUrl).replace(/^data:image\/png;base64,/, ''),
            mimeType: 'image/png',
          },
        ],
      }
    }
    if (method === 'javascript_tool') {
      return executeJavascript(tab.id, params.text)
    }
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
      if (!params.url) throw new Error('navigate requires a url')
      let targetOrigin = ''
      try {
        targetOrigin = new URL(String(params.url), tab.url || undefined).origin
      } catch {
        // Non-URL schemes have no origin and cannot be allowed for actions.
      }
      await assertActionAllowed(
        targetOrigin,
        params.permissionMode || permissionMode,
      )
      await chrome.tabs.update(tab.id, { url: String(params.url) })
      return `Navigated tab ${tab.id} to ${params.url}`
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
