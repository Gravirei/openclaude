import { mkdir, readFile, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import {
  getSessionDangerousPermissionMode,
  getIsInteractive,
} from '../../bootstrap/state.js'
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
} from './common.js'
import {
  OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
  OPENCLAUDE_CHROME_EXTENSION_ID_ENV,
  OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
} from './constants.js'
import { openOpenClaudeChromeExtensionPage } from './extensionPage.js'
import {
  createWrapperScript,
  resolveOpenClaudeInChromeLaunches,
} from './launch.js'
import { getChromeSystemPrompt } from './prompt.js'
import {
  findOpenClaudeExtensionId,
  isChromeExtensionInstalledPortable,
} from './setupPortable.js'

const CHROME_EXTENSION_ID_ENV = OPENCLAUDE_CHROME_EXTENSION_ID_ENV
const NATIVE_HOST_IDENTIFIER = 'com.openclaude.browser_extension'
const NATIVE_HOST_MANIFEST_NAME = `${NATIVE_HOST_IDENTIFIER}.json`

export function shouldEnableOpenClaudeInChrome(chromeFlag?: boolean): boolean {
  // Check CLI flags
  if (chromeFlag === true) {
    return true
  }
  if (chromeFlag === false) {
    return false
  }

  // Explicit env/config still work in non-interactive sessions (e.g., SDK/CI);
  // only auto-detection is disabled there.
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

let pendingOpenClaudeInChromeSetup: Promise<void> | null = null

export function shouldPromptForOpenClaudeInChromeStartup(
  chromeFlag?: boolean,
): boolean {
  if (!getIsInteractive()) return false
  if (chromeFlag !== undefined) return false
  if (process.env.OPENCLAUDE_ENABLE_CFC !== undefined) return false
  return getGlobalConfig().openClaudeInChromeDefaultEnabled === undefined
}

export function shouldAutoEnableOpenClaudeInChrome(
  chromeFlag?: boolean,
  extensionInstalled?: boolean,
): boolean {
  if (chromeFlag === false) return false
  if (!getIsInteractive()) return false
  if (isEnvDefinedFalsy(process.env.OPENCLAUDE_ENABLE_CFC)) return false
  const config = getGlobalConfig()
  if (config.openClaudeInChromeDefaultEnabled === false) return false
  return extensionInstalled ?? isChromeExtensionInstalled_CACHED_MAY_BE_STALE()
}

export function waitForOpenClaudeInChromeSetup(): Promise<void> {
  return pendingOpenClaudeInChromeSetup ?? Promise.resolve()
}

/**
 * Setup OpenClaude in Chrome MCP server and tools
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

export function shouldOpenChromeStatusPageOnInstall({
  wasNativeHostInstalled,
  extensionInstalled,
}: {
  wasNativeHostInstalled: boolean
  extensionInstalled: boolean
}): boolean {
  return !wasNativeHostInstalled && extensionInstalled
}

export function getNativeHostExtensionIds({
  configuredId,
  detectedId,
}: {
  configuredId?: string | null
  detectedId?: string | null
}): string[] {
  return [
    ...new Set(
      [
        OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
        configuredId,
        detectedId,
      ].filter((id): id is string => Boolean(id)),
    ),
  ]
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
    return [join(appData, 'OpenClaude', 'ChromeNativeHost')]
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
  const detectedId = await findOpenClaudeExtensionId(
    getAllBrowserDataPaths(),
    logForDebugging,
  )
  const extensionIds = getNativeHostExtensionIds({
    configuredId,
    detectedId,
  })

  const manifest = {
    name: NATIVE_HOST_IDENTIFIER,
    description: 'OpenClaude in Chrome Native Host',
    path: manifestBinaryPath,
    type: 'stdio',
    allowed_origins: extensionIds.map(id => `chrome-extension://${id}/`),
  }

  const manifestContent = jsonStringify(manifest, null, 2)
  let anyManifestUpdated = false
  let anyManifestExisting = false

  // Install manifest to all browser directories
  for (const manifestDir of manifestDirs) {
    const manifestPath = join(manifestDir, NATIVE_HOST_MANIFEST_NAME)

    // Check if content matches to avoid unnecessary writes
    const existingContent = await readFile(manifestPath, 'utf-8').catch(
      () => null,
    )
    if (existingContent === manifestContent) {
      anyManifestExisting = true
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

  const config = getGlobalConfig()
  const firstInstall = !config.openClaudeInChromeNativeHostInstalled
  if ((anyManifestUpdated || anyManifestExisting) && firstInstall) {
    saveGlobalConfig(prev => ({
      ...prev,
      openClaudeInChromeNativeHostInstalled: true,
    }))
    const installed = await isChromeExtensionInstalled().catch(() => false)
    if (
      shouldOpenChromeStatusPageOnInstall({
        wasNativeHostInstalled: Boolean(
          config.openClaudeInChromeNativeHostInstalled,
        ),
        extensionInstalled: installed,
      })
    ) {
      logForDebugging(
        `[OpenClaude in Chrome] Native host installed for the first time; opening extension status page`,
      )
      void openOpenClaudeChromeExtensionPage(
        OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
      )
    } else {
      logForDebugging(
        `[OpenClaude in Chrome] Native host installed for the first time, but extension not installed; skipping status page`,
      )
    }
  } else if (anyManifestUpdated) {
    logForDebugging(
      `[OpenClaude in Chrome] Updated native host manifest (reconnect from the extension status page if needed)`,
    )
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
 * Detects if the OpenClaude in Chrome extension is installed by checking the Extensions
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
