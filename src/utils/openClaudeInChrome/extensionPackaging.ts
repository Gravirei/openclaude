import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT } from './constants.js'

const ZIP_VERSION = 20
const UTF8_FLAG = 0x0800
const DEFLATE_METHOD = 8
const DOS_DATE_1980_01_01 = 0x0021

export function deriveChromeExtensionIdFromPublicKey(
  publicKeyBase64: string,
): string {
  const hash = createHash('sha256')
    .update(Buffer.from(publicKeyBase64, 'base64'))
    .digest('hex')
    .slice(0, 32)
  return [...hash]
    .map(char => String.fromCharCode(97 + parseInt(char, 16)))
    .join('')
}

export function validateChromeExtensionKey(
  publicKeyBase64: string,
  expectedId?: string,
): string {
  if (typeof publicKeyBase64 !== 'string' || !publicKeyBase64) {
    throw new Error('manifest key is missing')
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(publicKeyBase64)) {
    throw new Error('manifest key is not valid base64')
  }
  const bytes = Buffer.from(publicKeyBase64, 'base64')
  if (bytes.length < 100) {
    throw new Error('manifest key is not a valid public key')
  }
  const id = deriveChromeExtensionIdFromPublicKey(publicKeyBase64)
  if (expectedId && id !== expectedId) {
    throw new Error(
      `manifest key derives extension ID ${id}, expected pinned ID ${expectedId}`,
    )
  }
  return id
}

export function readChromeExtensionManifest(extensionDir: string): {
  manifestPath: string
  manifest: Record<string, unknown>
} {
  const manifestPath = join(extensionDir, 'manifest.json')
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >
  } catch (error) {
    throw new Error(
      `Invalid extension manifest at ${manifestPath}: ${(error as Error).message}`,
    )
  }
  if (manifest.manifest_version !== 3) {
    throw new Error(`${manifestPath} must declare manifest_version 3`)
  }
  if (typeof manifest.name !== 'string' || !manifest.name) {
    throw new Error(`${manifestPath} must declare a name`)
  }
  if (typeof manifest.key !== 'string' || !manifest.key) {
    throw new Error(`${manifestPath} must declare a stable "key"`)
  }
  validateChromeExtensionKey(manifest.key)
  return { manifestPath, manifest }
}

export function getExtensionVersionFromPackage(
  packageJsonPath: string,
): string {
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    version?: unknown
  }
  if (typeof pkg.version !== 'string' || !pkg.version) {
    throw new Error(`${packageJsonPath} must declare a version`)
  }
  return pkg.version
}

export function validateExtensionScriptSyntax(extensionDir: string): void {
  const files = readdirSync(extensionDir)
    .filter(file => file.endsWith('.js'))
    .sort()
  const nodeBinary = process.versions.bun ? 'node' : process.execPath
  for (const file of files) {
    const absolute = join(extensionDir, file)
    const result = spawnSync(nodeBinary, ['--check', absolute], {
      encoding: 'utf8',
    })
    if (result.error || result.status !== 0) {
      throw new Error(
        `Extension script ${file} failed syntax check: ${result.error?.message || result.stderr || result.stdout}`,
      )
    }
  }
}

function walkExtensionFiles(root: string): string[] {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        visit(join(directory, entry.name))
      } else if (entry.isFile()) {
        files.push(relative(root, join(directory, entry.name)))
      }
    }
  }
  visit(root)
  return files.sort()
}

type ZipEntry = { name: string; data: Buffer }

function createZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const checksum = crc32(entry.data) >>> 0
    const compressed = deflateRawSync(entry.data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(ZIP_VERSION, 4)
    localHeader.writeUInt16LE(UTF8_FLAG, 6)
    localHeader.writeUInt16LE(DEFLATE_METHOD, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(DOS_DATE_1980_01_01, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(name.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, name, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(ZIP_VERSION, 4)
    centralHeader.writeUInt16LE(ZIP_VERSION, 6)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8)
    centralHeader.writeUInt16LE(DEFLATE_METHOD, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(DOS_DATE_1980_01_01, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(name.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, name)
    offset += localHeader.length + name.length + compressed.length
  }
  const centralDirectory = Buffer.concat(centralParts)
  const endOfCentralDirectory = Buffer.alloc(22)
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0)
  endOfCentralDirectory.writeUInt16LE(0, 4)
  endOfCentralDirectory.writeUInt16LE(0, 6)
  endOfCentralDirectory.writeUInt16LE(entries.length, 8)
  endOfCentralDirectory.writeUInt16LE(entries.length, 10)
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12)
  endOfCentralDirectory.writeUInt32LE(offset, 16)
  endOfCentralDirectory.writeUInt16LE(0, 20)
  return Buffer.concat([
    ...localParts,
    centralDirectory,
    endOfCentralDirectory,
  ])
}

export type BuildChromeExtensionOptions = {
  extensionDir: string
  packageJsonPath: string
  outDir: string
}

export type BuiltChromeExtension = {
  zipPath: string
  version: string
  checksum: string
  fileCount: number
  extensionId: string
}

export function buildChromeExtension(
  options: BuildChromeExtensionOptions,
): BuiltChromeExtension {
  const extensionDir = resolve(options.extensionDir)
  const packageJsonPath = resolve(options.packageJsonPath)
  const { manifest } = readChromeExtensionManifest(extensionDir)
  validateExtensionScriptSyntax(extensionDir)
  const version = getExtensionVersionFromPackage(packageJsonPath)
  const extensionId = validateChromeExtensionKey(
    manifest.key as string,
    OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
  )

  const files = walkExtensionFiles(extensionDir)
  if (!files.includes('manifest.json')) {
    throw new Error(`manifest.json missing from ${extensionDir}`)
  }
  const entries: ZipEntry[] = files.map(file => {
    if (file === 'manifest.json') {
      const synced = { ...manifest, version }
      return {
        name: file,
        data: Buffer.from(JSON.stringify(synced, null, 2) + '\n', 'utf8'),
      }
    }
    return {
      name: file,
      data: readFileSync(join(extensionDir, file)),
    }
  })
  const zipBuffer = createZip(entries)
  const outDir = resolve(options.outDir)
  mkdirSync(outDir, { recursive: true })
  const zipPath = join(outDir, `openclaude-chrome-${version}.zip`)
  writeFileSync(zipPath, zipBuffer)
  const checksum = createHash('sha256').update(zipBuffer).digest('hex')
  console.log(
    `✓ Built OpenClaude in Chrome extension v${version} (${entries.length} files, ID ${extensionId})`,
  )
  console.log(`  ${zipPath}`)
  console.log(`  sha256 ${checksum}`)
  return {
    zipPath,
    version,
    checksum,
    fileCount: entries.length,
    extensionId,
  }
}
