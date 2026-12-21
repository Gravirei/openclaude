import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BrowserBridgeClient,
  MAX_UPLOAD_SIZE,
  UPLOAD_CHUNK_SIZE,
  decodeFrames,
  encodeFrame,
  splitUploadChunks,
} from './protocol.js'
import { BROWSER_PROTOCOL_VERSION } from './types.js'
import type { Logger, PermissionRequestPayload } from './types.js'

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

  test('splits uploads into frame-safe base64 chunks', () => {
    const data = Buffer.alloc(UPLOAD_CHUNK_SIZE + 123, 7)
    const chunks = splitUploadChunks(data)
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'base64')).toBeLessThanOrEqual(
        UPLOAD_CHUNK_SIZE,
      )
      expect(encodeFrame({ type: 'upload_chunk', dataBase64: chunk }).length)
        .toBeLessThanOrEqual(1024 * 1024)
    }
    expect(Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'base64'))))
      .toEqual(data)
    expect(splitUploadChunks(Buffer.alloc(0))).toEqual([])
    expect(() => splitUploadChunks(Buffer.alloc(MAX_UPLOAD_SIZE + 1))).toThrow(
      'Upload exceeds',
    )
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
    identity: Record<string, unknown> = {
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      extensionVersion: '0.39.0',
      deviceId: 'test-device',
      browser: 'chrome',
    },
  ): Promise<string> {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-bridge-'))
    const socketPath = join(dir, 'host.sock')
    server = createServer(socket => {
      socket.write(encodeFrame({ type: 'identity', ...identity }))
      onConnection?.(socket)
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        for (const message of messages) {
          onRequest?.(message)
          const record = message as { requestId?: unknown; method?: unknown }
          if (typeof record.requestId !== 'number') continue
          socket.write(encodeFrame({
            requestId: record.requestId,
            content: [{ type: 'text', text: `${String(record.method)}:ok` }],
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

  test('receives identity, permission requests, and sends permission responses', async () => {
    const seen: unknown[] = []
    let hostSocket: import('node:net').Socket | null = null
    const socketPath = await startHost(
      message => seen.push(message),
      socket => {
        hostSocket = socket
      },
    )
    const client = new BrowserBridgeClient([socketPath], logger)
    const requests: PermissionRequestPayload[] = []
    client.setPermissionRequestHandler(request => requests.push(request))
    await client.connect()
    const identity = await client.waitForIdentity(500)
    expect(identity?.deviceId).toBe('test-device')
    expect(identity?.protocolVersion).toBe(BROWSER_PROTOCOL_VERSION)
    expect(client.protocolError).toBeNull()

    await client.call('tabs_context_mcp', {})
    hostSocket!.write(
      encodeFrame({
        type: 'permission_request',
        requestId: 77,
        origin: 'https://example.test',
        category: 'action',
        toolName: 'computer',
      }),
    )
    await Bun.sleep(20)
    expect(requests).toEqual([
      {
        requestId: 77,
        origin: 'https://example.test',
        category: 'action',
        toolName: 'computer',
      },
    ])
    await client.respondToPermission(77, 'allow_once')
    await Bun.sleep(20)
    expect(seen).toContainEqual({
      type: 'permission_response',
      requestId: 77,
      decision: 'allow_once',
    })
    client.close()
  })

  test('rejects calls when the extension handshake protocol version is incompatible', async () => {
    const socketPath = await startHost(undefined, undefined, {
      protocolVersion: 1,
      extensionVersion: '0.0.1',
      deviceId: 'old-device',
      browser: 'chrome',
    })
    const client = new BrowserBridgeClient([socketPath], logger)
    await expect(client.call('navigate', {})).rejects.toThrow(
      'BROWSER_PROTOCOL_INCOMPATIBLE',
    )
    client.close()
  })

  test('rejects older extension versions even with a matching protocol', async () => {
    const socketPath = await startHost(undefined, undefined, {
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      extensionVersion: '0.38.0',
      deviceId: 'old-version-device',
      browser: 'chrome',
    })
    const client = new BrowserBridgeClient([socketPath], logger)
    await expect(client.call('navigate', {})).rejects.toThrow(
      'older than required',
    )
    client.close()
  })

  test('records session_state frames from the extension', async () => {
    let hostSocket: import('node:net').Socket | null = null
    const socketPath = await startHost(undefined, socket => {
      hostSocket = socket
    })
    const client = new BrowserBridgeClient([socketPath], logger)
    expect(await client.connect()).toBe(true)
    await client.waitForIdentity(500)
    hostSocket!.write(
      encodeFrame({
        type: 'session_state',
        permissionMode: 'follow_a_plan',
        sessionGrants: { read: ['https://a.test'], action: [] },
        sessionDenies: { read: [], action: ['https://b.test'] },
        extensionVersion: '0.39.0',
        protocolVersion: BROWSER_PROTOCOL_VERSION,
      }),
    )
    const state = await client.waitForSessionState(500)
    expect(state).toEqual({
      permissionMode: 'follow_a_plan',
      sessionGrants: { read: ['https://a.test'], action: [] },
      sessionDenies: { read: [], action: ['https://b.test'] },
      extensionVersion: '0.39.0',
      protocolVersion: BROWSER_PROTOCOL_VERSION,
    })
    expect(client.sessionStateInfo).toEqual(state)
    client.close()
  })

  test('uploads blobs in chunks and waits for extension acks', async () => {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-upload-'))
    const socketPath = join(dir, 'host.sock')
    const received: Array<Record<string, unknown>> = []
    const chunks = new Map<number, Buffer>()
    server = createServer(socket => {
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'upload-device',
          browser: 'chrome',
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeFrames(buffer)
        buffer = decoded.rest
        for (const message of decoded.messages) {
          const record = message as Record<string, unknown>
          received.push(record)
          if (record.type === 'upload_chunk') {
            chunks.set(
              Number(record.index),
              Buffer.from(String(record.dataBase64), 'base64'),
            )
            socket.write(
              encodeFrame({
                type: 'upload_ack',
                uploadId: record.uploadId,
                index: record.index,
              }),
            )
          }
          if (record.type === 'upload_complete') {
            const data = Buffer.concat(
              [...chunks.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, value]) => value),
            )
            socket.write(
              encodeFrame({
                type: 'upload_result',
                uploadId: record.uploadId,
                ok: true,
                size: data.length,
              }),
            )
          }
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    const client = new BrowserBridgeClient([socketPath], logger)

    const data = Buffer.alloc(UPLOAD_CHUNK_SIZE + 50, 3)
    const { result, uploadId } = await client.uploadBlob({
      data,
      name: 'test.bin',
      mime: 'application/octet-stream',
    })
    expect(result).toEqual({ ok: true, size: data.length })
    expect(typeof uploadId).toBe('string')
    expect(received.map(entry => entry.type)).toEqual([
      'upload_begin',
      'upload_chunk',
      'upload_chunk',
      'upload_complete',
    ])
    expect(Buffer.concat([...chunks.values()])).toEqual(data)
    client.close()
  })

  test('rejects pending calls when the extension returns an error frame', async () => {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-error-'))
    const socketPath = join(dir, 'host.sock')
    server = createServer(socket => {
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'error-device',
          browser: 'chrome',
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeFrames(buffer)
        buffer = decoded.rest
        for (const message of decoded.messages) {
          const record = message as { requestId?: number }
          if (typeof record.requestId !== 'number') continue
          socket.write(
            encodeFrame({
              type: 'error',
              requestId: record.requestId,
              error: 'boom from extension',
            }),
          )
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    const client = new BrowserBridgeClient([socketPath], logger)
    await expect(client.call('navigate', {})).rejects.toThrow(
      'boom from extension',
    )
    client.close()
  })

  test('refuses calls when the extension never completes the identity handshake', async () => {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-noid-'))
    const socketPath = join(dir, 'host.sock')
    server = createServer(() => {
      // Accept the connection but never send an identity frame.
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    const client = new BrowserBridgeClient([socketPath], logger, {
      connectTimeoutMs: 500,
      identityTimeoutMs: 100,
    })
    await expect(client.call('navigate', {})).rejects.toThrow(
      'BROWSER_PROTOCOL_INCOMPATIBLE',
    )
    client.close()
  })

  test('returns extension-reported upload failures instead of throwing', async () => {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-upload-'))
    const socketPath = join(dir, 'host.sock')
    server = createServer(socket => {
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'upload-device',
          browser: 'chrome',
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeFrames(buffer)
        buffer = decoded.rest
        for (const message of decoded.messages) {
          const record = message as Record<string, unknown>
          if (record.type === 'upload_chunk') {
            socket.write(
              encodeFrame({
                type: 'upload_ack',
                uploadId: record.uploadId,
                index: record.index,
              }),
            )
          }
          if (record.type === 'upload_complete') {
            socket.write(
              encodeFrame({
                type: 'upload_result',
                uploadId: record.uploadId,
                ok: false,
                error: 'Upload checksum mismatch',
              }),
            )
          }
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))
    const client = new BrowserBridgeClient([socketPath], logger)
    const { result } = await client.uploadBlob({
      data: Buffer.from('hello'),
      name: 'hello.txt',
    })
    expect(result).toEqual({ ok: false, error: 'Upload checksum mismatch' })
    client.close()
  })
})
