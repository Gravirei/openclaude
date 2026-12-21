/**
 * The openclaude-in-chrome skill is first-party and does not require a claude.ai
 * subscription. It is enabled when interactive Chrome auto-enable eligibility
 * is present (or explicitly overridden for tests).
 */
export function shouldEnableOpenClaudeInChromeSkill(options?: {
  autoEnabled?: boolean
  hasOpenClaudeInChromeAccess?: boolean
}): boolean {
  const autoEnabled =
    options?.autoEnabled ?? defaultShouldAutoEnableOpenClaudeInChrome()
  const hasOpenClaudeInChromeAccess = options?.hasOpenClaudeInChromeAccess ?? true
  return autoEnabled && hasOpenClaudeInChromeAccess
}

function defaultShouldAutoEnableOpenClaudeInChrome(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getChromeFlagOverride } = require(
    '../../bootstrap/state.js',
  ) as typeof import('../../bootstrap/state.js')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { shouldAutoEnableOpenClaudeInChrome } = require(
    '../../utils/openClaudeInChrome/setup.js',
  ) as typeof import('../../utils/openClaudeInChrome/setup.js')
  return shouldAutoEnableOpenClaudeInChrome(getChromeFlagOverride())
}
