import { getGlobalConfig } from '../config.js'
import { getEnabledSettingSources } from '../settings/constants.js'
import type { SettingSource } from '../settings/constants.js'
import { getSettingsForSource } from '../settings/settings.js'
import {
  mergeChromeSecurityConfig,
  type ChromeSecurityConfig,
} from './policy.js'

// Project/local settings can be edited by an untrusted repository, so they
// must never weaken Chrome origin policy (for example by disabling built-in
// high-risk heuristics or trusting a bank origin). Only user-controlled and
// administrative sources are loaded.
const SECURITY_SOURCE_ORDER: readonly SettingSource[] = [
  'userSettings',
  'flagSettings',
  'policySettings',
]

function asSecurityConfig(value: unknown): ChromeSecurityConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as ChromeSecurityConfig
}

/**
 * Loads the OpenClaude in Chrome origin security policy from global config and
 * enabled settings sources. Managed policy settings have the highest priority.
 */
export function loadChromeSecurityConfig(): ChromeSecurityConfig {
  const layers: ChromeSecurityConfig[] = []
  const globalConfig = getGlobalConfig()
  const globalSecurity = asSecurityConfig(globalConfig.chromeSecurity)
  if (globalSecurity) layers.push(globalSecurity)

  const enabled = new Set(getEnabledSettingSources())
  for (const source of SECURITY_SOURCE_ORDER) {
    if (!enabled.has(source)) continue
    const settings = getSettingsForSource(source)
    if (!settings) continue
    const security = asSecurityConfig(settings.chromeSecurity)
    if (security) layers.push(security)
    const policySecurity = asSecurityConfig(settings.openClaudeInChrome?.security)
    if (policySecurity) layers.push(policySecurity)
  }
  return mergeChromeSecurityConfig(...layers)
}

export type { ChromeSecurityConfig }
