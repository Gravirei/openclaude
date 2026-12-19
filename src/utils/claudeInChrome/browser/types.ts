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
  | 'skip_all_permission_checks'
  | 'follow_a_plan'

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
  trackEvent: (
    eventName: string,
    metadata?: Record<string, unknown>,
  ) => void
}
