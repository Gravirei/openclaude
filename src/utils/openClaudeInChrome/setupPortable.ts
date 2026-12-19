import type { Dirent } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { isFsInaccessible } from '../errors.js'

export const CHROME_EXTENSION_URL = 'https://github.com/Twigpine/openclaude/blob/main/extension/openclaude-chrome/README.md'

/**
 * Packed installs are found by manifest name, which also covers registered
 * unpacked IDs under Extensions/. An explicitly configured ID is trusted as
 * installed because unpacked extensions are not copied into the profile's
 * Extensions directory.
 */

// Must match ChromiumBrowser from common.ts
export type ChromiumBrowser =
  | 'chrome'
  | 'brave'
  | 'arc'
  | 'chromium'
  | 'edge'
  | 'vivaldi'
  | 'opera'

export type BrowserPath = {
  browser: ChromiumBrowser
  path: string
}

type Logger = (message: string) => void

// Browser detection order - must match BROWSER_DETECTION_ORDER from common.ts
const BROWSER_DETECTION_ORDER: ChromiumBrowser[] = [
  'chrome',
  'brave',
  'arc',
  'edge',
  'chromium',
  'vivaldi',
  'opera',
]

type BrowserDataConfig = {
  macos: string[]
  linux: string[]
  windows: { path: string[]; useRoaming?: boolean }
}

// Must match CHROMIUM_BROWSERS dataPath from common.ts
const CHROMIUM_BROWSERS: Record<ChromiumBrowser, BrowserDataConfig> = {
  chrome: {
    macos: ['Library', 'Application Support', 'Google', 'Chrome'],
    linux: ['.config', 'google-chrome'],
    windows: { path: ['Google', 'Chrome', 'User Data'] },
  },
  brave: {
    macos: ['Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'],
    linux: ['.config', 'BraveSoftware', 'Brave-Browser'],
    windows: { path: ['BraveSoftware', 'Brave-Browser', 'User Data'] },
  },
  arc: {
    macos: ['Library', 'Application Support', 'Arc', 'User Data'],
    linux: [],
    windows: { path: ['Arc', 'User Data'] },
  },
  chromium: {
    macos: ['Library', 'Application Support', 'Chromium'],
    linux: ['.config', 'chromium'],
    windows: { path: ['Chromium', 'User Data'] },
  },
  edge: {
    macos: ['Library', 'Application Support', 'Microsoft Edge'],
    linux: ['.config', 'microsoft-edge'],
    windows: { path: ['Microsoft', 'Edge', 'User Data'] },
  },
  vivaldi: {
    macos: ['Library', 'Application Support', 'Vivaldi'],
    linux: ['.config', 'vivaldi'],
    windows: { path: ['Vivaldi', 'User Data'] },
  },
  opera: {
    macos: ['Library', 'Application Support', 'com.operasoftware.Opera'],
    linux: ['.config', 'opera'],
    windows: { path: ['Opera Software', 'Opera Stable'], useRoaming: true },
  },
}

/**
 * Get all browser data paths to check for extension installation.
 * Portable version that uses process.platform directly.
 */
export function getAllBrowserDataPathsPortable(): BrowserPath[] {
  const home = homedir()
  const paths: BrowserPath[] = []

  for (const browserId of BROWSER_DETECTION_ORDER) {
    const config = CHROMIUM_BROWSERS[browserId]
    let dataPath: string[] | undefined

    switch (process.platform) {
      case 'darwin':
        dataPath = config.macos
        break
      case 'linux':
        dataPath = config.linux
        break
      case 'win32': {
        if (config.windows.path.length > 0) {
          const appDataBase = config.windows.useRoaming
            ? join(home, 'AppData', 'Roaming')
            : join(home, 'AppData', 'Local')
          paths.push({
            browser: browserId,
            path: join(appDataBase, ...config.windows.path),
          })
        }
        continue
      }
    }

    if (dataPath && dataPath.length > 0) {
      paths.push({
        browser: browserId,
        path: join(home, ...dataPath),
      })
    }
  }

  return paths
}

/**
 * Detects if the Claude in Chrome extension is installed by checking the Extensions
 * directory across all supported Chromium-based browsers and their profiles.
 *
 * This is a portable version that can be used by both TUI and VS Code extension.
 *
 * @param browserPaths - Array of browser data paths to check (from getAllBrowserDataPaths)
 * @param log - Optional logging callback for debug messages
 * @returns Object with isInstalled boolean and the browser where the extension was found
 */
export async function detectExtensionInstallationPortable(
  browserPaths: BrowserPath[],
  log?: Logger,
  configuredExtensionId?: string,
): Promise<{
  isInstalled: boolean
  browser: ChromiumBrowser | null
}> {
  const explicitId =
    configuredExtensionId ?? process.env.OPENCLAUDE_CHROME_EXTENSION_ID
  if (explicitId) {
    log?.(
      `[OpenClaude in Chrome] Treating configured extension ID ${explicitId} as installed`,
    )
    return { isInstalled: true, browser: null }
  }

  if (browserPaths.length === 0) {
    log?.(`[OpenClaude in Chrome] No browser paths to check`)
    return { isInstalled: false, browser: null }
  }

  const extensionIds: string[] = []
  const openClaudeId = await findOpenClaudeExtensionId(browserPaths, log)
  if (openClaudeId) extensionIds.push(openClaudeId)

  // Check each browser for the extension
  for (const { browser, path: browserBasePath } of browserPaths) {
    let browserProfileEntries: Dirent[] = []

    try {
      browserProfileEntries = await readdir(browserBasePath, {
        withFileTypes: true,
      })
    } catch (e) {
      // Browser not installed or path doesn't exist, continue to next browser
      if (isFsInaccessible(e)) continue
      throw e
    }

    const profileDirs = browserProfileEntries
      .filter(entry => entry.isDirectory())
      .filter(
        entry => entry.name === 'Default' || entry.name.startsWith('Profile '),
      )
      .map(entry => entry.name)

    if (profileDirs.length > 0) {
      log?.(
        `[OpenClaude in Chrome] Found ${browser} profiles: ${profileDirs.join(', ')}`,
      )
    }

    // Check each profile for any of the extension IDs
    for (const profile of profileDirs) {
      for (const extensionId of extensionIds) {
        const extensionPath = join(
          browserBasePath,
          profile,
          'Extensions',
          extensionId,
        )

        try {
          await readdir(extensionPath)
          log?.(
            `[OpenClaude in Chrome] Extension ${extensionId} found in ${browser} ${profile}`,
          )
          return { isInstalled: true, browser }
        } catch {
          // Extension not found in this profile, continue checking
        }
      }
    }
  }

  log?.(`[OpenClaude in Chrome] Extension not found in any browser`)
  return { isInstalled: false, browser: null }
}

/**
 * Find the ID of an installed OpenClaude in Chrome extension by reading the
 * manifest name in every browser profile. This works for unpacked development
 * installs, whose generated IDs cannot be hardcoded in the native host
 * manifest. An explicit `browserExtensionId` config value takes precedence.
 */
export async function findOpenClaudeExtensionId(
  browserPaths: BrowserPath[],
  log?: Logger,
): Promise<string | null> {
  for (const { browser, path: browserBasePath } of browserPaths) {
    let profileEntries: Dirent[] = []
    try {
      profileEntries = await readdir(browserBasePath, { withFileTypes: true })
    } catch (error) {
      if (isFsInaccessible(error)) continue
      throw error
    }

    const profiles = profileEntries
      .filter(entry => entry.isDirectory())
      .filter(
        entry => entry.name === 'Default' || entry.name.startsWith('Profile '),
      )
      .map(entry => entry.name)

    for (const profile of profiles) {
      const extensionsRoot = join(browserBasePath, profile, 'Extensions')
      let extensionIds: Dirent[] = []
      try {
        extensionIds = await readdir(extensionsRoot, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of extensionIds) {
        if (!entry.isDirectory()) continue
        const extensionDir = join(extensionsRoot, entry.name)
        let manifests: string[] = []
        try {
          // Chrome lays out extensions as Extensions/<id>/<version>/manifest.json.
          const versionDirs = await readdir(extensionDir, { withFileTypes: true })
          manifests = versionDirs
            .filter(version => version.isDirectory())
            .map(version => join(extensionDir, version.name, 'manifest.json'))
        } catch {
          continue
        }
        for (const manifestPath of manifests) {
          try {
            const raw = await readFile(manifestPath, 'utf8')
            const manifest = JSON.parse(raw) as {
              name?: string
              short_name?: string
            }
            if (
              manifest.name === 'OpenClaude in Chrome' ||
              manifest.short_name === 'OpenClaude'
            ) {
              log?.(
                `[OpenClaude in Chrome] Found extension ${entry.name} in ${browser} ${profile}`,
              )
              return entry.name
            }
          } catch {
            // Not our extension, or unreadable manifest.
          }
        }
      }
    }
  }
  return null
}

/**
 * Simple wrapper that returns just the boolean result
 */
export async function isChromeExtensionInstalledPortable(
  browserPaths: BrowserPath[],
  log?: Logger,
  configuredExtensionId?: string,
): Promise<boolean> {
  const result = await detectExtensionInstallationPortable(
    browserPaths,
    log,
    configuredExtensionId,
  )
  return result.isInstalled
}

/**
 * Convenience function that gets browser paths automatically.
 * Use this when you don't need to provide custom browser paths.
 */
export function isChromeExtensionInstalled(
  log?: Logger,
  configuredExtensionId?: string,
): Promise<boolean> {
  const browserPaths = getAllBrowserDataPathsPortable()
  return isChromeExtensionInstalledPortable(
    browserPaths,
    log,
    configuredExtensionId,
  )
}
