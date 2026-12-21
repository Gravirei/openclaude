import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFlagSettingsInline,
  setFlagSettingsInline,
} from '../../../bootstrap/state.js'
import { createLinkedTransportPair } from '../../../services/mcp/InProcessTransport.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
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

type FakePermissionHost = {
  socketPath: string
  requests: RecordedRequest[]
  permissionRequests: Array<Record<string, unknown>>
  permissionResponses: Array<Record<string, unknown>>
  connections: Socket[]
  close: () => void
}

describe.skipIf(process.platform === 'win32')('browser MCP server M3 permissions', () => {
  const hosts: FakePermissionHost[] = []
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

  async function startFakeHost(options: {
    deviceId: string
    permissionRequestFor?: (
      request: RecordedRequest,
    ) => Record<string, unknown> | null
    handleRequest: (
      request: RecordedRequest,
      permissionResponse?: Record<string, unknown>,
    ) => Record<string, unknown>
  }): Promise<FakePermissionHost> {
    const dir = mkdtempSync(join(tmpdir(), 'openclaude-m3-host-'))
    dirs.push(dir)
    const socketPath = join(dir, 'host.sock')
    const host: FakePermissionHost = {
      socketPath,
      requests: [],
      permissionRequests: [],
      permissionResponses: [],
      connections: [],
      close: () => {
        for (const socket of host.connections) socket.destroy()
        host.connections.length = 0
      },
    }
    const pendingPermissions = new Map<
      number,
      { socket: Socket; request: RecordedRequest }
    >()

    const server = createServer(socket => {
      host.connections.push(socket)
      socket.write(
        encodeFrame({
          type: 'identity',
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          extensionVersion: '0.39.0',
          deviceId: options.deviceId,
          browser: 'chrome',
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
          if (record.type === 'permission_response') {
            host.permissionResponses.push(record)
            const pending = pendingPermissions.get(Number(record.requestId))
            if (!pending) continue
            pendingPermissions.delete(Number(record.requestId))
            const response = options.handleRequest(pending.request, record)
            pending.socket.write(
              encodeFrame({
                requestId: pending.request.requestId,
                ...response,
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
          const permissionRequest = options.permissionRequestFor?.(request)
          if (permissionRequest) {
            host.permissionRequests.push(permissionRequest)
            pendingPermissions.set(Number(permissionRequest.requestId), {
              socket,
              request,
            })
            socket.write(
              encodeFrame({
                type: 'permission_request',
                ...permissionRequest,
              }),
            )
            continue
          }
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
    extraPaths: string[] = [],
    permissionHandler?: BrowserContext['onPermissionRequest'],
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
      initialPermissionMode: 'ask',
      ...(permissionHandler && { onPermissionRequest: permissionHandler }),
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

  function text(result: Awaited<ReturnType<Client['callTool']>>): string {
    return (result.content as Array<{ type: string; text: string }>)
      .map(block => block.text)
      .join('\n')
  }

  test('round-trips extension permission requests through the context handler', async () => {
    const host = await startFakeHost({
      deviceId: 'dev-permission',
      permissionRequestFor: request =>
        request.method === 'read_page'
          ? {
              requestId: 700,
              origin: 'https://ask.test',
              category: 'read',
              toolName: 'read_page',
              risk: 'high-risk:banking',
              actionSummary: 'Read page content',
            }
          : null,
      handleRequest: (request, permissionResponse) => ({
        content: [
          {
            type: 'text',
            text: `decision=${String(permissionResponse?.decision)};mode=${String(request.params?.permissionMode)};policy=${Boolean(request.params?.securityPolicy)}`,
          },
        ],
      }),
    })
    const handled: Array<Record<string, unknown>> = []
    const client = await connectClient(
      makeContext(host.socketPath, [], (request, respond) => {
        handled.push({ ...request })
        void (async () => {
          await new Promise(resolve => setTimeout(resolve, 5))
          await respond('allow_site_session')
        })()
      }),
    )
    const result = await client.callTool({
      name: 'read_page',
      arguments: { tabId: 3 },
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe('decision=allow_site_session;mode=ask;policy=true')
    expect(handled).toEqual([
      {
        requestId: 700,
        origin: 'https://ask.test',
        category: 'read',
        toolName: 'read_page',
        risk: 'high-risk:banking',
        actionSummary: 'Read page content',
      },
    ])
    expect(host.permissionRequests).toHaveLength(1)
    expect(host.permissionResponses).toEqual([
      {
        type: 'permission_response',
        requestId: 700,
        decision: 'allow_site_session',
      },
    ])
  })

  test('auto-denies permission requests when no CLI handler is registered', async () => {
    const host = await startFakeHost({
      deviceId: 'dev-deny',
      permissionRequestFor: () => ({
        requestId: 701,
        origin: 'https://deny.test',
        category: 'action',
        toolName: 'navigate',
      }),
      handleRequest: (_request, permissionResponse) => ({
        content: [
          { type: 'text', text: `decision=${String(permissionResponse?.decision)}` },
        ],
      }),
    })
    const client = await connectClient(makeContext(host.socketPath))
    const result = await client.callTool({
      name: 'navigate',
      arguments: { tabId: 4, action: 'reload' },
    })
    expect(text(result)).toBe('decision=deny')
    expect(host.permissionResponses).toEqual([
      {
        type: 'permission_response',
        requestId: 701,
        decision: 'deny',
      },
    ])
  })

  test('enforces loaded security policy and propagates permission modes', async () => {
    const previousInline = getFlagSettingsInline()
    setFlagSettingsInline({
      openClaudeInChrome: {
        security: {
          blockedOrigins: ['https://blocked.test'],
          highRiskOrigins: ['https://risky.test'],
        },
      },
    })
    resetSettingsCache()
    try {
      const host = await startFakeHost({
        deviceId: 'dev-policy',
        handleRequest: request => ({
          content: [{ type: 'text', text: `${request.method}:ok` }],
        }),
      })
      const client = await connectClient(makeContext(host.socketPath))

      const blocked = await client.callTool({
        name: 'navigate',
        arguments: {
          tabId: 1,
          action: 'goto',
          url: 'https://blocked.test/account',
        },
      })
      expect(blocked.isError).toBe(true)
      expect(text(blocked)).toContain(
        'Chrome security policy blocked https://blocked.test',
      )
      expect(host.requests).toHaveLength(0)

      const blockedCreate = await client.callTool({
        name: 'tabs_create_mcp',
        arguments: { url: 'https://blocked.test/new' },
      })
      expect(blockedCreate.isError).toBe(true)
      expect(text(blockedCreate)).toContain('Chrome security policy blocked')
      expect(host.requests).toHaveLength(0)

      const allowed = await client.callTool({
        name: 'navigate',
        arguments: { tabId: 1, action: 'goto', url: 'https://risky.test/home' },
      })
      expect(allowed.isError).toBeUndefined()
      const navigateCall = host.requests.find(
        request => request.method === 'navigate',
      )
      expect(navigateCall?.params).toMatchObject({
        permissionMode: 'ask',
        securityPolicy: {
          blockedOrigins: ['https://blocked.test'],
          highRiskOrigins: ['https://risky.test'],
        },
      })

      const invalidMode = await client.callTool({
        name: 'set_permission_mode',
        arguments: { mode: 'not_a_mode' },
      })
      expect(invalidMode.isError).toBe(true)
      expect(text(invalidMode)).toContain('Invalid permission mode')

      const modeSet = await client.callTool({
        name: 'set_permission_mode',
        arguments: { mode: 'skip_site_check' },
      })
      expect(modeSet.isError).toBeUndefined()
      expect(text(modeSet)).toContain('skip_site_check')
      expect(
        host.requests.find(request => request.method === 'set_permission_mode')
          ?.params,
      ).toEqual({ mode: 'skip_site_check' })

      await client.callTool({
        name: 'read_page',
        arguments: { tabId: 1 },
      })
      const readCall = host.requests.find(
        request => request.method === 'read_page',
      )
      expect(readCall?.params).toMatchObject({
        permissionMode: 'skip_site_check',
      })
    } finally {
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
    }
  })
})
