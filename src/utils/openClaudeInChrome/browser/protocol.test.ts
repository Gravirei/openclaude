import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserBridgeClient, decodeFrames, encodeFrame } from './protocol.js'
import type { Logger } from './types.js'

const logger: Logger = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

describe('frame encoding', () => {
  test('round-trips length-prefixed messages', () => {
    const frame = encodeFrame({ requestId: 7, method: 'navigate', params: { url: 'https://example.test' } })
    expect(frame.readUInt32LE(0)).toBe(frame.length - 4)
    const { messages, rest } = decodeFrames(Buffer.concat([frame, frame]))
    expect(messages).toHaveLength(2)
    expect((messages[0] as { requestId: number }).requestId).toBe(7)
    expect(rest.length).toBe(0)
  })

  test('rejects invalid frame lengths', () => {
    const bad = Buffer.alloc(4)
    bad.writeUInt32LE(0, 0)
    expect(() => decodeFrames(bad)).toThrow('Invalid browser bridge frame length')
  })
})

describe.skipIf(process.platform === 'win32')('BrowserBridgeClient', () => {
  let server: Server | null = null
  let dir: string | null = null

  afterEach(() => {
    server?.close()
    server = null
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  async function startHost(
    onRequest?: (message: unknown) => void,
    onConnection?: (socket: import('node:net').Socket) => void,
  ): Promise<string> {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-bridge-'))
    const socketPath = join(dir, 'host.sock')
    server = createServer(socket => {
      onConnection?.(socket)
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        for (const message of messages) {
          onRequest?.(message)
          const { requestId, method } = message as { requestId: number; method: string }
          socket.write(encodeFrame({
            requestId,
            content: [{ type: 'text', text: `${method}:ok` }],
          }))
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    return socketPath
  }

  test('correlates concurrent calls and forwards notifications', async () => {
    const seen: string[] = []
    let hostSocket: import('node:net').Socket | null = null
    const socketPath = await startHost(
      message => {
        seen.push((message as { method: string }).method)
      },
      socket => {
        hostSocket = socket
      },
    )
    const client = new BrowserBridgeClient([socketPath], logger)
    const noticed: string[] = []
    client.setNotificationHandler(n => noticed.push(n.method))

    const [a, b] = await Promise.all([
      client.call('tabs_context_mcp', {}),
      client.call('navigate', { url: 'https://example.test' }),
    ])
    expect((a.content?.[0] as { text: string }).text).toBe('tabs_context_mcp:ok')
    expect((b.content?.[0] as { text: string }).text).toBe('navigate:ok')
    expect(seen.sort()).toEqual(['navigate', 'tabs_context_mcp'])

    // Simulate the host pushing a notification frame without a requestId.
    hostSocket!.write(
      encodeFrame({ method: 'notifications/message', params: { prompt: 'hi' } }),
    )
    await Bun.sleep(20)
    expect(noticed).toEqual(['notifications/message'])
    expect(client.isConnected).toBe(true)
    client.close()
  })

  test('rejects pending calls with BROWSER_DISCONNECTED when no host is listening', async () => {
    const client = new BrowserBridgeClient(
      [join(tmpdir(), `openclaude-missing-${Date.now()}.sock`)],
      logger,
      { connectTimeoutMs: 100 },
    )
    await expect(client.call('navigate', {})).rejects.toThrow('BROWSER_DISCONNECTED')
  })
})
