import { describe, expect, test } from 'bun:test'
import { StructuredIO } from './structuredIO.js'

function createControlledInput(): {
  iterable: AsyncIterable<string>
  push(line: string): void
  close(): void
} {
  const queue: string[] = []
  let waiting:
    | ((result: IteratorResult<string>) => void)
    | null = null
  let done = false
  const flush = (): void => {
    if (!waiting) return
    if (queue.length > 0) {
      const value = queue.shift()!
      const resolve = waiting
      waiting = null
      resolve({ done: false, value })
    } else if (done) {
      const resolve = waiting
      waiting = null
      resolve({ done: true, value: undefined as unknown as string })
    }
  }
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queue.length > 0) {
              return Promise.resolve({ done: false, value: queue.shift()! })
            }
            if (done) {
              return Promise.resolve({
                done: true,
                value: undefined as unknown as string,
              })
            }
            return new Promise(resolve => {
              waiting = resolve
              flush()
            })
          },
        }
      },
    },
    push(line: string) {
      queue.push(line)
      flush()
    },
    close() {
      done = true
      flush()
    },
  }
}

describe('StructuredIO chrome permission bridge', () => {
  test('sends chrome_permission control requests and returns the host decision', async () => {
    const input = createControlledInput()
    const io = new StructuredIO(input.iterable)
    const consumer = (async () => {
      for await (const _message of io.structuredInput) {
        // Consume stdin control responses.
      }
    })()

    const decisionPromise = io.requestChromePermission(
      {
        requestId: 7,
        origin: 'https://example.com',
        category: 'action',
        toolName: 'navigate',
        risk: 'sensitive',
        actionSummary: 'Open page',
      },
      1000,
    )
    const outbound = await io.outbound.next()
    expect(outbound.done).toBe(false)
    const request = outbound.value as {
      type: string
      request_id: string
      request: Record<string, unknown>
    }
    expect(request.type).toBe('control_request')
    expect(request.request).toEqual({
      subtype: 'chrome_permission',
      origin: 'https://example.com',
      category: 'action',
      tool_name: 'navigate',
      risk: 'sensitive',
      action_summary: 'Open page',
    })
    input.push(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: { decision: 'allow_site_session' },
        },
      }) + '\n',
    )
    await expect(decisionPromise).resolves.toBe('allow_site_session')
    input.close()
    await consumer
  })

  test('denies when the host aborts or returns an invalid decision', async () => {
    const input = createControlledInput()
    const io = new StructuredIO(input.iterable)
    const consumer = (async () => {
      for await (const _message of io.structuredInput) {
        // Consume stdin control responses.
      }
    })()
    const timedOut = await io.requestChromePermission(
      {
        requestId: 8,
        origin: 'https://example.com',
        category: 'read',
        toolName: 'read_page',
      },
      20,
    )
    expect(timedOut).toBe('deny')
    input.close()
    await consumer
  })
})
