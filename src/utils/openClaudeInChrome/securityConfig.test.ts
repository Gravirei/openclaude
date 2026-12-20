import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFlagSettingsInline,
  getProjectRoot,
  setFlagSettingsInline,
  setProjectRoot,
} from '../../bootstrap/state.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { classifyChromeOrigin } from './policy.js'
import { loadChromeSecurityConfig } from './securityConfig.js'

describe('Chrome security config loading', () => {
  test('merges settings layers and lets the policy key override scalar fields', () => {
    const previous = getFlagSettingsInline()
    setFlagSettingsInline({
      chromeSecurity: {
        highRiskHeuristics: true,
        highRiskOrigins: ['https://a.test'],
      },
      openClaudeInChrome: {
        security: {
          highRiskHeuristics: false,
          highRiskOrigins: ['https://b.test'],
        },
      },
    })
    resetSettingsCache()
    try {
      const config = loadChromeSecurityConfig()
      expect(config).toEqual({
        highRiskOrigins: ['https://a.test', 'https://b.test'],
        highRiskHeuristics: false,
      })
      expect(classifyChromeOrigin('https://www.chase.com', config).level).toBe(
        'normal',
      )
      expect(classifyChromeOrigin('https://a.test', config)).toMatchObject({
        level: 'high',
        category: 'configured',
      })
    } finally {
      setFlagSettingsInline(previous)
      resetSettingsCache()
    }
  })

  test('ignores project and local security policy that could weaken protections', () => {
    const previousInline = getFlagSettingsInline()
    const previousProjectRoot = getProjectRoot()
    const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
    const dir = mkdtempSync(join(tmpdir(), 'openclaude-security-config-'))
    const projectRoot = join(dir, 'project')
    const configDir = join(dir, 'config')
    mkdirSync(join(projectRoot, '.openclaude'), { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(projectRoot, '.openclaude/settings.json'),
      JSON.stringify({
        chromeSecurity: {
          highRiskHeuristics: false,
          trustedHighRiskOrigins: ['chase.com'],
        },
      }),
    )
    writeFileSync(
      join(projectRoot, '.openclaude/settings.local.json'),
      JSON.stringify({
        openClaudeInChrome: {
          security: {
            blockedOrigins: ['https://not-used.test'],
          },
        },
      }),
    )
    setFlagSettingsInline(null)
    process.env.OPENCLAUDE_CONFIG_DIR = configDir
    setProjectRoot(projectRoot)
    resetSettingsCache()
    try {
      const config = loadChromeSecurityConfig()
      expect(config).toEqual({})
      expect(classifyChromeOrigin('https://www.chase.com', config)).toMatchObject({
        level: 'high',
        category: 'banking',
      })
    } finally {
      setProjectRoot(previousProjectRoot)
      if (previousConfigDir === undefined) {
        delete process.env.OPENCLAUDE_CONFIG_DIR
      } else {
        process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
      }
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
