import { OPENCLAUDE_CHROME_MIN_EXTENSION_VERSION } from './constants.js'

/**
 * Compares dotted version strings numerically. Returns null when either side
 * is not a valid numeric version (for example "unknown").
 */
export function compareExtensionVersions(
  left: string,
  right: string,
): number | null {
  const parse = (value: string): number[] | null => {
    const match = /^v?(\d+(?:\.\d+)*)(?:[-+].*)?$/i.exec(value.trim())
    if (!match) return null
    const parts = match[1]!.split('.').map(part => Number(part))
    return parts.every(part => Number.isInteger(part) && part >= 0)
      ? parts
      : null
  }
  const leftParts = parse(left)
  const rightParts = parse(right)
  if (!leftParts || !rightParts) return null
  const length = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index++) {
    const a = leftParts[index] ?? 0
    const b = rightParts[index] ?? 0
    if (a !== b) return a > b ? 1 : -1
  }
  return 0
}

export function isExtensionVersionCompatible(
  version: string,
  minimum: string = OPENCLAUDE_CHROME_MIN_EXTENSION_VERSION,
): boolean {
  const comparison = compareExtensionVersions(version, minimum)
  return comparison !== null && comparison >= 0
}
