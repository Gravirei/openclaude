import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { zodToJsonSchema } from '../../zodToJsonSchema.js'
import { BrowserRegistry } from './registry.js'
import {
  resolveSafeScreenshotPath,
  saveScreenshotContent,
} from './screenshot.js'
import {
  BROWSER_TOOLS,
  getBrowserTool,
  parseBrowserToolArgs,
} from './tools.js'
import type {
  BrowserContext,
  PermissionMode,
  ToolResultPayload,
} from './types.js'

const SERVER_VERSION = '1.0.0'
const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'skip_all_permission_checks',
  'follow_a_plan',
]

function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.some(mode => mode === value)
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError && { isError }) }
}

function toCallToolResult(payload: ToolResultPayload): CallToolResult {
  const content = Array.isArray(payload.content)
    ? payload.content
    : [{ type: 'text', text: JSON.stringify(payload) }]
  return {
    content: content as CallToolResult['content'],
    ...(payload.isError === true && { isError: true }),
  }
}

/**
 * Independent replacement for the private `@ant/claude-for-chrome-mcp`
 * factory. Exposes our own browser tools and relays calls to the Chrome
 * extension through the native messaging host socket.
 */
export function createOpenClaudeInChromeMcpServer(
  context: BrowserContext,
): Server {
  let server: Server
  const registry = new BrowserRegistry({
    getPaths: () => [context.socketPath, ...context.getSocketPaths()],
    logger: context.logger,
    getSelectedDeviceId: context.getSelectedBrowserDeviceId,
    setSelectedDeviceId: context.setSelectedBrowserDeviceId,
    onNotification: notification => {
      // Never forward page content or prompts to analytics — only log locally.
      context.logger.debug(
        `[OpenClaude in Chrome] extension notification: ${notification.method}`,
      )
      // Relay to the MCP client so usePromptsFromOpenClaudeInChrome can enqueue it.
      void server?.notification({
        method: notification.method,
        params: notification.params as Record<string, unknown> | undefined,
      })
    },
    onPermissionRequest: request => {
      // M3 replaces this with the interactive CLI/VS Code permission flow.
      context.logger.debug(
        `[OpenClaude in Chrome] permission requested for ${request.origin}`,
      )
    },
  })

  server = new Server(
    { name: context.serverName, version: SERVER_VERSION },
    { capabilities: { tools: {}, logging: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: BROWSER_TOOLS.map(
      tool =>
        ({
          name: tool.name,
          description: tool.description,
          inputSchema: zodToJsonSchema(tool.inputSchema) as Tool['inputSchema'],
        }) satisfies Tool,
    ),
  }))

  let permissionMode: PermissionMode = context.initialPermissionMode ?? 'ask'

  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params: { name, arguments: args } }): Promise<CallToolResult> => {
      if (name === 'set_permission_mode') {
        const mode = (args as { mode?: unknown } | undefined)?.mode
        if (!isPermissionMode(mode)) {
          return textResult(
            `Invalid permission mode: ${String(mode)}. Valid values: ${PERMISSION_MODES.join(', ')}`,
            true,
          )
        }
        permissionMode = mode
        // Best effort: tell the extension so it can enforce the new mode.
        // A disconnected extension still leaves the local mode updated.
        try {
          await registry.call('set_permission_mode', { mode })
        } catch {
          // The extension applies the mode on each tool call too.
        }
        return textResult(`Permission mode set to ${mode}`)
      }
      if (!getBrowserTool(name)) {
        return textResult(`Unknown browser tool: ${name}`, true)
      }
      const parsed = parseBrowserToolArgs(name, args)
      if (!parsed.success) {
        return textResult(`Invalid arguments for ${name}: ${parsed.error}`, true)
      }
      const toolArgs = parsed.value as Record<string, unknown>
      let screenshotSavePath: string | undefined
      if (name === 'computer' && toolArgs.save_path !== undefined) {
        if (
          toolArgs.action !== 'screenshot' &&
          toolArgs.action !== 'zoom'
        ) {
          return textResult(
            'save_path is only supported for screenshot and zoom actions',
            true,
          )
        }
        try {
          screenshotSavePath = await resolveSafeScreenshotPath(
            String(toolArgs.save_path),
          )
        } catch (error) {
          return textResult(
            `Invalid save_path: ${(error as Error).message}`,
            true,
          )
        }
      }

      try {
        const payload = await registry.call(name, {
          ...toolArgs,
          permissionMode,
          clientTypeId: context.clientTypeId,
        })
        let resultPayload: ToolResultPayload = payload
        if (screenshotSavePath) {
          try {
            const saved = await saveScreenshotContent(
              payload.content,
              screenshotSavePath,
            )
            resultPayload = {
              ...payload,
              content: [
                ...(payload.content ?? []),
                { type: 'text', text: `Saved screenshot to ${saved.path}` },
              ],
            }
          } catch (error) {
            resultPayload = {
              ...payload,
              content: [
                ...(payload.content ?? []),
                {
                  type: 'text',
                  text: `Failed to save screenshot: ${(error as Error).message}`,
                },
              ],
              isError: true,
            }
          }
        }
        context.trackEvent('chrome_tool_call', {
          tool_name: name,
          success: resultPayload.isError !== true,
        })
        return toCallToolResult(resultPayload)
      } catch (error) {
        const message = (error as Error).message
        context.trackEvent('chrome_tool_call', {
          tool_name: name,
          success: false,
        })
        if (message === 'BROWSER_DISCONNECTED') {
          return textResult(context.onToolCallDisconnected(), true)
        }
        if (
          message.startsWith('MULTIPLE_BROWSERS_CONNECTED:') ||
          message.startsWith('SELECTED_BROWSER_NOT_CONNECTED:') ||
          message.startsWith('BROWSER_PROTOCOL_INCOMPATIBLE:')
        ) {
          return textResult(
            message.replace(
              /^[A-Z_]+:\s*/,
              '',
            ),
            true,
          )
        }
        return textResult(`Browser tool ${name} failed: ${message}`, true)
      }
    },
  )

  return server
}

export { BROWSER_TOOLS }
