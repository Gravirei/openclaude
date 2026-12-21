import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_UPLOAD_SIZE, UPLOAD_CHUNK_SIZE, decodeFrames, encodeFrame } from './browser/protocol.js'
import { BROWSER_PROTOCOL_VERSION } from './browser/types.js'
import { getSocketDir } from './common.js'

/**
 * End-to-end-ish test for the native messaging host framing: an MCP-side
 * client talks to the real `runChromeNativeHost` over its Unix socket and the
 * fake Chrome side speaks native messaging over the child's stdio. It guards
 * the requestId forwarding that correlates tool responses back to calls.
 */
describe.skipIf(process.platform === 'win32')('native messaging host', () => {
  let child: ChildProcess | null = null
  let socket: Socket | null = null
  let scratch: string | null = null

  afterEach(async () => {
    socket?.destroy()
    socket = null
    child?.kill()
    child = null
    if (scratch) await rm(scratch, { recursive: true, force: true })
    scratch = null
  })

  function createFrameReader(stream: NodeJS.ReadableStream): {
    next: (timeoutMs?: number) => Promise<unknown>
  } {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    const queue: unknown[] = []
    let waiting: {
      resolve: (message: unknown) => void
      reject: (error: Error) => void
      timer?: ReturnType<typeof setTimeout>
    } | null = null

    const drain = () => {
      try {
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        queue.push(...messages)
      } catch (error) {
        if (waiting?.timer) clearTimeout(waiting.timer)
        waiting?.reject(error as Error)
        waiting = null
        return
      }
      if (waiting && queue.length > 0) {
        const { resolve, timer } = waiting
        if (timer) clearTimeout(timer)
        waiting = null
        resolve(queue.shift())
      }
    }

    stream.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      drain()
    })
    stream.once('end', () => {
      if (waiting?.timer) clearTimeout(waiting.timer)
      waiting?.reject(new Error('stream ended'))
      waiting = null
    })

    return {
      next: (timeoutMs?: number) => {
        if (queue.length > 0) return Promise.resolve(queue.shift())
        return new Promise((resolve, reject) => {
          const waiter: typeof waiting = { resolve, reject }
          if (timeoutMs !== undefined) {
            waiter.timer = setTimeout(() => {
              if (waiting === waiter) waiting = null
              resolve(null)
            }, timeoutMs)
          }
          waiting = waiter
        })
      },
    }
  }

  test(
    'round-trips tool requests, identity handshake, and upload control frames',
    async () => {
      scratch = await mkdtemp(join(tmpdir(), 'openclaude-native-host-'))
      const scriptPath = join(scratch, 'host.ts')
      await writeFile(
        scriptPath,
        `import { runChromeNativeHost } from ${JSON.stringify(join(import.meta.dir, 'chromeNativeHost.ts'))}\nvoid runChromeNativeHost()\n`,
      )

      child = spawn(process.execPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, USER_TYPE: '' },
      })

      const hostSocketPath = join(getSocketDir(), `${child.pid}.sock`)
      const deadline = Date.now() + 5_000
      while (!existsSync(hostSocketPath) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(existsSync(hostSocketPath)).toBe(true)

      socket = createConnection(hostSocketPath)
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve)
        socket!.once('error', reject)
      })

      const mcpReader = createFrameReader(socket)
      const chromeReader = createFrameReader(child.stdout!)

      // Chrome -> native host identity handshake.
      child.stdin!.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'dev-1',
          browser: 'chrome',
          capabilities: ['upload'],
        }),
      )
      const identity = (await mcpReader.next()) as {
        type: string
        deviceId: string
        protocolVersion: number
      }
      expect(identity.type).toBe('identity')
      expect(identity.deviceId).toBe('dev-1')
      expect(identity.protocolVersion).toBe(BROWSER_PROTOCOL_VERSION)

      // Session state is broadcast and cached for replay to new clients.
      child.stdin!.write(
        encodeFrame({
          type: 'session_state',
          permissionMode: 'ask',
          sessionGrants: { read: ['https://example.test'], action: [] },
          sessionDenies: { read: [], action: [] },
        }),
      )
      expect(await mcpReader.next(1_000)).toMatchObject({
        type: 'session_state',
        sessionGrants: { read: ['https://example.test'], action: [] },
      })

      // MCP client -> native host tool request.
      socket.write(
        encodeFrame({
          requestId: 42,
          method: 'navigate',
          params: { url: 'https://example.test' },
        }),
      )

      // Native host -> Chrome. Skip lifecycle messages such as mcp_connected.
      let forwarded: {
        type: string
        requestId: number
        method: string
        params?: Record<string, unknown>
      }
      do {
        forwarded = (await chromeReader.next()) as typeof forwarded
      } while (forwarded.type !== 'tool_request')
      expect(forwarded.requestId).toBe(42)
      expect(forwarded.method).toBe('navigate')
      expect(forwarded.params).toEqual({ url: 'https://example.test' })

      // Chrome -> native host tool response; host -> MCP client.
      child.stdin!.write(
        encodeFrame({
          type: 'tool_response',
          requestId: 42,
          content: [{ type: 'text', text: 'navigated' }],
        }),
      )
      const response = (await mcpReader.next()) as {
        requestId: number
        content: Array<{ type: string; text: string }>
      }
      expect(response.requestId).toBe(42)
      expect(response.content).toEqual([{ type: 'text', text: 'navigated' }])

      // MCP client -> native host upload control forwarding.
      socket.write(
        encodeFrame({
          type: 'upload_begin',
          uploadId: 'u1',
          size: 3,
          name: 'a.txt',
          mime: 'text/plain',
        }),
      )
      let uploadBegin: Record<string, unknown>
      do {
        uploadBegin = (await chromeReader.next()) as Record<string, unknown>
      } while (uploadBegin.type !== 'upload_begin')
      expect(uploadBegin).toMatchObject({
        uploadId: 'u1',
        size: 3,
        name: 'a.txt',
      })

      // Chrome -> native host upload ack; host -> MCP client.
      child.stdin!.write(
        encodeFrame({ type: 'upload_ack', uploadId: 'u1', index: 0 }),
      )
      const ack = (await mcpReader.next()) as Record<string, unknown>
      expect(ack).toEqual({ type: 'upload_ack', uploadId: 'u1', index: 0 })

      // Oversized chunks are rejected by the host without reaching Chrome.
      socket.write(
        encodeFrame({
          type: 'upload_chunk',
          uploadId: 'u-big',
          index: 0,
          dataBase64: Buffer.alloc(UPLOAD_CHUNK_SIZE + 1, 1).toString('base64'),
        }),
      )
      const rejected = (await mcpReader.next()) as Record<string, unknown>
      expect(rejected).toMatchObject({
        type: 'upload_result',
        uploadId: 'u-big',
        ok: false,
      })

      // MCP client -> native host permission response forwarding.
      socket.write(
        encodeFrame({
          type: 'permission_response',
          requestId: 9,
          decision: 'allow_once',
        }),
      )
      const permissionResponse = (await chromeReader.next()) as Record<
        string,
        unknown
      >
      expect(permissionResponse).toMatchObject({
        type: 'permission_response',
        requestId: 9,
        decision: 'allow_once',
      })

      // A later MCP client receives the cached identity on connect.
      const secondSocket = createConnection(hostSocketPath)
      await new Promise<void>((resolve, reject) => {
        secondSocket.once('connect', resolve)
        secondSocket.once('error', reject)
      })
      const secondReader = createFrameReader(secondSocket)
      const replayed = (await secondReader.next()) as {
        type: string
        deviceId: string
      }
      expect(replayed.type).toBe('identity')
      expect(replayed.deviceId).toBe('dev-1')
      expect(await secondReader.next(1_000)).toMatchObject({
        type: 'session_state',
        sessionGrants: { read: ['https://example.test'], action: [] },
      })
      secondSocket.destroy()
      await new Promise(resolve => setTimeout(resolve, 50))
      socket.write(
        encodeFrame({ requestId: 43, method: 'get_page_text', params: {} }),
      )
      let nextFrame: Record<string, unknown>
      do {
        nextFrame = (await chromeReader.next()) as Record<string, unknown>
      } while (nextFrame.type === 'mcp_connected')
      expect(nextFrame.type).toBe('tool_request')
      expect(nextFrame.requestId).toBe(43)

      // Explicit reconnect control is forwarded to Chrome.
      socket.write(encodeFrame({ type: 'reconnect' }))
      let reconnectFrame: Record<string, unknown>
      do {
        reconnectFrame = (await chromeReader.next()) as Record<string, unknown>
      } while (reconnectFrame.type !== 'reconnect')
      expect(reconnectFrame.type).toBe('reconnect')

      socket.destroy()
      let disconnected: Record<string, unknown>
      do {
        disconnected = (await chromeReader.next()) as Record<string, unknown>
      } while (disconnected.type !== 'mcp_disconnected')
      expect(disconnected.type).toBe('mcp_disconnected')
    },
    15_000,
  )

  test(
    'round-trips a chunked upload and a permission request end to end',
    async () => {
      scratch = await mkdtemp(join(tmpdir(), 'openclaude-native-host-'))
      const scriptPath = join(scratch, 'host.ts')
      await writeFile(
        scriptPath,
        `import { runChromeNativeHost } from ${JSON.stringify(join(import.meta.dir, 'chromeNativeHost.ts'))}\nvoid runChromeNativeHost()\n`,
      )
      child = spawn(process.execPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, USER_TYPE: '' },
      })
      const hostSocketPath = join(getSocketDir(), `${child.pid}.sock`)
      const deadline = Date.now() + 5_000
      while (!existsSync(hostSocketPath) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(existsSync(hostSocketPath)).toBe(true)

      socket = createConnection(hostSocketPath)
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve)
        socket!.once('error', reject)
      })
      const mcpReader = createFrameReader(socket)
      const chromeReader = createFrameReader(child.stdout!)

      child.stdin!.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: 'dev-upload',
          browser: 'chrome',
        }),
      )
      expect(await mcpReader.next(1_000)).toMatchObject({
        type: 'identity',
        deviceId: 'dev-upload',
      })

      const nextChromeFrameOfType = async (type: string) => {
        let frame: Record<string, unknown>
        do {
          frame = (await chromeReader.next()) as Record<string, unknown>
        } while (frame.type !== type)
        return frame
      }
      const nextMcpFrameOfType = async (type: string) => {
        let frame: Record<string, unknown>
        do {
          frame = (await mcpReader.next()) as Record<string, unknown>
        } while (frame.type !== type)
        return frame
      }

      // Tool request marks the active permission client.
      socket.write(
        encodeFrame({ requestId: 100, method: 'read_page', params: {} }),
      )
      await nextChromeFrameOfType('tool_request')

      // Chrome -> client permission prompt, client -> Chrome decision.
      child.stdin!.write(
        encodeFrame({
          type: 'permission_request',
          requestId: 7,
          origin: 'https://fixture.test',
          category: 'action',
          toolName: 'computer',
        }),
      )
      const permissionRequest = await nextMcpFrameOfType('permission_request')
      expect(permissionRequest).toMatchObject({
        requestId: 7,
        origin: 'https://fixture.test',
        category: 'action',
        toolName: 'computer',
      })
      socket.write(
        encodeFrame({
          type: 'permission_response',
          requestId: 7,
          decision: 'allow_site_session',
        }),
      )
      expect(await nextChromeFrameOfType('permission_response')).toMatchObject({
        requestId: 7,
        decision: 'allow_site_session',
      })

      // Chunked upload: begin -> chunks -> complete -> result.
      const payload = Buffer.alloc(UPLOAD_CHUNK_SIZE + 10, 5)
      const chunks = [
        payload.subarray(0, UPLOAD_CHUNK_SIZE).toString('base64'),
        payload.subarray(UPLOAD_CHUNK_SIZE).toString('base64'),
      ]
      socket.write(
        encodeFrame({
          type: 'upload_begin',
          uploadId: 'upload-1',
          size: payload.length,
          name: 'fixture.bin',
          mime: 'application/octet-stream',
          sha256: 'abc',
        }),
      )
      expect(await nextChromeFrameOfType('upload_begin')).toMatchObject({
        uploadId: 'upload-1',
        size: payload.length,
        name: 'fixture.bin',
      })
      for (let index = 0; index < chunks.length; index++) {
        socket.write(
          encodeFrame({
            type: 'upload_chunk',
            uploadId: 'upload-1',
            index,
            dataBase64: chunks[index],
          }),
        )
        expect(await nextChromeFrameOfType('upload_chunk')).toMatchObject({
          uploadId: 'upload-1',
          index,
          dataBase64: chunks[index],
        })
        child.stdin!.write(
          encodeFrame({ type: 'upload_ack', uploadId: 'upload-1', index }),
        )
        expect(await nextMcpFrameOfType('upload_ack')).toEqual({
          type: 'upload_ack',
          uploadId: 'upload-1',
          index,
        })
      }
      socket.write(encodeFrame({ type: 'upload_complete', uploadId: 'upload-1' }))
      expect(await nextChromeFrameOfType('upload_complete')).toMatchObject({
        uploadId: 'upload-1',
      })
      child.stdin!.write(
        encodeFrame({
          type: 'upload_result',
          uploadId: 'upload-1',
          ok: true,
        }),
      )
      expect(await nextMcpFrameOfType('upload_result')).toMatchObject({
        uploadId: 'upload-1',
        ok: true,
      })

      // Oversized upload declarations are rejected before reaching Chrome.
      socket.write(
        encodeFrame({
          type: 'upload_begin',
          uploadId: 'upload-big',
          size: MAX_UPLOAD_SIZE + 1,
          name: 'too-big.bin',
        }),
      )
      expect(await nextMcpFrameOfType('upload_result')).toMatchObject({
        uploadId: 'upload-big',
        ok: false,
      })
    },
    15_000,
  )

  test(
    'shuts down cleanly on stdin EOF without notifying Chrome of a disconnect',
    async () => {
      scratch = await mkdtemp(join(tmpdir(), 'openclaude-native-host-'))
      const scriptPath = join(scratch, 'host.ts')
      await writeFile(
        scriptPath,
        `import { runChromeNativeHost } from ${JSON.stringify(join(import.meta.dir, 'chromeNativeHost.ts'))}\nvoid runChromeNativeHost()\n`,
      )
      child = spawn(process.execPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, USER_TYPE: '' },
      })
      const runningChild = child
      const hostSocketPath = join(getSocketDir(), `${runningChild.pid}.sock`)
      const deadline = Date.now() + 5_000
      while (!existsSync(hostSocketPath) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(existsSync(hostSocketPath)).toBe(true)

      const chromeReader = createFrameReader(runningChild.stdout!)
      socket = createConnection(hostSocketPath)
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve)
        socket!.once('error', reject)
      })
      await new Promise(resolve => setTimeout(resolve, 50))

      const exitPromise = new Promise<{
        code: number | null
        signal: NodeJS.Signals | null
      }>((resolve, reject) => {
        runningChild.once('exit', (code, signal) => resolve({ code, signal }))
        setTimeout(() => reject(new Error('Native host did not exit')), 5_000)
      })
      runningChild.stdin!.end()
      const exit = await exitPromise
      expect(exit.code).toBe(0)
      expect(existsSync(hostSocketPath)).toBe(false)

      const frames: unknown[] = []
      for (;;) {
        const frame = await chromeReader.next(50)
        if (!frame) break
        frames.push(frame)
      }
      expect(
        frames.some(
          frame =>
            frame !== null &&
            typeof frame === 'object' &&
            (frame as { type?: unknown }).type === 'mcp_disconnected',
        ),
      ).toBe(false)
      child = null
    },
    15_000,
  )

  test(
    'routes permission requests only to the client that issued the last tool request',
    async () => {
      scratch = await mkdtemp(join(tmpdir(), 'openclaude-native-host-'))
      const scriptPath = join(scratch, 'host.ts')
      await writeFile(
        scriptPath,
        `import { runChromeNativeHost } from ${JSON.stringify(join(import.meta.dir, 'chromeNativeHost.ts'))}\nvoid runChromeNativeHost()\n`,
      )

      child = spawn(process.execPath, [scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, USER_TYPE: '' },
      })
      const hostSocketPath = join(getSocketDir(), `${child.pid}.sock`)
      const deadline = Date.now() + 5_000
      while (!existsSync(hostSocketPath) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(existsSync(hostSocketPath)).toBe(true)

      const socketA = createConnection(hostSocketPath)
      const socketB = createConnection(hostSocketPath)
      try {
        await Promise.all(
          [socketA, socketB].map(
            conn =>
              new Promise<void>((resolve, reject) => {
                conn.once('connect', resolve)
                conn.once('error', reject)
              }),
          ),
        )
        socket = socketA
        const readerA = createFrameReader(socketA)
        const readerB = createFrameReader(socketB)
        const chromeReader = createFrameReader(child.stdout!)

        const waitForToolRequest = async (requestId: number) => {
          let frame: Record<string, unknown>
          do {
            frame = (await chromeReader.next()) as Record<string, unknown>
          } while (
            frame.type !== 'tool_request' ||
            frame.requestId !== requestId
          )
        }

        socketA.write(
          encodeFrame({ requestId: 1, method: 'read_page', params: {} }),
        )
        await waitForToolRequest(1)
        child.stdin!.write(
          encodeFrame({
            type: 'permission_request',
            requestId: 55,
            origin: 'https://a.test',
            category: 'read',
            toolName: 'read_page',
          }),
        )
        expect(await readerA.next(1_000)).toMatchObject({
          type: 'permission_request',
          requestId: 55,
        })
        expect(await readerB.next(150)).toBeNull()

        socketB.write(
          encodeFrame({ requestId: 2, method: 'get_page_text', params: {} }),
        )
        await waitForToolRequest(2)
        child.stdin!.write(
          encodeFrame({
            type: 'permission_request',
            requestId: 56,
            origin: 'https://b.test',
            category: 'read',
            toolName: 'get_page_text',
          }),
        )
        expect(await readerB.next(1_000)).toMatchObject({
          type: 'permission_request',
          requestId: 56,
        })
        expect(await readerA.next(150)).toBeNull()
      } finally {
        socketA.destroy()
        socketB.destroy()
      }
    },
    15_000,
  )
})
