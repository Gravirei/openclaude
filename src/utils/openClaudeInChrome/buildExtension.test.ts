import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import {
  buildChromeExtension,
  deriveChromeExtensionIdFromPublicKey,
  getExtensionVersionFromPackage,
  validateChromeExtensionKey,
} from './extensionPackaging.js'
import { OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT } from './constants.js'

function readFirstZipEntries(zip: Buffer): Map<string, string> {
  const entries = new Map<string, string>()
  let offset = 0
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8)
    const compressedSize = zip.readUInt32LE(offset + 18)
    const uncompressedSize = zip.readUInt32LE(offset + 22)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf8')
    const dataStart = nameStart + nameLength + extraLength
    const compressed = zip.subarray(dataStart, dataStart + compressedSize)
    const data =
      method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed)
    expect(data.length).toBe(uncompressedSize)
    entries.set(name, data.toString('utf8'))
    offset = dataStart + compressedSize
  }
  return entries
}

function makePinnedManifest(): Record<string, unknown> {
  const repoManifest = JSON.parse(
    readFileSync(
      join(import.meta.dir, '..', '..', '..', 'extension', 'openclaude-chrome', 'manifest.json'),
      'utf8',
    ),
  ) as Record<string, unknown>
  return { ...repoManifest, version: '0.0.1' }
}

describe('extension build helpers', () => {
  test('derives the pinned Chrome extension ID from the manifest key', () => {
    const manifest = JSON.parse(
      readFileSync(
        join(import.meta.dir, '..', '..', '..', 'extension', 'openclaude-chrome', 'manifest.json'),
        'utf8',
      ),
    ) as { key: string }
    expect(deriveChromeExtensionIdFromPublicKey(manifest.key)).toBe(
      OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
    )
    expect(
      validateChromeExtensionKey(
        manifest.key,
        OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT,
      ),
    ).toBe(OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT)
    expect(() => validateChromeExtensionKey('not-base64!')).toThrow('base64')
    expect(() => validateChromeExtensionKey(Buffer.from('short').toString('base64'))).toThrow(
      'valid public key',
    )
    expect(() =>
      validateChromeExtensionKey(manifest.key, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
    ).toThrow('expected pinned ID')
  })

  test('reads the package version and rejects missing versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openclaude-build-ext-'))
    try {
      const packageJsonPath = join(dir, 'package.json')
      writeFileSync(packageJsonPath, JSON.stringify({ version: '1.2.3' }))
      expect(getExtensionVersionFromPackage(packageJsonPath)).toBe('1.2.3')
      writeFileSync(packageJsonPath, JSON.stringify({}))
      expect(() => getExtensionVersionFromPackage(packageJsonPath)).toThrow(
        'must declare a version',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('builds a zip with the manifest version synced to package.json', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'openclaude-build-ext-'))
    try {
      const extensionDir = join(scratch, 'extension')
      const outDir = join(scratch, 'dist')
      const packageJsonPath = join(scratch, 'package.json')
      mkdirSync(extensionDir, { recursive: true })
      writeFileSync(
        join(extensionDir, 'manifest.json'),
        JSON.stringify(makePinnedManifest(), null, 2),
      )
      writeFileSync(join(extensionDir, 'background.js'), 'console.log(1)\n')
      writeFileSync(packageJsonPath, JSON.stringify({ version: '9.8.7' }))

      const built = buildChromeExtension({
        extensionDir,
        packageJsonPath,
        outDir,
      })
      expect(built.version).toBe('9.8.7')
      expect(built.extensionId).toBe(OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT)
      expect(built.fileCount).toBe(2)
      expect(built.zipPath.endsWith('openclaude-chrome-9.8.7.zip')).toBe(true)
      const zip = readFileSync(built.zipPath)
      expect(zip.subarray(0, 4).toString('hex')).toBe('504b0304')
      const entries = readFirstZipEntries(zip)
      expect([...entries.keys()].sort()).toEqual([
        'background.js',
        'manifest.json',
      ])
      expect(JSON.parse(entries.get('manifest.json')!).version).toBe('9.8.7')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('rejects extension directories with invalid scripts or manifests', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'openclaude-build-ext-'))
    try {
      const extensionDir = join(scratch, 'extension')
      const packageJsonPath = join(scratch, 'package.json')
      mkdirSync(extensionDir, { recursive: true })
      writeFileSync(packageJsonPath, JSON.stringify({ version: '1.0.0' }))
      writeFileSync(
        join(extensionDir, 'manifest.json'),
        JSON.stringify(makePinnedManifest()),
      )
      writeFileSync(join(extensionDir, 'broken.js'), 'function (')
      expect(() =>
        buildChromeExtension({
          extensionDir,
          packageJsonPath,
          outDir: join(scratch, 'dist'),
        }),
      ).toThrow('failed syntax check')

      writeFileSync(join(extensionDir, 'broken.js'), 'console.log(1)\n')
      const manifest = makePinnedManifest()
      delete manifest.key
      writeFileSync(
        join(extensionDir, 'manifest.json'),
        JSON.stringify(manifest),
      )
      expect(() =>
        buildChromeExtension({
          extensionDir,
          packageJsonPath,
          outDir: join(scratch, 'dist'),
        }),
      ).toThrow('stable "key"')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
