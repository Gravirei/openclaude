import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFrames, encodeFrame } from './protocol.js'
import { BrowserRegistry } from './registry.js'
import { BROWSER_PROTOCOL_VERSION } from './types.js'
import type { Logger } from './types.js'

const logger: Logger = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

describe.skipIf(process.platform === 'win32')('BrowserRegistry', () => {
  let servers: Server[] = []
  let dirs: string[] = []
  let sockets: Socket[] = []
  const registries: BrowserRegistry[] = []

  afterEach(() => {
    for (const registry of registries) registry.close()
    registries.length = 0
    for (const socket of sockets) socket.destroy()
    sockets = []
    for (const server of servers) server.close()
    servers = []
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs = []
  })

  async function startHost(
    deviceId: string,
    browser: string,
    replyPrefix: string,
    protocolVersion = BROWSER_PROTOCOL_VERSION,
  ): Promise<{ socketPath: string; requests: string[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'openclaude-browser-registry-'))
    dirs.push(dir)
    const socketPath = join(dir, 'host.sock')
    const requests: string[] = []
    const server = createServer(socket => {
      sockets.push(socket)
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion,
          extensionVersion: '0.39.0',
          deviceId,
          browser,
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeFrames(buffer)
        buffer = decoded.rest
        for (const message of decoded.messages) {
          const record = message as { requestId?: number; method?: string }
          if (typeof record.requestId !== 'number') continue
          requests.push(String(record.method))
          socket.write(
            encodeFrame({
              requestId: record.requestId,
              content: [
                { type: 'text', text: `${replyPrefix}:${String(record.method)}` },
              ],
            }),
          )
        }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    return { socketPath, requests }
  }

  test('discovers multiple browsers, selects one, and routes calls to it', async () => {
    const hostA = await startHost('device-a', 'chrome', 'A')
    const hostB = await startHost('device-b', 'edge', 'B')
    let selectedId: string | undefined
    const registry = new BrowserRegistry({
      getPaths: () => [hostA.socketPath, hostB.socketPath],
      logger,
      getSelectedDeviceId: () => selectedId,
      setSelectedDeviceId: id => {
        selectedId = id
      },
      connectTimeoutMs: 500,
      identityTimeoutMs: 500,
    })
    registries.push(registry)

    const listed = await registry.listBrowsers()
    expect(listed).toHaveLength(2)
    expect(listed.map(info => info.deviceId).sort()).toEqual([
      'device-a',
      'device-b',
    ])
    expect(listed.every(info => info.compatible)).toBe(true)
    expect(listed.every(info => !info.selected)).toBe(true)

    await expect(registry.call('navigate', {})).rejects.toThrow(
      'MULTIPLE_BROWSERS_CONNECTED',
    )

    const selected = await registry.selectBrowser('device-a')
    expect(selected.selected).toBe(true)
    expect(selectedId).toBe('device-a')

    const result = await registry.call('navigate', { url: 'https://x.test' })
    expect(result.content).toEqual([{ type: 'text', text: 'A:navigate' }])
    expect(hostA.requests).toEqual(['navigate'])
    expect(hostB.requests).toEqual([])

    const relisted = await registry.listBrowsers()
    expect(relisted.find(info => info.deviceId === 'device-a')?.selected).toBe(
      true,
    )
    expect(relisted.find(info => info.deviceId === 'device-b')?.selected).toBe(
      false,
    )

    await expect(registry.selectBrowser('missing')).rejects.toThrow(
      'BROWSER_NOT_FOUND',
    )
  })

  test('marks incompatible protocol versions and refuses calls', async () => {
    const oldHost = await startHost('old-device', 'chrome', 'OLD', 1)
    const registry = new BrowserRegistry({
      getPaths: () => [oldHost.socketPath],
      logger,
      connectTimeoutMs: 500,
      identityTimeoutMs: 500,
    })
    registries.push(registry)

    const listed = await registry.listBrowsers()
    expect(listed).toHaveLength(1)
    expect(listed[0]!.compatible).toBe(false)
    await expect(registry.call('navigate', {})).rejects.toThrow(
      'BROWSER_PROTOCOL_INCOMPATIBLE',
    )
  })
})
