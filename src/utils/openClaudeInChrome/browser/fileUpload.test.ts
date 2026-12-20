import { afterEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guessMimeType, readSafeUploadFiles } from './fileUpload.js'

describe('safe upload file reading', () => {
  let root: string | null = null
  let outside: string | null = null

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    if (outside) rmSync(outside, { recursive: true, force: true })
    root = null
    outside = null
  })

  function makeDir(): string {
    root = mkdtempSync(join(tmpdir(), 'openclaude-upload-'))
    return root
  }

  test('reads safe files with names, mime types, sizes, and sha256', async () => {
    const cwd = makeDir()
    writeFileSync(join(cwd, 'hello.txt'), 'hello upload')
    writeFileSync(join(cwd, 'pixel.png'), Buffer.from([137, 80, 78, 71]))
    expect(guessMimeType('a.PNG')).toBe('image/png')
    expect(guessMimeType('a.bin')).toBe('application/octet-stream')
    const files = await readSafeUploadFiles(
      [join(cwd, 'hello.txt'), join(cwd, 'pixel.png')],
      { cwd },
    )
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({
      name: 'hello.txt',
      mimeType: 'text/plain',
      size: 12,
    })
    expect(files[0].data.toString()).toBe('hello upload')
    expect(files[0].sha256).toHaveLength(64)
    expect(files[1]).toMatchObject({
      name: 'pixel.png',
      mimeType: 'image/png',
      size: 4,
    })
  })

  test('rejects missing files, directories, credentials, hard links, and size limits', async () => {
    const cwd = makeDir()
    outside = mkdtempSync(join(tmpdir(), 'openclaude-upload-out-'))
    writeFileSync(join(cwd, 'ok.txt'), 'ok')
    writeFileSync(join(cwd, 'size.txt'), 'size')
    writeFileSync(join(cwd, '.env'), 'SECRET=1')
    writeFileSync(join(cwd, 'server.pem'), 'pem')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(join(outside, 'secret.txt'), join(cwd, 'innocent.txt'))
    symlinkSync(join(cwd, '.env'), join(cwd, 'sneaky.txt'))
    mkdirSync(join(cwd, 'dir'))
    linkSync(join(cwd, 'ok.txt'), join(cwd, 'hardlink.txt'))

    await expect(readSafeUploadFiles([join(cwd, 'missing.txt')], { cwd })).rejects.toThrow(
      'File not found',
    )
    await expect(readSafeUploadFiles([join(cwd, 'dir')], { cwd })).rejects.toThrow(
      'Not a regular file',
    )
    await expect(readSafeUploadFiles([join(cwd, '.env')], { cwd })).rejects.toThrow(
      'credential-like',
    )
    await expect(readSafeUploadFiles([join(cwd, 'server.pem')], { cwd })).rejects.toThrow(
      'credential-like',
    )
    await expect(readSafeUploadFiles([join(cwd, 'sneaky.txt')], { cwd })).rejects.toThrow(
      'credential-like',
    )
    await expect(readSafeUploadFiles([join(cwd, 'innocent.txt')], { cwd })).rejects.toThrow(
      'outside the working directory',
    )
    await expect(readSafeUploadFiles([join(outside, 'secret.txt')], { cwd })).rejects.toThrow(
      'outside the working directory',
    )
    await expect(readSafeUploadFiles([join(cwd, 'hardlink.txt')], { cwd })).rejects.toThrow(
      'hard-linked',
    )
    await expect(
      readSafeUploadFiles([join(cwd, 'size.txt')], { cwd, maxTotalSize: 1 }),
    ).rejects.toThrow('total limit')
    await expect(readSafeUploadFiles([], { cwd })).rejects.toThrow(
      'No file paths',
    )
  })

  test('rejects files blocked by Read deny/ask rules', async () => {
    const cwd = makeDir()
    writeFileSync(join(cwd, 'blocked.txt'), 'blocked')
    writeFileSync(join(cwd, 'ask.txt'), 'ask')
    mkdirSync(join(cwd, '.openclaude'), { recursive: true })
    writeFileSync(
      join(cwd, '.openclaude', 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: ['Read(./blocked.txt)'],
          ask: ['Read(./ask.txt)'],
        },
      }),
    )
    await expect(
      readSafeUploadFiles([join(cwd, 'blocked.txt')], { cwd }),
    ).rejects.toThrow('Read deny rule')
    await expect(
      readSafeUploadFiles([join(cwd, 'ask.txt')], { cwd }),
    ).rejects.toThrow('Read ask rule')
  })

  test('honors flag settings Read deny rules', async () => {
    const cwd = makeDir()
    const flagDir = mkdtempSync(join(tmpdir(), 'openclaude-upload-flag-'))
    writeFileSync(join(cwd, 'blocked.txt'), 'blocked')
    writeFileSync(join(cwd, 'allowed.txt'), 'allowed')
    const flagPath = join(flagDir, 'settings.json')
    writeFileSync(
      flagPath,
      JSON.stringify({ permissions: { deny: ['Read(./blocked.txt)'] } }),
    )
    const { setFlagSettingsPath } = await import('../../../bootstrap/state.js')
    const previousFlagPath = (await import('../../../bootstrap/state.js')).getFlagSettingsPath()
    setFlagSettingsPath(flagPath)
    try {
      await expect(
        readSafeUploadFiles([join(cwd, 'blocked.txt')], { cwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles([join(cwd, 'allowed.txt')], { cwd }),
      ).resolves.toHaveLength(1)
    } finally {
      setFlagSettingsPath(previousFlagPath)
      rmSync(flagDir, { recursive: true, force: true })
    }
  })

  test('enforces relative Read rules and paths under a symlinked cwd', async () => {
    const realCwd = makeDir()
    writeFileSync(join(realCwd, 'secret.txt'), 'secret')
    writeFileSync(join(realCwd, 'public.txt'), 'public')
    mkdirSync(join(realCwd, '.openclaude'), { recursive: true })
    writeFileSync(
      join(realCwd, '.openclaude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Read(./secret.txt)'] } }),
    )
    const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-upload-link-'))
    const linkCwd = join(linkParent, 'cwd')
    symlinkSync(realCwd, linkCwd)
    try {
      await expect(
        readSafeUploadFiles(['secret.txt'], { cwd: linkCwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles([join(realCwd, 'secret.txt')], { cwd: linkCwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles(['public.txt'], { cwd: linkCwd }),
      ).resolves.toHaveLength(1)
    } finally {
      rmSync(linkParent, { recursive: true, force: true })
    }
  })

  test('enforces logical-path Read rules against uploads under a symlinked cwd', async () => {
    const realCwd = makeDir()
    writeFileSync(join(realCwd, 'secret.txt'), 'secret')
    writeFileSync(join(realCwd, 'public.txt'), 'public')
    const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-upload-logl-'))
    const linkCwd = join(linkParent, 'cwd')
    symlinkSync(realCwd, linkCwd)
    const logicalPattern = (segment: string) =>
      `Read(//${join(linkCwd.slice(1), segment)})`
    mkdirSync(join(realCwd, '.openclaude'), { recursive: true })
    writeFileSync(
      join(realCwd, '.openclaude', 'settings.json'),
      JSON.stringify({
        permissions: { deny: [logicalPattern('secret.txt')] },
      }),
    )
    try {
      await expect(
        readSafeUploadFiles(['secret.txt'], { cwd: linkCwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles([join(linkCwd, 'secret.txt')], { cwd: linkCwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles([join(realCwd, 'secret.txt')], { cwd: linkCwd }),
      ).rejects.toThrow('Read deny rule')
      await expect(
        readSafeUploadFiles(['public.txt'], { cwd: linkCwd }),
      ).resolves.toHaveLength(1)
    } finally {
      rmSync(linkParent, { recursive: true, force: true })
    }
  })
})
