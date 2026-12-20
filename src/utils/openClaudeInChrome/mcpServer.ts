import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { format } from 'util'
import { shutdownDatadog } from '../../services/analytics/datadog.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { initializeAnalyticsSink } from '../../services/analytics/sink.js'
import { enableConfigs, getGlobalConfig, saveGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { createOpenClaudeInChromeMcpServer } from './browser/index.js'
import type {
  BrowserContext,
  Logger,
  PermissionMode,
} from './browser/index.js'
import { getAllSocketPaths, getSecureSocketPath } from './common.js'
import { requestOpenClaudeInChromePermission } from './permissionBroker.js'

const EXTENSION_INSTALL_URL = 'https://github.com/Twigpine/openclaude/blob/main/extension/openclaude-chrome/README.md'

// Only allowlisted string fields reach analytics. Page content, URLs and error
// messages are deliberately excluded.
const SAFE_STRING_KEYS = new Set(['bridge_status', 'error_type', 'tool_name'])

const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'skip_all_permission_checks',
  'follow_a_plan',
  'skip_site_check',
]

function isPermissionMode(raw: string): raw is PermissionMode {
  return PERMISSION_MODES.some(mode => mode === raw)
}

/**
 * Build the context used by both the stdio subprocess server and the
 * in-process path in the MCP client. All browser automation is implemented
 * locally — no OAuth, bridge, or third-party inference service is involved.
 */
export function createChromeContext(
  env?: Record<string, string>,
): BrowserContext {
  const logger = new DebugLogger()
  const rawPermissionMode =
    env?.OPENCLAUDE_CHROME_PERMISSION_MODE ??
    process.env.OPENCLAUDE_CHROME_PERMISSION_MODE
  let initialPermissionMode: PermissionMode | undefined
  if (rawPermissionMode) {
    if (isPermissionMode(rawPermissionMode)) {
      initialPermissionMode = rawPermissionMode
    } else {
      logger.warn(
        `Invalid OPENCLAUDE_CHROME_PERMISSION_MODE "${rawPermissionMode}". Valid values: ${PERMISSION_MODES.join(', ')}`,
      )
    }
  }

  return {
    serverName: 'OpenClaude in Chrome',
    logger,
    socketPath: getSecureSocketPath(),
    getSocketPaths: getAllSocketPaths,
    clientTypeId: 'openclaude',
    onAuthenticationError: () => {
      logger.warn(
        'Browser extension authentication failed. Open the extension options and confirm it is the OpenClaude in Chrome extension.',
      )
    },
    onToolCallDisconnected: () =>
      `Browser extension is not connected. Install OpenClaude in Chrome (${EXTENSION_INSTALL_URL}), enable it in Site permissions, and reload Chrome. If this is a new install you may need to restart Chrome for the native host to take effect.`,
    onExtensionPaired: (deviceId: string, name: string) => {
      saveGlobalConfig(config => {
        if (
          config.chromeExtension?.pairedDeviceId === deviceId &&
          config.chromeExtension?.pairedDeviceName === name
        ) {
          return config
        }
        return {
          ...config,
          chromeExtension: {
            pairedDeviceId: deviceId,
            pairedDeviceName: name,
          },
        }
      })
      logger.info(`Paired with "${name}" (${deviceId.slice(0, 8)})`)
    },
    getPersistedDeviceId: () =>
      getGlobalConfig().chromeExtension?.pairedDeviceId,
    getSelectedBrowserDeviceId: () =>
      getGlobalConfig().openClaudeInChromeSelectedBrowserDeviceId,
    setSelectedBrowserDeviceId: deviceId => {
      saveGlobalConfig(config => ({
        ...config,
        openClaudeInChromeSelectedBrowserDeviceId: deviceId,
      }))
    },
    onPermissionRequest: (request, respond) => {
      void requestOpenClaudeInChromePermission(request).then(decision =>
        respond(decision).catch(() => {}),
      )
    },
    ...(initialPermissionMode && { initialPermissionMode }),
    trackEvent: (eventName, metadata) => {
      const safeMetadata: Record<
        string,
        | boolean
        | number
        | AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      > = {}
      if (metadata) {
        for (const [key, value] of Object.entries(metadata)) {
          const safeKey = key === 'status' ? 'bridge_status' : key
          if (typeof value === 'boolean' || typeof value === 'number') {
            safeMetadata[safeKey] = value
          } else if (
            typeof value === 'string' &&
            SAFE_STRING_KEYS.has(safeKey)
          ) {
            safeMetadata[safeKey] =
              value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
          }
        }
      }
      logEvent(eventName, safeMetadata)
    },
  }
}

export async function runOpenClaudeInChromeMcpServer(): Promise<void> {
  enableConfigs()
  initializeAnalyticsSink()
  const server = createOpenClaudeInChromeMcpServer(createChromeContext())
  const transport = new StdioServerTransport()

  // Exit when the parent process dies (stdin closes). Flush analytics first.
  let exiting = false
  const shutdownAndExit = async (): Promise<void> => {
    if (exiting) return
    exiting = true
    await shutdownDatadog()
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(0)
  }
  process.stdin.on('end', () => void shutdownAndExit())
  process.stdin.on('error', () => void shutdownAndExit())

  logForDebugging('[OpenClaude in Chrome] Starting MCP server')
  await server.connect(transport)
  logForDebugging('[OpenClaude in Chrome] MCP server started')
}

class DebugLogger implements Logger {
  silly(message: string, ...args: unknown[]): void {
    logForDebugging(format(message, ...args), { level: 'debug' })
  }
  debug(message: string, ...args: unknown[]): void {
    logForDebugging(format(message, ...args), { level: 'debug' })
  }
  info(message: string, ...args: unknown[]): void {
    logForDebugging(format(message, ...args), { level: 'info' })
  }
  warn(message: string, ...args: unknown[]): void {
    logForDebugging(format(message, ...args), { level: 'warn' })
  }
  error(message: string, ...args: unknown[]): void {
    logForDebugging(format(message, ...args), { level: 'error' })
  }
}
