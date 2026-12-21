import { afterEach, describe, expect, test } from 'bun:test'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import { getGlobalConfig, saveGlobalConfig } from '../config.js'
import { OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT } from './constants.js'
import {
  getNativeHostExtensionIds,
  shouldAutoEnableOpenClaudeInChrome,
  shouldEnableOpenClaudeInChrome,
  shouldOpenChromeStatusPageOnInstall,
  shouldPromptForOpenClaudeInChromeStartup,
} from './setup.js'

function setDefaultEnabled(value: boolean | undefined): void {
  saveGlobalConfig(current => ({
    ...current,
    openClaudeInChromeDefaultEnabled: value,
  }))
}

describe('OpenClaude in Chrome startup gating', () => {
  const originalInteractive = getIsInteractive()
  const originalEnv = process.env.OPENCLAUDE_ENABLE_CFC
  const originalConfig = getGlobalConfig().openClaudeInChromeDefaultEnabled

  afterEach(() => {
    setIsInteractive(originalInteractive)
    if (originalEnv === undefined) {
      delete process.env.OPENCLAUDE_ENABLE_CFC
    } else {
      process.env.OPENCLAUDE_ENABLE_CFC = originalEnv
    }
    setDefaultEnabled(originalConfig)
  })

  test('explicit precedence: flag > env > config and non-interactive default', () => {
    setIsInteractive(true)
    delete process.env.OPENCLAUDE_ENABLE_CFC
    setDefaultEnabled(undefined)
    expect(shouldEnableOpenClaudeInChrome()).toBe(false)
    expect(shouldEnableOpenClaudeInChrome(true)).toBe(true)

    setDefaultEnabled(false)
    expect(shouldEnableOpenClaudeInChrome()).toBe(false)
    process.env.OPENCLAUDE_ENABLE_CFC = '1'
    expect(shouldEnableOpenClaudeInChrome()).toBe(true)
    expect(shouldEnableOpenClaudeInChrome(false)).toBe(false)

    setDefaultEnabled(true)
    process.env.OPENCLAUDE_ENABLE_CFC = '0'
    expect(shouldEnableOpenClaudeInChrome()).toBe(false)
    expect(shouldEnableOpenClaudeInChrome(true)).toBe(true)

    delete process.env.OPENCLAUDE_ENABLE_CFC
    setIsInteractive(false)
    setDefaultEnabled(undefined)
    expect(shouldEnableOpenClaudeInChrome()).toBe(false)
    expect(shouldEnableOpenClaudeInChrome(true)).toBe(true)
    setDefaultEnabled(true)
    expect(shouldEnableOpenClaudeInChrome()).toBe(true)
    expect(shouldEnableOpenClaudeInChrome(false)).toBe(false)
    setDefaultEnabled(false)
    process.env.OPENCLAUDE_ENABLE_CFC = '1'
    expect(shouldEnableOpenClaudeInChrome()).toBe(true)
    process.env.OPENCLAUDE_ENABLE_CFC = '0'
    expect(shouldEnableOpenClaudeInChrome()).toBe(false)
  })

  test('startup prompt applies only to interactive default-undefined sessions', () => {
    setIsInteractive(true)
    delete process.env.OPENCLAUDE_ENABLE_CFC
    setDefaultEnabled(undefined)
    expect(shouldPromptForOpenClaudeInChromeStartup()).toBe(true)
    expect(shouldPromptForOpenClaudeInChromeStartup(true)).toBe(false)
    expect(shouldPromptForOpenClaudeInChromeStartup(false)).toBe(false)
    process.env.OPENCLAUDE_ENABLE_CFC = '0'
    expect(shouldPromptForOpenClaudeInChromeStartup()).toBe(false)
    delete process.env.OPENCLAUDE_ENABLE_CFC
    setDefaultEnabled(false)
    expect(shouldPromptForOpenClaudeInChromeStartup()).toBe(false)
    setDefaultEnabled(undefined)
    setIsInteractive(false)
    expect(shouldPromptForOpenClaudeInChromeStartup()).toBe(false)
  })

  test('auto-enable is interactive, respects opt-outs, and requires a detected extension', () => {
    setIsInteractive(true)
    delete process.env.OPENCLAUDE_ENABLE_CFC
    setDefaultEnabled(undefined)
    expect(shouldAutoEnableOpenClaudeInChrome(undefined, true)).toBe(true)
    expect(shouldAutoEnableOpenClaudeInChrome(undefined, false)).toBe(false)
    expect(shouldAutoEnableOpenClaudeInChrome(false, true)).toBe(false)
    setDefaultEnabled(false)
    expect(shouldAutoEnableOpenClaudeInChrome(undefined, true)).toBe(false)
    setDefaultEnabled(true)
    process.env.OPENCLAUDE_ENABLE_CFC = '0'
    expect(shouldAutoEnableOpenClaudeInChrome(undefined, true)).toBe(false)
    delete process.env.OPENCLAUDE_ENABLE_CFC
    setIsInteractive(false)
    expect(shouldAutoEnableOpenClaudeInChrome(undefined, true)).toBe(false)
  })
})

describe('native host first-install behavior', () => {
  test('opens the extension status page only on the first install when the extension exists', () => {
    expect(
      shouldOpenChromeStatusPageOnInstall({
        wasNativeHostInstalled: false,
        extensionInstalled: true,
      }),
    ).toBe(true)
    expect(
      shouldOpenChromeStatusPageOnInstall({
        wasNativeHostInstalled: true,
        extensionInstalled: true,
      }),
    ).toBe(false)
    expect(
      shouldOpenChromeStatusPageOnInstall({
        wasNativeHostInstalled: false,
        extensionInstalled: false,
      }),
    ).toBe(false)
  })
})

describe('native host allowed extension IDs', () => {
  test('always includes the pinned ID and adds configured and detected IDs once', () => {
    expect(
      getNativeHostExtensionIds({
        configuredId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        detectedId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toEqual([
      OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ])
    expect(
      getNativeHostExtensionIds({
        configuredId: OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
        detectedId: null,
      }),
    ).toEqual([OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT])
    expect(getNativeHostExtensionIds({})).toEqual([
      OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
    ])
  })
})
