import { getGlobalConfig, saveGlobalConfig } from '../config.js'
import { BrowserRegistry } from './browser/registry.js'
import type { BrowserInfo, Logger } from './browser/types.js'
import { getAllSocketPaths, getSecureSocketPath } from './common.js'

const pickerLogger: Logger = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function createPickerRegistry(): BrowserRegistry {
  return new BrowserRegistry({
    getPaths: () => [getSecureSocketPath(), ...getAllSocketPaths()],
    logger: pickerLogger,
    getSelectedDeviceId: () =>
      getGlobalConfig().openClaudeInChromeSelectedBrowserDeviceId,
    setSelectedDeviceId: deviceId => {
      saveGlobalConfig(config => ({
        ...config,
        openClaudeInChromeSelectedBrowserDeviceId: deviceId,
      }))
    },
  })
}

export async function listConnectedBrowsers(): Promise<BrowserInfo[]> {
  const registry = createPickerRegistry()
  try {
    return await registry.listBrowsers()
  } finally {
    registry.close()
  }
}

export async function selectConnectedBrowser(
  deviceId: string,
): Promise<BrowserInfo> {
  const registry = createPickerRegistry()
  try {
    return await registry.selectBrowser(deviceId)
  } finally {
    registry.close()
  }
}
