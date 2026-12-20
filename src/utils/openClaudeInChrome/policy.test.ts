import { describe, expect, test } from 'bun:test'
import {
  classifyChromeOrigin,
  matchesAnyOriginPattern,
  matchesOriginPattern,
  mergeChromeSecurityConfig,
  normalizeOrigin,
} from './policy.ts'
import * as extensionPolicy from '../../../extension/openclaude-chrome/policy.js'

describe('OpenClaude in Chrome policy', () => {
  test('normalizes origins and supports wildcard/domain patterns', () => {
    expect(normalizeOrigin('HTTPS://Example.COM:443/path?q=1')).toBe(
      'https://example.com',
    )
    expect(normalizeOrigin('http://example.com:80/')).toBe(
      'http://example.com',
    )
    expect(normalizeOrigin('http://example.com:8080/path')).toBe(
      'http://example.com:8080',
    )
    expect(normalizeOrigin('example.com')).toBe('https://example.com')
    expect(normalizeOrigin('')).toBeNull()
    expect(normalizeOrigin('not a url::')).toBeNull()

    expect(matchesOriginPattern('https://bank.example.com', '*.example.com')).toBe(
      true,
    )
    expect(matchesOriginPattern('https://example.com', '*.example.com')).toBe(
      true,
    )
    expect(matchesOriginPattern('https://notexample.com', '*.example.com')).toBe(
      false,
    )
    expect(matchesOriginPattern('https://example.com', 'http://example.com')).toBe(
      false,
    )
    expect(
      matchesAnyOriginPattern('https://app.example.com', [
        'https://other.test',
        '*.example.com',
      ]),
    ).toBe(true)
  })

  test('classifies blocked, configured high-risk, heuristic, and trusted origins', () => {
    const config = mergeChromeSecurityConfig(
      { blockedOrigins: ['*.blocked.test'] },
      { highRiskOrigins: ['https://risky.test'], blockedOrigins: ['http://plain.test'] },
      { trustedHighRiskOrigins: ['*.trusted.gov', '*.paypal.com'] },
    )
    expect(classifyChromeOrigin('https://app.blocked.test', config)).toMatchObject({
      level: 'blocked',
    })
    expect(classifyChromeOrigin('https://risky.test', config)).toMatchObject({
      level: 'high',
      category: 'configured',
    })
    expect(classifyChromeOrigin('https://www.chase.com', config)).toMatchObject({
      level: 'high',
      category: 'banking',
    })
    expect(classifyChromeOrigin('https://irs.gov', config)).toMatchObject({
      level: 'high',
      category: 'government',
    })
    expect(classifyChromeOrigin('https://mail.google.com', config)).toMatchObject({
      level: 'high',
      category: 'email',
    })
    expect(classifyChromeOrigin('https://portal.trusted.gov', config).level).toBe(
      'normal',
    )
    expect(classifyChromeOrigin('https://www.paypal.com', config).level).toBe(
      'normal',
    )
    expect(
      classifyChromeOrigin('https://www.chase.com', {
        ...config,
        highRiskHeuristics: false,
      }).level,
    ).toBe('normal')
  })

  test('keeps the extension policy mirror in sync with the CLI policy', () => {
    const origins = [
      'HTTPS://Example.COM:443/path?q=1',
      'http://example.com:80/',
      'http://example.com:8080/path',
      'example.com',
      'https://app.blocked.test',
      'https://risky.test',
      'https://www.chase.com',
      'https://portal.trusted.gov',
      'https://www.paypal.com',
      'https://mail.google.com',
      'https://notexample.com',
      '',
    ]
    const patterns = [
      '*.example.com',
      'http://example.com',
      'https://risky.test',
      '*.trusted.gov',
      '*',
      'example.com:8080',
    ]
    for (const origin of origins) {
      expect(extensionPolicy.normalizeOrigin(origin)).toBe(
        normalizeOrigin(origin),
      )
      for (const pattern of patterns) {
        expect(extensionPolicy.matchesOriginPattern(origin, pattern)).toBe(
          matchesOriginPattern(origin, pattern),
        )
      }
    }

    const config = mergeChromeSecurityConfig(
      { blockedOrigins: ['*.blocked.test'] },
      {
        highRiskOrigins: ['https://risky.test'],
        blockedOrigins: ['http://plain.test'],
      },
      { trustedHighRiskOrigins: ['*.trusted.gov', '*.paypal.com'] },
    )
    for (const origin of origins) {
      expect(extensionPolicy.classifyChromeOrigin(origin, config)).toEqual(
        classifyChromeOrigin(origin, config),
      )
      expect(
        extensionPolicy.classifyChromeOrigin(origin, {
          ...config,
          highRiskHeuristics: false,
        }),
      ).toEqual(
        classifyChromeOrigin(origin, {
          ...config,
          highRiskHeuristics: false,
        }),
      )
    }
    expect(
      extensionPolicy.matchesAnyOriginPattern('https://app.example.com', [
        'https://other.test',
        '*.example.com',
      ]),
    ).toBe(
      matchesAnyOriginPattern('https://app.example.com', [
        'https://other.test',
        '*.example.com',
      ]),
    )
  })
})
