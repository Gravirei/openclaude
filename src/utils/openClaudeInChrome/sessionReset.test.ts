import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFrames } from './browser/protocol.js'
import { sendSessionResetToPath } from './sessionReset.js'

describe.skipIf(process.platform === 'win32')('session reset notification', () => {
  let server: Server | null = null
  let dir: string | null = null

  afterEach(() => {
    server?.close()
    server = null
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  test('sends a framed session_reset control message over a host socket', async () => {
    dir = mkdtempSync(join(tmpdir(), 'openclaude-session-reset-'))
    const socketPath = join(dir, 'host.sock')
    const received: unknown[] = []
    server = createServer(socket => {
      let buffer: import('node:buffer').Buffer = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeFrames(buffer)
        buffer = decoded.rest
        received.push(...decoded.messages)
      })
    })
    await new Promise<void>(resolve => server!.listen(socketPath, resolve))

    expect(await sendSessionResetToPath(socketPath, 500)).toBe(true)
    await Bun.sleep(20)
    expect(received).toEqual([{ type: 'session_reset' }])
  })

  test('returns false when no host is listening', async () => {
    expect(
      await sendSessionResetToPath(
        join(tmpdir(), `openclaude-missing-reset-${Date.now()}.sock`),
        100,
      ),
    ).toBe(false)
  })
})
