import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'
import {
  getFlagSettingsInline,
  getFlagSettingsPath,
} from '../../../bootstrap/state.js'
import type { ToolContent } from './types.js'

const CREDENTIAL_DIRECTORIES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.azure',
  '.kube',
])

const CREDENTIAL_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^\.?netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.git-credentials$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^credentials(\.json)?$/i,
  /^.*\.(pem|key|p12|pfx|jks|keystore)$/i,
]

export function isCredentialPath(filePath: string): boolean {
  const segments = filePath
    .split(/[\\/]+/)
    .map(segment => segment.toLowerCase())
    .filter(Boolean)
  if (segments.some(segment => CREDENTIAL_DIRECTORIES.has(segment))) {
    return true
  }
  const base = basename(filePath)
  return CREDENTIAL_BASENAME_PATTERNS.some(pattern => pattern.test(base))
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

interface PermissionSettingsEntry {
  file: string
  root: string
}

async function listPermissionSettingsEntries(
  cwd: string,
): Promise<PermissionSettingsEntry[]> {
  const configDir = process.env.OPENCLAUDE_CONFIG_DIR
    ? resolve(process.env.OPENCLAUDE_CONFIG_DIR)
    : join(homedir(), '.openclaude')
  const managedDir =
    process.env.USER_TYPE === 'ant' && process.env.OPENCLAUDE_MANAGED_SETTINGS_PATH
      ? process.env.OPENCLAUDE_MANAGED_SETTINGS_PATH
      : process.platform === 'darwin'
        ? '/Library/Application Support/ClaudeCode'
        : process.platform === 'win32'
          ? 'C:\\Program Files\\ClaudeCode'
          : '/etc/claude-code'
  const entries: PermissionSettingsEntry[] = [
    { file: join(cwd, '.openclaude', 'settings.json'), root: cwd },
    { file: join(cwd, '.openclaude', 'settings.local.json'), root: cwd },
    { file: join(configDir, 'settings.json'), root: configDir },
    { file: join(configDir, 'cowork_settings.json'), root: configDir },
    { file: join(managedDir, 'managed-settings.json'), root: cwd },
  ]
  const flagSettingsPath = getFlagSettingsPath()
  if (flagSettingsPath) {
    const resolvedFlagPath = resolve(flagSettingsPath)
    entries.push({ file: resolvedFlagPath, root: dirname(resolvedFlagPath) })
  }
  try {
    const dropInDir = join(managedDir, 'managed-settings.d')
    const names = (await readdir(dropInDir))
      .filter(name => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
    for (const name of names) {
      entries.push({ file: join(dropInDir, name), root: cwd })
    }
  } catch {
    // No managed drop-ins.
  }
  return entries
}

function parseReadRule(ruleString: string): string | null {
  const match = /^Read(?:\((.*)\))?$/s.exec(ruleString.trim())
  if (!match) return null
  return match[1] ?? ''
}

function matchesReadRule(
  resolvedTarget: string,
  ruleContent: string,
  sourceRoot: string,
  cwd: string,
): boolean {
  let pattern = ruleContent.trim()
  if (!pattern) return true
  let matchRoot = cwd
  if (pattern.startsWith('//')) {
    matchRoot = sep
    pattern = pattern.slice(2)
  } else if (pattern.startsWith('~/')) {
    matchRoot = homedir()
    pattern = pattern.slice(2)
  } else if (pattern.startsWith('/')) {
    matchRoot = sourceRoot
    pattern = pattern.slice(1)
  } else if (pattern.startsWith('./')) {
    pattern = pattern.slice(2)
  }
  const rel = relative(matchRoot, resolvedTarget).split(sep).join('/')
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return false
  }
  try {
    return ignore().add(pattern || '**').ignores(rel)
  } catch {
    return false
  }
}

async function canonicalPath(path: string): Promise<string> {
  const resolved = resolve(path)
  try {
    return await realpath(resolved)
  } catch {
    const parent = dirname(resolved)
    if (parent === resolved) return resolved
    return join(await canonicalPath(parent), basename(resolved))
  }
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths)]
}

function assertPermissionDataAllows(
  data: unknown,
  sourceRoots: string[],
  targets: string[],
  cwdRoots: string[],
): void {
  const permissions =
    data && typeof data === 'object'
      ? (data as { permissions?: unknown }).permissions
      : undefined
  if (!permissions || typeof permissions !== 'object') return
  const permissionRecord = permissions as Record<string, unknown>
  for (const behavior of ['deny', 'ask'] as const) {
    const rules = permissionRecord[behavior]
    if (!Array.isArray(rules)) continue
    for (const rule of rules) {
      if (typeof rule !== 'string') continue
      const pattern = parseReadRule(rule)
      if (pattern === null) continue
      const matched = targets.some(target =>
        cwdRoots.some(cwd =>
          sourceRoots.some(sourceRoot =>
            matchesReadRule(target, pattern, sourceRoot, cwd),
          ),
        ),
      )
      if (!matched) continue
      if (behavior === 'deny') {
        throw new Error(`Path is blocked by a Read deny rule (${rule})`)
      }
      throw new Error(`Path requires approval due to a Read ask rule (${rule})`)
    }
  }
}

/**
 * Honors the CLI's file-based Read deny/ask permission rules before writing a
 * screenshot. Project/local/managed rules resolve against the working
 * directory; user rules resolve against the user settings directory; flag
 * settings rules resolve against the flag settings file's directory. Both the
 * logical and real paths are checked so a symlinked cwd cannot bypass rules.
 */
export async function assertReadPermissionRulesAllow(
  filePath: string,
  cwd: string,
  additionalPaths: string[] = [],
): Promise<void> {
  const rawCwd = resolve(cwd)
  const canonicalCwd = await canonicalPath(rawCwd)
  const rawTarget = resolve(filePath)
  const canonicalTarget = await canonicalPath(rawTarget)
  const targetCandidates = [rawTarget, canonicalTarget]
  for (const extraPath of additionalPaths) {
    const resolvedExtra = resolve(extraPath)
    targetCandidates.push(resolvedExtra, await canonicalPath(resolvedExtra))
  }
  const aliasTargets: string[] = []
  for (const target of [...targetCandidates]) {
    if (isInside(canonicalCwd, target)) {
      aliasTargets.push(join(rawCwd, relative(canonicalCwd, target)))
    } else if (isInside(rawCwd, target)) {
      aliasTargets.push(join(canonicalCwd, relative(rawCwd, target)))
    }
  }
  const targets = uniquePaths([...targetCandidates, ...aliasTargets])
  const cwdRoots = uniquePaths([rawCwd, canonicalCwd])
  const entries = await listPermissionSettingsEntries(rawCwd)
  for (const entry of entries) {
    let raw: string
    try {
      raw = await readFile(entry.file, 'utf8')
    } catch {
      continue
    }
    let data: unknown
    try {
      data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch {
      continue
    }
    const sourceRoots = uniquePaths([
      entry.root,
      await canonicalPath(entry.root),
    ])
    assertPermissionDataAllows(data, sourceRoots, targets, cwdRoots)
  }
  const inlineFlagSettings = getFlagSettingsInline()
  if (inlineFlagSettings) {
    assertPermissionDataAllows(
      inlineFlagSettings,
      cwdRoots,
      targets,
      cwdRoots,
    )
  }
}

/**
 * Resolves a screenshot save path inside `cwd`, rejecting credential-like
 * names, symlink escapes, and paths outside the working directory. Parent
 * directories inside the working directory are created as needed.
 */
export async function resolveSafeScreenshotPath(
  savePath: string,
  cwd: string = process.cwd(),
): Promise<string> {
  const trimmed = savePath.trim()
  if (!trimmed) throw new Error('save_path must not be empty')
  if (trimmed.includes('\0')) throw new Error('save_path contains invalid characters')
  if (isCredentialPath(trimmed)) {
    throw new Error(`Refusing to write screenshot to credential-like path: ${trimmed}`)
  }
  const cwdResolved = resolve(cwd)
  const cwdReal = await realpath(cwdResolved).catch(() => cwdResolved)
  const target = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(cwdResolved, trimmed)
  if (!isInside(cwdResolved, target) && !isInside(cwdReal, target)) {
    throw new Error('save_path must be inside the working directory')
  }

  // Walk up to the nearest existing path segment and verify no symlink escapes.
  let probe = target
  for (;;) {
    try {
      const stats = await lstat(probe)
      if (probe === target) {
        if (stats.isSymbolicLink()) {
          throw new Error('save_path must not be a symbolic link')
        }
        if (stats.isDirectory()) {
          throw new Error('save_path must be a file path, not a directory')
        }
      }
      const real = await realpath(probe)
      if (isCredentialPath(real)) {
        throw new Error(`Refusing to write screenshot to credential-like path: ${trimmed}`)
      }
      if (probe === target) {
        if (!isInside(cwdReal, real)) {
          throw new Error('save_path resolves outside the working directory')
        }
      } else if (!isInside(cwdReal, real)) {
        throw new Error('save_path parent resolves outside the working directory')
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const parent = dirname(probe)
        if (parent === probe) break
        probe = parent
        continue
      }
      throw error
    }
  }

  await assertReadPermissionRulesAllow(target, cwd)

  const parent = dirname(target)
  await mkdir(parent, { recursive: true })
  const parentReal = await realpath(parent)
  if (!isInside(cwdReal, parentReal)) {
    throw new Error('save_path parent resolves outside the working directory')
  }
  const finalTarget = resolve(parentReal, basename(target))
  if (!isInside(cwdReal, finalTarget)) {
    throw new Error('save_path resolves outside the working directory')
  }
  if (isCredentialPath(parentReal) || isCredentialPath(finalTarget)) {
    throw new Error(`Refusing to write screenshot to credential-like path: ${trimmed}`)
  }
  await assertReadPermissionRulesAllow(finalTarget, cwd)
  try {
    const stats = await lstat(finalTarget)
    if (stats.isSymbolicLink()) {
      throw new Error('save_path must not be a symbolic link')
    }
    if (stats.isDirectory()) {
      throw new Error('save_path must be a file path, not a directory')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return finalTarget
}

export async function saveSafeOutputFile(
  bytes: Buffer,
  savePath: string,
  cwd: string = process.cwd(),
): Promise<{ path: string; bytes: number }> {
  if (bytes.length === 0) throw new Error('Output file is empty')
  const target = await resolveSafeScreenshotPath(savePath, cwd)
  await writeFile(target, bytes, { mode: 0o600 })
  return { path: target, bytes: bytes.length }
}

export async function saveScreenshotContent(
  content: ToolContent[] | undefined,
  savePath: string,
  cwd: string = process.cwd(),
): Promise<{ path: string; bytes: number }> {
  const image = content?.find(
    block => block.type === 'image' && typeof block.data === 'string',
  )
  if (!image || image.type !== 'image') {
    throw new Error('No screenshot image was returned by the browser')
  }
  const bytes = Buffer.from(image.data, 'base64')
  if (bytes.length === 0) {
    throw new Error('Screenshot image is empty')
  }
  return saveSafeOutputFile(bytes, savePath, cwd)
}
