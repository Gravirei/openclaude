// Pure origin/security policy mirrored from
// src/utils/openClaudeInChrome/policy.ts. Keep this file dependency-free.

const BUILTIN_HIGH_RISK = [
  {
    category: 'banking',
    patterns: [
      '*.bank',
      'chase.com',
      'bankofamerica.com',
      'wellsfargo.com',
      'citi.com',
      'citibank.com',
      'capitalone.com',
      'hsbc.com',
      'barclays.co.uk',
      'santander.com',
      'usbank.com',
      'pnc.com',
      'ally.com',
      'wise.com',
      'paypal.com',
    ],
  },
  {
    category: 'trading',
    patterns: [
      'fidelity.com',
      'schwab.com',
      'robinhood.com',
      'etrade.com',
      'tdameritrade.com',
      'interactivebrokers.com',
      'webull.com',
      'tradingview.com',
      'ibkr.com',
    ],
  },
  {
    category: 'crypto',
    patterns: [
      'coinbase.com',
      'binance.com',
      'kraken.com',
      'crypto.com',
      'kucoin.com',
      'metamask.io',
      'phantom.app',
      'gemini.com',
      'bitfinex.com',
      'bybit.com',
      'okx.com',
    ],
  },
  {
    category: 'government',
    patterns: [
      '*.gov',
      '*.gov.uk',
      '*.gc.ca',
      '*.gouv.fr',
      '*.gov.au',
      '*.gob.es',
      '*.go.jp',
      '*.gov.in',
      '*.mil',
    ],
  },
  {
    category: 'email',
    patterns: [
      'mail.google.com',
      'accounts.google.com',
      'outlook.live.com',
      'outlook.office.com',
      'login.live.com',
      'mail.yahoo.com',
      'mail.proton.me',
      'account.proton.me',
      'fastmail.com',
      'mail.yandex.com',
      'icloud.com',
    ],
  },
]

export function normalizeOrigin(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw) return null
  let candidate = raw
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `https://${candidate}`
  }
  try {
    const url = new URL(candidate)
    const protocol = url.protocol.toLowerCase()
    const host = url.hostname.replace(/\.$/, '').toLowerCase()
    if (protocol === 'http:' || protocol === 'https:') {
      const defaultPort = protocol === 'http:' ? '80' : '443'
      const port = url.port && url.port !== defaultPort ? `:${url.port}` : ''
      return `${protocol}//${host}${port}`
    }
    if (protocol === 'file:') return 'file://'
    if (!host) return protocol === 'about:' ? 'about:blank' : protocol
    return `${protocol}//${host}${url.port ? `:${url.port}` : ''}`
  } catch {
    return null
  }
}

function parseOriginPattern(pattern) {
  if (typeof pattern !== 'string') return null
  let raw = pattern.trim().toLowerCase()
  if (!raw) return null
  if (raw === '*') return { matchAll: true }

  const parsed = {}
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//.exec(raw)
  if (schemeMatch) {
    parsed.scheme = schemeMatch[1]
    raw = raw.slice(schemeMatch[0].length)
  }
  raw = raw.split('/')[0] || ''
  if (!raw) return parsed.scheme ? { ...parsed, matchAllHost: true } : null

  let host = raw
  if (!raw.startsWith('[')) {
    const portMatch = /^(.*):(\d+)$/.exec(raw)
    if (portMatch) {
      host = portMatch[1] || ''
      parsed.port = portMatch[2]
    }
  }
  host = host.replace(/\.$/, '')
  if (host === '*' || host === '*.') {
    return { ...parsed, matchAllHost: true }
  }
  if (host.startsWith('*.')) {
    parsed.wildcardHost = true
    host = host.slice(2)
  }
  if (!host) {
    return parsed.scheme ? { ...parsed, matchAllHost: true } : null
  }
  parsed.host = host
  return parsed
}

function matchesParsedPattern(origin, pattern) {
  if (pattern.matchAll) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  const defaultPort = scheme === 'http' ? '80' : scheme === 'https' ? '443' : ''
  const effectivePort = url.port || defaultPort
  if (pattern.scheme && pattern.scheme !== scheme) return false
  if (pattern.port && pattern.port !== effectivePort) return false
  if (pattern.matchAllHost) return true
  if (!pattern.host) return false
  if (pattern.wildcardHost) {
    return host === pattern.host || host.endsWith(`.${pattern.host}`)
  }
  return host === pattern.host
}

export function matchesOriginPattern(origin, pattern) {
  const normalized = normalizeOrigin(origin) ?? origin.trim().toLowerCase()
  const parsed = parseOriginPattern(pattern)
  return parsed ? matchesParsedPattern(normalized, parsed) : false
}

function matchesHighRiskHeuristic(origin, patterns) {
  return patterns.some(pattern => {
    if (matchesOriginPattern(origin, pattern)) return true
    return (
      !pattern.includes('://') &&
      !pattern.startsWith('*.') &&
      matchesOriginPattern(origin, `*.${pattern}`)
    )
  })
}

export function matchesAnyOriginPattern(origin, patterns) {
  if (!Array.isArray(patterns)) return false
  return patterns.some(pattern => matchesOriginPattern(origin, pattern))
}

export function normalizeSecurityConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const result = {}
  for (const key of [
    'blockedOrigins',
    'highRiskOrigins',
    'trustedHighRiskOrigins',
  ]) {
    if (Array.isArray(value[key])) {
      const values = [
        ...new Set(
          value[key]
            .filter(item => typeof item === 'string')
            .map(item => item.trim())
            .filter(Boolean),
        ),
      ]
      if (values.length > 0) result[key] = values
    }
  }
  if (typeof value.highRiskHeuristics === 'boolean') {
    result.highRiskHeuristics = value.highRiskHeuristics
  }
  return result
}

export function classifyChromeOrigin(origin, config = {}) {
  const normalized = normalizeOrigin(origin) ?? origin.trim().toLowerCase()
  if (!normalized) return { level: 'normal', origin: '' }
  const safeConfig = normalizeSecurityConfig(config)
  if (matchesAnyOriginPattern(normalized, safeConfig.blockedOrigins)) {
    return {
      level: 'blocked',
      category: 'blocked',
      reason: 'Origin is blocked by OpenClaude in Chrome security policy',
      origin: normalized,
    }
  }
  const explicitlyTrusted = matchesAnyOriginPattern(
    normalized,
    safeConfig.trustedHighRiskOrigins,
  )
  if (
    matchesAnyOriginPattern(normalized, safeConfig.highRiskOrigins) &&
    !explicitlyTrusted
  ) {
    return {
      level: 'high',
      category: 'configured',
      reason: 'Origin is configured as high risk',
      origin: normalized,
    }
  }
  if (explicitlyTrusted) return { level: 'normal', origin: normalized }
  if (safeConfig.highRiskHeuristics !== false) {
    for (const heuristic of BUILTIN_HIGH_RISK) {
      if (matchesHighRiskHeuristic(normalized, heuristic.patterns)) {
        return {
          level: 'high',
          category: heuristic.category,
          reason: `Origin matches the built-in ${heuristic.category} high-risk list`,
          origin: normalized,
        }
      }
    }
  }
  return { level: 'normal', origin: normalized }
}
