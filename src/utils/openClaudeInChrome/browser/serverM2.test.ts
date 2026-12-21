import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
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

type RecordedRequest = {
  requestId: number
  method: string
  params?: Record<string, unknown>
}

type FakeHost = {
  socketPath: string
  requests: RecordedRequest[]
  uploads: Array<{
    uploadId: string
    name: string
    mime?: string
    data: Buffer
  }>
  connections: Socket[]
  close: () => void
}

describe.skipIf(process.platform === 'win32')('browser MCP server M2 tools', () => {
  const hosts: FakeHost[] = []
  const servers: Server[] = []
  const clients: Client[] = []
  const mcpServers: Array<{ close: () => Promise<void> }> = []
  const dirs: string[] = []

  afterEach(async () => {
    for (const client of clients) {
      await client.close().catch(() => {})
    }
    clients.length = 0
    for (const server of mcpServers) {
      await server.close().catch(() => {})
    }
    mcpServers.length = 0
    for (const host of hosts) host.close()
    hosts.length = 0
    for (const server of servers) server.close()
    servers.length = 0
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function makeDir(prefix = 'openclaude-m2-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  async function startFakeHost(options: {
    deviceId: string
    browser?: string
    handleRequest: (request: RecordedRequest) => Record<string, unknown>
  }): Promise<FakeHost> {
    const dir = makeDir('openclaude-host-')
    const socketPath = join(dir, 'host.sock')
    const pendingUploads = new Map<
      string,
      { name: string; mime?: string; size: number; chunks: Map<number, Buffer> }
    >()
    const host: FakeHost = {
      socketPath,
      requests: [],
      uploads: [],
      connections: [],
      close: () => {
        for (const socket of host.connections) socket.destroy()
        host.connections.length = 0
      },
    }
    const server = createServer(socket => {
      host.connections.push(socket)
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: options.deviceId,
          browser: options.browser ?? 'chrome',
          capabilities: ['upload'],
        }),
      )
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        const { messages, rest } = decodeFrames(buffer)
        buffer = rest
        for (const message of messages) {
          const record = message as Record<string, unknown>
          if (record.type === 'upload_begin') {
            pendingUploads.set(String(record.uploadId), {
              name: String(record.name || ''),
              mime: typeof record.mime === 'string' ? record.mime : undefined,
              size: Number(record.size || 0),
              chunks: new Map(),
            })
            continue
          }
          if (record.type === 'upload_chunk') {
            const pending = pendingUploads.get(String(record.uploadId))
            if (pending) {
              pending.chunks.set(
                Number(record.index),
                Buffer.from(String(record.dataBase64 || ''), 'base64'),
              )
            }
            socket.write(
              encodeFrame({
                type: 'upload_ack',
                uploadId: record.uploadId,
                index: record.index,
              }),
            )
            continue
          }
          if (record.type === 'upload_complete') {
            const uploadId = String(record.uploadId)
            const pending = pendingUploads.get(uploadId)
            if (!pending) {
              socket.write(
                encodeFrame({
                  type: 'upload_result',
                  uploadId,
                  ok: false,
                  error: 'No such upload',
                }),
              )
              continue
            }
            const data = Buffer.concat(
              [...pending.chunks.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, value]) => value),
            )
            host.uploads.push({
              uploadId,
              name: pending.name,
              mime: pending.mime,
              data,
            })
            pendingUploads.delete(uploadId)
            socket.write(
              encodeFrame({
                type: 'upload_result',
                uploadId,
                ok: true,
                size: data.length,
              }),
            )
            continue
          }
          if (typeof record.requestId !== 'number') continue
          const request: RecordedRequest = {
            requestId: record.requestId,
            method: String(record.method || ''),
            params:
              record.params && typeof record.params === 'object'
                ? (record.params as Record<string, unknown>)
                : undefined,
          }
          host.requests.push(request)
          const response = options.handleRequest(request)
          socket.write(
            encodeFrame({ requestId: request.requestId, ...response }),
          )
        }
      })
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    servers.push(server)
    hosts.push(host)
    return host
  }

  function makeContext(
    socketPath: string,
    extraPaths: string[],
    selected?: { value?: string },
  ): BrowserContext {
    return {
      serverName: 'OpenClaude in Chrome',
      logger,
      socketPath,
      getSocketPaths: () => extraPaths,
      clientTypeId: 'openclaude',
      onAuthenticationError: () => {},
      onToolCallDisconnected: () => 'Extension is not connected.',
      onExtensionPaired: () => {},
      getPersistedDeviceId: () => undefined,
      getSelectedBrowserDeviceId: () => selected?.value,
      setSelectedBrowserDeviceId: deviceId => {
        if (selected) selected.value = deviceId
      },
      initialPermissionMode: 'ask',
      trackEvent: () => {},
    }
  }

  async function connectClient(context: BrowserContext): Promise<Client> {
    const mcpServer = createOpenClaudeInChromeMcpServer(context)
    mcpServers.push(mcpServer)
    const [clientTransport, serverTransport] = createLinkedTransportPair()
    await mcpServer.connect(serverTransport)
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(clientTransport)
    clients.push(client)
    return client
  }

  test('lists, selects, and cycles connected browsers', async () => {
    const hostA = await startFakeHost({
      deviceId: 'dev-a',
      browser: 'chrome',
      handleRequest: request => ({
        content: [{ type: 'text', text: `${request.method}:A` }],
      }),
    })
    const hostB = await startFakeHost({
      deviceId: 'dev-b',
      browser: 'brave',
      handleRequest: request => ({
        content: [{ type: 'text', text: `${request.method}:B` }],
      }),
    })
    const selected: { value?: string } = {}
    const client = await connectClient(
      makeContext(hostA.socketPath, [hostB.socketPath], selected),
    )
    const listed = await client.callTool({
      name: 'list_connected_browsers',
      arguments: {},
    })
    const browsers = JSON.parse(
      (listed.content as Array<{ text: string }>)[0].text,
    ).browsers as Array<Record<string, unknown>>
    expect(browsers.map(browser => browser.deviceId).sort()).toEqual([
      'dev-a',
      'dev-b',
    ])
    expect(browsers.find(browser => browser.deviceId === 'dev-b')).toMatchObject({
      browser: 'brave',
      extensionVersion: '0.39.0',
      compatible: true,
    })

    const selectedB = await client.callTool({
      name: 'select_browser',
      arguments: { deviceId: 'dev-b' },
    })
    expect(
      JSON.parse((selectedB.content as Array<{ text: string }>)[0].text)
        .selectedBrowser,
    ).toMatchObject({ deviceId: 'dev-b', selected: true })
    expect(selected.value).toBe('dev-b')

    const routed = await client.callTool({
      name: 'tabs_context_mcp',
      arguments: {},
    })
    expect((routed.content as Array<{ text: string }>)[0].text).toBe(
      'tabs_context_mcp:B',
    )
    expect(hostB.requests.some(request => request.method === 'tabs_context_mcp')).toBe(
      true,
    )

    const cycled = await client.callTool({ name: 'switch_browser', arguments: {} })
    expect(
      JSON.parse((cycled.content as Array<{ text: string }>)[0].text)
        .selectedBrowser.deviceId,
    ).toBe('dev-a')
    expect(selected.value).toBe('dev-a')

    const unknown = await client.callTool({
      name: 'select_browser',
      arguments: { deviceId: 'missing' },
    })
    expect(unknown.isError).toBe(true)
    expect(JSON.stringify(unknown.content)).toContain('no connected browser')
  })

  test('file_upload validates files, transfers chunks, and invokes file_upload', async () => {
    const dir = mkdtempSync(join(process.cwd(), '.tmp-m2-upload-'))
    dirs.push(dir)
    const filePath = join(dir, 'hello.txt')
    writeFileSync(filePath, 'upload-bytes')
    const credentialPath = join(dir, '.env')
    writeFileSync(credentialPath, 'SECRET=1')
    const host = await startFakeHost({
      deviceId: 'dev-upload',
      handleRequest: request => {
        if (request.method === 'file_upload') {
          return {
            content: [
              {
                type: 'text',
                text: `Uploaded ${(request.params?.uploads as unknown[] | undefined)?.length || 0} file(s)`,
              },
            ],
          }
        }
        return { content: [{ type: 'text', text: `${request.method}:ok` }] }
      },
    })
    const client = await connectClient(makeContext(host.socketPath, []))
    const result = await client.callTool({
      name: 'file_upload',
      arguments: {
        tabId: 5,
        ref: 'e3',
        file_path: filePath,
      },
    })
    expect(result.isError).toBeUndefined()
    expect(JSON.stringify(result.content)).toContain('Uploaded 1 file(s)')
    expect(host.uploads).toHaveLength(1)
    expect(host.uploads[0].name).toBe('hello.txt')
    expect(host.uploads[0].mime).toBe('text/plain')
    expect(host.uploads[0].data.toString()).toBe('upload-bytes')
    const uploadCall = host.requests.find(
      request => request.method === 'file_upload',
    )
    expect(uploadCall?.params).toMatchObject({
      tabId: 5,
      ref: 'e3',
      permissionMode: 'ask',
    })
    expect(
      (uploadCall?.params?.uploads as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      uploadId: host.uploads[0].uploadId,
      name: 'hello.txt',
      mimeType: 'text/plain',
      size: 12,
    })

    const requestCount = host.requests.length
    const uploadCount = host.uploads.length
    const rejected = await client.callTool({
      name: 'file_upload',
      arguments: { tabId: 5, ref: 'e3', file_path: credentialPath },
    })
    expect(rejected.isError).toBe(true)
    expect(JSON.stringify(rejected.content)).toContain('credential-like')
    expect(host.requests.length).toBe(requestCount)
    expect(host.uploads.length).toBe(uploadCount)
  })

  test('upload_image uses the latest screenshot and explicit base64 payloads', async () => {
    const imageBytes = Buffer.from('png-screenshot-bytes')
    const secondImage = Buffer.from('base64-image')
    const host = await startFakeHost({
      deviceId: 'dev-image',
      handleRequest: request => {
        if (request.method === 'computer') {
          return {
            content: [
              {
                type: 'image',
                data: imageBytes.toString('base64'),
                mimeType: 'image/png',
              },
            ],
          }
        }
        if (request.method === 'file_upload') {
          return {
            content: [
              {
                type: 'text',
                text: `Uploaded ${(request.params?.uploads as unknown[] | undefined)?.length || 0} file(s)`,
              },
            ],
          }
        }
        return { content: [{ type: 'text', text: `${request.method}:ok` }] }
      },
    })
    const client = await connectClient(makeContext(host.socketPath, []))
    const noImage = await client.callTool({
      name: 'upload_image',
      arguments: { tabId: 2, ref: 'e-input' },
    })
    expect(noImage.isError).toBe(true)
    expect(JSON.stringify(noImage.content)).toContain('No image available')

    await client.callTool({
      name: 'computer',
      arguments: { tabId: 2, action: 'screenshot' },
    })
    const fromScreenshot = await client.callTool({
      name: 'upload_image',
      arguments: { tabId: 2, ref: 'e-input', name: 'shot.png' },
    })
    expect(fromScreenshot.isError).toBeUndefined()
    expect(JSON.stringify(fromScreenshot.content)).toContain('Uploaded 1 file(s)')
    expect(host.uploads).toHaveLength(1)
    expect(host.uploads[0]).toMatchObject({
      name: 'shot.png',
      mime: 'image/png',
    })
    expect(host.uploads[0].data).toEqual(imageBytes)

    const fromBase64 = await client.callTool({
      name: 'upload_image',
      arguments: {
        tabId: 2,
        ref: 'e-input',
        image_base64: secondImage.toString('base64'),
        mime_type: 'image/jpeg',
        name: 'explicit.jpg',
      },
    })
    expect(fromBase64.isError).toBeUndefined()
    expect(host.uploads).toHaveLength(2)
    expect(host.uploads[1]).toMatchObject({
      name: 'explicit.jpg',
      mime: 'image/jpeg',
    })
    expect(host.uploads[1].data).toEqual(secondImage)
  })

  test('gif_creator export downloads chunks and writes a safe save_path', async () => {
    const gifBytes = Buffer.from('helloabc')
    const chunkB64 = [
      gifBytes.subarray(0, 5).toString('base64'),
      gifBytes.subarray(5).toString('base64'),
    ]
    const host = await startFakeHost({
      deviceId: 'dev-gif',
      handleRequest: request => {
        if (request.method === 'gif_creator') {
          return {
            content: [
              {
                type: 'text',
                text: 'Exported GIF recording g1: 2 frames, 8 bytes',
              },
            ],
            download: {
              downloadId: 'dl-1',
              size: gifBytes.length,
              name: 'rec.gif',
              mimeType: 'image/gif',
              chunks: 2,
            },
          }
        }
        if (request.method === 'get_download_chunk') {
          const index = Number(request.params?.index)
          return {
            content: [{ type: 'text', text: chunkB64[index] || '' }],
          }
        }
        return { content: [{ type: 'text', text: `${request.method}:ok` }] }
      },
    })
    const workDir = mkdtempSync(join(process.cwd(), '.tmp-m2-gif-'))
    dirs.push(workDir)
    const savePath = relative(process.cwd(), join(workDir, 'out.gif'))
    const client = await connectClient(makeContext(host.socketPath, []))

    const unsafe = await client.callTool({
      name: 'gif_creator',
      arguments: {
        action: 'export',
        tabId: 1,
        recording_id: 'g1',
        save_path: '../escape.gif',
      },
    })
    expect(unsafe.isError).toBe(true)
    expect(JSON.stringify(unsafe.content)).toContain('inside the working directory')
    expect(host.requests).toHaveLength(0)

    const result = await client.callTool({
      name: 'gif_creator',
      arguments: {
        action: 'export',
        tabId: 1,
        recording_id: 'g1',
        save_path: savePath,
      },
    })
    expect(result.isError).toBeUndefined()
    expect(JSON.stringify(result.content)).toContain('Exported GIF recording g1')
    expect(JSON.stringify(result.content)).toContain('Saved GIF to')
    expect(readFileSync(join(workDir, 'out.gif'))).toEqual(gifBytes)
    expect(
      host.requests.filter(request => request.method === 'get_download_chunk'),
    ).toHaveLength(2)
    const gifCall = host.requests.find(
      request => request.method === 'gif_creator',
    )
    expect(gifCall?.params).toMatchObject({
      action: 'export',
      recording_id: 'g1',
      permissionMode: 'ask',
    })
  })
})
