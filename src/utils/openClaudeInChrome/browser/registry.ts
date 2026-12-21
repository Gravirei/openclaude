import { BrowserBridgeClient } from './protocol.js'
import { isExtensionVersionCompatible } from '../extensionVersion.js'
import { BROWSER_PROTOCOL_VERSION } from './types.js'
import type {
  BrowserIdentity,
  BrowserInfo,
  Logger,
  NotificationHandler,
  PermissionDecision,
  PermissionRequestHandler,
  SessionState,
  ToolResultPayload,
} from './types.js'

export type BrowserRegistryOptions = {
  getPaths: () => string[]
  logger: Logger
  getSelectedDeviceId?: () => string | undefined
  setSelectedDeviceId?: (deviceId: string | undefined) => void
  onNotification?: NotificationHandler
  onPermissionRequest?: PermissionRequestHandler
  connectTimeoutMs?: number
  identityTimeoutMs?: number
  /** How long to wait for the optional session_state frame after identity. */
  sessionStateTimeoutMs?: number
}

type RegisteredClient = {
  socketPath: string
  client: BrowserBridgeClient
  identity: BrowserIdentity
  compatible: boolean
  sessionState: SessionState | null
}

/**
 * Discovers connected browsers by probing every native-host socket and
 * reading the extension identity handshake. Routes tool calls to the selected
 * browser (or the only connected one).
 */
export class BrowserRegistry {
  private clients = new Map<string, RegisteredClient>()
  private selectedOverride: string | undefined
  private refreshing: Promise<RegisteredClient[]> | null = null

  constructor(private readonly options: BrowserRegistryOptions) {}

  private getSelectedDeviceId(): string | undefined {
    return this.options.getSelectedDeviceId?.() ?? this.selectedOverride
  }

  private setSelectedDeviceId(deviceId: string | undefined): void {
    this.selectedOverride = deviceId
    this.options.setSelectedDeviceId?.(deviceId)
  }

  private async refreshClients(): Promise<RegisteredClient[]> {
    if (this.refreshing) return this.refreshing
    const promise = this.discoverClients()
    this.refreshing = promise
    try {
      return await promise
    } finally {
      if (this.refreshing === promise) this.refreshing = null
    }
  }

  private async discoverClients(): Promise<RegisteredClient[]> {
    const paths = [
      ...new Set(this.options.getPaths().filter(path => Boolean(path))),
    ]

    for (const [path, entry] of this.clients) {
      if (!paths.includes(path) || !entry.client.isConnected) {
        entry.client.close()
        this.clients.delete(path)
      }
    }

    await Promise.all(
      paths.map(async path => {
        if (this.clients.has(path)) return
        const client = new BrowserBridgeClient([path], this.options.logger, {
          connectTimeoutMs: this.options.connectTimeoutMs ?? 500,
          identityTimeoutMs: this.options.identityTimeoutMs ?? 800,
        })
        client.setNotificationHandler(notification => {
          this.options.onNotification?.(notification)
        })
        client.setPermissionRequestHandler(request => {
          if (!client.hasPendingCalls()) {
            // Idle sessions and pickers must not answer consent prompts that
            // belong to another client's in-flight tool call.
            this.options.logger.debug(
              `[OpenClaude in Chrome] ignoring permission request for ${request.origin} (no pending call)`,
            )
            return
          }
          const respond = (decision: PermissionDecision) =>
            client.respondToPermission(request.requestId, decision)
          if (this.options.onPermissionRequest) {
            try {
              this.options.onPermissionRequest(request, respond)
            } catch {
              void Promise.resolve(respond('deny')).catch(() => {})
            }
          } else {
            // Pickers and transient registries must not answer consent prompts
            // that belong to a live CLI session.
            this.options.logger.debug(
              `[OpenClaude in Chrome] ignoring permission request for ${request.origin} (no handler)`,
            )
          }
        })
        if (!(await client.connect())) {
          client.close()
          return
        }
        const identity = await client.waitForIdentity(
          this.options.identityTimeoutMs ?? 800,
        )
        const sessionStateTimeoutMs = this.options.sessionStateTimeoutMs ?? 0
        const sessionState = sessionStateTimeoutMs
          ? await client.waitForSessionState(sessionStateTimeoutMs)
          : client.sessionStateInfo
        if (!client.isConnected) {
          client.close()
          return
        }
        this.clients.set(path, {
          socketPath: path,
          client,
          sessionState,
          identity: identity ?? {
            protocolVersion: 0,
            extensionVersion: 'unknown',
            deviceId: `socket:${path}`,
            browser: 'unknown',
          },
          compatible:
            identity?.protocolVersion === BROWSER_PROTOCOL_VERSION &&
            isExtensionVersionCompatible(identity?.extensionVersion ?? ''),
        })
      }),
    )

    return [...this.clients.values()]
  }

  private chooseActive(entries: RegisteredClient[]): RegisteredClient {
    if (entries.length === 0) {
      throw new Error('BROWSER_DISCONNECTED')
    }
    const selectedId = this.getSelectedDeviceId()
    if (selectedId) {
      const selected = entries.find(
        entry => entry.identity.deviceId === selectedId,
      )
      if (selected) return selected
      throw new Error(
        `SELECTED_BROWSER_NOT_CONNECTED: selected browser ${selectedId} is not connected. Run /chrome or select_browser to choose another.`,
      )
    }
    if (entries.length === 1) {
      return entries[0]!
    }
    throw new Error(
      `MULTIPLE_BROWSERS_CONNECTED: ${entries.length} browsers are connected. Choose one with select_browser or /chrome.`,
    )
  }

  private toInfo(
    entry: RegisteredClient,
    activeDeviceId: string | undefined,
  ): BrowserInfo {
    return {
      ...entry.identity,
      socketPath: entry.socketPath,
      selected: activeDeviceId === entry.identity.deviceId,
      compatible: entry.compatible,
      ...(entry.sessionState && { sessionState: entry.sessionState }),
    }
  }

  async listBrowsers(): Promise<BrowserInfo[]> {
    const entries = await this.refreshClients()
    let activeDeviceId: string | undefined
    try {
      activeDeviceId = this.chooseActive(entries).identity.deviceId
    } catch {
      activeDeviceId = undefined
    }
    return entries.map(entry => this.toInfo(entry, activeDeviceId))
  }

  async selectBrowser(deviceId: string): Promise<BrowserInfo> {
    const entries = await this.refreshClients()
    const entry = entries.find(item => item.identity.deviceId === deviceId)
    if (!entry) {
      const available = entries
        .map(item => item.identity.deviceId)
        .filter(Boolean)
        .join(', ')
      throw new Error(
        `BROWSER_NOT_FOUND: no connected browser with deviceId "${deviceId}"${available ? ` (available: ${available})` : ''}`,
      )
    }
    this.setSelectedDeviceId(deviceId)
    return this.toInfo(entry, deviceId)
  }

  async call(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<ToolResultPayload> {
    const entries = await this.refreshClients()
    const active = this.chooseActive(entries)
    return active.client.call(method, params, timeoutMs)
  }

  async uploadBlob(
    options: Parameters<BrowserBridgeClient['uploadBlob']>[0],
  ): Promise<Awaited<ReturnType<BrowserBridgeClient['uploadBlob']>>> {
    const entries = await this.refreshClients()
    const active = this.chooseActive(entries)
    return active.client.uploadBlob(options)
  }

  close(): void {
    for (const entry of this.clients.values()) {
      entry.client.close()
    }
    this.clients.clear()
  }
}
