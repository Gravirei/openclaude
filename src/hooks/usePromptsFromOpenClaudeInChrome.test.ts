import { describe, expect, test } from 'bun:test'

import { getOpenClaudeInChromePermissionMode } from './usePromptsFromOpenClaudeInChrome.tsx'

describe('getOpenClaudeInChromePermissionMode', () => {
  test('maps full access and bypass to skip-all permission checks', () => {
    expect(getOpenClaudeInChromePermissionMode('bypassPermissions')).toBe(
      'skip_all_permission_checks',
    )
    expect(getOpenClaudeInChromePermissionMode('fullAccess')).toBe(
      'skip_all_permission_checks',
    )
  })

  test('maps plan, auto, and normal modes to extension modes', () => {
    expect(getOpenClaudeInChromePermissionMode('default')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('acceptEdits')).toBe('ask')
    expect(getOpenClaudeInChromePermissionMode('plan')).toBe('follow_a_plan')
    expect(getOpenClaudeInChromePermissionMode('auto')).toBe('skip_site_check')
    expect(getOpenClaudeInChromePermissionMode('dontAsk')).toBe('ask')
  })
})
