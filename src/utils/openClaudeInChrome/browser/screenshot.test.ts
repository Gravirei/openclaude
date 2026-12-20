import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isCredentialPath,
  resolveSafeScreenshotPath,
  saveScreenshotContent,
} from './screenshot.js'

describe('screenshot save path safety', () => {
  let root: string | null = null
  let outside: string | null = null

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    if (outside) rmSync(outside, { recursive: true, force: true })
    root = null
    outside = null
  })

  function makeCwd(): string {
    root = mkdtempSync(join(tmpdir(), 'openclaude-shot-cwd-'))
    return root
  }

  test('identifies credential-like paths', () => {
    expect(isCredentialPath('.env')).toBe(true)
    expect(isCredentialPath('config/.env.production')).toBe(true)
    expect(isCredentialPath('keys/server.pem')).toBe(true)
    expect(isCredentialPath('.ssh/id_rsa')).toBe(true)
    expect(isCredentialPath('credentials.json')).toBe(true)
    expect(isCredentialPath('screenshots/page.png')).toBe(false)
  })

  test('resolves relative paths inside cwd and creates parents', async () => {
    const cwd = makeCwd()
    const resolved = await resolveSafeScreenshotPath('shots/nested/page.png', cwd)
    expect(resolved.endsWith(join('shots', 'nested', 'page.png'))).toBe(true)
  })

  test('rejects paths outside cwd, credentials, directories, and symlinks', async () => {
    const cwd = makeCwd()
    outside = mkdtempSync(join(tmpdir(), 'openclaude-shot-outside-'))
    await expect(resolveSafeScreenshotPath('../escape.png', cwd)).rejects.toThrow(
      'inside the working directory',
    )
    await expect(
      resolveSafeScreenshotPath(join(outside, 'escape.png'), cwd),
    ).rejects.toThrow('inside the working directory')
    await expect(resolveSafeScreenshotPath('.env', cwd)).rejects.toThrow(
      'credential-like',
    )
    await expect(resolveSafeScreenshotPath('sub/.env.local', cwd)).rejects.toThrow(
      'credential-like',
    )
    mkdirSync(join(cwd, 'adir'))
    await expect(resolveSafeScreenshotPath('adir', cwd)).rejects.toThrow(
      'not a directory',
    )

    const target = join(outside, 'secret.txt')
    writeFileSync(target, 'secret')
    symlinkSync(target, join(cwd, 'link.png'))
    await expect(resolveSafeScreenshotPath('link.png', cwd)).rejects.toThrow(
      'symbolic link',
    )
    symlinkSync(outside, join(cwd, 'outdir'))
    await expect(resolveSafeScreenshotPath('outdir/shot.png', cwd)).rejects.toThrow(
      'outside the working directory',
    )

    mkdirSync(join(cwd, '.ssh'))
    symlinkSync(join(cwd, '.ssh'), join(cwd, 'link-to-ssh'), 'dir')
    await expect(
      resolveSafeScreenshotPath('link-to-ssh/shot.png', cwd),
    ).rejects.toThrow('credential-like')
    await expect(
      saveScreenshotContent(
        [{ type: 'image', data: Buffer.from('pwned').toString('base64'), mimeType: 'image/png' }],
        'link-to-ssh/written.png',
        cwd,
      ),
    ).rejects.toThrow('credential-like')
    expect(() => readFileSync(join(cwd, '.ssh', 'written.png'))).toThrow()
  })

  test('honors Read deny and ask rules from project settings', async () => {
    const cwd = makeCwd()
    mkdirSync(join(cwd, '.openclaude'), { recursive: true })
    const absolutePattern = (segment: string) =>
      `Read(//${join(cwd.slice(1), segment)}/**)`
    writeFileSync(
      join(cwd, '.openclaude', 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: [absolutePattern('secret')],
          ask: [absolutePattern('review')],
        },
      }),
    )
    await expect(
      resolveSafeScreenshotPath('secret/shot.png', cwd),
    ).rejects.toThrow('Read deny rule')
    await expect(
      resolveSafeScreenshotPath('review/shot.png', cwd),
    ).rejects.toThrow('Read ask rule')
    await expect(
      resolveSafeScreenshotPath('public/shot.png', cwd),
    ).resolves.toContain('public')

    writeFileSync(
      join(cwd, '.openclaude', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Read(./private/**)'] },
      }),
    )
    await expect(
      resolveSafeScreenshotPath('private/shot.png', cwd),
    ).rejects.toThrow('Read deny rule')
    await expect(
      resolveSafeScreenshotPath('public/shot.png', cwd),
    ).resolves.toContain('public')
  })

  test('resolves relative/glob rules against cwd and honors OPENCLAUDE_CONFIG_DIR', async () => {
    const cwd = makeCwd()
    const configDir = mkdtempSync(join(tmpdir(), 'openclaude-config-'))
    const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
    process.env.OPENCLAUDE_CONFIG_DIR = configDir
    try {
      writeFileSync(
        join(configDir, 'settings.json'),
        JSON.stringify({
          permissions: {
            deny: ['Read(./secret/**)', 'Read(**/private/**)'],
          },
        }),
      )
      await expect(
        resolveSafeScreenshotPath('secret/shot.png', cwd),
      ).rejects.toThrow('Read deny rule')
      await expect(
        resolveSafeScreenshotPath('nested/private/shot.png', cwd),
      ).rejects.toThrow('Read deny rule')
      await expect(
        resolveSafeScreenshotPath('public/shot.png', cwd),
      ).resolves.toContain('public')
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.OPENCLAUDE_CONFIG_DIR
      } else {
        process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
      }
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('handles symlinked working directories across repeated resolutions', async () => {
    const realCwd = makeCwd()
    const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-shot-link-'))
    const linkCwd = join(linkParent, 'cwd-link')
    symlinkSync(realCwd, linkCwd)
    try {
      const first = await resolveSafeScreenshotPath('out.gif', linkCwd)
      expect(first.startsWith(realCwd)).toBe(true)
      const saved = await saveScreenshotContent(
        [
          {
            type: 'image',
            data: Buffer.from('gif-bytes').toString('base64'),
            mimeType: 'image/gif',
          },
        ],
        first,
        linkCwd,
      )
      expect(saved.path).toBe(first)
      expect(readFileSync(first).toString()).toBe('gif-bytes')
    } finally {
      rmSync(linkParent, { recursive: true, force: true })
    }
  })

  test('enforces logical-path Read rules on already-resolved saves under a symlinked cwd', async () => {
    const realCwd = makeCwd()
    const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-shot-logl-'))
    const linkCwd = join(linkParent, 'cwd-link')
    symlinkSync(realCwd, linkCwd)
    try {
      const resolved = await resolveSafeScreenshotPath('double/out.png', linkCwd)
      mkdirSync(join(realCwd, '.openclaude'), { recursive: true })
      writeFileSync(
        join(realCwd, '.openclaude', 'settings.json'),
        JSON.stringify({
          permissions: {
            deny: [`Read(//${join(linkCwd.slice(1), 'double', '**')})`],
          },
        }),
      )
      await expect(
        saveScreenshotContent(
          [
            {
              type: 'image',
              data: Buffer.from('png').toString('base64'),
              mimeType: 'image/png',
            },
          ],
          resolved,
          linkCwd,
        ),
      ).rejects.toThrow('Read deny rule')
    } finally {
      rmSync(linkParent, { recursive: true, force: true })
    }
  })

  test('writes decoded screenshot bytes and rejects missing images', async () => {
    const cwd = makeCwd()
    const bytes = Buffer.from('png-bytes')
    const saved = await saveScreenshotContent(
      [
        { type: 'text', text: 'captured' },
        { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' },
      ],
      'out/shot.png',
      cwd,
    )
    expect(saved.path.endsWith(join('out', 'shot.png'))).toBe(true)
    expect(saved.bytes).toBe(bytes.length)
    expect(readFileSync(saved.path)).toEqual(bytes)
    await expect(
      saveScreenshotContent([{ type: 'text', text: 'no image' }], 'x.png', cwd),
    ).rejects.toThrow('No screenshot image')
  })
})
