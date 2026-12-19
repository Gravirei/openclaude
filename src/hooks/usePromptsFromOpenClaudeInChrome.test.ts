import { describe, expect, test } from 'bun:test'

import { getOpenClaudeInChromePermissionMode } from './usePromptsFromOpenClaudeInChrome.tsx'

describe('getOpenClaudeInChromePermissionMode', () => {
  test('maps only fullAccess to skip-all permission checks', () => {
    expect(getOpenClaudeInChromePermissionMode('bypassPermissions')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('fullAccess')).toBe(
      'skip_all_permission_checks',
    )
  })

  test('keeps non-dangerous modes in ask mode', () => {
    expect(getOpenClaudeInChromePermissionMode('default')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('acceptEdits')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('plan')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('dontAsk')).toBe('ask')
  })
})
