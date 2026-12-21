import type { BrowserInfo, SessionState } from './browser/types.js'

export function getSelectedBrowser(
  browsers: BrowserInfo[],
  selectedDeviceId?: string,
): BrowserInfo | undefined {
  if (selectedDeviceId) {
    const selected = browsers.find(
      browser => browser.deviceId === selectedDeviceId,
    )
    if (selected) return selected
  }
  return browsers.find(browser => browser.selected) ?? browsers[0]
}

function formatOrigins(origins: string[]): string {
  return origins.length === 0 ? 'none' : origins.join(', ')
}

export function summarizeSessionState(
  state?: SessionState,
): {
  permissionMode: string
  readGrants: string
  actionGrants: string
  denies: string
} {
  const mode = state?.permissionMode ?? 'ask'
  const read = state?.sessionGrants.read ?? []
  const action = state?.sessionGrants.action ?? []
  const deniedRead = (state?.sessionDenies.read ?? []).map(
    origin => `${origin} (read)`,
  )
  const deniedAction = (state?.sessionDenies.action ?? []).map(
    origin => `${origin} (action)`,
  )
  const denies = [...deniedRead, ...deniedAction]
  return {
    permissionMode: mode,
    readGrants: formatOrigins(read),
    actionGrants: formatOrigins(action),
    denies: formatOrigins(denies),
  }
}
