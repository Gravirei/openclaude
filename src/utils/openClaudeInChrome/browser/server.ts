import { createHash } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { zodToJsonSchema } from '../../zodToJsonSchema.js'
import {
  classifyChromeOrigin,
  normalizeOrigin,
} from '../policy.js'
import { loadChromeSecurityConfig } from '../securityConfig.js'
import { guessMimeType, readSafeUploadFiles } from './fileUpload.js'
import { BrowserRegistry } from './registry.js'
import {
  resolveSafeScreenshotPath,
  saveSafeOutputFile,
  saveScreenshotContent,
} from './screenshot.js'
import {
  BROWSER_TOOLS,
  getBrowserTool,
  parseBrowserToolArgs,
} from './tools.js'
import type {
  BrowserContext,
  BrowserInfo,
  PermissionMode,
  ToolContent,
  ToolResultPayload,
} from './types.js'

const SERVER_VERSION = '1.0.0'
const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'skip_all_permission_checks',
  'follow_a_plan',
  'skip_site_check',
]

function blockedOriginErrorForTool(
  name: string,
  toolArgs: Record<string, unknown>,
  securityPolicy: ReturnType<typeof loadChromeSecurityConfig>,
): string | null {
  let url: string | undefined
  if (
    name === 'navigate' &&
    (toolArgs.action === undefined || toolArgs.action === 'goto') &&
    typeof toolArgs.url === 'string'
  ) {
    url = toolArgs.url
  } else if (name === 'tabs_create_mcp' && typeof toolArgs.url === 'string') {
    url = toolArgs.url
  }
  if (!url || !/^https?:\/\//i.test(url)) return null
  const origin = normalizeOrigin(url)
  if (!origin) return null
  const risk = classifyChromeOrigin(origin, securityPolicy)
  if (risk.level !== 'blocked') return null
  return `Chrome security policy blocked ${origin}: ${risk.reason || 'blocked origin'}`
}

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

function summarizeBrowser(info: BrowserInfo): Record<string, unknown> {
  return {
    deviceId: info.deviceId,
    browser: info.browser,
    extensionVersion: info.extensionVersion,
    ...(info.profile ? { profile: info.profile } : {}),
    selected: info.selected,
    compatible: info.compatible,
  }
}

function resultText(payload: ToolResultPayload): string {
  if (!Array.isArray(payload.content)) return ''
  return payload.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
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
    onPermissionRequest: (request, respond) => {
      context.logger.debug(
        `[OpenClaude in Chrome] permission requested for ${request.origin}`,
      )
      if (context.onPermissionRequest) {
        try {
          context.onPermissionRequest(request, async decision => {
            await respond?.(decision)
          })
        } catch {
          void Promise.resolve(respond?.('deny')).catch(() => {})
        }
      } else {
        void Promise.resolve(respond?.('deny')).catch(() => {})
      }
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
  let latestScreenshot: Extract<ToolContent, { type: 'image' }> | null = null

  function cacheScreenshotFromPayload(payload: ToolResultPayload): void {
    if (!Array.isArray(payload.content)) return
    const image = payload.content.find(
      (block): block is Extract<ToolContent, { type: 'image' }> =>
        block.type === 'image' && typeof block.data === 'string',
    )
    if (image) latestScreenshot = image
  }

  async function uploadBytesToBrowser(
    data: Buffer,
    name: string,
    mimeType: string,
  ): Promise<{ uploadId: string; name: string; mimeType: string; size: number }> {
    if (data.length === 0) throw new Error(`File is empty: ${name}`)
    const sha256 = createHash('sha256').update(data).digest('hex')
    const { uploadId, result } = await registry.uploadBlob({
      data,
      name,
      mime: mimeType,
      sha256,
    })
    if (!result.ok) {
      throw new Error(`Upload failed for ${name}: ${result.error || 'unknown error'}`)
    }
    return { uploadId, name, mimeType, size: data.length }
  }

  async function uploadFilesToPage(
    toolArgs: Record<string, unknown>,
    uploads: Array<{
      uploadId: string
      name: string
      mimeType: string
      size: number
    }>,
  ): Promise<ToolResultPayload> {
    return registry.call('file_upload', {
      ...(toolArgs.tabId !== undefined && { tabId: toolArgs.tabId }),
      ...(toolArgs.ref !== undefined && { ref: toolArgs.ref }),
      ...(toolArgs.coordinate !== undefined && {
        coordinate: toolArgs.coordinate,
      }),
      uploads,
      permissionMode,
      securityPolicy: loadChromeSecurityConfig(),
      clientTypeId: context.clientTypeId,
    })
  }

  async function handleFileUploadTool(
    toolArgs: Record<string, unknown>,
  ): Promise<ToolResultPayload> {
    const paths: string[] = []
    if (Array.isArray(toolArgs.file_paths)) {
      paths.push(...toolArgs.file_paths.map(String))
    } else if (Array.isArray(toolArgs.paths)) {
      paths.push(...toolArgs.paths.map(String))
    } else if (typeof toolArgs.file_path === 'string') {
      paths.push(toolArgs.file_path)
    } else if (typeof toolArgs.path === 'string') {
      paths.push(toolArgs.path)
    }
    if (paths.length === 0) {
      throw new Error('file_upload requires file_path/file_paths/path/paths')
    }
    const files = await readSafeUploadFiles(paths)
    const uploads: Array<{
      uploadId: string
      name: string
      mimeType: string
      size: number
    }> = []
    for (const file of files) {
      uploads.push(
        await uploadBytesToBrowser(file.data, file.name, file.mimeType),
      )
    }
    return uploadFilesToPage(toolArgs, uploads)
  }

  async function handleUploadImageTool(
    toolArgs: Record<string, unknown>,
  ): Promise<ToolResultPayload> {
    if (typeof toolArgs.ref !== 'string' || !toolArgs.ref) {
      throw new Error('upload_image requires ref for the target file input')
    }
    const localPath =
      typeof toolArgs.image_path === 'string'
        ? toolArgs.image_path
        : typeof toolArgs.file_path === 'string'
          ? toolArgs.file_path
          : typeof toolArgs.path === 'string'
            ? toolArgs.path
            : null
    if (localPath) {
      const files = await readSafeUploadFiles([localPath])
      const uploads: Array<{
        uploadId: string
        name: string
        mimeType: string
        size: number
      }> = []
      for (const file of files) {
        uploads.push(
          await uploadBytesToBrowser(file.data, file.name, file.mimeType),
        )
      }
      return uploadFilesToPage(toolArgs, uploads)
    }
    let imageData: string
    let mimeType: string
    let name: string
    if (typeof toolArgs.source_ref === 'string' && toolArgs.source_ref) {
      const shot = await registry.call('computer', {
        action: 'screenshot',
        ref: toolArgs.source_ref,
        ...(toolArgs.tabId !== undefined && { tabId: toolArgs.tabId }),
        permissionMode,
        securityPolicy: loadChromeSecurityConfig(),
        clientTypeId: context.clientTypeId,
      })
      const image = Array.isArray(shot.content)
        ? shot.content.find(
            block =>
              block.type === 'image' && typeof block.data === 'string',
          )
        : undefined
      if (!image || image.type !== 'image') {
        throw new Error(
          `Could not capture source_ref ${toolArgs.source_ref}: ${resultText(shot) || 'no image returned'}`,
        )
      }
      imageData = image.data
      mimeType = image.mimeType || 'image/png'
      name = String(
        toolArgs.name || `image-${Date.now()}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
      )
    } else if (typeof toolArgs.image_base64 === 'string' && toolArgs.image_base64) {
      imageData = toolArgs.image_base64
      mimeType =
        typeof toolArgs.mime_type === 'string' && toolArgs.mime_type
          ? toolArgs.mime_type
          : 'image/png'
      name = String(
        toolArgs.name ||
          `image-${Date.now()}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
      )
    } else {
      if (!latestScreenshot) {
        throw new Error(
          'No image available: capture a screenshot first, or pass image_path, image_base64, or source_ref',
        )
      }
      imageData = latestScreenshot.data
      mimeType = latestScreenshot.mimeType || 'image/png'
      name = String(
        toolArgs.name ||
          `screenshot-${Date.now()}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
      )
    }
    const data = Buffer.from(imageData, 'base64')
    if (data.length === 0) throw new Error('upload_image image data is empty')
    const upload = await uploadBytesToBrowser(
      data,
      name,
      mimeType || guessMimeType(name),
    )
    return uploadFilesToPage(toolArgs, [upload])
  }

  async function handleGifCreatorTool(
    toolArgs: Record<string, unknown>,
  ): Promise<ToolResultPayload> {
    const action = toolArgs.action
    let resolvedSavePath: string | undefined
    if (action === 'export') {
      const rawPath =
        typeof toolArgs.save_path === 'string' && toolArgs.save_path.trim()
          ? toolArgs.save_path
          : typeof toolArgs.name === 'string' && toolArgs.name.trim()
            ? toolArgs.name
            : 'recording.gif'
      resolvedSavePath = await resolveSafeScreenshotPath(rawPath)
    }
    const payload = await registry.call('gif_creator', {
      ...toolArgs,
      permissionMode,
      securityPolicy: loadChromeSecurityConfig(),
      clientTypeId: context.clientTypeId,
    })
    if (action !== 'export' || payload.isError === true) return payload
    const download = payload.download as
      | {
          downloadId?: unknown
          size?: unknown
          chunks?: unknown
          name?: unknown
        }
      | undefined
    if (!download) {
      throw new Error('GIF export did not return download metadata')
    }
    const downloadId = String(download.downloadId || '')
    const size = Number(download.size)
    const chunks = Number(download.chunks)
    if (
      !downloadId ||
      !Number.isInteger(size) ||
      size < 0 ||
      !Number.isInteger(chunks) ||
      chunks < 1 ||
      chunks > 400
    ) {
      throw new Error('Invalid GIF download metadata from extension')
    }
    const parts: Buffer[] = []
    for (let index = 0; index < chunks; index++) {
      const chunkPayload = await registry.call('get_download_chunk', {
        downloadId,
        index,
      })
      if (chunkPayload.isError === true) {
        throw new Error(
          `Failed to fetch GIF chunk ${index}: ${resultText(chunkPayload) || 'unknown error'}`,
        )
      }
      const chunkBase64 = resultText(chunkPayload)
      if (!chunkBase64) {
        throw new Error(`GIF chunk ${index} was empty`)
      }
      parts.push(Buffer.from(chunkBase64, 'base64'))
    }
    const bytes = Buffer.concat(parts)
    if (bytes.length !== size) {
      throw new Error(
        `GIF size mismatch: expected ${size} bytes, received ${bytes.length}`,
      )
    }
    const savePath =
      resolvedSavePath ??
      (await resolveSafeScreenshotPath(
        typeof download.name === 'string' && download.name
          ? download.name
          : 'recording.gif',
      ))
    const saved = await saveSafeOutputFile(bytes, savePath)
    return {
      ...payload,
      content: [
        ...(payload.content ?? []),
        {
          type: 'text',
          text: `Saved GIF to ${saved.path} (${bytes.length} bytes)`,
        },
      ],
    }
  }

  async function handleSwitchBrowserTool(
    deviceId: unknown,
  ): Promise<CallToolResult> {
    if (typeof deviceId === 'string' && deviceId) {
      const info = await registry.selectBrowser(deviceId)
      return textResult(
        JSON.stringify({ selectedBrowser: summarizeBrowser(info) }, null, 2),
      )
    }
    const browsers = await registry.listBrowsers()
    if (browsers.length === 0) throw new Error('BROWSER_DISCONNECTED')
    let next: BrowserInfo
    if (browsers.length === 1) {
      next = browsers[0]!
    } else {
      const selectedIndex = browsers.findIndex(browser => browser.selected)
      next = browsers[(selectedIndex + 1) % browsers.length]!
    }
    const info = await registry.selectBrowser(next.deviceId)
    return textResult(
      JSON.stringify({ selectedBrowser: summarizeBrowser(info) }, null, 2),
    )
  }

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
        const securityPolicy = loadChromeSecurityConfig()
        const blockedError = blockedOriginErrorForTool(
          name,
          toolArgs,
          securityPolicy,
        )
        if (blockedError) throw new Error(blockedError)
        let resultPayload: ToolResultPayload
        if (name === 'list_connected_browsers') {
          const browsers = await registry.listBrowsers()
          return textResult(
            JSON.stringify(
              { browsers: browsers.map(summarizeBrowser) },
              null,
              2,
            ),
          )
        } else if (name === 'select_browser') {
          const info = await registry.selectBrowser(String(toolArgs.deviceId))
          resultPayload = {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { selectedBrowser: summarizeBrowser(info) },
                  null,
                  2,
                ),
              },
            ],
          }
        } else if (name === 'switch_browser') {
          const switched = await handleSwitchBrowserTool(toolArgs.deviceId)
          context.trackEvent('chrome_tool_call', {
            tool_name: name,
            success: switched.isError !== true,
          })
          return switched
        } else if (name === 'file_upload') {
          resultPayload = await handleFileUploadTool(toolArgs)
        } else if (name === 'upload_image') {
          resultPayload = await handleUploadImageTool(toolArgs)
        } else if (name === 'gif_creator') {
          resultPayload = await handleGifCreatorTool(toolArgs)
        } else {
          const payload = await registry.call(name, {
            ...toolArgs,
            permissionMode,
            securityPolicy,
            clientTypeId: context.clientTypeId,
          })
          if (name === 'computer') {
            cacheScreenshotFromPayload(payload)
          }
          let finalPayload: ToolResultPayload = payload
          if (screenshotSavePath) {
            try {
              const saved = await saveScreenshotContent(
                payload.content,
                screenshotSavePath,
              )
              finalPayload = {
                ...payload,
                content: [
                  ...(payload.content ?? []),
                  { type: 'text', text: `Saved screenshot to ${saved.path}` },
                ],
              }
            } catch (error) {
              finalPayload = {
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
          resultPayload = finalPayload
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
          message.startsWith('BROWSER_PROTOCOL_INCOMPATIBLE:') ||
          message.startsWith('BROWSER_NOT_FOUND:')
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
