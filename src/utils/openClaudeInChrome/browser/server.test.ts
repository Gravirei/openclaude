import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { z } from 'zod/v4'
import { createLinkedTransportPair } from '../../../services/mcp/InProcessTransport.js'
import { createOpenClaudeInChromeMcpServer } from './server.js'
import { decodeFrames, encodeFrame } from './protocol.js'
import type { BrowserContext, Logger } from './types.js'
import { BROWSER_PROTOCOL_VERSION } from './types.js'

const logger: Logger = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function makeContext(socketPath: string): {
  context: BrowserContext
  events: Array<{ name: string; meta?: Record<string, unknown> }>
} {
  const events: Array<{ name: string; meta?: Record<string, unknown> }> = []
  return {
    events,
    context: {
      serverName: 'OpenClaude in Chrome',
      logger,
      socketPath,
      getSocketPaths: () => [],
      clientTypeId: 'openclaude',
      onAuthenticationError: () => {},
      onToolCallDisconnected: () =>
        'Extension is not connected. Install it and reload Chrome.',
      onExtensionPaired: () => {},
      getPersistedDeviceId: () => undefined,
      initialPermissionMode: 'ask',
      trackEvent: (name, meta) => events.push({ name, meta }),
    },
  }
}

describe.skipIf(process.platform === 'win32')('browser MCP server', () => {
  let server: Server | null = null
  let dir: string | null = null
  let clientSocket: Socket | null = null
  let requests: Array<{
    requestId: number
    method: string
    params?: Record<string, unknown>
  }> = []

  afterEach(() => {
    clientSocket?.destroy()
    clientSocket = null
    server?.close()
    server = null
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
    requests = []
  })

  async function startHost(
    contentFor?: (request: {
      requestId: number
      method: string
      params?: Record<string, unknown>
    }) => unknown[],
  ): Promise<string> {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-mcp-'))
    requests = []
    const socketPath = join(dir, 'host.sock')
    server = createServer(socket => {
      clientSocket = socket
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'test-device',
          browser: 'chrome',
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        for (const message of messages) {
          const request = message as {
            requestId: number
            method: string
            params?: Record<string, unknown>
          }
          if (typeof request.requestId !== 'number') continue
          requests.push(request)
          const content = contentFor
            ? contentFor(request)
            : [{ type: 'text', text: `${request.method}:ok` }]
          socket.write(
            encodeFrame({
              requestId: request.requestId,
              content,
            }),
          )
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    return socketPath
  }

  async function connectClient(socketPath: string) {
    const { context, events } = makeContext(socketPath)
    const mcpServer = createOpenClaudeInChromeMcpServer(context)
    const [clientTransport, serverTransport] = createLinkedTransportPair()
    await mcpServer.connect(serverTransport)
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(clientTransport)
    return { client, events }
  }

  test('lists our tools and relays calls through the native host', async () => {
    const socketPath = await startHost()
    const { client, events } = await connectClient(socketPath)

    const listed = await client.listTools()
    expect(listed.tools.map(tool => tool.name)).toContain('navigate')
    expect(listed.tools.map(tool => tool.name)).not.toContain('browser_task')

    const result = await client.callTool({
      name: 'navigate',
      arguments: { url: 'https://example.test' },
    })
    expect(result.content).toEqual([{ type: 'text', text: 'navigate:ok' }])
    expect(events.some(event => event.name === 'chrome_tool_call')).toBe(true)

    await client.close()
  })

  test('handles set_permission_mode and forwards the updated mode with tool calls', async () => {
    const socketPath = await startHost()
    const { client } = await connectClient(socketPath)

    const setResult = await client.callTool({
      name: 'set_permission_mode',
      arguments: { mode: 'skip_all_permission_checks' },
    })
    expect(setResult.isError).toBeUndefined()
    expect(requests.find(req => req.method === 'set_permission_mode')).toBeDefined()

    await client.callTool({
      name: 'navigate',
      arguments: { url: 'https://example.test' },
    })
    const navigate = requests.find(req => req.method === 'navigate')
    expect(navigate?.params?.permissionMode).toBe('skip_all_permission_checks')

    const invalid = await client.callTool({
      name: 'set_permission_mode',
      arguments: { mode: 'bogus' },
    })
    expect(invalid.isError).toBe(true)

    await client.close()
  })

  test('relays extension notifications to the MCP client', async () => {
    const socketPath = await startHost()
    const { client } = await connectClient(socketPath)

    const received = new Promise<unknown>(resolve => {
      client.setNotificationHandler(
        z.object({
          method: z.literal('notifications/message'),
          params: z.object({ prompt: z.string(), tabId: z.number() }),
        }),
        notification => resolve(notification.params),
      )
    })

    // The first tool call connects the bridge socket to the fake host.
    await client.callTool({ name: 'tabs_context_mcp', arguments: {} })
    clientSocket!.write(
      encodeFrame({
        method: 'notifications/message',
        params: { prompt: 'summarize this page', tabId: 3 },
      }),
    )

    expect(await received).toEqual({
      prompt: 'summarize this page',
      tabId: 3,
    })
    await client.close()
  })

  test('returns a disconnect guidance error when no extension is running', async () => {
    const socketPath = join(tmpdir(), `openclaude-no-host-${Date.now()}.sock`)
    const { client } = await connectClient(socketPath)

    const result = await client.callTool({
      name: 'navigate',
      arguments: { url: 'https://example.test' },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Extension is not connected')
    await client.close()
  })

  test('saves screenshots to a safe save_path and rejects unsafe paths', async () => {
    const imageData = Buffer.from('hello-image').toString('base64')
    const socketPath = await startHost(request => {
      if (request.method === 'computer') {
        return [
          { type: 'image', data: imageData, mimeType: 'image/png' },
          { type: 'text', text: 'Captured' },
        ]
      }
      return [{ type: 'text', text: `${request.method}:ok` }]
    })
    const { client } = await connectClient(socketPath)
    const shotDir = mkdtempSync(join(process.cwd(), '.tmp-m1-shot-'))
    try {
      const savePath = relative(process.cwd(), join(shotDir, 'shot.png'))
      const result = await client.callTool({
        name: 'computer',
        arguments: { action: 'screenshot', save_path: savePath },
      })
      expect(result.isError).toBeUndefined()
      expect(JSON.stringify(result.content)).toContain('Saved screenshot to')
      expect(readFileSync(join(shotDir, 'shot.png')).toString()).toBe(
        'hello-image',
      )

      const invalid = await client.callTool({
        name: 'computer',
        arguments: { action: 'screenshot', save_path: '../escape.png' },
      })
      expect(invalid.isError).toBe(true)
      expect(JSON.stringify(invalid.content)).toContain('Invalid save_path')
    } finally {
      rmSync(shotDir, { recursive: true, force: true })
    }
    await client.close()
  })
})
