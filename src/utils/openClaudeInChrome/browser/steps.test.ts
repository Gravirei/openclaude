import { describe, expect, test } from 'bun:test'
import {
  MAX_BATCH_CALLS,
  MAX_SHORTCUT_STEPS,
  formatShortcutList,
  normalizeShortcuts,
  normalizeContent,
  replaySteps,
} from '../../../../extension/openclaude-chrome/steps.js'

describe('shortcut/batch step helpers', () => {
  test('normalizes stored shortcuts and formats metadata lists', () => {
    const normalized = normalizeShortcuts([
      {
        id: ' s1 ',
        name: ' Read page ',
        description: 'desc',
        steps: [
          { tool: 'read_page', input: { depth: 2 } },
          { tool: '' },
          { tool: 'find', input: ['bad'] },
        ],
      },
      { id: '', name: 'missing id', steps: [] },
      { id: 's2', name: 'Empty', steps: [] },
      null,
    ])
    expect(normalized).toEqual([
      {
        id: 's1',
        name: 'Read page',
        description: 'desc',
        steps: [{ tool: 'read_page', input: { depth: 2 } }],
      },
      { id: 's2', name: 'Empty', description: '', steps: [] },
    ])
    const listed = JSON.parse(formatShortcutList(normalized))
    expect(listed).toEqual({
      shortcuts: [
        { id: 's1', name: 'Read page', description: 'desc', stepCount: 1 },
        { id: 's2', name: 'Empty', description: '', stepCount: 0 },
      ],
    })
  })

  test('normalizes string and MCP-style content results', () => {
    expect(normalizeContent('hello')).toEqual([{ type: 'text', text: 'hello' }])
    expect(
      normalizeContent({
        content: [
          { type: 'text', text: 'a' },
          { type: 'image', data: 'abc', mimeType: 'image/png' },
          { type: 'image', data: 'missing-mime' },
          { type: 'unknown' },
        ],
      }),
    ).toEqual([
      { type: 'text', text: 'a' },
      { type: 'image', data: 'abc', mimeType: 'image/png' },
    ])
    expect(normalizeContent(null)).toEqual([])
  })

  test('replays steps in order, caps output, and reports errors', async () => {
    const executed: string[] = []
    const result = await replaySteps(
      [
        { tool: 'read_page', input: {} },
        { tool: 'computer', input: { action: 'screenshot' } },
        { tool: 'computer', input: { action: 'screenshot' } },
        { tool: 'read_page', input: {} },
      ],
      {
        executeStep: async tool => {
          executed.push(tool)
          if (tool === 'computer') {
            return {
              content: [{ type: 'image', data: 'x'.repeat(60), mimeType: 'image/png' }],
            }
          }
          return `out:${executed.length}`
        },
        maxImages: 1,
        maxImageChars: 100,
      },
    )
    expect(executed).toEqual(['read_page', 'computer', 'computer', 'read_page'])
    expect(result.isError).toBeUndefined()
    expect(result.content).toContainEqual({ type: 'text', text: 'out:1' })
    expect(result.content).toContainEqual({
      type: 'image',
      data: 'x'.repeat(60),
      mimeType: 'image/png',
    })
    expect(result.content).toContainEqual({
      type: 'text',
      text: '[image omitted: result size limit reached]',
    })
    expect(result.content).toContainEqual({ type: 'text', text: 'out:4' })

    const failing = await replaySteps(
      [
        { tool: 'find', input: { query: 'a' } },
        { tool: 'find', input: { query: 'b' } },
      ],
      {
        executeStep: async (tool, input) => {
          if (input.query === 'a') return 'first ok'
          throw new Error('permission denied')
        },
      },
    )
    expect(failing.isError).toBe(true)
    expect(failing.content).toContainEqual({ type: 'text', text: 'first ok' })
    expect(failing.content).toContainEqual({
      type: 'text',
      text: 'Step 2 (find) failed: permission denied',
    })

    const continued = await replaySteps(
      [
        { tool: 'a', input: {} },
        { tool: 'b', input: {} },
      ],
      {
        continueOnError: true,
        executeStep: async tool => {
          if (tool === 'a') throw new Error('nope')
          return 'second ok'
        },
      },
    )
    expect(continued.isError).toBe(true)
    expect(continued.failures).toBe(1)
    expect(continued.completed).toBe(1)
    expect(continued.content).toContainEqual({ type: 'text', text: 'second ok' })
  })

  test('enforces caps and rejects nested/disallowed tools', async () => {
    await expect(replaySteps([], { executeStep: async () => '' })).rejects.toThrow(
      'No calls',
    )
    const tooMany = Array.from({ length: MAX_BATCH_CALLS + 1 }, () => ({
      tool: 'read_page',
      input: {},
    }))
    await expect(
      replaySteps(tooMany, { executeStep: async () => '' }),
    ).rejects.toThrow('Too many calls')
    expect(MAX_SHORTCUT_STEPS).toBe(25)
    await expect(
      replaySteps([{ tool: 'browser_batch', input: {} }], {
        executeStep: async () => '',
        rejectTools: ['browser_batch'],
      }),
    ).rejects.toThrow('not allowed')
    await expect(
      replaySteps([{ bad: true }], { executeStep: async () => '' }),
    ).rejects.toThrow('Invalid step')
  })

  test('truncates long text output at the configured cap', async () => {
    const result = await replaySteps([{ tool: 'read_page', input: {} }], {
      maxTextChars: 40,
      executeStep: async () => 'x'.repeat(100),
    })
    const text = result.content.find(block => block.type === 'text')?.text ?? ''
    expect(text.length).toBeLessThanOrEqual(40)
    expect(text).toContain('truncated')
  })
})
