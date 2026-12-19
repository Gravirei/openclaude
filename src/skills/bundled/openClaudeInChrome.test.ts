import { describe, expect, test } from 'bun:test'
import { shouldEnableOpenClaudeInChromeSkill } from './openClaudeInChromeAccess.js'

describe('shouldEnableOpenClaudeInChromeSkill', () => {
  test('requires both auto-enable eligibility and subscriber access', () => {
    expect(
      shouldEnableOpenClaudeInChromeSkill({
        autoEnabled: true,
        hasOpenClaudeInChromeAccess: true,
      }),
    ).toBe(true)

    expect(
      shouldEnableOpenClaudeInChromeSkill({
        autoEnabled: true,
        hasOpenClaudeInChromeAccess: false,
      }),
    ).toBe(false)

    expect(
      shouldEnableOpenClaudeInChromeSkill({
        autoEnabled: false,
        hasOpenClaudeInChromeAccess: true,
      }),
    ).toBe(false)
  })
})
