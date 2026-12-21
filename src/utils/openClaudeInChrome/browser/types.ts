/**
 * Local types for the independently implemented browser-automation backend.
 *
 * These replace the ambient declarations that previously came from the
 * private `@ant/claude-for-chrome-mcp` package. Nothing here depends on
 * Anthropic infrastructure, OAuth, or a claude.ai account.
 */

export type Logger = {
  silly(message: string, ...args: unknown[]): void
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export type PermissionMode =
  | 'ask'
  | 'follow_a_plan'
  | 'skip_site_check'
  | 'skip_all_permission_checks'

export type TextContent = { type: 'text'; text: string }
export type ImageContent = {
  type: 'image'
  data: string
  mimeType: string
}
export type ToolContent = TextContent | ImageContent

export type ToolResultPayload = {
  content?: ToolContent[]
  isError?: boolean
  [key: string]: unknown
}

export type NotificationHandler = (notification: {
  method: string
  params?: unknown
}) => void

export const BROWSER_PROTOCOL_VERSION = 2

export type BrowserIdentity = {
  protocolVersion: number
  extensionVersion: string
  deviceId: string
  browser: string
  profile?: string
  capabilities?: string[]
}

export type SessionState = {
  permissionMode?: PermissionMode
  sessionGrants: { read: string[]; action: string[] }
  sessionDenies: { read: string[]; action: string[] }
  extensionVersion?: string
  protocolVersion?: number
}

export type BrowserInfo = BrowserIdentity & {
  socketPath: string
  selected: boolean
  /** False when the extension did not report the current protocol version. */
  compatible: boolean
  /** Latest session-owned grants/mode reported by the extension. */
  sessionState?: SessionState
}

export type PermissionDecision =
  | 'allow_once'
  | 'allow_site_session'
  | 'allow_site_persistent'
  | 'deny'
  | 'deny_site_session'

export type PermissionRequestPayload = {
  requestId: number
  origin: string
  category: 'read' | 'action'
  toolName: string
  risk?: string
  actionSummary?: string
}

export type PermissionResponder = (
  decision: PermissionDecision,
) => void | Promise<void>

export type PermissionRequestHandler = (
  request: PermissionRequestPayload,
  respond?: PermissionResponder,
) => void

export type UploadResult = {
  ok: boolean
  error?: string
  size?: number
  sha256?: string
}

/**
 * Context shared by the stdio subprocess server and the in-process server in
 * services/mcp/client.ts. Intentionally keeps the shape the existing client
 * wiring expects, minus bridge/OAuth/lightning fields.
 */
export type BrowserContext = {
  serverName: string
  logger: Logger
  socketPath: string
  getSocketPaths: () => string[]
  clientTypeId: string
  onAuthenticationError: () => void
  onToolCallDisconnected: () => string
  onExtensionPaired: (deviceId: string, name: string) => void
  getPersistedDeviceId: () => string | undefined
  initialPermissionMode?: PermissionMode
  /** Device ID selected with `select_browser` or `/chrome` (persisted per user). */
  getSelectedBrowserDeviceId?: () => string | undefined
  setSelectedBrowserDeviceId?: (deviceId: string | undefined) => void
  onPermissionRequest?: (
    request: PermissionRequestPayload,
    respond: (decision: PermissionDecision) => Promise<void>,
  ) => void
  trackEvent: (
    eventName: string,
    metadata?: Record<string, unknown>,
  ) => void
}
