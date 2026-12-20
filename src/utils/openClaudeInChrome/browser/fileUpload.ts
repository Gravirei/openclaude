import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { MAX_UPLOAD_SIZE } from './protocol.js'
import { assertReadPermissionRulesAllow, isCredentialPath } from './screenshot.js'

export type UploadFile = {
  path: string
  name: string
  mimeType: string
  data: Buffer
  sha256: string
  size: number
}

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

export function guessMimeType(name: string): string {
  return MIME_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  )
}

/**
 * Validates and reads local files for file_upload/upload_image before any
 * bytes are sent to the browser. Rejects missing files, directories, hard
 * links, credential-like names/targets, total size over 10MB, and files
 * blocked by Read deny/ask permission rules.
 */
export async function readSafeUploadFiles(
  paths: string[],
  options: { cwd?: string; maxTotalSize?: number } = {},
): Promise<UploadFile[]> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('No file paths provided for upload')
  }
  const cwd = options.cwd ?? process.cwd()
  const cwdResolved = resolve(cwd)
  const cwdReal = await realpath(cwdResolved).catch(() => cwdResolved)
  const maxTotalSize = options.maxTotalSize ?? MAX_UPLOAD_SIZE
  const validated: Array<{
    inputPath: string
    realPath: string
    size: number
  }> = []
  let declaredTotal = 0

  for (const inputPath of paths) {
    if (typeof inputPath !== 'string' || !inputPath.trim()) {
      throw new Error('File path must be a non-empty string')
    }
    if (inputPath.includes('\0')) {
      throw new Error('File path contains invalid characters')
    }
    if (isCredentialPath(inputPath)) {
      throw new Error(`Refusing to upload credential-like file: ${inputPath}`)
    }
    let realPath: string
    const resolvedInput = isAbsolute(inputPath)
      ? inputPath
      : resolve(cwd, inputPath)
    try {
      realPath = await realpath(resolvedInput)
    } catch {
      throw new Error(`File not found: ${inputPath}`)
    }
    if (isCredentialPath(realPath)) {
      throw new Error(`Refusing to upload credential-like file: ${inputPath}`)
    }
    if (!isInside(cwdReal, realPath)) {
      throw new Error(
        `Refusing to upload file outside the working directory: ${inputPath}`,
      )
    }
    const stats = await lstat(realPath)
    if (!stats.isFile()) {
      throw new Error(`Not a regular file: ${inputPath}`)
    }
    if (stats.nlink > 1) {
      throw new Error(`Refusing to upload hard-linked file: ${inputPath}`)
    }
    await assertReadPermissionRulesAllow(realPath, cwd, [resolvedInput])
    declaredTotal += stats.size
    if (declaredTotal > maxTotalSize) {
      throw new Error(
        `Upload exceeds the ${maxTotalSize}-byte total limit`,
      )
    }
    validated.push({ inputPath, realPath, size: stats.size })
  }

  const files: UploadFile[] = []
  let actualTotal = 0
  for (const entry of validated) {
    const data = await readFile(entry.realPath)
    actualTotal += data.length
    if (actualTotal > maxTotalSize) {
      throw new Error(
        `Upload exceeds the ${maxTotalSize}-byte total limit`,
      )
    }
    files.push({
      path: entry.realPath,
      name: basename(entry.inputPath),
      mimeType: guessMimeType(entry.inputPath),
      data,
      sha256: createHash('sha256').update(data).digest('hex'),
      size: data.length,
    })
  }
  return files
}
