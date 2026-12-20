import { mkdir, readFile, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import {
  getSessionDangerousPermissionMode,
  getIsInteractive,
  getIsNonInteractiveSession,
} from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import type { ScopedMcpServerConfig } from '../../services/mcp/types.js'
import { isInBundledMode } from '../bundledMode.js'
import { getGlobalConfig, saveGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../envUtils.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { getPlatform } from '../platform.js'
import { jsonStringify } from '../slowOperations.js'
import {
  OPENCLAUDE_IN_CHROME_MCP_SERVER_NAME,
  getAllBrowserDataPaths,
  getAllNativeMessagingHostsDirs,
  getAllWindowsRegistryKeys,
  openInChrome,
} from './common.js'
import {
  createWrapperScript,
  resolveOpenClaudeInChromeLaunches,
} from './launch.js'
import { getChromeSystemPrompt } from './prompt.js'
import {
  findOpenClaudeExtensionId,
  isChromeExtensionInstalledPortable,
} from './setupPortable.js'

const CHROME_EXTENSION_RECONNECT_URL = 'https://github.com/Twigpine/openclaude/blob/main/extension/openclaude-chrome/README.md'
const CHROME_EXTENSION_ID_ENV = 'OPENCLAUDE_CHROME_EXTENSION_ID'
const NATIVE_HOST_IDENTIFIER = 'com.openclaude.browser_extension'
const NATIVE_HOST_MANIFEST_NAME = `${NATIVE_HOST_IDENTIFIER}.json`

export function shouldEnableOpenClaudeInChrome(chromeFlag?: boolean): boolean {
  // Disable by default in non-interactive sessions (e.g., SDK, CI)
  if (getIsNonInteractiveSession() && chromeFlag !== true) {
    return false
  }

  // Check CLI flags
  if (chromeFlag === true) {
    return true
  }
  if (chromeFlag === false) {
    return false
  }

  // Check environment variables
  if (isEnvTruthy(process.env.OPENCLAUDE_ENABLE_CFC)) {
    return true
  }
  if (isEnvDefinedFalsy(process.env.OPENCLAUDE_ENABLE_CFC)) {
    return false
  }

  // Check default config settings
  const config = getGlobalConfig()
  if (config.openClaudeInChromeDefaultEnabled !== undefined) {
    return config.openClaudeInChromeDefaultEnabled
  }

  return false
}

let shouldAutoEnable: boolean | undefined = undefined
let pendingOpenClaudeInChromeSetup: Promise<void> | null = null

export function shouldAutoEnableOpenClaudeInChrome(): boolean {
  if (shouldAutoEnable !== undefined) {
    return shouldAutoEnable
  }

  shouldAutoEnable =
    getIsInteractive() &&
    isChromeExtensionInstalled_CACHED_MAY_BE_STALE() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_chrome_auto_enable', false)

  return shouldAutoEnable
}

export function waitForOpenClaudeInChromeSetup(): Promise<void> {
  return pendingOpenClaudeInChromeSetup ?? Promise.resolve()
}

/**
 * Setup Claude in Chrome MCP server and tools
 *
 * @returns MCP config and allowed tools, or throws an error if platform is unsupported
 */
export function setupOpenClaudeInChrome(): {
  mcpConfig: Record<string, ScopedMcpServerConfig>
  allowedTools: string[]
  systemPrompt: string
} {
  const isNativeBuild = isInBundledMode()
  const launches = resolveOpenClaudeInChromeLaunches({ isNativeBuild })
  // Browser tools go through the normal CLI permission system (including
  // explicit `permissions.allow` rules) instead of being implicitly allowed.
  const allowedTools: string[] = []

  const env: Record<string, string> = {}
  const dangerousMode = getSessionDangerousPermissionMode()
  if (dangerousMode === 'fullAccess' || dangerousMode === 'bypassPermissions') {
    env.OPENCLAUDE_CHROME_PERMISSION_MODE = 'skip_all_permission_checks'
  }
  const hasEnv = Object.keys(env).length > 0

  // The manifest path cannot contain arguments, so both runtime modes need a
  // wrapper. Launch selection above keeps the native mode flag-only and gives
  // non-native mode the validated current CLI entrypoint.
  pendingOpenClaudeInChromeSetup = createWrapperScript(launches.nativeHost)
    .then(manifestBinaryPath => {
      logForDebugging(
        `[OpenClaude in Chrome] Setup launch configuration: ${jsonStringify(launches)}`,
      )
      if (
        isEnvTruthy(
          process.env.OPENCLAUDE_SKIP_CHROME_NATIVE_HOST_REGISTRATION,
        )
      ) {
        return
      }
      return installChromeNativeHostManifest(manifestBinaryPath)
    })
    .catch(e =>
      logForDebugging(
        `[OpenClaude in Chrome] Failed to install native host: ${e}`,
        { level: 'error' },
      ),
    )

  return {
    mcpConfig: {
      [OPENCLAUDE_IN_CHROME_MCP_SERVER_NAME]: {
        type: 'stdio' as const,
        command: launches.mcpServer.command,
        args: launches.mcpServer.args,
        scope: 'dynamic' as const,
        ...(hasEnv && { env }),
      },
    },
    allowedTools,
    systemPrompt: getChromeSystemPrompt(),
  }
}

/**
 * Get native messaging hosts directories for all supported browsers
 * Returns an array of directories where the native host manifest should be installed
 */
function getNativeMessagingHostsDirs(): string[] {
  const platform = getPlatform()

  if (platform === 'windows') {
    // Windows uses a single location with registry entries pointing to it
    const home = homedir()
    const appData = process.env.APPDATA || join(home, 'AppData', 'Local')
    return [join(appData, 'Claude Code', 'ChromeNativeHost')]
  }

  // macOS and Linux: return all browser native messaging directories
  return getAllNativeMessagingHostsDirs().map(({ path }) => path)
}

export async function installChromeNativeHostManifest(
  manifestBinaryPath: string,
): Promise<void> {
  const manifestDirs = getNativeMessagingHostsDirs()
  if (manifestDirs.length === 0) {
    throw Error('OpenClaude in Chrome Native Host not supported on this platform')
  }

  const configuredId =
    process.env[CHROME_EXTENSION_ID_ENV] ?? getGlobalConfig().browserExtensionId
  const extensionId =
    configuredId ??
    (await findOpenClaudeExtensionId(getAllBrowserDataPaths(), logForDebugging))
  if (!extensionId) {
    logForDebugging(
      `[OpenClaude in Chrome] No extension ID found. Install the OpenClaude in Chrome extension or set ${CHROME_EXTENSION_ID_ENV}; skipping native host manifest.`,
      { level: 'error' },
    )
    return
  }

  const manifest = {
    name: NATIVE_HOST_IDENTIFIER,
    description: 'OpenClaude in Chrome Native Host',
    path: manifestBinaryPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }

  const manifestContent = jsonStringify(manifest, null, 2)
  let anyManifestUpdated = false

  // Install manifest to all browser directories
  for (const manifestDir of manifestDirs) {
    const manifestPath = join(manifestDir, NATIVE_HOST_MANIFEST_NAME)

    // Check if content matches to avoid unnecessary writes
    const existingContent = await readFile(manifestPath, 'utf-8').catch(
      () => null,
    )
    if (existingContent === manifestContent) {
      continue
    }

    try {
      await mkdir(manifestDir, { recursive: true })
      await writeFile(manifestPath, manifestContent)
      logForDebugging(
        `[OpenClaude in Chrome] Installed native host manifest at: ${manifestPath}`,
      )
      anyManifestUpdated = true
    } catch (error) {
      // Log but don't fail - the browser might not be installed
      logForDebugging(
        `[OpenClaude in Chrome] Failed to install manifest at ${manifestPath}: ${error}`,
      )
    }
  }

  // Windows requires registry entries pointing to the manifest for each browser
  if (getPlatform() === 'windows') {
    const manifestPath = join(manifestDirs[0]!, NATIVE_HOST_MANIFEST_NAME)
    registerWindowsNativeHosts(manifestPath)
  }

  // Restart the native host if we have rewritten any manifest
  if (anyManifestUpdated) {
    void isChromeExtensionInstalled().then(isInstalled => {
      if (isInstalled) {
        logForDebugging(
          `[OpenClaude in Chrome] First-time install detected, opening reconnect page in browser`,
        )
        void openInChrome(CHROME_EXTENSION_RECONNECT_URL)
      } else {
        logForDebugging(
          `[OpenClaude in Chrome] First-time install detected, but extension not installed, skipping reconnect`,
        )
      }
    })
  }
}

/**
 * Register the native host in Windows registry for all supported browsers
 */
function registerWindowsNativeHosts(manifestPath: string): void {
  const registryKeys = getAllWindowsRegistryKeys()

  for (const { browser, key } of registryKeys) {
    const fullKey = `${key}\\${NATIVE_HOST_IDENTIFIER}`
    // Use reg.exe to add the registry entry
    // https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
    void execFileNoThrowWithCwd('reg', [
      'add',
      fullKey,
      '/ve', // Set the default (unnamed) value
      '/t',
      'REG_SZ',
      '/d',
      manifestPath,
      '/f', // Force overwrite without prompt
    ]).then(result => {
      if (result.code === 0) {
        logForDebugging(
          `[OpenClaude in Chrome] Registered native host for ${browser} in Windows registry: ${fullKey}`,
        )
      } else {
        logForDebugging(
          `[OpenClaude in Chrome] Failed to register native host for ${browser} in Windows registry: ${result.stderr}`,
        )
      }
    })
  }
}

/**
 * Get cached value of whether Chrome extension is installed. Returns
 * from disk cache immediately, updates cache in background.
 *
 * Use this for sync/startup-critical paths where blocking on filesystem
 * access is not acceptable. The value may be stale if the cache hasn't
 * been updated recently.
 *
 * Only positive detections are persisted. A negative result from the
 * filesystem scan is not cached, because it may come from a machine that
 * shares ~/.openclaude.json but has no local Chrome (e.g. a remote dev
 * environment using the bridge), and caching it would permanently poison
 * auto-enable for every session on every machine that reads that config.
 */
function isChromeExtensionInstalled_CACHED_MAY_BE_STALE(): boolean {
  // Update cache in background without blocking
  void isChromeExtensionInstalled().then(isInstalled => {
    // Only persist positive detections — see docstring. The cost of a stale
    // `true` is one silent MCP connection attempt per session; the cost of a
    // stale `false` is auto-enable never working again without manual repair.
    if (!isInstalled) {
      return
    }
    const config = getGlobalConfig()
    if (config.cachedChromeExtensionInstalled !== isInstalled) {
      saveGlobalConfig(prev => ({
        ...prev,
        cachedChromeExtensionInstalled: isInstalled,
      }))
    }
  })

  // Return cached value immediately from disk
  const cached = getGlobalConfig().cachedChromeExtensionInstalled
  return cached ?? false
}

/**
 * Detects if the Claude in Chrome extension is installed by checking the Extensions
 * directory across all supported Chromium-based browsers and their profiles.
 *
 * @returns Object with isInstalled boolean and the browser where the extension was found
 */
export async function isChromeExtensionInstalled(): Promise<boolean> {
  const browserPaths = getAllBrowserDataPaths()
  if (browserPaths.length === 0) {
    logForDebugging(
      `[OpenClaude in Chrome] Unsupported platform for extension detection: ${getPlatform()}`,
    )
    return false
  }
  return isChromeExtensionInstalledPortable(
    browserPaths,
    logForDebugging,
    getGlobalConfig().browserExtensionId,
  )
}
