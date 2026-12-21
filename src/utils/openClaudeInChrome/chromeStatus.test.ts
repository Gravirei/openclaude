import { describe, expect, test } from 'bun:test'
import { getSelectedBrowser, summarizeSessionState } from './chromeStatus.js'
import type { BrowserInfo } from './browser/types.js'

const baseBrowser: BrowserInfo = {
  protocolVersion: 2,
  extensionVersion: '0.39.0',
  deviceId: 'device-1',
  browser: 'chrome',
  socketPath: '/tmp/sock',
  selected: false,
  compatible: true,
}

describe('chrome status helpers', () => {
  test('selects the persisted browser or falls back to the active/first one', () => {
    const first = { ...baseBrowser, deviceId: 'device-1', selected: false }
    const second = { ...baseBrowser, deviceId: 'device-2', selected: true }
    expect(getSelectedBrowser([first, second], 'device-1')?.deviceId).toBe(
      'device-1',
    )
    expect(getSelectedBrowser([first, second], 'missing')?.deviceId).toBe(
      'device-2',
    )
    expect(getSelectedBrowser([first], undefined)?.deviceId).toBe('device-1')
    expect(getSelectedBrowser([], 'device-1')).toBeUndefined()
  })

  test('summarizes session permission mode, grants, and denies', () => {
    expect(summarizeSessionState()).toEqual({
      permissionMode: 'ask',
      readGrants: 'none',
      actionGrants: 'none',
      denies: 'none',
    })
    expect(
      summarizeSessionState({
        permissionMode: 'follow_a_plan',
        sessionGrants: {
          read: ['https://a.test', 'https://b.test'],
          action: ['https://a.test'],
        },
        sessionDenies: {
          read: ['https://denied.test'],
          action: [],
        },
      }),
    ).toEqual({
      permissionMode: 'follow_a_plan',
      readGrants: 'https://a.test, https://b.test',
      actionGrants: 'https://a.test',
      denies: 'https://denied.test (read)',
    })
  })
})
