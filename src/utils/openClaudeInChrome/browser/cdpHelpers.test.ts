import { afterEach, describe, expect, test } from 'bun:test'
import {
  CdpManager,
  assignRefsToNodes,
  boundsFromBoxModel,
  buildAxSnapshot,
  buildKeyEvents,
  buildMouseClickSequence,
  buildScrollDelta,
  centerOfBounds,
  collectSubtreeNodeIds,
  filterConsoleEntries,
  filterNetworkEntries,
  pageClipFromBounds,
  parseKeyCombo,
  rankAxMatches,
  redactHeaders,
  viewportClipFromMetrics,
  viewportPointFromScreenshot,
} from '../../../../extension/openclaude-chrome/cdp.js'

const quads = {
  101: [10, 20, 110, 20, 110, 60, 10, 60],
  102: [10, 20, 110, 20, 110, 60, 10, 60],
  103: [130, 24, 260, 24, 260, 52, 130, 52],
  104: [300, 20, 360, 20, 360, 44, 300, 44],
}

const axNodes = [
  {
    nodeId: '1',
    role: { value: 'RootWebArea' },
    name: { value: 'Test Page' },
    childIds: ['2', '3', '6'],
    backendDOMNodeId: 1,
  },
  {
    nodeId: '2',
    role: { value: 'button' },
    name: { value: 'Submit' },
    childIds: ['4'],
    backendDOMNodeId: 101,
  },
  {
    nodeId: '4',
    role: { value: 'StaticText' },
    name: { value: 'Submit' },
    backendDOMNodeId: 102,
  },
  {
    nodeId: '3',
    role: { value: 'textbox' },
    name: { value: 'Email' },
    value: { value: 'a@b.c' },
    backendDOMNodeId: 103,
  },
  {
    nodeId: '6',
    role: { value: 'link' },
    name: { value: 'Docs' },
    backendDOMNodeId: 104,
    framePath: 'main>iframe[0]',
    frameUrl: 'https://frame.test',
  },
]

describe('CDP pure helpers', () => {
  test('computes bounds and centers from box models', () => {
    const bounds = boundsFromBoxModel({
      model: { border: quads[101] },
    })
    // Also accepts the model object itself.
    expect(boundsFromBoxModel({ border: quads[101] })).toEqual(bounds)
    expect(bounds).toEqual({ x: 10, y: 20, width: 100, height: 40 })
    expect(centerOfBounds(bounds)).toEqual([60, 40])
    expect(boundsFromBoxModel({ border: [0, 0, 0, 0, 0, 0, 0, 0] })).toBeNull()
  })

  test('builds accessibility tree with refs, values, depth, and frame paths', () => {
    const boundsByBackendId = new Map(
      Object.entries(quads).map(([id, quad]) => [
        Number(id),
        boundsFromBoxModel({ border: quad }),
      ]),
    )
    const snapshot = buildAxSnapshot(axNodes, { boundsByBackendId })
    expect(snapshot.text).toContain('[e1] button "Submit"')
    expect(snapshot.text).toContain('StaticText "Submit"')
    expect(snapshot.text).toContain('[e2] textbox "Email" value="a@b.c"')
    expect(snapshot.text).toContain('[e3] link "Docs"')
    expect([...snapshot.refs.keys()]).toEqual(['e1', 'e2', 'e3'])
    expect(snapshot.refs.get('e1')).toMatchObject({
      backendNodeId: 101,
      role: 'button',
      name: 'Submit',
      bounds: { x: 10, y: 20, width: 100, height: 40 },
    })
    expect(snapshot.refs.get('e3')).toMatchObject({
      framePath: 'main>iframe[0]',
      frameUrl: 'https://frame.test',
    })

    const interactive = buildAxSnapshot(axNodes, {
      filter: 'interactive',
      boundsByBackendId,
    })
    expect(interactive.text).not.toContain('StaticText')
    expect(interactive.text).not.toContain('RootWebArea')
    expect(interactive.text).toContain('button "Submit"')
    expect([...interactive.refs.keys()]).toEqual(['e1', 'e2', 'e3'])

    const shallow = buildAxSnapshot(axNodes, { depth: 1, boundsByBackendId })
    expect(shallow.text).toContain('RootWebArea')
    expect(shallow.text).toContain('button "Submit"')
    expect(shallow.text).not.toContain('StaticText')
  })

  test('scopes snapshots to ref_id subtrees and reuses existing refs', () => {
    const base = buildAxSnapshot(axNodes, {})
    const buttonEntry = base.refs.get('e1')
    const subtreeIds = collectSubtreeNodeIds(axNodes, ['2'])
    expect([...subtreeIds].sort()).toEqual(['2', '4'])
    const scoped = buildAxSnapshot(axNodes, {
      rootNodeIds: ['2'],
      existingRefs: base.refs,
      nextRefStart: 4,
    })
    expect(scoped.text).toContain('[e1] button "Submit"')
    expect(scoped.text).not.toContain('textbox')
    expect(scoped.refs.get('e1')).toBe(buttonEntry)
    expect([...scoped.refs.keys()]).toEqual(['e1', 'e2', 'e3'])
  })

  test('ranks find matches by accessible fields and assigns requested refs', () => {
    expect(rankAxMatches(axNodes, 'submit').map(n => n.nodeId)).toEqual([
      '2',
      '4',
    ])
    expect(rankAxMatches(axNodes, 'textbox').map(n => n.nodeId)).toEqual(['3'])
    expect(rankAxMatches(axNodes, 'nope')).toEqual([])

    const assigned = assignRefsToNodes(axNodes, {
      includeNodeIds: new Set(['4']),
    })
    expect(assigned.nodeToRef.get('4')).toBeDefined()
    expect(assigned.refs.size).toBeGreaterThanOrEqual(3)
  })

  test('filters and formats console messages', () => {
    const entries = [
      { level: 'log', text: 'hello world' },
      { level: 'warning', text: 'careful', stack: '  at f (x.js:1:1)' },
      { level: 'error', text: 'boom', url: 'https://a.test/app.js', line: 4, stack: '  at g (y.js:2:2)' },
      { level: 'error', text: 'email rejected' },
    ]
    expect(filterConsoleEntries(entries, { onlyErrors: true })).toContain('boom')
    expect(filterConsoleEntries(entries, { onlyErrors: true })).not.toContain('hello')
    expect(filterConsoleEntries(entries, { level: 'warn' })).toContain('[warn] careful')
    expect(filterConsoleEntries(entries, { pattern: 'email' })).toContain('email rejected')
    expect(filterConsoleEntries(entries, { limit: 1 })).toBe('[error] email rejected')
    const verbose = filterConsoleEntries(entries, { pattern: 'boom', verbose: true })
    expect(verbose).toContain('[error] boom (https://a.test/app.js:5)')
    expect(verbose).toContain('at g (y.js:2:2)')
    expect(filterConsoleEntries(entries, { pattern: 'boom' })).not.toContain('at g')
    expect(filterConsoleEntries(entries, { pattern: 'missing' })).toBe(
      '(no console messages)',
    )
  })

  test('redacts sensitive network headers and filters requests', () => {
    expect(
      redactHeaders({
        Cookie: 'session=secret',
        Authorization: 'Bearer token',
        'Set-Cookie': 'sid=abc',
        Accept: 'application/json',
      }),
    ).toEqual({
      Cookie: '[REDACTED]',
      Authorization: '[REDACTED]',
      'Set-Cookie': '[REDACTED]',
      Accept: 'application/json',
    })

    const entries = [
      {
        method: 'GET',
        url: 'https://a.test/index.html',
        type: 'Document',
        status: 200,
        durationMs: 12.4,
        size: 512,
        requestHeaders: { Cookie: '[REDACTED]' },
      },
      {
        method: 'POST',
        url: 'https://a.test/api/items',
        type: 'XHR',
        status: 201,
        durationMs: 250,
        size: 2048,
      },
      {
        method: 'GET',
        url: 'https://a.test/missing.png',
        type: 'Image',
        failed: true,
        failure: 'net::ERR_ABORTED',
      },
    ]
    expect(filterNetworkEntries(entries, { method: 'post' })).toBe(
      'POST https://a.test/api/items [XHR] 201 250ms 2.0KB',
    )
    expect(filterNetworkEntries(entries, { status: '2xx' })).toContain('index.html')
    expect(filterNetworkEntries(entries, { status: '2xx' })).not.toContain('missing.png')
    expect(filterNetworkEntries(entries, { status: 201 })).toContain('api/items')
    expect(filterNetworkEntries(entries, { resourceType: 'image' })).toContain(
      'FAILED (net::ERR_ABORTED)',
    )
    expect(filterNetworkEntries(entries, { urlPattern: 'api/items' })).not.toContain('index.html')
    expect(filterNetworkEntries(entries, { limit: 1 })).not.toContain('index.html')
    expect(JSON.stringify(filterNetworkEntries(entries, {}))).not.toContain('secret')
    expect(filterNetworkEntries(entries, { urlPattern: 'zzz' })).toBe(
      '(no network requests recorded)',
    )
  })

  test('maps keys and mouse actions to CDP input events', () => {
    expect(parseKeyCombo('Meta+A')).toMatchObject({
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 4,
    })
    expect(parseKeyCombo('Meta+A').text).toBeUndefined()
    expect(parseKeyCombo('Enter')).toMatchObject({
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: '\r',
    })
    expect(parseKeyCombo('Shift+Tab')).toMatchObject({
      key: 'Tab',
      modifiers: 8,
    })
    const [down, up] = buildKeyEvents('Meta+A')
    expect(down).toMatchObject({
      type: 'rawKeyDown',
      code: 'KeyA',
      modifiers: 4,
    })
    expect(up).toMatchObject({ type: 'keyUp', key: 'a' })
    const [enterDown] = buildKeyEvents('Enter')
    expect(enterDown).toMatchObject({ type: 'keyDown', text: '\r' })

    const doubleClick = buildMouseClickSequence(60, 40, {
      button: 'left',
      clickCount: 2,
    })
    expect(doubleClick.map(event => event.type)).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
      'mousePressed',
      'mouseReleased',
    ])
    expect(doubleClick[3].clickCount).toBe(2)
    expect(doubleClick[1]).toMatchObject({ x: 60, y: 40, button: 'left', buttons: 1 })

    expect(buildScrollDelta('down')).toEqual({ deltaX: 0, deltaY: 400 })
    expect(buildScrollDelta('left', 250)).toEqual({ deltaX: -250, deltaY: 0 })
  })

  test('maps bounds and viewport metrics to screenshot clips', () => {
    const metrics = {
      visualViewport: {
        pageX: 10,
        pageY: 20,
        clientWidth: 800,
        clientHeight: 600,
      },
      contentSize: { width: 800, height: 2000 },
    }
    expect(viewportClipFromMetrics(metrics, 1)).toEqual({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      scale: 1,
    })
    expect(
      pageClipFromBounds({ x: 5, y: 7, width: 100, height: 50 }, metrics, 2),
    ).toEqual({ x: 15, y: 27, width: 100, height: 50, scale: 2 })
    expect(viewportPointFromScreenshot([200, 100], 2)).toEqual([100, 50])
  })
})

type FakeEvent = {
  tabId: number
}

type FakeChrome = ReturnType<typeof createFakeChrome>

function createFakeChrome(options: {
  axNodes?: unknown[]
  attachFails?: boolean
  captureScreenshots?: string[]
  oopif?: {
    targetId: string
    url: string
    nodes: unknown[]
    boxes: Record<number, number[]>
  }
  oopifCaptureError?: string
} = {}) {
  const calls: Array<Record<string, unknown>> = []
  const nestedCalls: Array<{
    sessionId: string
    method: string
    params?: Record<string, unknown>
  }> = []
  const handlers = new Map<
    string,
    (params: Record<string, unknown> | undefined, target: { tabId: number }) => unknown
  >()
  let eventListener: ((source: FakeEvent, method: string, params?: unknown) => void) | null = null
  let detachListener: ((source: FakeEvent, reason?: string) => void) | null = null
  let removedListener: ((tabId: number) => void) | null = null
  const captures = [...(options.captureScreenshots ?? [])]
  const chromeMock = {
    debugger: {
      attach: async (target: { tabId: number }, version: string) => {
        calls.push({ op: 'attach', target, version })
        if (options.attachFails) throw new Error('Another debugger is already attached')
      },
      detach: async (target: { tabId: number }) => {
        calls.push({ op: 'detach', target })
      },
      sendCommand: async (
        target: { tabId: number },
        method: string,
        params?: Record<string, unknown>,
      ) => {
        calls.push({ op: 'send', target, method, params })
        const custom = handlers.get(method)
        if (custom) return custom(params, target)
        if (method === 'Target.getTargets') {
          return {
            targetInfos: options.oopif
              ? [
                  {
                    targetId: options.oopif.targetId,
                    type: 'iframe',
                    url: options.oopif.url,
                  },
                ]
              : [],
          }
        }
        if (method === 'Target.attachToTarget') {
          if (options.oopif && params?.targetId === options.oopif.targetId) {
            return { sessionId: 'child-session-1' }
          }
          throw new Error('No such target')
        }
        if (method === 'Target.sendMessageToTarget') {
          const sessionId = String(params?.sessionId || '')
          let parsed: { id?: number; method?: string; params?: Record<string, unknown> } = {}
          try {
            parsed = JSON.parse(String(params?.message || '{}'))
          } catch {
            // Ignore malformed nested messages.
          }
          let result: unknown = {}
          let nestedError: string | null = null
          if (parsed.method === 'Page.getFrameTree') {
            result = {
              frameTree: {
                frame: {
                  id: 'child-frame',
                  url: options.oopif?.url || '',
                },
              },
            }
          } else if (parsed.method === 'Accessibility.getFullAXTree') {
            result = { nodes: options.oopif?.nodes || [] }
          } else if (parsed.method === 'DOM.getBoxModel') {
            const id = Number(parsed.params?.backendNodeId)
            const quad = options.oopif?.boxes[id]
            if (!quad) throw new Error('No child node')
            result = { model: { border: quad } }
          } else if (parsed.method === 'Page.captureScreenshot') {
            if (options.oopifCaptureError) {
              nestedError = options.oopifCaptureError
            } else {
              result = { data: captures.shift() ?? Buffer.from('img').toString('base64') }
            }
          }
          nestedCalls.push({
            sessionId,
            method: String(parsed.method || ''),
            params: parsed.params,
          })
          eventListener?.(
            { tabId: target.tabId },
            'Target.receivedMessageFromTarget',
            {
              sessionId,
              message: JSON.stringify(
                nestedError
                  ? { id: parsed.id, error: { message: nestedError } }
                  : { id: parsed.id, result },
              ),
            },
          )
          return {}
        }
        if (method === 'Runtime.evaluate') {
          const expression = String(params?.expression || '')
          if (expression.startsWith('String(document.activeElement')) {
            return { result: { type: 'string', value: 'BODY' } }
          }
          return { result: { type: 'boolean', value: false } }
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'F1', url: 'https://example.test' } } }
        }
        if (method === 'Accessibility.getFullAXTree') {
          return { nodes: options.axNodes ?? axNodes }
        }
        if (method === 'DOM.getBoxModel') {
          const id = Number(params?.backendNodeId)
          const quad = quads[id as keyof typeof quads]
          if (!quad) throw new Error('No node')
          return { model: { border: quad } }
        }
        if (method === 'Page.getLayoutMetrics') {
          return {
            cssVisualViewport: {
              pageX: 10,
              pageY: 20,
              clientWidth: 800,
              clientHeight: 600,
            },
            cssContentSize: { width: 800, height: 2000 },
          }
        }
        if (method === 'Page.captureScreenshot') {
          return { data: captures.shift() ?? Buffer.from('img').toString('base64') }
        }
        return {}
      },
      onEvent: {
        addListener: (fn: typeof eventListener) => {
          eventListener = fn
        },
      },
      onDetach: {
        addListener: (fn: typeof detachListener) => {
          detachListener = fn
        },
      },
    },
    tabs: {
      onRemoved: {
        addListener: (fn: typeof removedListener) => {
          removedListener = fn
        },
      },
    },
  }
  return {
    chrome: chromeMock,
    calls,
    nestedCalls,
    handlers,
    emitEvent: (tabId: number, method: string, params?: unknown) => {
      eventListener?.({ tabId }, method, params)
    },
    emitDetach: (tabId: number, reason?: string) => {
      detachListener?.({ tabId }, reason)
    },
  }
}

describe('CdpManager with a fake debugger', () => {
  let fake: FakeChrome | null = null
  let manager: CdpManager | null = null

  afterEach(async () => {
    if (manager) await manager.detachAll()
    manager = null
    fake = null
  })

  function setup(options?: Parameters<typeof createFakeChrome>[0]) {
    fake = createFakeChrome(options)
    ;(globalThis as { chrome?: unknown }).chrome = fake.chrome
    manager = new CdpManager()
    return { fake, manager }
  }

  test('attaches lazily, builds refs, and sends trusted clicks', async () => {
    const { fake, manager } = setup()
    const snapshot = await manager.handlePageTool(1, 'read_page', {})
    expect(typeof snapshot).toBe('string')
    expect(snapshot).toContain('[e1] button "Submit"')
    expect(snapshot).toContain('[e2] textbox "Email" value="a@b.c"')
    const enabled = fake.calls
      .filter(call => call.op === 'send')
      .map(call => call.method)
    expect(enabled).toContain('Page.enable')
    expect(enabled).toContain('Runtime.enable')
    expect(enabled).toContain('Network.enable')
    expect(enabled).toContain('Log.enable')

    const clickResult = await manager.handlePageTool(1, 'computer', {
      action: 'left_click',
      ref: 'e1',
    })
    expect(clickResult).toContain('left_click at (60, 40)')
    const mouseEvents = fake.calls
      .filter(call => call.method === 'Input.dispatchMouseEvent')
      .map(call => call.params)
    expect(mouseEvents).toContainEqual({
      type: 'mousePressed',
      x: 60,
      y: 40,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    expect(mouseEvents).toContainEqual({
      type: 'mouseReleased',
      x: 60,
      y: 40,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
  })

  test('supports typing, key combos, scrolling, and find', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    const typed = await manager.handlePageTool(1, 'computer', {
      action: 'type',
      ref: 'e2',
      text: 'hello@example.test',
    })
    expect(typed).toContain('Typed 18 characters')
    expect(
      fake.calls.find(call => call.method === 'DOM.focus')?.params,
    ).toEqual({ backendNodeId: 103 })
    expect(
      fake.calls.find(call => call.method === 'Input.insertText')?.params,
    ).toEqual({ text: 'hello@example.test' })

    await manager.handlePageTool(1, 'computer', {
      action: 'key',
      text: 'Meta+A',
    })
    const keyEvents = fake.calls
      .filter(call => call.method === 'Input.dispatchKeyEvent')
      .map(call => call.params)
    expect(keyEvents[0]).toMatchObject({
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      modifiers: 4,
    })

    await manager.handlePageTool(1, 'computer', {
      action: 'scroll',
      scroll_direction: 'up',
      scroll_amount: 300,
    })
    expect(
      fake.calls.find(call => call.method === 'Input.dispatchMouseEvent' && (call.params as Record<string, unknown> | undefined)?.type === 'mouseWheel')?.params,
    ).toMatchObject({ deltaY: -300, x: 400, y: 300 })

    const found = await manager.handlePageTool(1, 'find', { query: 'submit' })
    expect(found).toContain('[e1] button "Submit"')
    expect(found).toContain('StaticText "Submit"')
  })

  test('guards sensitive computer type targets and fails closed on probe errors', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    fake.handlers.set('Runtime.evaluate', params => {
      const expression = String(params?.expression || '')
      if (expression.startsWith('String(document.activeElement')) {
        return { result: { value: 'INPUT' } }
      }
      return { result: { value: true } }
    })

    await expect(
      manager.handlePageTool(1, 'computer', {
        action: 'type',
        ref: 'e2',
        text: 'hunter2',
        permissionMode: 'ask',
      }),
    ).rejects.toThrow('Sensitive field requires explicit confirmation')
    await expect(
      manager.handlePageTool(1, 'computer', {
        action: 'type',
        ref: 'e2',
        text: 'hunter2',
        permissionMode: 'skip_all_permission_checks',
      }),
    ).rejects.toThrow('full access mode')
    expect(
      fake.calls.filter(call => call.method === 'Input.insertText'),
    ).toHaveLength(0)

    const approved = await manager.handlePageTool(1, 'computer', {
      action: 'type',
      ref: 'e2',
      text: 'secret',
      permissionMode: 'ask',
      __sensitiveApproved: true,
    })
    expect(approved).toContain('Typed 6 characters')
    expect(
      fake.calls.filter(call => call.method === 'Input.insertText'),
    ).toHaveLength(1)

    fake.handlers.set('Runtime.evaluate', () => {
      throw new Error('probe failed')
    })
    const callsBefore = fake.calls.filter(
      call => call.method === 'Input.insertText',
    ).length
    await expect(
      manager.handlePageTool(1, 'computer', {
        action: 'type',
        ref: 'e2',
        text: 'secret',
        permissionMode: 'ask',
        __sensitiveApproved: true,
      }),
    ).rejects.toThrow('Unable to verify focused field safety')
    expect(
      fake.calls.filter(call => call.method === 'Input.insertText'),
    ).toHaveLength(callsBefore)
  })

  test('supports hover, triple click, drag, scroll_to, and wait actions', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    const triple = await manager.handlePageTool(1, 'computer', {
      action: 'triple_click',
      ref: 'e1',
    })
    expect(triple).toContain('triple_click at (60, 40)')
    const pressed = fake.calls
      .filter(call => call.method === 'Input.dispatchMouseEvent')
      .map(call => call.params)
      .filter(params => (params as { type?: string }).type === 'mousePressed')
    expect(pressed).toHaveLength(3)
    expect(pressed[2]).toMatchObject({ clickCount: 3 })

    await manager.handlePageTool(1, 'computer', {
      action: 'hover',
      coordinate: [55, 66],
    })
    expect(
      fake.calls.find(
        call =>
          call.method === 'Input.dispatchMouseEvent' &&
          (call.params as { type?: string; x?: number } | undefined)?.type ===
            'mouseMoved' &&
          (call.params as { x?: number } | undefined)?.x === 55,
      )?.params,
    ).toMatchObject({ x: 55, y: 66, button: 'none' })

    const drag = await manager.handlePageTool(1, 'computer', {
      action: 'left_click_drag',
      start_ref: 'e1',
      ref: 'e2',
    })
    expect(drag).toContain('Dragged from (60, 40) to (195, 38)')
    expect(
      fake.calls.find(call => call.method === 'DOM.scrollIntoViewIfNeeded')
        ?.params,
    ).toEqual({ backendNodeId: 101 })

    await manager.handlePageTool(1, 'computer', {
      action: 'scroll_to',
      ref: 'e1',
    })
    const scrollToCalls = fake.calls.filter(
      call => call.method === 'DOM.scrollIntoViewIfNeeded',
    )
    expect(scrollToCalls.length).toBeGreaterThanOrEqual(2)

    await expect(
      manager.handlePageTool(1, 'computer', {
        action: 'scroll_to',
        ref: 'missing',
      }),
    ).rejects.toThrow('Unknown element ref')
    await expect(
      manager.handlePageTool(1, 'computer', { action: 'wait', duration: 0 }),
    ).resolves.toBe('Waited 0s')
  })

  test('find keeps existing refs stable and does not shift targets', async () => {
    const { manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    const session = manager.sessions.get(1)
    expect(session.refs.get('e1').backendNodeId).toBe(101)
    expect(session.refs.get('e2').backendNodeId).toBe(103)
    const found = await manager.handlePageTool(1, 'find', { query: 'submit' })
    expect(found).toContain('[e1] button "Submit"')
    expect(found).not.toContain('[e1] StaticText')
    expect(session.refs.get('e1').backendNodeId).toBe(101)
    expect(session.refs.get('e1').name).toBe('Submit')
    expect(session.refs.get('e2').backendNodeId).toBe(103)
  })

  test('screenshot by ref uses post-scroll layout metrics and drag resolves start first', async () => {
    const { fake, manager } = setup()
    let scrollY = 0
    const docY: Record<number, number> = { 101: 100, 103: 2000 }
    fake.handlers.set('DOM.scrollIntoViewIfNeeded', params => {
      const doc = docY[Number(params?.backendNodeId)]
      if (doc !== undefined) scrollY = doc > 500 ? 1700 : 0
      return {}
    })
    fake.handlers.set('DOM.getBoxModel', params => {
      const doc = docY[Number(params?.backendNodeId)]
      if (doc === undefined) return { model: { border: quads[101] } }
      const y = doc - scrollY
      return {
        model: { border: [10, y, 110, y, 110, y + 40, 10, y + 40] },
      }
    })
    fake.handlers.set('Page.getLayoutMetrics', () => ({
      cssVisualViewport: {
        pageX: 0,
        pageY: scrollY,
        clientWidth: 800,
        clientHeight: 600,
      },
      cssContentSize: { width: 800, height: 3000 },
    }))
    await manager.handlePageTool(1, 'read_page', {})
    expect(scrollY).toBe(0)
    const shot = await manager.handlePageTool(1, 'computer', {
      action: 'screenshot',
      ref: 'e2',
    })
    expect(shot?.content?.[0]?.type).toBe('image')
    expect(scrollY).toBe(1700)
    const capture = fake.calls.find(
      call => call.method === 'Page.captureScreenshot',
    )
    expect((capture?.params as { clip?: { y?: number } } | undefined)?.clip?.y).toBe(
      2000,
    )

    scrollY = 0
    fake.calls.length = 0
    const drag = await manager.handlePageTool(1, 'computer', {
      action: 'left_click_drag',
      start_ref: 'e1',
      ref: 'e2',
    })
    expect(drag).toBe('Dragged from (60, 120) to (60, 320)')
    const scrollOrder = fake.calls
      .filter(call => call.method === 'DOM.scrollIntoViewIfNeeded')
      .map(call => (call.params as { backendNodeId?: number }).backendNodeId)
    expect(scrollOrder).toEqual([101, 103])
    const released = fake.calls.find(
      call =>
        call.method === 'Input.dispatchMouseEvent' &&
        (call.params as { type?: string } | undefined)?.type === 'mouseReleased',
    )
    expect(released?.params).toMatchObject({ x: 60, y: 320 })
  })

  test('reads and clicks elements inside a cross-origin iframe target', async () => {
    const oopifBox = [20, 30, 120, 30, 120, 70, 20, 70]
    const { fake, manager } = setup({
      oopif: {
        targetId: 'T1',
        url: 'http://127.0.0.2/cross',
        nodes: [
          {
            nodeId: '1',
            role: { value: 'RootWebArea' },
            name: { value: 'Cross frame' },
            childIds: ['2'],
            backendDOMNodeId: 1,
          },
          {
            nodeId: '2',
            role: { value: 'button' },
            name: { value: 'Cross Child Button' },
            backendDOMNodeId: 201,
          },
        ],
        boxes: { 201: oopifBox },
      },
    })
    const snapshot = await manager.handlePageTool(1, 'read_page', {})
    expect(snapshot).toContain('Cross Child Button')
    const session = manager.sessions.get(1)
    const childEntry = [...session.refs.values()].find(
      entry => entry.name === 'Cross Child Button',
    )
    expect(childEntry?.framePath.startsWith('oopif[0:T1]')).toBe(true)
    expect(childEntry?.cdpSessionId).toBe('child-session-1')
    expect(fake.calls.some(call => call.method === 'Target.attachToTarget')).toBe(
      true,
    )

    const click = await manager.handlePageTool(1, 'computer', {
      action: 'left_click',
      ref: childEntry.ref,
    })
    expect(click).toContain('left_click at (70, 50)')
    expect(
      fake.nestedCalls.some(
        call =>
          call.sessionId === 'child-session-1' &&
          call.method === 'Input.dispatchMouseEvent' &&
          call.params?.type === 'mousePressed' &&
          call.params?.x === 70 &&
          call.params?.y === 50,
      ),
    ).toBe(true)
  })

  test('falls back to root viewport screenshot when an OOPIF cannot be captured', async () => {
    const { fake, manager } = setup({
      oopif: {
        targetId: 'T1',
        url: 'http://127.0.0.2/cross',
        nodes: [
          {
            nodeId: '1',
            role: { value: 'button' },
            name: { value: 'Cross Button' },
            backendDOMNodeId: 201,
          },
        ],
        boxes: { 201: [20, 30, 120, 30, 120, 70, 20, 70] },
      },
      oopifCaptureError: 'Command can only be executed on top-level targets',
    })
    await manager.handlePageTool(1, 'read_page', {})
    const entry = [...manager.sessions.get(1).refs.values()].find(
      item => item.name === 'Cross Button',
    )
    expect(entry?.cdpSessionId).toBe('child-session-1')
    const result = await manager.handlePageTool(1, 'computer', {
      action: 'screenshot',
      ref: entry!.ref,
    })
    expect(result?.content?.[0]?.type).toBe('image')
    expect(result?.content?.[1]?.text).toContain('800x600 CSS px')
    expect(
      fake.nestedCalls.some(call => call.method === 'Page.captureScreenshot'),
    ).toBe(true)
    expect(fake.calls.some(call => call.method === 'Page.captureScreenshot')).toBe(
      true,
    )
  })

  test('captures and screenshots with size-capped retries', async () => {
    const big = Buffer.alloc(1_000_000, 1).toString('base64')
    const small = Buffer.from('small-image').toString('base64')
    const { fake, manager } = setup({ captureScreenshots: [big, small] })
    const result = await manager.handlePageTool(1, 'computer', {
      action: 'screenshot',
    })
    expect(result?.content?.[0]).toEqual({
      type: 'image',
      data: small,
      mimeType: 'image/png',
    })
    expect(result?.content?.[1]?.text).toContain('Captured png screenshot')
    const captures = fake.calls.filter(call => call.method === 'Page.captureScreenshot')
    expect(captures).toHaveLength(2)
    const firstClip = (captures[0].params as { clip?: unknown } | undefined)?.clip
    expect(firstClip).toMatchObject({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      scale: 1,
    })
    const secondClip = (captures[1].params as { clip?: { scale?: number } } | undefined)?.clip
    expect(secondClip?.scale).toBeLessThan(1)

    const zoom = await manager.handlePageTool(1, 'computer', {
      action: 'zoom',
      coordinate: [100, 100],
    })
    expect(zoom?.content?.[0]?.type).toBe('image')
  })

  test('returns null for unsupported tools and falls back when attach fails', async () => {
    const { manager } = setup({ attachFails: true })
    expect(await manager.handlePageTool(1, 'get_page_text', {})).toBeNull()
    expect(await manager.handlePageTool(1, 'read_page', {})).toBeNull()
    expect(await manager.prepareLoadWait(1)).toBeNull()
  })

  test('buffers and filters console/network events and clears on navigation', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    fake.emitEvent(1, 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: 'boom' }],
      stackTrace: {
        callFrames: [
          { functionName: 'f', url: 'a.js', lineNumber: 0, columnNumber: 0 },
        ],
      },
    })
    fake.emitEvent(1, 'Log.entryAdded', {
      entry: { level: 'warning', text: 'careful', url: 'https://a.test', lineNumber: 2 },
    })
    fake.emitEvent(1, 'Network.requestWillBeSent', {
      requestId: 'r1',
      timestamp: 1,
      type: 'XHR',
      request: {
        url: 'https://example.test/api',
        method: 'POST',
        headers: { Cookie: 'secret=1', Accept: 'application/json' },
      },
    })
    fake.emitEvent(1, 'Network.responseReceived', {
      requestId: 'r1',
      type: 'XHR',
      response: {
        status: 201,
        headers: { 'set-cookie': 'sid=abc', 'content-type': 'application/json' },
      },
    })
    fake.emitEvent(1, 'Network.loadingFinished', {
      requestId: 'r1',
      timestamp: 1.25,
      encodedDataLength: 2048,
    })

    const errors = await manager.handlePageTool(1, 'read_console_messages', {
      onlyErrors: true,
      verbose: true,
    })
    expect(errors).toContain('[error] boom')
    expect(errors).toContain('at f (a.js:1:1)')
    expect(errors).not.toContain('careful')
    const warnings = await manager.handlePageTool(1, 'read_console_messages', {
      level: 'warn',
    })
    expect(warnings).toContain('[warn] careful (https://a.test:3)')

    const network = await manager.handlePageTool(1, 'read_network_requests', {
      method: 'POST',
      status: '2xx',
      resourceType: 'xhr',
    })
    expect(network).toBe('POST https://example.test/api [XHR] 201 250ms 2.0KB')
    expect(network).not.toContain('secret')
    expect(network).not.toContain('sid=abc')
    const stored = manager.sessions.get(1).network.get('r1')
    expect(stored.requestHeaders.Cookie).toBe('[REDACTED]')
    expect(stored.responseHeaders['set-cookie']).toBe('[REDACTED]')

    const cleared = await manager.handlePageTool(1, 'read_console_messages', { clear: true })
    expect(cleared).toContain('boom')
    expect(
      await manager.handlePageTool(1, 'read_console_messages', {}),
    ).toBe('(no console messages)')

    fake.emitEvent(1, 'Page.frameNavigated', { frame: { id: 'F1' } })
    expect(
      await manager.handlePageTool(1, 'read_network_requests', {}),
    ).toBe('(no network requests recorded)')
  })

  test('form_input sets values through the page function and guards sensitive fields', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    const calls: Array<Record<string, unknown>> = []
    fake.handlers.set('DOM.resolveNode', params => ({
      object: { objectId: `obj-${params?.backendNodeId}` },
    }))
    fake.handlers.set('Runtime.callFunctionOn', params => {
      calls.push(params ?? {})
      return { result: { value: { ok: true, kind: 'textbox' } } }
    })
    expect(
      await manager.handlePageTool(1, 'form_input', {
        ref: 'e2',
        value: 'hello',
        mode: 'append',
      }),
    ).toBe('Filled 1 field')
    expect(calls[0].objectId).toBe('obj-103')
    expect(calls[0].arguments).toEqual([
      { value: 'hello' },
      { value: 'append' },
      { value: false },
      { value: false },
    ])
    expect(String(calls[0].functionDeclaration)).toContain(
      'Sensitive fields require explicit confirmation',
    )

    await manager.handlePageTool(1, 'form_input', {
      ref: 'e2',
      value: 'confirmed',
      confirm_sensitive: true,
      permissionMode: 'skip_all_permission_checks',
    })
    expect(calls[1].arguments).toEqual([
      { value: 'confirmed' },
      { value: 'replace' },
      { value: true },
      { value: true },
    ])

    await manager.handlePageTool(1, 'form_input', {
      fields: [
        { ref: 'e1', value: true },
        { ref: 'e2', value: ['a', 'b'] },
      ],
    })
    expect(calls).toHaveLength(4)
    expect(calls[2].objectId).toBe('obj-101')
    expect(calls[3].objectId).toBe('obj-103')

    fake.handlers.set('Runtime.callFunctionOn', () => ({
      exceptionDetails: {
        text: 'Error: Sensitive field requires explicit confirmation',
      },
    }))
    await expect(
      manager.handlePageTool(1, 'form_input', {
        ref: 'e2',
        value: 'secret-value',
      }),
    ).rejects.toThrow('Sensitive field requires explicit confirmation')
  })

  test('uploadFiles resolves refs, targets active inputs, and falls back on attach failure', async () => {
    const { fake, manager } = setup()
    await manager.handlePageTool(1, 'read_page', {})
    fake.handlers.set('DOM.resolveNode', params => ({
      object: { objectId: `obj-${params?.backendNodeId}` },
    }))
    let captured: Record<string, unknown> | undefined
    fake.handlers.set('Runtime.callFunctionOn', params => {
      captured = params
      return { result: { value: { ok: true, files: 1 } } }
    })
    const result = await manager.uploadFiles(
      1,
      { ref: 'e2' },
      [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'aGVsbG8=' }],
    )
    expect(result?.content?.[0]?.text).toContain('Uploaded 1 file(s) to the page')
    expect(captured?.objectId).toBe('obj-103')
    expect(captured?.arguments).toEqual([
      {
        value: [
          {
            name: 'a.txt',
            mimeType: 'text/plain',
            dataBase64: 'aGVsbG8=',
          },
        ],
      },
    ])
    expect(String(captured?.functionDeclaration)).toContain('DataTransfer')

    fake.handlers.set('Runtime.evaluate', params => {
      if (params?.expression === 'window.__openclaudeUploadTarget') {
        return { result: { objectId: 'obj-active' } }
      }
      return { result: { value: true } }
    })
    await manager.uploadFiles(
      1,
      {},
      [{ name: 'b.txt', mimeType: 'text/plain', dataBase64: 'Yg==' }],
    )
    expect(captured?.objectId).toBe('obj-active')

    const failing = setup({ attachFails: true })
    expect(
      await failing.manager.uploadFiles(1, { ref: 'e1' }, [
        { name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' },
      ]),
    ).toBeNull()
  })

  test('captureGifFrame scales to the requested dimension as jpeg', async () => {
    const { fake, manager } = setup()
    let captureParams: Record<string, unknown> | undefined
    fake.handlers.set('Page.captureScreenshot', params => {
      captureParams = params
      return { data: 'ZmFrZS1naWY=' }
    })
    const frame = await manager.captureGifFrame(1, {
      maxDimension: 400,
      quality: 60,
    })
    expect(frame).toEqual({
      data: 'ZmFrZS1naWY=',
      mimeType: 'image/jpeg',
      width: 400,
      height: 300,
    })
    expect(captureParams?.format).toBe('jpeg')
    expect(captureParams?.quality).toBe(60)
    expect(captureParams?.clip).toMatchObject({ scale: 0.5 })
  })

  test('waits for load events, detaches on cleanup, and clears on detach events', async () => {
    const { fake, manager } = setup()
    const wait = await manager.prepareLoadWait(1, 1000)
    expect(wait).not.toBeNull()
    fake.emitEvent(1, 'Page.loadEventFired', {})
    expect(await wait!.promise).toBe(true)

    const timedOut = await manager.prepareLoadWait(1, 20)
    expect(await timedOut!.promise).toBe(false)

    await manager.detachAll()
    expect(fake.calls.some(call => call.op === 'detach')).toBe(true)
    expect(manager.sessions.size).toBe(0)

    await manager.handlePageTool(1, 'read_page', {})
    expect(manager.sessions.get(1)).toBeDefined()
    fake.emitDetach(1, 'target_closed')
    expect(manager.sessions.has(1)).toBe(false)
  })
})
