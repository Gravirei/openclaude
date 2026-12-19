export { createOpenClaudeInChromeMcpServer } from './server.js'
export {
  BROWSER_TOOLS,
  getBrowserTool,
  parseBrowserToolArgs,
  type BrowserToolName,
  type ChromeToolName,
} from './tools.js'
export {
  BrowserBridgeClient,
  MAX_UPLOAD_SIZE,
  UPLOAD_CHUNK_SIZE,
  decodeFrames,
  encodeFrame,
  splitUploadChunks,
} from './protocol.js'
export { BrowserRegistry } from './registry.js'
export type {
  BrowserContext,
  BrowserIdentity,
  BrowserInfo,
  ImageContent,
  Logger,
  NotificationHandler,
  PermissionDecision,
  PermissionMode,
  PermissionRequestHandler,
  PermissionRequestPayload,
  TextContent,
  ToolContent,
  ToolResultPayload,
  UploadResult,
} from './types.js'
export { BROWSER_PROTOCOL_VERSION } from './types.js'
