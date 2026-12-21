#!/usr/bin/env bun
/**
 * Real-browser end-to-end test for OpenClaude in Chrome.
 *
 * Requires a Chromium-based browser that still supports `--load-extension`
 * (Chrome for Testing or Chromium) and, on Linux/macOS, a display (run under
 * `xvfb-run -a` in CI) or `OPENCLAUDE_CHROME_E2E_HEADLESS=1`.
 *
 * The harness:
 *  - serves a local fixture site,
 *  - writes an isolated native-host wrapper/manifest and launches Chrome with
 *    the unpacked extension loaded,
 *  - runs the real local MCP server in-process against the extension via the
 *    real native-host subprocess,
 *  - drives tabs, navigation, snapshots (shadow DOM/iframes), form input,
 *    trusted clicks, console/network, screenshots, uploads, batch, GIF export,
 *    shortcuts, permissions, native-host disconnect/reconnect, multi-browser
 *    selection, protocol mismatch, WSL/startup states, and disconnected cleanup.
 *
 * Set OPENCLAUDE_CHROME_E2E_REQUIRED=1 to fail instead of skipping when the
 * environment cannot run the suite (missing browser/display).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { createConnection, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createOpenClaudeInChromeMcpServer } from '../src/utils/openClaudeInChrome/browser/server.js'
import {
  BROWSER_PROTOCOL_VERSION,
  decodeFrames,
  encodeFrame,
  type BrowserContext,
  type PermissionDecision,
  type PermissionRequestPayload,
} from '../src/utils/openClaudeInChrome/browser/index.js'
import { getSocketDir } from '../src/utils/openClaudeInChrome/common.js'
import { enableConfigs } from '../src/utils/config.js'
import { renderWrapperScript } from '../src/utils/openClaudeInChrome/launch.js'
import { resolveOpenClaudeInChromePlatformGate } from '../src/utils/openClaudeInChrome/startup.js'
import { shouldEnableOpenClaudeInChrome } from '../src/utils/openClaudeInChrome/setup.js'
import {
  CHROME_E2E_EXTENSION_ID,
  buildChromeLaunchArgs,
  buildNativeHostManifest,
  extractRefForText,
  findChromeE2EBinary,
  getChromeE2ENativeHostDirs,
  getChromeE2EPage,
  isLikelyBrandedChromePath,
  parseDevToolsActivePort,
  selectExtensionServiceWorkerTarget,
} from './chrome-e2e-helpers.js'

const REQUIRED = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.OPENCLAUDE_CHROME_E2E_REQUIRED ?? '').toLowerCase(),
)
const HEADLESS = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.OPENCLAUDE_CHROME_E2E_HEADLESS ?? '').toLowerCase(),
)
const NO_SANDBOX =
  ['1', 'true', 'yes', 'on'].includes(
    String(process.env.OPENCLAUDE_CHROME_E2E_NO_SANDBOX ?? '').toLowerCase(),
  ) || (typeof process.getuid === 'function' && process.getuid() === 0)

const sleep = (ms: number): Promise<void> =>
  new Promise(resolvePromise => setTimeout(resolvePromise, ms))

type ExtensionIdentity = {
  deviceId: string
  browser: string
  extensionVersion: string
  protocolVersion: number
}

type ToolCallResult = {
  text: string
  isError: boolean
  content: Array<Record<string, unknown>>
  images: Array<{ data: string; mimeType: string }>
}

function extractText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        Boolean(block) &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map(block => block.text)
    .join('\n')
}

function scanSocketFiles(): Set<string> {
  const dir = getSocketDir()
  try {
    return new Set(
      readdirSync(dir)
        .filter(name => name.endsWith('.sock'))
        .map(name => join(dir, name)),
    )
  } catch {
    return new Set()
  }
}

function probeExtensionIdentity(
  socketPath: string,
  timeoutMs = 600,
): Promise<ExtensionIdentity | null> {
  return new Promise(resolvePromise => {
    let buffer: Buffer = Buffer.alloc(0)
    let finished = false
    const finish = (value: ExtensionIdentity | null) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(value)
    }
    const socket = createConnection(socketPath)
    const timer = setTimeout(() => finish(null), timeoutMs)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      try {
        const { messages } = decodeFrames(buffer)
        for (const message of messages) {
          if (
            message &&
            typeof message === 'object' &&
            (message as { type?: unknown }).type === 'identity'
          ) {
            const record = message as Record<string, unknown>
            if (typeof record.deviceId === 'string') {
              finish({
                deviceId: record.deviceId,
                browser: String(record.browser ?? 'unknown'),
                extensionVersion: String(record.extensionVersion ?? 'unknown'),
                protocolVersion: Number(record.protocolVersion ?? 0),
              })
              return
            }
          }
        }
      } catch {
        // Wait for more bytes.
      }
    })
    socket.on('error', () => finish(null))
    socket.on('close', () => finish(null))
  })
}

async function waitFor(
  label: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 30_000,
  intervalMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${
      lastError ? `: ${(lastError as Error).message}` : ''
    }`,
  )
}

async function createLoopbackMcpClient(
  context: BrowserContext,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createOpenClaudeInChromeMcpServer(context)
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const client = new Client(
    { name: 'openclaude-chrome-e2e-loopback', version: '1.0.0' },
    { capabilities: {} },
  )
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      try {
        client.close()
      } catch {
        // Ignore.
      }
      await server.close().catch(() => {})
    },
  }
}

async function main(): Promise<void> {
  if (process.platform === 'win32') {
    return finishSkip('Windows is not supported by this runner')
  }
  const chromeBinary = findChromeE2EBinary()
  if (!chromeBinary) {
    return finishSkip(
      'No Chrome for Testing/Chromium binary found (set OPENCLAUDE_CHROME_E2E_BINARY)',
    )
  }
  const allowBranded = ['1', 'true', 'yes', 'on'].includes(
    String(
      process.env.OPENCLAUDE_CHROME_E2E_ALLOW_BRANDED_CHROME ?? '',
    ).toLowerCase(),
  )
  if (
    !process.env.OPENCLAUDE_CHROME_E2E_BINARY &&
    !allowBranded &&
    isLikelyBrandedChromePath(chromeBinary)
  ) {
    return finishSkip(
      `Branded Chrome/Edge builds reject --load-extension (${chromeBinary}); use Chrome for Testing/Chromium or set OPENCLAUDE_CHROME_E2E_BINARY / OPENCLAUDE_CHROME_E2E_ALLOW_BRANDED_CHROME=1`,
    )
  }
  if (!HEADLESS && !process.env.DISPLAY) {
    return finishSkip(
      'No DISPLAY is set; run under xvfb-run or set OPENCLAUDE_CHROME_E2E_HEADLESS=1',
    )
  }

  const repoRoot = resolve('.')
  const extensionDir = join(repoRoot, 'extension', 'openclaude-chrome')
  const extensionManifestPath = join(extensionDir, 'manifest.json')
  if (!existsSync(extensionManifestPath)) {
    throw new Error(`Extension manifest not found at ${extensionDir}`)
  }
  const extensionManifest = JSON.parse(
    readFileSync(extensionManifestPath, 'utf8'),
  ) as { version?: unknown }
  const expectedExtensionVersion =
    typeof extensionManifest.version === 'string' ? extensionManifest.version : ''
  if (!expectedExtensionVersion) {
    throw new Error('Extension manifest has no version')
  }

  const root = mkdtempSync(join(tmpdir(), 'openclaude-chrome-e2e-'))
  const home = join(root, 'home')
  const configDir = join(root, 'config')
  const workDir = join(root, 'work')
  const userDataDir = join(root, 'profile')
  const userDataDir2 = join(root, 'profile-2')
  for (const dir of [home, configDir, workDir, userDataDir, userDataDir2]) {
    mkdirSync(dir, { recursive: true })
  }
  process.env.OPENCLAUDE_CONFIG_DIR = configDir
  process.env.OPENCLAUDE_CHROME_PERMISSION_MODE = 'ask'
  enableConfigs()
  process.chdir(workDir)

  const preexistingSockets = scanSocketFiles()
  const discoveredSockets = new Set<string>()
  const scanNewSocketPaths = (): string[] => {
    const current = scanSocketFiles()
    for (const path of current) {
      if (!preexistingSockets.has(path)) discoveredSockets.add(path)
    }
    for (const path of [...discoveredSockets]) {
      if (!current.has(path)) discoveredSockets.delete(path)
    }
    return [...discoveredSockets]
  }

  let fixtureServer: Server | null = null
  const chromeProcesses: ChildProcess[] = []
  const chromeLogs = new Map<number, string>()
  let mcpClient: Client | null = null
  let mcpServer: ReturnType<typeof createOpenClaudeInChromeMcpServer> | null =
    null
  const fixtureRequests: Array<{ path: string; authorization?: string }> = []

  const cleanup = async (): Promise<void> => {
    try {
      mcpClient?.close()
    } catch {
      // Ignore.
    }
    try {
      await mcpServer?.close()
    } catch {
      // Ignore.
    }
    for (const child of chromeProcesses) {
      if (child.pid && child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore.
          }
        }
      }
    }
    await sleep(300)
    for (const child of chromeProcesses) {
      if (child.pid && child.exitCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Ignore.
        }
      }
    }
    if (fixtureServer) {
      await new Promise<void>(resolvePromise =>
        fixtureServer!.close(() => resolvePromise()),
      )
      fixtureServer = null
    }
    if (!process.env.OPENCLAUDE_CHROME_E2E_KEEP_TMP) {
      rmSync(root, { recursive: true, force: true })
    }
  }

  try {
    fixtureServer = createHttpServer((request, response) => {
      const parsed = new URL(
        request.url ?? '/',
        'http://127.0.0.1',
      )
      fixtureRequests.push({
        path: parsed.pathname,
        ...(typeof request.headers.authorization === 'string' && {
          authorization: request.headers.authorization,
        }),
      })
      const page = getChromeE2EPage(parsed.pathname)
      response.writeHead(page.status, {
        'content-type': page.contentType,
        'cache-control': 'no-store',
      })
      response.end(page.body)
    })
    await new Promise<void>(resolvePromise =>
      fixtureServer!.listen(0, '127.0.0.1', () => resolvePromise()),
    )
    const address = fixtureServer.address()
    if (!address || typeof address === 'string') {
      throw new Error('Fixture server did not bind to a TCP port')
    }
    const fixtureUrl = `http://127.0.0.1:${address.port}/`

    // Native-host wrapper + manifests in the isolated HOME.
    const hostScript = join(root, 'native-host.ts')
    writeFileSync(
      hostScript,
      `import { runChromeNativeHost } from ${JSON.stringify(join(repoRoot, 'src/utils/openClaudeInChrome/chromeNativeHost.ts'))}\nvoid runChromeNativeHost()\n`,
    )
    const wrapperPath = join(root, 'chrome-native-host')
    writeFileSync(
      wrapperPath,
      renderWrapperScript(
        { command: process.execPath, args: [hostScript] },
        'linux',
      ),
    )
    chmodSync(wrapperPath, 0o755)
    const hostManifest = buildNativeHostManifest({ wrapperPath })
    const manifestDirs = [
      ...getChromeE2ENativeHostDirs(home),
      join(userDataDir, 'NativeMessagingHosts'),
      join(userDataDir2, 'NativeMessagingHosts'),
    ]
    for (const dir of manifestDirs) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'com.openclaude.browser_extension.json'),
        JSON.stringify(hostManifest, null, 2),
      )
    }

    const chromeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
    }

    const launchChrome = (profileDir: string): ChildProcess => {
      const args = buildChromeLaunchArgs({
        userDataDir: profileDir,
        extensionDir,
        fixtureUrl,
        headless: HEADLESS,
        noSandbox: NO_SANDBOX,
        remoteDebuggingPort: 0,
      })
      const child = spawn(chromeBinary, args, {
        env: chromeEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      chromeLogs.set(child.pid ?? chromeProcesses.length, '')
      const append = (chunk: Buffer) => {
        const key = child.pid ?? 0
        chromeLogs.set(
          key,
          ((chromeLogs.get(key) ?? '') + chunk.toString()).slice(-40_000),
        )
      }
      child.stdout?.on('data', append)
      child.stderr?.on('data', append)
      chromeProcesses.push(child)
      return child
    }

    launchChrome(userDataDir)
    await waitFor(
      'Chrome to create an extension native-host socket',
      () => scanNewSocketPaths().length >= 1,
      30_000,
    )

    let extensionIdentity: ExtensionIdentity | null = null
    await waitFor(
      'extension identity handshake',
      async () => {
        const sockets = scanNewSocketPaths()
        for (const path of sockets) {
          const identity = await probeExtensionIdentity(path, 400)
          if (identity) {
            extensionIdentity = identity
            return true
          }
        }
        return false
      },
      20_000,
    )

    const evaluateInServiceWorker = async (
      expression: string,
    ): Promise<unknown> => {
      const activePortFile = join(userDataDir, 'DevToolsActivePort')
      await waitFor(
        'DevToolsActivePort file',
        () => existsSync(activePortFile),
        15_000,
      )
      const parsed = parseDevToolsActivePort(readFileSync(activePortFile, 'utf8'))
      if (!parsed) throw new Error('Could not parse DevToolsActivePort')
      let target: ReturnType<typeof selectExtensionServiceWorkerTarget> = null
      await waitFor(
        'extension service worker DevTools target',
        async () => {
          const response = await fetch(
            `http://127.0.0.1:${parsed.port}/json/list`,
          )
          const targets = await response.json()
          target = selectExtensionServiceWorkerTarget(
            targets,
            CHROME_E2E_EXTENSION_ID,
          )
          return Boolean(target?.webSocketDebuggerUrl)
        },
        15_000,
      )
      return new Promise((resolvePromise, rejectPromise) => {
        const socket = new WebSocket(target!.webSocketDebuggerUrl!)
        const timer = setTimeout(() => {
          try {
            socket.close()
          } catch {
            // Ignore.
          }
          rejectPromise(new Error('Service worker evaluation timed out'))
        }, 10_000)
        socket.addEventListener('open', () => {
          socket.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: {
                expression,
                awaitPromise: true,
                returnByValue: true,
              },
            }),
          )
        })
        socket.addEventListener('message', event => {
          const message = JSON.parse(String(event.data)) as {
            id?: number
            error?: { message?: string }
            result?: {
              exceptionDetails?: { text?: string; exception?: { description?: string } }
              result?: { value?: unknown }
            }
          }
          if (message.id !== 1) return
          clearTimeout(timer)
          socket.close()
          if (message.error) {
            rejectPromise(new Error(message.error.message ?? 'CDP error'))
            return
          }
          if (message.result?.exceptionDetails) {
            rejectPromise(
              new Error(
                message.result.exceptionDetails.exception?.description ??
                  message.result.exceptionDetails.text ??
                  'Service worker evaluation threw',
              ),
            )
            return
          }
          resolvePromise(message.result?.result?.value)
        })
        socket.addEventListener('error', () => {
          clearTimeout(timer)
          rejectPromise(new Error('Service worker DevTools WebSocket error'))
        })
      })
    }

    let selectedDeviceId: string | undefined
    const permissionRequests: PermissionRequestPayload[] = []
    const decisionQueue: PermissionDecision[] = []
    let defaultDecision: PermissionDecision = 'allow_site_session'

    const DEBUG =
      ['1', 'true', 'yes', 'on'].includes(
        String(process.env.OPENCLAUDE_CHROME_E2E_DEBUG ?? '').toLowerCase(),
      )
    const debugLog = (prefix: string) => (message: string, ...args: unknown[]) => {
      if (DEBUG) console.error(`[${prefix}] ${message}`, ...args)
    }
    const debugLogger = debugLog('chrome-e2e:host')
    const context = {
      serverName: 'OpenClaude in Chrome E2E',
      logger: {
        silly: debugLogger,
        debug: debugLogger,
        info: debugLogger,
        warn: debugLogger,
        error: debugLogger,
      },
      socketPath: '',
      getSocketPaths: () => scanNewSocketPaths(),
      clientTypeId: 'openclaude-e2e',
      onAuthenticationError: () => {},
      onToolCallDisconnected: () =>
        'Browser extension is not connected (chrome e2e disconnected).',
      onExtensionPaired: () => {},
      getPersistedDeviceId: () => undefined,
      getSelectedBrowserDeviceId: () => selectedDeviceId,
      setSelectedBrowserDeviceId: (deviceId?: string) => {
        selectedDeviceId = deviceId
      },
      initialPermissionMode: 'ask' as const,
      onPermissionRequest: (
        request: PermissionRequestPayload,
        respond: (decision: PermissionDecision) => Promise<void>,
      ) => {
        permissionRequests.push(request)
        const decision = decisionQueue.shift() ?? defaultDecision
        void respond(decision).catch(() => {})
      },
      trackEvent: () => {},
    }

    mcpServer = createOpenClaudeInChromeMcpServer(context)
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    mcpClient = new Client(
      { name: 'openclaude-chrome-e2e', version: '1.0.0' },
      { capabilities: {} },
    )
    await mcpServer.connect(serverTransport)
    await mcpClient.connect(clientTransport)

    const callToolRaw = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolCallResult> => {
      const result = await mcpClient!.callTool({ name, arguments: args })
      const content = Array.isArray(result.content)
        ? (result.content as Array<Record<string, unknown>>)
        : []
      return {
        text: extractText(content),
        isError: result.isError === true,
        content,
        images: content
          .filter(
            (block): block is { type: 'image'; data: string; mimeType?: string } =>
              block.type === 'image' && typeof block.data === 'string',
          )
          .map(block => ({
            data: block.data,
            mimeType:
              typeof block.mimeType === 'string' ? block.mimeType : 'image/png',
          })),
      }
    }
    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolCallResult> => {
      const result = await callToolRaw(name, args)
      if (result.isError) {
        throw new Error(`${name} failed: ${result.text}`)
      }
      return result
    }

    const step = async (
      name: string,
      run: () => Promise<void>,
    ): Promise<void> => {
      const started = Date.now()
      await run()
      console.log(`  ✓ ${name} (${Date.now() - started}ms)`)
    }

    await step('checks WSL and undefined startup states', async () => {
      const wslGate = resolveOpenClaudeInChromePlatformGate({
        isWSL: true,
        chromeFlag: true,
      })
      if (wslGate.supported || !wslGate.warning?.includes('WSL')) {
        throw new Error('WSL was not rejected with a clear warning')
      }
      const nativeGate = resolveOpenClaudeInChromePlatformGate({
        isWSL: false,
        chromeFlag: true,
      })
      if (!nativeGate.supported || nativeGate.warning) {
        throw new Error('Native platform gate rejected a supported platform')
      }
      const savedEnableFlag = process.env.OPENCLAUDE_ENABLE_CFC
      delete process.env.OPENCLAUDE_ENABLE_CFC
      try {
        if (shouldEnableOpenClaudeInChrome()) {
          throw new Error('Undefined Chrome config should default to disabled')
        }
        if (!shouldEnableOpenClaudeInChrome(true)) {
          throw new Error('Explicit --chrome should enable the integration')
        }
        if (shouldEnableOpenClaudeInChrome(false)) {
          throw new Error('Explicit --no-chrome should disable the integration')
        }
      } finally {
        if (savedEnableFlag === undefined) {
          delete process.env.OPENCLAUDE_ENABLE_CFC
        } else {
          process.env.OPENCLAUDE_ENABLE_CFC = savedEnableFlag
        }
      }
    })

    await step('rejects an incompatible extension handshake', async () => {
      const fakeSocketPath = join(root, 'fake-old-extension.sock')
      const fakeSockets = new Set<Socket>()
      const fakeServer = createNetServer(socket => {
        fakeSockets.add(socket)
        socket.on('close', () => fakeSockets.delete(socket))
        setTimeout(() => {
          if (socket.destroyed) return
          socket.write(
            encodeFrame({
              type: 'identity',
              protocolVersion: BROWSER_PROTOCOL_VERSION - 1,
              extensionVersion: '0.0.1',
              deviceId: 'old-extension',
              browser: 'chrome',
              capabilities: ['upload'],
            }),
          )
        }, 20)
      })
      await new Promise<void>((resolvePromise, rejectPromise) => {
        fakeServer.once('error', rejectPromise)
        fakeServer.listen(fakeSocketPath, () => resolvePromise())
      })
      const loopback = await createLoopbackMcpClient({
        serverName: 'OpenClaude in Chrome E2E mismatch',
        logger: {
          silly: () => {},
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
        socketPath: '',
        getSocketPaths: () => [fakeSocketPath],
        clientTypeId: 'openclaude-e2e',
        onAuthenticationError: () => {},
        onToolCallDisconnected: () => 'not connected',
        onExtensionPaired: () => {},
        getPersistedDeviceId: () => undefined,
        trackEvent: () => {},
      })
      try {
        const listed = await loopback.client.callTool({
          name: 'list_connected_browsers',
          arguments: {},
        })
        const listedText = extractText(listed.content)
        const parsed = JSON.parse(listedText) as {
          browsers?: Array<Record<string, unknown>>
        }
        if (parsed.browsers?.length !== 1) {
          throw new Error(`Expected one simulated browser: ${listedText}`)
        }
        if (parsed.browsers[0]?.compatible !== false) {
          throw new Error('Old extension handshake was marked compatible')
        }
        const rejected = await loopback.client.callTool({
          name: 'tabs_context_mcp',
          arguments: {},
        })
        const rejectedText = extractText(rejected.content)
        if (rejected.isError !== true) {
          throw new Error('Incompatible extension tool call was not rejected')
        }
        if (!/older than required|incompatible|protocol|upgrade|reload/i.test(rejectedText)) {
          throw new Error(`Unexpected mismatch error: ${rejectedText}`)
        }
      } finally {
        await loopback.close()
        for (const socket of fakeSockets) socket.destroy()
        await new Promise<void>(resolvePromise =>
          fakeServer.close(() => resolvePromise()),
        )
        rmSync(fakeSocketPath, { force: true })
      }
    })

    await waitFor(
      'MCP server to see one compatible browser',
      async () => {
        const result = await callToolRaw('list_connected_browsers')
        if (DEBUG) {
          console.error(
            '[chrome-e2e] list_connected_browsers ->',
            result.isError ? 'ERROR' : 'ok',
            result.text,
            'sockets=',
            scanNewSocketPaths(),
          )
        }
        if (result.isError) return false
        try {
          const parsed = JSON.parse(result.text) as {
            browsers?: Array<Record<string, unknown>>
          }
          const browsers = parsed.browsers ?? []
          return (
            browsers.length === 1 &&
            browsers[0]?.compatible === true &&
            typeof browsers[0]?.deviceId === 'string'
          )
        } catch {
          return false
        }
      },
      20_000,
    )
    if (!extensionIdentity) {
      throw new Error('Extension identity handshake never completed')
    }
    if (extensionIdentity.protocolVersion !== BROWSER_PROTOCOL_VERSION) {
      throw new Error(
        `Unexpected identity protocol version: ${extensionIdentity.protocolVersion}`,
      )
    }
    if (extensionIdentity.extensionVersion !== expectedExtensionVersion) {
      throw new Error(
        `Unexpected identity extension version: ${extensionIdentity.extensionVersion} (expected ${expectedExtensionVersion})`,
      )
    }

    await step('lists connected browser identity', async () => {
      const result = await callTool('list_connected_browsers')
      const parsed = JSON.parse(result.text) as {
        browsers: Array<Record<string, unknown>>
      }
      if (parsed.browsers.length !== 1) {
        throw new Error(`Expected 1 browser, got ${parsed.browsers.length}`)
      }
      const browser = parsed.browsers[0]!
      if (browser.compatible !== true) {
        throw new Error('Connected browser was not marked compatible')
      }
      if (String(browser.extensionVersion) !== expectedExtensionVersion) {
        throw new Error(`Unexpected extension version: ${String(browser.extensionVersion)}`)
      }
      if (typeof browser.deviceId !== 'string' || !browser.deviceId) {
        throw new Error('Connected browser has no deviceId')
      }
    })

    let tabId = 0
    await step('creates a session tab', async () => {
      const created = await callTool('tabs_create_mcp', {})
      const match = /Created tab (\d+)/.exec(created.text)
      if (!match) throw new Error(`Unexpected tabs_create_mcp: ${created.text}`)
      tabId = Number(match[1])
    })

    await step('enforces and persists site permissions', async () => {
      // Action deny.
      const before = permissionRequests.length
      decisionQueue.push('deny')
      const deniedNavigate = await callToolRaw('navigate', {
        tabId,
        url: fixtureUrl,
      })
      if (!deniedNavigate.isError) {
        throw new Error('navigate succeeded despite denied site permission')
      }
      if (!/permission|not allowed|declined/i.test(deniedNavigate.text)) {
        throw new Error(`Unexpected deny error: ${deniedNavigate.text}`)
      }
      if (permissionRequests.length !== before + 1) {
        throw new Error('Navigation deny did not produce one permission prompt')
      }
      if (permissionRequests.at(-1)?.category !== 'action') {
        throw new Error('Navigation prompt was not an action prompt')
      }

      // Action allow_site_persistent.
      decisionQueue.push('allow_site_persistent')
      const allowedNavigate = await callTool('navigate', {
        tabId,
        url: fixtureUrl,
      })
      if (!allowedNavigate.text.includes('Navigated tab')) {
        throw new Error(`Unexpected navigate result: ${allowedNavigate.text}`)
      }

      // Read deny -> allow_once -> allow_site_session.
      const readBefore = permissionRequests.length
      decisionQueue.push('deny')
      const deniedRead = await callToolRaw('get_page_text', { tabId })
      if (!deniedRead.isError) {
        throw new Error('get_page_text succeeded despite denied read')
      }
      if (permissionRequests.length !== readBefore + 1) {
        throw new Error('Read deny did not produce one permission prompt')
      }
      if (permissionRequests.at(-1)?.category !== 'read') {
        throw new Error('Read prompt was not a read prompt')
      }

      decisionQueue.push('allow_once')
      const once = await callTool('get_page_text', { tabId })
      if (!once.text.includes('Fixture root page')) {
        throw new Error(`Unexpected page text after allow_once: ${once.text}`)
      }
      const afterOnce = permissionRequests.length

      // allow_once is not persisted: next read prompts again.
      decisionQueue.push('allow_site_session')
      const sessionGrant = await callTool('get_page_text', { tabId })
      if (!sessionGrant.text.includes('Fixture root page')) {
        throw new Error('get_page_text failed after allow_site_session')
      }
      if (permissionRequests.length !== afterOnce + 1) {
        throw new Error('allow_once was unexpectedly persisted')
      }

      // Session grant suppresses further prompts.
      const afterSession = permissionRequests.length
      defaultDecision = 'deny'
      const noPrompt = await callTool('get_page_text', { tabId })
      if (!noPrompt.text.includes('Fixture root page')) {
        throw new Error('Session grant did not allow subsequent read')
      }
      if (permissionRequests.length !== afterSession) {
        throw new Error('Session grant still prompted for read access')
      }
      defaultDecision = 'allow_site_session'

      // Drop the native-host connection: session state clears (like a
      // service-worker idle disconnect) and the extension reconnects with
      // backoff, but the persistent action grant must remain.
      const socketsBeforeReload = new Set(scanNewSocketPaths())
      const hostSocket = [...socketsBeforeReload][0]
      if (!hostSocket) throw new Error('No native-host socket to disconnect')
      const hostPid = Number(
        hostSocket.slice(
          hostSocket.lastIndexOf('/') + 1,
          hostSocket.endsWith('.sock') ? -'.sock'.length : undefined,
        ),
      )
      if (!Number.isInteger(hostPid) || hostPid <= 0) {
        throw new Error(`Could not parse native-host socket pid: ${hostSocket}`)
      }
      process.kill(hostPid, 'SIGTERM')
      await waitFor(
        'a fresh native-host socket after reconnect',
        async () => {
          const sockets = scanNewSocketPaths().filter(
            path => !socketsBeforeReload.has(path),
          )
          if (sockets.length === 0) return false
          const identity = await probeExtensionIdentity(sockets[0]!, 300)
          return Boolean(identity)
        },
        30_000,
      )
      await waitFor(
        'registry to reconnect after native-host disconnect',
        async () => {
          const result = await callToolRaw('list_connected_browsers')
          if (result.isError) return false
          try {
            const parsed = JSON.parse(result.text) as {
              browsers?: Array<Record<string, unknown>>
            }
            return (
              parsed.browsers?.length === 1 &&
              parsed.browsers[0]?.compatible === true
            )
          } catch {
            return false
          }
        },
        20_000,
      )
      const beforeClearedRead = permissionRequests.length
      defaultDecision = 'deny'
      const clearedRead = await callToolRaw('get_page_text', { tabId })
      if (!clearedRead.isError) {
        throw new Error('Session read grant survived native-host reconnect')
      }
      if (permissionRequests.length !== beforeClearedRead + 1) {
        throw new Error('Cleared session grant did not re-prompt for read access')
      }
      const beforeReloadNavigate = permissionRequests.length
      const afterReloadNavigate = await callTool('navigate', {
        tabId,
        action: 'reload',
      })
      if (!afterReloadNavigate.text.includes('Navigated tab')) {
        throw new Error('Reload navigation failed after reconnect')
      }
      if (permissionRequests.length !== beforeReloadNavigate) {
        throw new Error('Persistent action grant did not survive reconnect')
      }
      defaultDecision = 'allow_site_session'
    })

    await step('lists tabs in the session group', async () => {
      const contextResult = await callTool('tabs_context_mcp', {})
      const parsed = JSON.parse(contextResult.text) as {
        tabs: Array<Record<string, unknown>>
        sessionGroup: Record<string, unknown> | null
      }
      const tab = parsed.tabs.find(item => item.tabId === tabId)
      if (!tab) throw new Error('Session tab is missing from tabs_context_mcp')
      if (tab.owned !== true) throw new Error('Session tab is not marked owned')
      if (tab.inSessionGroup !== true) {
        throw new Error('Session tab was not added to the OpenClaude session group')
      }
      if (!parsed.sessionGroup) {
        throw new Error('tabs_context_mcp returned no sessionGroup')
      }
    })

    await step('snapshots shadow DOM and iframe content', async () => {
      // Ensure we are on the fixture root after reload.
      await callTool('navigate', { tabId, url: fixtureUrl })
      const snapshot = await callTool('read_page', { tabId, depth: 10 })
      if (!snapshot.text.includes('Shadow Action')) {
        throw new Error(`read_page did not include shadow DOM:\n${snapshot.text}`)
      }
      if (
        !snapshot.text.includes('Frame action') &&
        !snapshot.text.includes('Frame content')
      ) {
        throw new Error(`read_page did not include iframe content:\n${snapshot.text}`)
      }
      const found = await callTool('find', { tabId, query: 'Click me' })
      if (!/\be\d+\b/.test(found.text)) {
        throw new Error(`find returned no refs: ${found.text}`)
      }
    })

    await step('fills forms and performs trusted clicks', async () => {
      const findName = await callTool('find', { tabId, query: 'Name field' })
      const nameRef = extractRefForText(findName.text, 'Name field')
      if (!nameRef) throw new Error(`No Name field ref: ${findName.text}`)
      await callTool('form_input', { tabId, ref: nameRef, value: 'Rony' })
      const inputValue = await callTool('javascript_tool', {
        tabId,
        text: "document.getElementById('name').value",
      })
      if (inputValue.text !== 'Rony') {
        throw new Error(`Form input value mismatch: ${inputValue.text}`)
      }

      const findClick = await callTool('find', { tabId, query: 'Click me' })
      const clickRef = extractRefForText(findClick.text, 'Click me')
      if (!clickRef) throw new Error(`No Click me ref: ${findClick.text}`)
      await callTool('computer', {
        tabId,
        action: 'left_click',
        ref: clickRef,
      })
      const clickOutput = await callTool('javascript_tool', {
        tabId,
        text: "document.getElementById('click-output').textContent",
      })
      if (clickOutput.text !== 'clicked 1') {
        throw new Error(`Trusted click did not fire: ${clickOutput.text}`)
      }

      const findShadow = await callTool('find', {
        tabId,
        query: 'Shadow Action',
      })
      const shadowRef = extractRefForText(findShadow.text, 'Shadow Action')
      if (!shadowRef) throw new Error(`No Shadow Action ref: ${findShadow.text}`)
      await callTool('computer', {
        tabId,
        action: 'left_click',
        ref: shadowRef,
      })
      const shadowOutput = await callTool('javascript_tool', {
        tabId,
        text: "document.getElementById('click-output').textContent",
      })
      if (shadowOutput.text !== 'shadow clicked') {
        throw new Error(`Shadow DOM click did not fire: ${shadowOutput.text}`)
      }
    })

    await step('supports navigate actions and page text', async () => {
      const goto = await callTool('navigate', {
        tabId,
        url: new URL('/second.html', fixtureUrl).toString(),
      })
      if (!goto.text.includes('second.html')) {
        throw new Error(`navigate goto did not report final URL: ${goto.text}`)
      }
      const secondText = await callTool('get_page_text', { tabId })
      if (!secondText.text.includes('Fixture second page')) {
        throw new Error(`get_page_text missing second page: ${secondText.text}`)
      }
      const back = await callTool('navigate', { tabId, action: 'back' })
      if (!back.text.includes('Navigated tab')) {
        throw new Error(`navigate back failed: ${back.text}`)
      }
      const rootText = await callTool('get_page_text', { tabId })
      if (!rootText.text.includes('Fixture root page')) {
        throw new Error(`navigate back did not return to root: ${rootText.text}`)
      }
      const forward = await callTool('navigate', { tabId, action: 'forward' })
      if (!forward.text.includes('Navigated tab')) {
        throw new Error(`navigate forward failed: ${forward.text}`)
      }
      await callTool('navigate', {
        tabId,
        url: fixtureUrl,
      })
    })

    await step('captures console and network activity', async () => {
      await sleep(500)
      const console = await callTool('read_console_messages', { tabId })
      if (!console.text.includes('fixture-console-message')) {
        throw new Error(`Missing console message: ${console.text}`)
      }
      const network = await callTool('read_network_requests', {
        tabId,
        urlPattern: '/api/data',
      })
      if (!network.text.includes('/api/data')) {
        throw new Error(`Missing network request: ${network.text}`)
      }
      if (network.text.includes('fixture-secret')) {
        throw new Error('Network output leaked the Authorization value')
      }
      const fixtureApi = fixtureRequests.find(request =>
        request.path.includes('/api/data'),
      )
      if (!fixtureApi) throw new Error('Fixture server never received /api/data')
    })

    await step('saves screenshots', async () => {
      const saved = await callTool('computer', {
        tabId,
        action: 'screenshot',
        format: 'png',
        save_path: 'e2e-screenshot.png',
      })
      if (saved.images.length === 0) {
        throw new Error('Screenshot returned no image content')
      }
      if (saved.images[0]!.data.length > 850_000) {
        throw new Error('Screenshot exceeded the 850k base64 cap')
      }
      if (!saved.text.includes('Saved screenshot')) {
        throw new Error(`Screenshot save text missing: ${saved.text}`)
      }
      const screenshotPath = join(workDir, 'e2e-screenshot.png')
      const bytes = readFileSync(screenshotPath)
      if (
        bytes.length < 8 ||
        bytes[0] !== 0x89 ||
        bytes.subarray(1, 4).toString('ascii') !== 'PNG'
      ) {
        throw new Error('Saved screenshot is not a PNG')
      }
    })

    await step('uploads files through the chunked bridge', async () => {
      const uploadPath = join(workDir, 'upload-fixture.txt')
      writeFileSync(uploadPath, 'openclaude e2e upload content')
      const found = await callTool('find', { tabId, query: 'Upload file' })
      const uploadRef = extractRefForText(found.text, 'Upload file')
      if (!uploadRef) throw new Error(`No upload ref: ${found.text}`)
      const uploaded = await callTool('file_upload', {
        tabId,
        ref: uploadRef,
        file_path: 'upload-fixture.txt',
      })
      if (!uploaded.text.includes('Uploaded')) {
        throw new Error(`Unexpected upload result: ${uploaded.text}`)
      }
      const status = await callTool('javascript_tool', {
        tabId,
        text: "document.getElementById('upload-status').textContent",
      })
      if (!status.text.startsWith('upload-fixture.txt:')) {
        throw new Error(`Upload did not reach the page: ${status.text}`)
      }
    })

    await step('replays browser_batch and update_plan', async () => {
      const batch = await callTool('browser_batch', {
        tabId,
        calls: [
          { tool: 'get_page_text', input: { tabId } },
          {
            tool: 'javascript_tool',
            input: { tabId, text: 'document.title' },
          },
        ],
      })
      if (
        !batch.text.includes('Fixture root page') ||
        !batch.text.includes('OpenClaude Fixture')
      ) {
        throw new Error(`batch output missing expected results: ${batch.text}`)
      }
      const plan = await callTool('update_plan', {
        tabId,
        plan: 'E2E plan',
        steps: ['Inspect the fixture page'],
      })
      if (!plan.text.includes('Plan updated')) {
        throw new Error(`Unexpected update_plan result: ${plan.text}`)
      }
    })

    await step('records and exports a GIF', async () => {
      const start = await callTool('gif_creator', { tabId, action: 'start' })
      if (!start.text.includes('started')) {
        throw new Error(`Unexpected gif start: ${start.text}`)
      }
      const frame = await callTool('gif_creator', { tabId, action: 'add_frame' })
      if (!frame.text.includes('Added frame')) {
        throw new Error(`Unexpected gif add_frame: ${frame.text}`)
      }
      const stop = await callTool('gif_creator', { tabId, action: 'stop' })
      if (!stop.text.includes('Stopped')) {
        throw new Error(`Unexpected gif stop: ${stop.text}`)
      }
      const exported = await callTool('gif_creator', {
        tabId,
        action: 'export',
        save_path: 'e2e-capture.gif',
      })
      if (!exported.text.includes('Saved GIF')) {
        throw new Error(`Unexpected gif export: ${exported.text}`)
      }
      const bytes = readFileSync(join(workDir, 'e2e-capture.gif'))
      if (bytes.subarray(0, 6).toString('ascii') !== 'GIF89a') {
        throw new Error('Exported GIF has invalid header')
      }
    })

    await step('lists and executes saved shortcuts', async () => {
      await evaluateInServiceWorker(`(async () => {
        await chrome.storage.local.set({
          openClaudeShortcuts: [
            {
              id: 'e2e-shortcut',
              name: 'E2E Shortcut',
              description: 'fixture shortcut',
              steps: [
                { tool: 'find', input: { query: 'Shadow Action' } },
                { tool: 'get_page_text', input: {} },
              ],
            },
          ],
        });
        return true;
      })()`)
      const listed = await callTool('shortcuts_list')
      if (!listed.text.includes('e2e-shortcut')) {
        throw new Error(`shortcuts_list missing seeded shortcut: ${listed.text}`)
      }
      const executed = await callTool('shortcuts_execute', {
        tabId,
        shortcut_id: 'e2e-shortcut',
      })
      if (
        !executed.text.includes('Shadow Action') ||
        !executed.text.includes('Fixture root page')
      ) {
        throw new Error(`shortcut replay output missing results: ${executed.text}`)
      }
    })

    await step('closes session-owned tabs', async () => {
      const created = await callTool('tabs_create_mcp', {})
      const match = /Created tab (\d+)/.exec(created.text)
      if (!match) throw new Error(`Unexpected tabs_create_mcp: ${created.text}`)
      const ownedTabId = Number(match[1])
      const closed = await callTool('tabs_close_mcp', { tabId: ownedTabId })
      if (!closed.text.includes('Closed tab')) {
        throw new Error(`Unexpected tabs_close_mcp: ${closed.text}`)
      }
    })

    await step('selects among two connected browsers', async () => {
      const firstDeviceId = extensionIdentity!.deviceId
      launchChrome(userDataDir2)
      await waitFor(
        'second native-host socket with extension identity',
        async () => {
          const sockets = scanNewSocketPaths()
          if (sockets.length < 2) return false
          const identities = await Promise.all(
            sockets.map(path => probeExtensionIdentity(path, 300)),
          )
          return identities.filter(Boolean).length >= 2
        },
        30_000,
      )
      let browsers: Array<Record<string, unknown>> = []
      await waitFor(
        'registry to list both browsers',
        async () => {
          const result = await callToolRaw('list_connected_browsers')
          if (result.isError) return false
          try {
            browsers = (
              JSON.parse(result.text) as {
                browsers?: Array<Record<string, unknown>>
              }
            ).browsers ?? []
            return browsers.length === 2
          } catch {
            return false
          }
        },
        20_000,
      )
      const second = browsers.find(
        browser => browser.deviceId !== firstDeviceId,
      )
      if (!second || typeof second.deviceId !== 'string') {
        throw new Error('Second browser did not report a distinct deviceId')
      }
      const selected = await callTool('select_browser', {
        deviceId: second.deviceId,
      })
      const parsedSelected = JSON.parse(selected.text) as {
        selectedBrowser: { deviceId: string; selected: boolean }
      }
      if (parsedSelected.selectedBrowser.deviceId !== second.deviceId) {
        throw new Error('select_browser did not select the second browser')
      }
      const secondTab = await callTool('tabs_create_mcp', {})
      if (!/Created tab \d+/.test(secondTab.text)) {
        throw new Error(`Tool call on second browser failed: ${secondTab.text}`)
      }
      await callTool('select_browser', { deviceId: firstDeviceId })
      // Close the secondary Chrome and verify the registry drops it.
      const secondary = chromeProcesses[1]
      if (secondary?.pid) {
        try {
          process.kill(-secondary.pid, 'SIGTERM')
        } catch {
          secondary.kill('SIGTERM')
        }
      }
      await waitFor(
        'registry to drop the closed browser',
        async () => {
          const result = await callToolRaw('list_connected_browsers')
          if (result.isError) return false
          try {
            const parsed = JSON.parse(result.text) as {
              browsers?: Array<Record<string, unknown>>
            }
            return (parsed.browsers?.length ?? 0) === 1
          } catch {
            return false
          }
        },
        20_000,
      )
    })

    await step('returns disconnect guidance when no browser is running', async () => {
      for (const child of chromeProcesses) {
        if (child.pid && child.exitCode === null) {
          try {
            process.kill(-child.pid, 'SIGTERM')
          } catch {
            child.kill('SIGTERM')
          }
        }
      }
      await waitFor(
        'registry to drop all browsers after Chrome exits',
        async () => {
          const result = await callToolRaw('list_connected_browsers')
          if (result.isError) return false
          try {
            const parsed = JSON.parse(result.text) as {
              browsers?: Array<Record<string, unknown>>
            }
            return (parsed.browsers?.length ?? 0) === 0
          } catch {
            return false
          }
        },
        20_000,
      )
      const disconnected = await callToolRaw('tabs_context_mcp', {})
      if (!disconnected.isError) {
        throw new Error('tabs_context_mcp succeeded without a browser')
      }
      if (!/not connected/i.test(disconnected.text)) {
        throw new Error(`Unexpected disconnect text: ${disconnected.text}`)
      }
    })

    console.log('\n[chrome-e2e] PASS')
  } catch (error) {
    console.error(`\n[chrome-e2e] FAIL: ${(error as Error).stack ?? error}`)
    for (const [pid, log] of chromeLogs) {
      if (log.trim()) {
        console.error(`\n--- chrome ${pid} log tail ---\n${log.slice(-8000)}`)
      }
    }
    throw error
  } finally {
    await cleanup()
  }
}

function finishSkip(reason: string): void {
  console.log(`[chrome-e2e] SKIP: ${reason}`)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(REQUIRED ? 1 : 0)
}

main().catch(() => {
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
})
