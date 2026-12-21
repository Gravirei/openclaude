import { createConnection } from 'node:net'
import { getGlobalConfig, saveGlobalConfig } from '../config.js'
import { BrowserRegistry } from './browser/registry.js'
import { encodeFrame } from './browser/protocol.js'
import type { BrowserInfo, Logger } from './browser/types.js'
import { getAllSocketPaths, getSecureSocketPath } from './common.js'
import { isChromeExtensionInstalled } from './setup.js'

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
    sessionStateTimeoutMs: 400,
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

function sendReconnectControl(path: string, timeoutMs = 400): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const socket = createConnection(path)
    const timer = setTimeout(() => {
      socket.destroy()
      finish(false)
    }, timeoutMs)
    socket.once('connect', () => {
      try {
        socket.write(encodeFrame({ type: 'reconnect' }))
        finish(true)
      } catch {
        finish(false)
      }
      socket.end()
    })
    socket.once('error', () => {
      socket.destroy()
      finish(false)
    })
  })
}

export type ReconnectResult = {
  browsers: BrowserInfo[]
  extensionInstalled: boolean
  reconnectedHosts: number
  selectionCleared: boolean
}

/**
 * Explicit reconnect: tell every connected native host to ask the extension
 * to re-establish its native port, refresh extension detection, then re-probe
 * sockets with a fresh registry. A persisted browser selection is cleared only
 * when that browser is no longer connected.
 */
export async function reconnectOpenClaudeInChrome(): Promise<ReconnectResult> {
  const paths = [
    ...new Set([getSecureSocketPath(), ...getAllSocketPaths()]),
  ].filter(Boolean)
  const results = await Promise.all(
    paths.map(path => sendReconnectControl(path).catch(() => false)),
  )
  const reconnectedHosts = results.filter(Boolean).length
  if (reconnectedHosts > 0) {
    await new Promise(resolve => setTimeout(resolve, 600))
  }

  const extensionInstalled = await isChromeExtensionInstalled().catch(
    () => false,
  )
  if (extensionInstalled) {
    const config = getGlobalConfig()
    if (!config.cachedChromeExtensionInstalled) {
      saveGlobalConfig(prev => ({
        ...prev,
        cachedChromeExtensionInstalled: true,
      }))
    }
  }

  let browsers = await listConnectedBrowsers().catch(() => [])
  let selectionCleared = false
  const selectedId = getGlobalConfig().openClaudeInChromeSelectedBrowserDeviceId
  if (selectedId && !browsers.some(browser => browser.deviceId === selectedId)) {
    saveGlobalConfig(config => ({
      ...config,
      openClaudeInChromeSelectedBrowserDeviceId: undefined,
    }))
    selectionCleared = true
    browsers = await listConnectedBrowsers().catch(() => browsers)
  }

  return {
    browsers,
    extensionInstalled,
    reconnectedHosts,
    selectionCleared,
  }
}
