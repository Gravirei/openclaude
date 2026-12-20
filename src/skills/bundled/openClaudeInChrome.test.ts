import { describe, expect, test } from 'bun:test'
import {
  clearBundledSkills,
  getBundledSkills,
} from '../bundledSkills.js'
import { registerOpenClaudeInChromeSkill } from './openClaudeInChrome.js'
import { shouldEnableOpenClaudeInChromeSkill } from './openClaudeInChromeAccess.js'

describe('shouldEnableOpenClaudeInChromeSkill', () => {
  test('does not implicitly allow browser tools when the skill activates', () => {
    clearBundledSkills()
    registerOpenClaudeInChromeSkill()
    const skill = getBundledSkills().find(
      command => command.name === 'openclaude-in-chrome',
    )
    expect(skill).toBeDefined()
    expect(
      (skill as { allowedTools?: string[] } | undefined)?.allowedTools,
    ).toEqual([])
  })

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
