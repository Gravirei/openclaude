import { describe, expect, test } from 'bun:test'
import {
  MAX_GIF_DURATION_MS,
  MAX_GIF_FRAMES,
  MAX_GIF_MEMORY_BYTES,
  buildPalette,
  encodeGif,
  lzwEncode,
  quantizeRgba,
} from '../../../../extension/openclaude-chrome/gif.js'

type ParsedGif = {
  width: number
  height: number
  palette: Uint8Array
  loop: number | null
  frames: Array<{ width: number; height: number; delayCs: number; indices: Uint8Array }>
}

function lzwDecode(data: Uint8Array, minCodeSize: number, pixelCount: number): number[] {
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let bitPos = 0
  const readCode = (size: number): number => {
    let value = 0
    for (let i = 0; i < size; i++) {
      const byte = data[bitPos >> 3] ?? 0
      const bit = (byte >> (bitPos & 7)) & 1
      value |= bit << i
      bitPos++
    }
    return value
  }
  let dict: Array<number[] | null> = []
  let next = 0
  let codeSize = minCodeSize + 1
  let previous: number[] | null = null
  const output: number[] = []
  const reset = () => {
    dict = []
    for (let i = 0; i < clear; i++) dict[i] = [i]
    dict[clear] = null
    dict[eoi] = null
    next = eoi + 1
    codeSize = minCodeSize + 1
  }
  reset()
  while (output.length < pixelCount) {
    const code = readCode(codeSize)
    if (code === clear) {
      reset()
      previous = null
      continue
    }
    if (code === eoi) break
    let entry: number[]
    if (code < dict.length && dict[code]) {
      entry = [...dict[code]!]
    } else if (code === next && previous) {
      entry = [...previous, previous[0]]
    } else {
      throw new Error(`Invalid LZW code ${code}`)
    }
    output.push(...entry)
    if (previous) {
      if (next < 4096) {
        dict[next++] = [...previous, entry[0]!]
        if (next === 1 << codeSize && codeSize < 12) codeSize++
      }
    }
    previous = entry
  }
  return output.slice(0, pixelCount)
}

function parseGif(bytes: Uint8Array): ParsedGif {
  const text = (start: number, length: number) =>
    String.fromCharCode(...bytes.subarray(start, start + length))
  expect(text(0, 6)).toBe('GIF89a')
  const width = bytes[6] | (bytes[7] << 8)
  const height = bytes[8] | (bytes[9] << 8)
  expect(bytes[10] & 0x80).toBe(0x80)
  const palette = bytes.slice(13, 13 + 768)
  let pos = 13 + 768
  let loop: number | null = null
  const frames: ParsedGif['frames'] = []
  while (pos < bytes.length) {
    const marker = bytes[pos]
    if (marker === 0x3b) break
    if (marker === 0x21) {
      const label = bytes[pos + 1]
      pos += 2
      const firstLength = bytes[pos]
      if (label === 0xff && firstLength === 11 && text(pos + 1, 11) === 'NETSCAPE2.0') {
        const sub = pos + 1 + 11
        const subLength = bytes[sub]
        if (subLength === 3 && bytes[sub + 1] === 1) {
          loop = bytes[sub + 2] | (bytes[sub + 3] << 8)
        }
      }
      while (bytes[pos] !== 0) {
        pos += 1 + bytes[pos]
      }
      pos += 1
      continue
    }
    if (marker === 0x2c) {
      const frameWidth = bytes[pos + 5] | (bytes[pos + 6] << 8)
      const frameHeight = bytes[pos + 7] | (bytes[pos + 8] << 8)
      const packed = bytes[pos + 9]
      expect(packed & 0x80).toBe(0)
      pos += 10
      // Graphic control extension precedes the descriptor in our output.
      // Find its delay by looking back is unnecessary; parse GCE separately.
      const minCodeSize = bytes[pos++]
      const subBlocks: number[] = []
      while (bytes[pos] !== 0) {
        const len = bytes[pos]
        subBlocks.push(...bytes.subarray(pos + 1, pos + 1 + len))
        pos += 1 + len
      }
      pos += 1
      const indices = new Uint8Array(
        lzwDecode(Uint8Array.from(subBlocks), minCodeSize, frameWidth * frameHeight),
      )
      frames.push({ width: frameWidth, height: frameHeight, delayCs: 0, indices })
      continue
    }
    throw new Error(`Unexpected GIF block 0x${marker.toString(16)} at ${pos}`)
  }
  // Re-scan for GCE delays in order.
  let scan = 13 + 768
  let gceIndex = 0
  while (scan < bytes.length) {
    const marker = bytes[scan]
    if (marker === 0x3b) break
    if (marker === 0x21) {
      const label = bytes[scan + 1]
      const blockStart = scan
      scan += 2
      while (bytes[scan] !== 0) scan += 1 + bytes[scan]
      scan += 1
      if (label === 0xf9 && frames[gceIndex]) {
        frames[gceIndex]!.delayCs = bytes[blockStart + 4] | (bytes[blockStart + 5] << 8)
        gceIndex++
      }
      continue
    }
    if (marker === 0x2c) {
      scan += 10
      scan += 1 // min code size
      while (bytes[scan] !== 0) scan += 1 + bytes[scan]
      scan += 1
      continue
    }
    throw new Error('bad block during scan')
  }
  return { width, height, palette, loop, frames }
}

function makeFrame(
  width: number,
  height: number,
  colorFn: (x: number, y: number) => [number, number, number],
) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      const [r, g, b] = colorFn(x, y)
      data[offset] = r
      data[offset + 1] = g
      data[offset + 2] = b
      data[offset + 3] = 255
    }
  }
  return { width, height, data }
}

describe('GIF encoder', () => {
  test('builds a 256-color palette and quantizes RGBA pixels', () => {
    const palette = buildPalette()
    expect(palette).toHaveLength(256 * 3)
    const frame = makeFrame(2, 1, x => (x === 0 ? [255, 0, 0] : [0, 0, 255]))
    const indices = quantizeRgba(frame)
    expect(palette[indices[0] * 3]).toBe(255)
    expect(palette[indices[0] * 3 + 1]).toBe(0)
    expect(palette[indices[0] * 3 + 2]).toBe(0)
    expect(palette[indices[1] * 3 + 2]).toBe(255)
    expect(lzwEncode(indices)).toBeInstanceOf(Uint8Array)
  })

  test('encodes multi-frame GIFs with loop, timing, and round-trippable LZW', () => {
    const frameA = makeFrame(12, 8, (x, y) => [x * 20, y * 30, 128])
    const frameB = makeFrame(12, 8, (x, y) => [255 - x * 10, 64, y * 20])
    const bytes = encodeGif([frameA, frameB], { delayMs: 250, loop: 0 })
    const parsed = parseGif(bytes)
    expect(parsed.width).toBe(12)
    expect(parsed.height).toBe(8)
    expect(parsed.loop).toBe(0)
    expect(parsed.frames).toHaveLength(2)
    expect(parsed.frames[0].delayCs).toBe(25)
    expect(parsed.frames[1].delayCs).toBe(25)
    expect(Buffer.from(parsed.frames[0].indices)).toEqual(
      Buffer.from(quantizeRgba(frameA)),
    )
    expect(Buffer.from(parsed.frames[1].indices)).toEqual(
      Buffer.from(quantizeRgba(frameB)),
    )
  })

  test('round-trips noisy pixels across LZW dictionary growth and clears', () => {
    const width = 96
    const height = 64
    let seed = 1234567
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed >> 16
    }
    const frame = makeFrame(width, height, () => [
      rand() & 255,
      rand() & 255,
      rand() & 255,
    ])
    const parsed = parseGif(encodeGif([frame], { delayMs: 100 }))
    expect(Buffer.from(parsed.frames[0].indices)).toEqual(
      Buffer.from(quantizeRgba(frame)),
    )
  })

  test('validates frame inputs and exports caps', () => {
    expect(() => encodeGif([])).toThrow('at least one frame')
    const frame = makeFrame(2, 2, () => [1, 2, 3])
    expect(() =>
      encodeGif([frame, { ...frame, width: 3 }]),
    ).toThrow('identical RGBA dimensions')
    expect(() =>
      encodeGif([{ width: 0, height: 2, data: new Uint8ClampedArray(0) }]),
    ).toThrow('positive integer dimensions')
    expect(MAX_GIF_FRAMES).toBe(100)
    expect(MAX_GIF_DURATION_MS).toBe(60_000)
    expect(MAX_GIF_MEMORY_BYTES).toBe(64 * 1024 * 1024)
  })
})
