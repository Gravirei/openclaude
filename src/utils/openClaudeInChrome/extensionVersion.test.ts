import { describe, expect, test } from 'bun:test'
import {
  compareExtensionVersions,
  isExtensionVersionCompatible,
} from './extensionVersion.js'

describe('extension version compatibility', () => {
  test('compares dotted versions numerically', () => {
    expect(compareExtensionVersions('0.39.0', '0.39.0')).toBe(0)
    expect(compareExtensionVersions('0.39.0', '0.40.0')).toBe(-1)
    expect(compareExtensionVersions('0.39.10', '0.39.9')).toBe(1)
    expect(compareExtensionVersions('v1.0', '1.0.0')).toBe(0)
    expect(compareExtensionVersions('1.2.3-beta', '1.2.3')).toBe(0)
  })

  test('rejects malformed or unknown versions', () => {
    expect(compareExtensionVersions('unknown', '0.39.0')).toBeNull()
    expect(compareExtensionVersions('', '0.39.0')).toBeNull()
    expect(compareExtensionVersions('1.x', '0.39.0')).toBeNull()
    expect(isExtensionVersionCompatible('')).toBe(false)
    expect(isExtensionVersionCompatible('unknown')).toBe(false)
  })

  test('enforces the minimum extension version', () => {
    expect(isExtensionVersionCompatible('0.39.0')).toBe(true)
    expect(isExtensionVersionCompatible('0.39.1')).toBe(true)
    expect(isExtensionVersionCompatible('1.0.0')).toBe(true)
    expect(isExtensionVersionCompatible('0.38.9')).toBe(false)
    expect(isExtensionVersionCompatible('0.39.0', '0.40.0')).toBe(false)
  })
})
