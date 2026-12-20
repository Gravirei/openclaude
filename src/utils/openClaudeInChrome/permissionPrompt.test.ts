import { describe, expect, test } from 'bun:test'
import type { PermissionRequestPayload } from './browser/types.js'
import {
  hasOpenClaudeInChromePermissionHandler,
  registerOpenClaudeInChromePermissionHandler,
  requestOpenClaudeInChromePermission,
} from './permissionBroker.js'
import { buildChromePermissionDialogModel } from './permissionPrompt.js'

function request(
  overrides: Partial<PermissionRequestPayload> = {},
): PermissionRequestPayload {
  return {
    requestId: 1,
    origin: 'https://example.test',
    category: 'read',
    toolName: 'read_page',
    actionSummary: 'Read page content',
    ...overrides,
  }
}

describe('Chrome site permission dialog model', () => {
  test('offers all site grant choices for normal requests', () => {
    const model = buildChromePermissionDialogModel(request())
    expect(model).toMatchObject({
      title: 'OpenClaude in Chrome permission',
      subtitle: 'Site read access · read_page',
      originLabel: 'https://example.test',
      actionSummary: 'Read page content',
      oneTimeOnly: false,
      warnings: [],
    })
    expect(model.options.map(option => option.value)).toEqual([
      'allow_once',
      'allow_site_session',
      'allow_site_persistent',
      'deny',
    ])
  })

  test('marks high-risk, sensitive, and plan prompts as one-time only', () => {
    for (const [risk, warning] of [
      ['high-risk:banking', 'High-risk site (banking)'],
      ['sensitive', 'Sensitive field'],
      ['plan', 'Plan mode'],
    ] as const) {
      const model = buildChromePermissionDialogModel(
        request({ category: 'action', toolName: 'navigate', risk }),
      )
      expect(model.oneTimeOnly).toBe(true)
      expect(model.options.map(option => option.value)).toEqual([
        'allow_once',
        'deny',
      ])
      expect(model.warnings.join('\n')).toContain(warning)
    }
  })

  test('falls back to generic labels when origin or summary is missing', () => {
    const model = buildChromePermissionDialogModel(
      request({
        origin: '',
        category: 'action',
        toolName: 'tabs_create_mcp',
        actionSummary: undefined,
      }),
    )
    expect(model.originLabel).toBe('this browser')
    expect(model.subtitle).toBe('Interactive action · tabs_create_mcp')
    expect(model.actionSummary).toBeUndefined()
  })
})

describe('Chrome site permission broker', () => {
  test('denies when no interactive handler is registered', async () => {
    expect(hasOpenClaudeInChromePermissionHandler()).toBe(false)
    expect(await requestOpenClaudeInChromePermission(request())).toBe('deny')
  })

  test('routes decisions to the registered handler and unregisters cleanly', async () => {
    const seen: PermissionRequestPayload[] = []
    const unregister = registerOpenClaudeInChromePermissionHandler(payload => {
      seen.push(payload)
      return payload.risk === 'sensitive' ? 'allow_once' : 'allow_site_session'
    })
    try {
      expect(hasOpenClaudeInChromePermissionHandler()).toBe(true)
      expect(await requestOpenClaudeInChromePermission(request())).toBe(
        'allow_site_session',
      )
      expect(
        await requestOpenClaudeInChromePermission(request({ risk: 'sensitive' })),
      ).toBe('allow_once')
      expect(seen).toHaveLength(2)
    } finally {
      unregister()
    }
    expect(hasOpenClaudeInChromePermissionHandler()).toBe(false)
    expect(await requestOpenClaudeInChromePermission(request())).toBe('deny')
  })

  test('denies invalid decisions and handler failures', async () => {
    let unregister = registerOpenClaudeInChromePermissionHandler(
      () => 'allow_everything' as never,
    )
    try {
      expect(await requestOpenClaudeInChromePermission(request())).toBe('deny')
    } finally {
      unregister()
    }
    unregister = registerOpenClaudeInChromePermissionHandler(async () => {
      throw new Error('dialog failed')
    })
    try {
      expect(await requestOpenClaudeInChromePermission(request())).toBe('deny')
    } finally {
      unregister()
    }
  })
})
