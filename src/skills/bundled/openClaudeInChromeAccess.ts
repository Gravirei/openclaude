/**
 * The openclaude-in-chrome skill is first-party and does not require a claude.ai
 * subscription. It is enabled when interactive Chrome auto-enable eligibility
 * is present (or explicitly overridden for tests).
 */
export function shouldEnableClaudeInChromeSkill(options?: {
  autoEnabled?: boolean
  hasClaudeInChromeAccess?: boolean
}): boolean {
  const autoEnabled =
    options?.autoEnabled ?? defaultShouldAutoEnableClaudeInChrome()
  const hasClaudeInChromeAccess = options?.hasClaudeInChromeAccess ?? true
  return autoEnabled && hasClaudeInChromeAccess
}

function defaultShouldAutoEnableClaudeInChrome(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { shouldAutoEnableClaudeInChrome } = require(
    '../../utils/openClaudeInChrome/setup.js',
  ) as typeof import('../../utils/openClaudeInChrome/setup.js')
  return shouldAutoEnableClaudeInChrome()
}
