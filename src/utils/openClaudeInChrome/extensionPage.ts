import { getGlobalConfig } from '../config.js'
import { openInChrome } from './common.js'
import {
  OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
  OPENCLAUDE_CHROME_EXTENSION_ID_ENV,
  OPENCLAUDE_CHROME_EXTENSION_README_URL,
  OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
} from './constants.js'

export function getOpenClaudeChromeExtensionId(): string {
  const configured =
    process.env[OPENCLAUDE_CHROME_EXTENSION_ID_ENV] ||
    getGlobalConfig().browserExtensionId
  return configured || OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT
}

export function getOpenClaudeChromeExtensionPageUrl(
  page: string = OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
): string {
  const safePage = page.replace(/^\/+/, '')
  return `chrome-extension://${getOpenClaudeChromeExtensionId()}/${safePage}`
}

export function getOpenClaudeChromeExtensionOptionsUrl(): string {
  return getOpenClaudeChromeExtensionPageUrl('options.html')
}

export function getOpenClaudeChromeExtensionStatusUrl(): string {
  return getOpenClaudeChromeExtensionPageUrl(
    OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
  )
}

/**
 * Opens an extension page in Chrome, falling back to the extension README
 * when the browser cannot open chrome-extension:// URLs.
 */
export async function openOpenClaudeChromeExtensionPage(
  page: string = OPENCLAUDE_CHROME_EXTENSION_STATUS_PAGE,
): Promise<boolean> {
  const opened = await openInChrome(
    getOpenClaudeChromeExtensionPageUrl(page),
  ).catch(() => false)
  if (opened) return true
  return openInChrome(OPENCLAUDE_CHROME_EXTENSION_README_URL).catch(
    () => false,
  )
}
