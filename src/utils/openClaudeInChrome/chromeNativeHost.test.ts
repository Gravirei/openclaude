import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFrames, encodeFrame } from './browser/protocol.js'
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
    next: () => Promise<unknown>
  } {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    const queue: unknown[] = []
    let waiting: {
      resolve: (message: unknown) => void
      reject: (error: Error) => void
    } | null = null

    const drain = () => {
      try {
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        queue.push(...messages)
      } catch (error) {
        waiting?.reject(error as Error)
        waiting = null
        return
      }
      if (waiting && queue.length > 0) {
        const { resolve } = waiting
        waiting = null
        resolve(queue.shift())
      }
    }

    stream.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      drain()
    })
    stream.once('end', () => {
      waiting?.reject(new Error('stream ended'))
      waiting = null
    })

    return {
      next: () => {
        if (queue.length > 0) return Promise.resolve(queue.shift())
        return new Promise((resolve, reject) => {
          waiting = { resolve, reject }
        })
      },
    }
  }

  test(
    'round-trips a tool request and response with requestId correlation',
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

      const chromeReader = createFrameReader(child.stdout!)

      // MCP client -> native host
      socket.write(
        encodeFrame({
          requestId: 42,
          method: 'navigate',
          params: { url: 'https://example.test' },
        }),
      )

      // Native host -> Chrome (stdout). The host also sends mcp_connected and
      // other lifecycle messages, so skip until the tool_request arrives.
      let forwarded: {
        type: string
        requestId: number
        method: string
        params?: Record<string, unknown>
      }
      do {
        forwarded = (await chromeReader.next()) as typeof forwarded
      } while (forwarded.type !== 'tool_request')
      expect(forwarded.type).toBe('tool_request')
      expect(forwarded.requestId).toBe(42)
      expect(forwarded.method).toBe('navigate')
      expect(forwarded.params).toEqual({ url: 'https://example.test' })

      // Native host -> MCP client
      const mcpReader = createFrameReader(socket)

      // Chrome -> native host (stdin)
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
    },
    15_000,
  )
})
