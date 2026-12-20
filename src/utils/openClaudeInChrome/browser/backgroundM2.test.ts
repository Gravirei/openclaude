import { beforeAll, describe, expect, test } from 'bun:test'

type NativeMessage = Record<string, unknown>
type Listener = (...args: never[]) => unknown

type FakeTab = {
  id: number
  title: string
  url: string
  active: boolean
  windowId: number
  groupId?: number
}

const localStore: Record<string, unknown> = {
  allowedOrigins: [],
  allowAll: false,
  allowedActionOrigins: [],
  openClaudeShortcuts: [],
  openClaudeDeviceId: 'test-device',
}
const sessionStore: Record<string, unknown> = {}
const tabs = new Map<number, FakeTab>()
const groups = new Map<number, { id: number; title: string; color: string }>()
const posted: NativeMessage[] = []
const toolResponses = new Map<number, (message: NativeMessage) => void>()
const uploadResults = new Map<string, (message: NativeMessage) => void>()
let portListener: ((message: NativeMessage) => void) | null = null
let requestCounter = 1
let nextTabId = 1
let nextGroupId = 1
let pageMessageHandler: (message: NativeMessage) => unknown = () => ({
  ok: true,
  result: 'fallback-result',
})

function makeStorage(store: Record<string, unknown>) {
  return {
    get: async (defaults: Record<string, unknown>) => {
      const result: Record<string, unknown> = { ...defaults }
      for (const key of Object.keys(defaults)) {
        if (key in store) result[key] = store[key]
      }
      return result
    },
    set: async (values: Record<string, unknown>) => {
      Object.assign(store, values)
    },
  }
}

const port = {
  onMessage: {
    addListener: (listener: (message: NativeMessage) => void) => {
      portListener = listener
    },
  },
  onDisconnect: { addListener: (_listener: Listener) => {} },
  postMessage: (message: NativeMessage) => {
    posted.push(message)
    if (message.type === 'tool_response' && typeof message.requestId === 'number') {
      const resolve = toolResponses.get(message.requestId)
      toolResponses.delete(message.requestId)
      resolve?.(message)
    }
    if (message.type === 'upload_result' && typeof message.uploadId === 'string') {
      const resolve = uploadResults.get(message.uploadId)
      uploadResults.delete(message.uploadId)
      resolve?.(message)
    }
  },
}

const listeners: Record<string, Listener[]> = {
  updated: [],
  removed: [],
  debugEvent: [],
  debugDetach: [],
  runtimeMessage: [],
}

let debuggerAttach: () => Promise<void> = async () => {
  throw new Error('debugger attach disabled in test')
}
let debuggerSendCommand: (
  source: unknown,
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>> = async () => {
  throw new Error('debugger disabled in test')
}

const fakeChrome = {
  storage: {
    local: makeStorage(localStore),
    session: makeStorage(sessionStore),
  },
  runtime: {
    connectNative: () => port,
    getManifest: () => ({ version: '0.2.0' }),
    lastError: undefined as { message?: string } | undefined,
    onMessage: {
      addListener: (listener: Listener) => listeners.runtimeMessage.push(listener),
    },
  },
  tabs: {
    query: async (queryInfo: Record<string, unknown> = {}) => {
      let result = [...tabs.values()]
      if (queryInfo.active === true) result = result.filter(tab => tab.active)
      if (queryInfo.currentWindow === true) result = result.slice(0, 1)
      return result.map(tab => ({ ...tab }))
    },
    get: async (tabId: number) => {
      const tab = tabs.get(tabId)
      if (!tab) throw new Error(`No tab with id ${tabId}`)
      return { ...tab }
    },
    create: async (props: { url?: string } = {}) => {
      const tab: FakeTab = {
        id: nextTabId++,
        title: '',
        url: props.url || 'about:blank',
        active: false,
        windowId: 1,
      }
      tabs.set(tab.id, tab)
      return { ...tab }
    },
    remove: async (tabId: number) => {
      tabs.delete(tabId)
      for (const [groupId, group] of [...groups]) {
        const stillReferenced = [...tabs.values()].some(tab => tab.groupId === groupId)
        if (!stillReferenced) {
          groups.delete(groupId)
          void group
        }
      }
    },
    update: async (tabId: number, props: { url?: string }) => {
      const tab = tabs.get(tabId)
      if (!tab) throw new Error(`No tab with id ${tabId}`)
      if (props.url) tab.url = props.url
      for (const listener of listeners.updated) {
        ;(listener as (id: number, change: { status: string }) => void)(tabId, {
          status: 'complete',
        })
      }
      return { ...tab }
    },
    goBack: async () => {},
    goForward: async () => {},
    reload: async () => {},
    group: async (options: { tabIds: number[]; groupId?: number }) => {
      const groupId = options.groupId ?? nextGroupId++
      if (!groups.has(groupId)) groups.set(groupId, { id: groupId, title: '', color: '' })
      for (const tabId of options.tabIds) {
        const tab = tabs.get(tabId)
        if (tab) tab.groupId = groupId
      }
      return groupId
    },
    sendMessage: async (_tabId: number, message: NativeMessage) => {
      return pageMessageHandler(message)
    },
    captureVisibleTab: async () => 'data:image/png;base64,AAAA',
    onUpdated: {
      addListener: (listener: Listener) => listeners.updated.push(listener),
      removeListener: (listener: Listener) => {
        const index = listeners.updated.indexOf(listener)
        if (index >= 0) listeners.updated.splice(index, 1)
      },
    },
    onRemoved: {
      addListener: (listener: Listener) => listeners.removed.push(listener),
    },
  },
  tabGroups: {
    get: async (groupId: number) => {
      const group = groups.get(groupId)
      if (!group) throw new Error(`No group with id ${groupId}`)
      return { ...group }
    },
    update: async (groupId: number, props: { title?: string; color?: string }) => {
      const group = groups.get(groupId)
      if (!group) throw new Error(`No group with id ${groupId}`)
      Object.assign(group, props)
      return { ...group }
    },
  },
  scripting: {
    executeScript: async (config: { world?: string; args?: unknown[]; files?: string[] }) => {
      if (config.world === 'MAIN' && config.args && config.args.length === 3) {
        return [{ result: { ok: true, files: (config.args[0] as unknown[]).length } }]
      }
      if (config.files) return [{ result: undefined }]
      return [{ result: true }]
    },
  },
  debugger: {
    attach: async () => debuggerAttach(),
    detach: async () => {},
    sendCommand: async (
      source: unknown,
      method: string,
      params?: Record<string, unknown>,
    ) => debuggerSendCommand(source, method, params),
    onEvent: {
      addListener: (listener: Listener) => listeners.debugEvent.push(listener),
    },
    onDetach: {
      addListener: (listener: Listener) => listeners.debugDetach.push(listener),
    },
  },
  windows: {
    update: async () => {},
  },
}

function emit(message: NativeMessage): void {
  if (!portListener) throw new Error('native port listener not registered')
  portListener(message)
}

async function callTool(
  method: string,
  params: Record<string, unknown> = {},
): Promise<NativeMessage> {
  const requestId = requestCounter++
  const promise = new Promise<NativeMessage>(resolve => {
    toolResponses.set(requestId, resolve)
  })
  emit({ type: 'tool_request', requestId, method, params })
  return promise
}

function responseText(message: NativeMessage): string {
  const content = message.content as Array<{ type?: string; text?: string }> | undefined
  return (content || []).map(block => block.text || '').join('\n')
}

async function uploadFile(uploadId: string, name: string, data: Buffer): Promise<NativeMessage> {
  const resultPromise = new Promise<NativeMessage>(resolve => {
    uploadResults.set(uploadId, resolve)
  })
  emit({
    type: 'upload_begin',
    uploadId,
    name,
    mime: 'text/plain',
    size: data.length,
    sha256: new Bun.CryptoHasher('sha256').update(data).digest('hex'),
  })
  emit({
    type: 'upload_chunk',
    uploadId,
    index: 0,
    dataBase64: data.toString('base64'),
  })
  emit({ type: 'upload_complete', uploadId })
  return resultPromise
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('extension background M2 integration', () => {
  beforeAll(async () => {
    ;(globalThis as unknown as { chrome: unknown }).chrome = fakeChrome
    await import('../../../../extension/openclaude-chrome/background.js')
    await flush()
  })

  test('tracks owned tabs, session group, plans, and closes them on session_reset', async () => {
    localStore.allowedActionOrigins = []
    localStore.allowedOrigins = []
    localStore.allowAll = false

    const created = await callTool('tabs_create_mcp', {
      url: 'https://example.test/',
      permissionMode: 'skip_all_permission_checks',
    })
    expect(responseText(created)).toContain('Created tab')
    const createdTab = [...tabs.values()].find(tab => tab.url === 'https://example.test/')
    expect(createdTab).toBeDefined()
    expect(createdTab?.groupId).toBeDefined()
    expect(groups.get(createdTab!.groupId!)?.title).toBe('OpenClaude')

    const context = await callTool('tabs_context_mcp', {})
    const parsed = JSON.parse(responseText(context)) as {
      tabs: Array<Record<string, unknown>>
      sessionGroup: Record<string, unknown> | null
    }
    expect(parsed.sessionGroup).toMatchObject({ title: 'OpenClaude' })
    expect(
      parsed.tabs.find(tab => tab.tabId === createdTab!.id),
    ).toMatchObject({ owned: true, inSessionGroup: true })

    const plan = await callTool('update_plan', {
      tabId: createdTab!.id,
      plan: 'Do the thing',
      steps: ['one', { step: 'two', status: 'pending' }],
    })
    expect(responseText(plan)).toContain('Plan updated')
    const plans = sessionStore.openClaudePlans as Record<string, unknown>
    expect(plans[String(createdTab!.id)]).toMatchObject({
      plan: 'Do the thing',
      steps: ['one', { step: 'two', status: 'pending' }],
    })

    const closePrompt = await callTool('tabs_close_mcp', { tabId: createdTab!.id })
    expect(closePrompt.isError).toBeUndefined()
    expect(tabs.has(createdTab!.id)).toBe(false)

    // Non-owned tabs need interactive consent in ask mode.
    const userTab = await fakeChrome.tabs.create({ url: 'https://user.test/' })
    const denied = await callTool('tabs_close_mcp', { tabId: userTab.id })
    expect(denied.isError).toBe(true)
    expect(responseText(denied)).toContain('blocked')
    localStore.allowedActionOrigins = ['https://user.test']
    const allowed = await callTool('tabs_close_mcp', { tabId: userTab.id })
    expect(allowed.isError).toBeUndefined()
    localStore.allowedActionOrigins = []

    // createIfEmpty creates and groups a session tab.
    const empty = await callTool('tabs_context_mcp', { createIfEmpty: true })
    const emptyParsed = JSON.parse(responseText(empty)) as {
      tabs: Array<Record<string, unknown>>
    }
    expect(emptyParsed.tabs.some(tab => tab.owned === true)).toBe(true)

    // Empty owned tabs close on disconnect; navigated owned tabs survive.
    const emptyTab = [...tabs.values()].find(tab => tab.url === 'about:blank')
    expect(emptyTab).toBeDefined()
    const filledTab = [...tabs.values()].find(tab => tab.url === 'https://example.test/')
    expect(filledTab).toBeUndefined()
    const kept = await fakeChrome.tabs.create({ url: 'https://example.test/' })
    // Create through the tool so it is owned.
    const keptCreated = await callTool('tabs_create_mcp', {
      url: 'https://example.test/',
      permissionMode: 'skip_all_permission_checks',
    })
    expect(responseText(keptCreated)).toContain('Created tab')
    const keptTab = [...tabs.values()].find(
      tab => tab.id !== kept.id && tab.url === 'https://example.test/',
    )
    expect(keptTab).toBeDefined()

    emit({ type: 'mcp_disconnected' })
    await flush()
    await flush()
    expect(tabs.has(emptyTab!.id)).toBe(false)
    expect(tabs.has(keptTab!.id)).toBe(true)

    emit({ type: 'session_reset' })
    await flush()
    await flush()
    expect(tabs.has(keptTab!.id)).toBe(false)
    expect(sessionStore.openClaudePlans).toEqual({})
  })

  test('runs browser_batch and shortcuts through the dispatcher with permission checks', async () => {
    localStore.allowedActionOrigins = []
    localStore.allowedOrigins = ['https://batch.test']
    tabs.set(501, {
      id: 501,
      title: 'Batch',
      url: 'https://batch.test/page',
      active: true,
      windowId: 1,
    })

    const batch = await callTool('browser_batch', {
      tabId: 501,
      calls: [
        { tool: 'get_page_text', input: {} },
        { tool: 'tabs_context_mcp', input: {} },
        { tool: 'navigate', input: { action: 'goto', url: 'https://blocked.test/' } },
        { tool: 'get_page_text', input: {} },
      ],
      permissionMode: 'ask',
    })
    expect(batch.isError).toBe(true)
    const text = responseText(batch)
    expect(text).toContain('fallback-result')
    expect(text).toContain('Step 3 (navigate) failed')
    expect(text).not.toContain('Step 4')

    const continueBatch = await callTool('browser_batch', {
      continueOnError: true,
      calls: [
        { tool: 'navigate', input: { action: 'goto', url: 'https://blocked.test/' } },
        { tool: 'get_page_text', input: { tabId: 501 } },
      ],
      tabId: 501,
    })
    expect(responseText(continueBatch)).toContain('fallback-result')

    const nested = await callTool('browser_batch', {
      calls: [{ tool: 'browser_batch', input: { calls: [] } }],
    })
    expect(nested.isError).toBe(true)
    expect(responseText(nested)).toContain('not allowed')

    const nestedShortcut = await callTool('browser_batch', {
      calls: [
        { tool: 'shortcuts_execute', input: { shortcut_id: 'anything' } },
      ],
    })
    expect(nestedShortcut.isError).toBe(true)
    expect(responseText(nestedShortcut)).toContain('not allowed')

    // Inner step inputs cannot escalate the outer permission mode.
    const escalation = await callTool('browser_batch', {
      tabId: 501,
      calls: [
        {
          tool: 'navigate',
          input: {
            action: 'goto',
            url: 'https://blocked.test/next',
            permissionMode: 'skip_all_permission_checks',
          },
        },
      ],
      permissionMode: 'ask',
    })
    expect(escalation.isError).toBe(true)
    expect(tabs.get(501)?.url).toBe('https://batch.test/page')

    localStore.openClaudeShortcuts = [
      {
        id: 'read',
        name: 'Read',
        description: '',
        steps: [{ tool: 'get_page_text', input: {} }],
      },
      {
        id: 'denied',
        name: 'Denied',
        description: '',
        steps: [
          {
            tool: 'navigate',
            input: {
              action: 'goto',
              url: 'https://blocked.test/',
              permissionMode: 'skip_all_permission_checks',
            },
          },
        ],
      },
      {
        id: 'cycle',
        name: 'Cycle',
        description: '',
        steps: [{ tool: 'browser_batch', input: { calls: [] } }],
      },
    ]
    const listed = await callTool('shortcuts_list', {})
    const listedJson = JSON.parse(responseText(listed)) as {
      shortcuts: Array<Record<string, unknown>>
    }
    expect(listedJson.shortcuts.map(item => item.id)).toEqual([
      'read',
      'denied',
      'cycle',
    ])

    const ran = await callTool('shortcuts_execute', {
      shortcut_id: 'read',
      tabId: 501,
    })
    expect(ran.isError).toBeUndefined()
    expect(responseText(ran)).toContain('fallback-result')

    const shortcutDenied = await callTool('shortcuts_execute', {
      shortcut_id: 'denied',
      tabId: 501,
    })
    expect(shortcutDenied.isError).toBe(true)
    expect(responseText(shortcutDenied)).toContain('Step 1 (navigate) failed')
    expect(responseText(shortcutDenied)).toContain('blocked')
    expect(tabs.get(501)?.url).toBe('https://batch.test/page')

    const shortcutCycle = await callTool('shortcuts_execute', {
      shortcut_id: 'cycle',
      tabId: 501,
    })
    expect(shortcutCycle.isError).toBe(true)
    expect(responseText(shortcutCycle)).toContain('not allowed')
    localStore.openClaudeShortcuts = []
  })

  test('form_input fallback, uploads, and missing upload errors', async () => {
    localStore.allowedOrigins = ['https://form.test']
    localStore.allowAll = false
    tabs.set(601, {
      id: 601,
      title: 'Form',
      url: 'https://form.test/form',
      active: true,
      windowId: 1,
    })

    pageMessageHandler = () => ({
      ok: false,
      error: 'form_input requires ref+value or fields',
    })
    const missing = await callTool('form_input', {
      tabId: 601,
      ref: 'e1',
      permissionMode: 'skip_all_permission_checks',
    })
    expect(missing.isError).toBe(true)
    expect(responseText(missing)).toContain('form_input requires')

    pageMessageHandler = message => ({
      ok: true,
      result: `form:${String((message.params as { value?: unknown })?.value)}`,
    })
    const fallback = await callTool('form_input', {
      tabId: 601,
      ref: 'e1',
      value: 'hello',
      permissionMode: 'skip_all_permission_checks',
    })
    expect(responseText(fallback)).toContain('form:hello')

    pageMessageHandler = () => ({ ok: true, result: 'page-result' })

    const uploadResult = await uploadFile('up-1', 'notes.txt', Buffer.from('hello'))
    expect(uploadResult.ok).toBe(true)
    const uploaded = await callTool('file_upload', {
      tabId: 601,
      ref: 'e2',
      uploads: [{ uploadId: 'up-1', name: 'notes.txt', mimeType: 'text/plain' }],
      permissionMode: 'skip_all_permission_checks',
    })
    expect(uploaded.isError).toBeUndefined()
    expect(responseText(uploaded)).toContain('Uploaded 1 file(s)')

    // Uploads are consumed once.
    const reused = await callTool('file_upload', {
      tabId: 601,
      uploads: ['up-1'],
      permissionMode: 'skip_all_permission_checks',
    })
    expect(reused.isError).toBe(true)
    expect(responseText(reused)).toContain('was not found')

    const badChunk = await uploadFile('up-bad', 'bad.bin', Buffer.from('abc'))
    expect(badChunk.ok).toBe(true)
    const missingChunk = await callTool('file_upload', {
      tabId: 601,
      uploads: ['missing'],
    })
    expect(missingChunk.isError).toBe(true)
  })

  test('gif_creator enforces site consent on add_frame and stays scoped to its tab', async () => {
    localStore.allowedOrigins = ['https://gif.test']
    localStore.allowedActionOrigins = ['https://gif.test']
    localStore.allowAll = false
    tabs.set(701, {
      id: 701,
      title: 'Gif',
      url: 'https://gif.test/one',
      active: true,
      windowId: 1,
    })
    tabs.set(702, {
      id: 702,
      title: 'Other',
      url: 'https://gif.test/two',
      active: false,
      windowId: 1,
    })

    debuggerAttach = async () => {}
    debuggerSendCommand = async (_source, method) => {
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientWidth: 10, clientHeight: 10, pageX: 0, pageY: 0 },
          cssContentSize: { width: 10, height: 10 },
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('fake-frame').toString('base64') }
      }
      return {}
    }
    const globals = globalThis as unknown as {
      createImageBitmap?: unknown
      OffscreenCanvas?: unknown
    }
    const previousCreateImageBitmap = globals.createImageBitmap
    const previousOffscreenCanvas = globals.OffscreenCanvas
    globals.createImageBitmap = async () => ({
      width: 2,
      height: 2,
      close: () => {},
    })
    globals.OffscreenCanvas = class {
      getContext() {
        return {
          drawImage: () => {},
          getImageData: () => ({
            data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
          }),
        }
      }
    }
    try {
      const start = await callTool('gif_creator', {
        action: 'start',
        tabId: 701,
        recording_id: 'g1',
        frame_delay_ms: 120,
        permissionMode: 'ask',
      })
      expect(start.isError).toBeUndefined()
      expect(responseText(start)).toContain('g1 started')

      // Cross-tab selection must not fall back to another tab's recording.
      const wrongTabFrame = await callTool('gif_creator', {
        action: 'add_frame',
        tabId: 702,
        permissionMode: 'skip_all_permission_checks',
      })
      expect(wrongTabFrame.isError).toBe(true)
      expect(responseText(wrongTabFrame)).toContain('No active GIF recording')
      const wrongTabStop = await callTool('gif_creator', {
        action: 'stop',
        tabId: 702,
      })
      expect(wrongTabStop.isError).toBe(true)
      expect(responseText(wrongTabStop)).toContain('No active GIF recording')

      // Navigating the recorded tab away from an allowed origin blocks capture.
      tabs.get(701)!.url = 'https://evil.test/blocked'
      const blockedFrame = await callTool('gif_creator', {
        action: 'add_frame',
        tabId: 701,
        permissionMode: 'ask',
      })
      expect(blockedFrame.isError).toBe(true)
      expect(responseText(blockedFrame)).toContain('not allowed')

      tabs.get(701)!.url = 'https://gif.test/one'
      const added = await callTool('gif_creator', {
        action: 'add_frame',
        tabId: 701,
        permissionMode: 'skip_all_permission_checks',
      })
      expect(added.isError).toBeUndefined()
      expect(responseText(added)).toContain('Added frame 2')
      const stopped = await callTool('gif_creator', {
        action: 'stop',
        tabId: 701,
      })
      expect(responseText(stopped)).toContain('Stopped GIF recording g1 with 2 frames')
    } finally {
      globals.createImageBitmap = previousCreateImageBitmap
      globals.OffscreenCanvas = previousOffscreenCanvas
      debuggerAttach = async () => {
        throw new Error('debugger attach disabled in test')
      }
      debuggerSendCommand = async () => {
        throw new Error('debugger disabled in test')
      }
      emit({ type: 'session_reset' })
      await flush()
    }
  })
})
