import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectExtensionInstallationPortable,
  findOpenClaudeExtensionId,
  isChromeExtensionInstalledPortable,
} from './setupPortable.js'

describe('OpenClaude extension detection', () => {
  let scratch: string | null = null

  afterEach(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true })
    scratch = null
  })

  async function writeExtension(
    profile: string,
    id: string,
    manifest: Record<string, unknown>,
  ): Promise<void> {
    const versionDir = join(
      scratch!,
      profile,
      'Extensions',
      id,
      '1.0.0_0',
    )
    await mkdir(versionDir, { recursive: true })
    await writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest))
  }

  test('finds our extension by manifest name in the version directory layout', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'openclaude-chrome-detect-'))
    await writeExtension('Default', 'other-extension-id', {
      name: 'Some other extension',
    })
    await writeExtension('Default', 'abcdefghijklmnopabcdefghijklmnop', {
      name: 'OpenClaude in Chrome',
      short_name: 'OpenClaude',
    })

    const browserPaths = [{ browser: 'chrome' as const, path: scratch }]
    expect(await findOpenClaudeExtensionId(browserPaths)).toBe(
      'abcdefghijklmnopabcdefghijklmnop',
    )
    expect(await detectExtensionInstallationPortable(browserPaths)).toEqual({
      isInstalled: true,
      browser: 'chrome',
    })
  })

  test('trusts an explicitly configured extension ID for unpacked installs', async () => {
    const browserPaths = [{ browser: 'chrome' as const, path: '/nonexistent' }]
    expect(
      await detectExtensionInstallationPortable(
        browserPaths,
        undefined,
        'abcdefghijklmnopabcdefghijklmnop',
      ),
    ).toEqual({ isInstalled: true, browser: null })
    expect(
      await isChromeExtensionInstalledPortable(
        browserPaths,
        undefined,
        'abcdefghijklmnopabcdefghijklmnop',
      ),
    ).toBe(true)
  })

  test('ignores an extension whose manifest is not ours', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'openclaude-chrome-detect-'))
    await writeExtension('Profile 1', 'abc', { name: 'Unrelated' })

    const browserPaths = [{ browser: 'chrome' as const, path: scratch }]
    expect(await findOpenClaudeExtensionId(browserPaths)).toBeNull()
    expect(await detectExtensionInstallationPortable(browserPaths)).toEqual({
      isInstalled: false,
      browser: null,
    })
  })
})
