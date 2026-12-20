import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type ContentListener = (
  message: Record<string, unknown>,
  sender: { id?: string },
  sendResponse: (response: unknown) => void,
) => boolean | undefined

function loadContentScript(): ContentListener {
  const source = readFileSync(
    join(import.meta.dir, '../../../../extension/openclaude-chrome/content.js'),
    'utf8',
  )
  let listener: ContentListener | null = null
  const noopConsole = {
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }
  const fakeChrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: {
        addListener: (fn: ContentListener) => {
          listener = fn
        },
      },
    },
  }
  const fakeDocument = {
    body: { innerText: 'page text', querySelectorAll: () => [] },
    querySelectorAll: () => [],
    querySelector: () => null,
    activeElement: null,
  }
  const fakeWindow: Record<string, unknown> = {}
  new Function(
    'window',
    'chrome',
    'document',
    'console',
    'performance',
    source,
  )(
    fakeWindow,
    fakeChrome,
    fakeDocument,
    noopConsole,
    { getEntriesByType: () => [] },
  )
  if (!listener) throw new Error('content script did not register a listener')
  return listener
}

describe('OpenClaude in Chrome content script sender validation', () => {
  test('ignores messages from other extension contexts', () => {
    const listener = loadContentScript()
    let called = false
    const result = listener(
      { type: 'openclaude_tool', method: 'read_page' },
      { id: 'other-extension' },
      () => {
        called = true
      },
    )
    expect(result).toBe(false)
    expect(called).toBe(false)
  })

  test('accepts messages from the background service worker and handles tool calls', async () => {
    const listener = loadContentScript()
    expect(
      listener(
        { type: 'other_message' },
        { id: 'test-extension-id' },
        () => {},
      ),
    ).toBe(false)

    const response = await new Promise<unknown>(resolve => {
      const accepted = listener(
        { type: 'openclaude_tool', method: 'get_page_text' },
        { id: 'test-extension-id' },
        resolve,
      )
      expect(accepted).toBe(true)
    })
    expect(response).toEqual({ ok: true, result: 'page text' })

    const errorResponse = await new Promise<unknown>(resolve => {
      listener(
        { type: 'openclaude_tool', method: 'unsupported_tool' },
        { id: 'test-extension-id' },
        resolve,
      )
    })
    expect(errorResponse).toEqual({
      ok: false,
      error: 'Unsupported page tool: unsupported_tool',
    })
  })
})
