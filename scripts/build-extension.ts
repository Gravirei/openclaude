import { join, resolve } from 'node:path'
import { buildChromeExtension } from '../src/utils/openClaudeInChrome/extensionPackaging.js'

export * from '../src/utils/openClaudeInChrome/extensionPackaging.js'

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '..')
  const args = process.argv.slice(2)
  let outDir = join(repoRoot, 'dist')
  const outFlagIndex = args.indexOf('--out-dir')
  if (outFlagIndex >= 0 && args[outFlagIndex + 1]) {
    outDir = resolve(args[outFlagIndex + 1]!)
  }
  buildChromeExtension({
    extensionDir: join(repoRoot, 'extension', 'openclaude-chrome'),
    packageJsonPath: join(repoRoot, 'package.json'),
    outDir,
  })
}
