import { describe, expect, test } from 'bun:test'
import {
  MAX_CONSOLE_ENTRIES,
  MAX_NETWORK_ENTRIES,
  MAX_SCREENSHOT_BASE64,
  filterConsoleEntries,
  filterNetworkEntries,
} from '../../../../extension/openclaude-chrome/cdp.js'
import {
  GIF_LOOP_FOREVER,
  MAX_GIF_DURATION_MS,
  MAX_GIF_FRAMES,
  MAX_GIF_MEMORY_BYTES,
  encodeGif,
} from '../../../../extension/openclaude-chrome/gif.js'
import {
  MAX_AGGREGATE_IMAGES,
  MAX_AGGREGATE_IMAGE_CHARS,
  MAX_AGGREGATE_TEXT_CHARS,
  MAX_BATCH_CALLS,
  MAX_SHORTCUT_STEPS,
  replaySteps,
} from '../../../../extension/openclaude-chrome/steps.js'
import {
  MAX_UPLOAD_SIZE,
  UPLOAD_CHUNK_SIZE,
  decodeFrames,
  encodeFrame,
  splitUploadChunks,
} from './protocol.js'

describe('browser bridge frame size limits', () => {
  test('rejects frames larger than 1 MB when encoding and decoding', () => {
    expect(() => encodeFrame({ text: 'x'.repeat(1024 * 1024) })).toThrow(
      '1MB frame limit',
    )
    const body = Buffer.from(JSON.stringify({ ok: true }), 'utf8')
    const accepted = Buffer.alloc(4 + body.length)
    accepted.writeUInt32LE(body.length, 0)
    body.copy(accepted, 4)
    expect(decodeFrames(accepted).messages).toEqual([{ ok: true }])

    const oversizedHeader = Buffer.alloc(4)
    oversizedHeader.writeUInt32LE(1024 * 1024 + 1, 0)
    expect(() => decodeFrames(oversizedHeader)).toThrow(
      'Invalid browser bridge frame length',
    )
    const zeroHeader = Buffer.alloc(4)
    expect(() => decodeFrames(zeroHeader)).toThrow(
      'Invalid browser bridge frame length',
    )
  })
})

describe('binary upload size and chunk limits', () => {
  test('splits the maximum upload into bounded chunks and rejects larger payloads', () => {
    const maxUpload = Buffer.alloc(MAX_UPLOAD_SIZE, 1)
    const chunks = splitUploadChunks(maxUpload)
    expect(chunks).toHaveLength(MAX_UPLOAD_SIZE / UPLOAD_CHUNK_SIZE)
    for (const chunk of chunks) {
      expect(Buffer.from(chunk, 'base64').length).toBeLessThanOrEqual(
        UPLOAD_CHUNK_SIZE,
      )
      // Base64 payload + JSON envelope must still fit in a 1 MB frame.
      expect(
        encodeFrame({ type: 'upload_chunk', index: 0, dataBase64: chunk })
          .length,
      ).toBeLessThanOrEqual(1024 * 1024)
    }
    expect(() => splitUploadChunks(Buffer.alloc(MAX_UPLOAD_SIZE + 1))).toThrow(
      'Upload exceeds',
    )
  })
})

describe('screenshot, console, network, GIF, and replay caps', () => {
  test('keeps documented image and buffer ceilings', () => {
    expect(MAX_SCREENSHOT_BASE64).toBe(850_000)
    expect(MAX_CONSOLE_ENTRIES).toBe(1000)
    expect(MAX_NETWORK_ENTRIES).toBe(1000)
    expect(MAX_GIF_FRAMES).toBe(100)
    expect(MAX_GIF_DURATION_MS).toBe(60_000)
    expect(MAX_GIF_MEMORY_BYTES).toBe(64 * 1024 * 1024)
    expect(MAX_BATCH_CALLS).toBe(25)
    expect(MAX_SHORTCUT_STEPS).toBe(25)
    expect(MAX_AGGREGATE_IMAGES).toBe(4)
    expect(MAX_AGGREGATE_IMAGE_CHARS).toBe(500_000)
    expect(MAX_AGGREGATE_TEXT_CHARS).toBe(150_000)
    expect(GIF_LOOP_FOREVER).toBe(0)
  })

  test('caps console/network output with default limits', () => {
    const consoleEntries = Array.from({ length: 250 }, (_, index) => ({
      level: 'log',
      text: `line-${index}`,
    }))
    const consoleOutput = filterConsoleEntries(consoleEntries)
    expect(consoleOutput.split('\n')).toHaveLength(200)
    expect(consoleOutput).toContain('line-249')

    const networkEntries = Array.from({ length: 150 }, (_, index) => ({
      url: `https://example.test/${index}`,
      method: 'GET',
    }))
    const networkOutput = filterNetworkEntries(networkEntries)
    expect(networkOutput.split('\n')).toHaveLength(100)
    expect(networkOutput).toContain('/149')
  })

  test('GIF encoding rejects invalid dimensions and mismatched frame buffers', () => {
    expect(() =>
      encodeGif([
        {
          width: 65536,
          height: 1,
          data: new Uint8ClampedArray(65536 * 4),
        },
      ]),
    ).toThrow('dimensions exceed')
    expect(() =>
      encodeGif([
        { width: 2, height: 2, data: new Uint8ClampedArray(16) },
        { width: 2, height: 2, data: new Uint8ClampedArray(12) },
      ]),
    ).toThrow('identical RGBA dimensions')
    expect(() => encodeGif([])).toThrow('at least one frame')
  })

  test('batch replay caps aggregate images and text', async () => {
    const imageBlock = {
      content: [
        {
          type: 'image',
          data: 'a'.repeat(100),
          mimeType: 'image/png',
        },
      ],
    }
    const manyImages = await replaySteps(
      Array.from({ length: 6 }, () => ({ tool: 'computer', input: {} })),
      { executeStep: async () => imageBlock },
    )
    const imageBlocks = manyImages.content.filter(
      (block: { type: string }) => block.type === 'image',
    )
    expect(imageBlocks).toHaveLength(MAX_AGGREGATE_IMAGES)
    expect(
      manyImages.content.some(
        (block: { text?: string }) =>
          block.text === '[image omitted: result size limit reached]',
      ),
    ).toBe(true)

    const oversizedImage = await replaySteps(
      [{ tool: 'computer', input: {} }],
      {
        maxImageChars: 50,
        executeStep: async () => imageBlock,
      },
    )
    expect(
      oversizedImage.content.some(
        (block: { type: string }) => block.type === 'image',
      ),
    ).toBe(false)
  })
})
