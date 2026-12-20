// Minimal GIF89a encoder for gif_creator. Pure JS, no dependencies.
//
// Frames are RGBA buffers of identical dimensions. Colors are quantized to a
// fixed 3-3-2 (8x8x4 = 256 color) palette and encoded with GIF LZW.

export const GIF_LOOP_FOREVER = 0
export const MAX_GIF_FRAMES = 100
export const MAX_GIF_DURATION_MS = 60_000
export const MAX_GIF_MEMORY_BYTES = 64 * 1024 * 1024

const R_LEVELS = [0, 36, 73, 109, 146, 182, 219, 255]
const B_LEVELS = [0, 85, 170, 255]

export function buildPalette() {
  const palette = new Uint8Array(256 * 3)
  let offset = 0
  for (let r = 0; r < 8; r++) {
    for (let g = 0; g < 8; g++) {
      for (let b = 0; b < 4; b++) {
        palette[offset++] = R_LEVELS[r]
        palette[offset++] = R_LEVELS[g]
        palette[offset++] = B_LEVELS[b]
      }
    }
  }
  return palette
}

export function quantizeRgba(frame) {
  const { width, height, data } = frame
  const indices = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < indices.length; i++, p += 4) {
    const r = Math.round((data[p] * 7) / 255)
    const g = Math.round((data[p + 1] * 7) / 255)
    const b = Math.round((data[p + 2] * 3) / 255)
    indices[i] = (r << 5) | (g << 2) | b
  }
  return indices
}

export function lzwEncode(indices, minCodeSize = 8) {
  const clearCode = 1 << minCodeSize
  const eoiCode = clearCode + 1
  const chunks = []
  let chunk = []
  const emitByte = byte => {
    chunk.push(byte)
    if (chunk.length === 255) {
      chunks.push(Uint8Array.from(chunk))
      chunk = []
    }
  }
  let bitBuffer = 0
  let bitCount = 0
  const emitCode = (code, size) => {
    bitBuffer |= code << bitCount
    bitCount += size
    while (bitCount >= 8) {
      emitByte(bitBuffer & 0xff)
      bitBuffer >>>= 8
      bitCount -= 8
    }
  }

  let codeSize = minCodeSize + 1
  let nextCode = eoiCode + 1
  let dict = new Map()
  const resetDict = () => {
    dict = new Map()
    nextCode = eoiCode + 1
    codeSize = minCodeSize + 1
  }

  emitCode(clearCode, codeSize)
  if (indices.length === 0) {
    emitCode(eoiCode, codeSize)
  } else {
    let prefix = indices[0]
    for (let i = 1; i < indices.length; i++) {
      const value = indices[i]
      const key = (prefix << 8) | value
      const existing = dict.get(key)
      if (existing !== undefined) {
        prefix = existing
        continue
      }
      emitCode(prefix, codeSize)
      if (nextCode < 4096) {
        if (nextCode > (1 << codeSize) - 1 && codeSize < 12) codeSize++
        dict.set(key, nextCode++)
      } else {
        emitCode(clearCode, codeSize)
        resetDict()
      }
      prefix = value
    }
    emitCode(prefix, codeSize)
    emitCode(eoiCode, codeSize)
  }
  if (bitCount > 0) emitByte(bitBuffer & 0xff)
  if (chunk.length > 0) {
    chunks.push(Uint8Array.from(chunk))
    chunk = []
  }
  let total = 1
  for (const part of chunks) total += part.length + 1
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    out[offset++] = part.length
    out.set(part, offset)
    offset += part.length
  }
  out[offset] = 0
  return out
}

function pushUint16(target, value) {
  target.push(value & 0xff, (value >> 8) & 0xff)
}

function concatBytes(parts) {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * Encodes RGBA frames into a GIF89a byte array.
 * options: {delayMs?: number, loop?: number}
 */
export function encodeGif(frames, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('GIF encoding requires at least one frame')
  }
  const width = Number(frames[0].width)
  const height = Number(frames[0].height)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('GIF frames must have positive integer dimensions')
  }
  if (width > 65535 || height > 65535) {
    throw new Error('GIF frame dimensions exceed the GIF format limit')
  }
  for (const frame of frames) {
    if (
      frame.width !== width ||
      frame.height !== height ||
      !frame.data ||
      frame.data.length !== width * height * 4
    ) {
      throw new Error('All GIF frames must have identical RGBA dimensions')
    }
  }
  const delayCs = Math.max(
    1,
    Math.round((Number(options.delayMs) > 0 ? Number(options.delayMs) : 500) / 10),
  )
  const loop = Number.isFinite(Number(options.loop))
    ? Math.max(0, Math.min(65535, Math.floor(Number(options.loop))))
    : GIF_LOOP_FOREVER
  const palette = buildPalette()
  const parts = []
  parts.push(new TextEncoder().encode('GIF89a'))
  // Logical screen descriptor: global color table, 256 colors, 8-bit depth.
  const lsd = []
  pushUint16(lsd, width)
  pushUint16(lsd, height)
  lsd.push(0xf7, 0, 0)
  parts.push(Uint8Array.from(lsd))
  parts.push(palette)
  // NETSCAPE2.0 looping application extension.
  const netscape = [0x21, 0xff, 0x0b]
  for (const char of 'NETSCAPE2.0') netscape.push(char.charCodeAt(0))
  netscape.push(0x03, 0x01)
  pushUint16(netscape, loop)
  netscape.push(0x00)
  parts.push(Uint8Array.from(netscape))

  for (const frame of frames) {
    const indices = quantizeRgba(frame)
    const gce = [0x21, 0xf9, 0x04, 0x04]
    pushUint16(gce, delayCs)
    gce.push(0x00, 0x00)
    parts.push(Uint8Array.from(gce))
    const descriptor = [0x2c]
    pushUint16(descriptor, 0)
    pushUint16(descriptor, 0)
    pushUint16(descriptor, width)
    pushUint16(descriptor, height)
    descriptor.push(0x00)
    parts.push(Uint8Array.from(descriptor))
    parts.push(Uint8Array.of(8))
    parts.push(lzwEncode(indices, 8))
  }
  parts.push(Uint8Array.of(0x3b))
  return concatBytes(parts)
}

export function encodeGifBase64(frames, options = {}) {
  const bytes = encodeGif(frames, options)
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}
