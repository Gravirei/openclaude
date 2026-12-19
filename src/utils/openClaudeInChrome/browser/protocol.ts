import { createConnection, type Socket } from 'node:net'
import type {
  Logger,
  NotificationHandler,
  ToolResultPayload,
} from './types.js'

const MAX_FRAME_SIZE = 1024 * 1024
const DEFAULT_CONNECT_TIMEOUT_MS = 2_000
const DEFAULT_CALL_TIMEOUT_MS = 120_000

type PendingCall = {
  resolve: (value: ToolResultPayload) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (body.length > MAX_FRAME_SIZE) {
    throw new Error('Browser bridge message exceeds the 1MB frame limit')
  }
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

export function decodeFrames(buffer: Buffer): {
  messages: unknown[]
  rest: Buffer
} {
  const messages: unknown[] = []
  let offset = 0
  while (buffer.length - offset >= 4) {
    const length = buffer.readUInt32LE(offset)
    if (length === 0 || length > MAX_FRAME_SIZE) {
      throw new Error(`Invalid browser bridge frame length: ${length}`)
    }
    if (buffer.length - offset < 4 + length) break
    const body = buffer.subarray(offset + 4, offset + 4 + length)
    messages.push(JSON.parse(body.toString('utf8')))
    offset += 4 + length
  }
  return { messages, rest: buffer.subarray(offset) }
}

/**
 * Client for the native messaging host socket. The host forwards our
 * length-prefixed requests to the Chrome extension and relays its
 * `tool_response` frames back, so correlation is done with `requestId`.
 */
export class BrowserBridgeClient {
  private socket: Socket | null = null
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private nextRequestId = 1
  private pending = new Map<number, PendingCall>()
  private connecting: Promise<boolean> | null = null
  private notificationHandler: NotificationHandler | null = null

  constructor(
    private readonly paths: string[],
    private readonly logger: Logger,
    private readonly options: {
      connectTimeoutMs?: number
      callTimeoutMs?: number
    } = {},
  ) {}

  setNotificationHandler(handler: NotificationHandler): void {
    this.notificationHandler = handler
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed
  }

  private async connectTo(path: string): Promise<boolean> {
    const timeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (result: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const socket = createConnection(path)
      const timer = setTimeout(() => {
        socket.destroy()
        finish(false)
      }, timeoutMs)
      socket.once('connect', () => {
        this.attachSocket(socket)
        finish(true)
      })
      socket.once('error', error => {
        this.logger.debug(`[Browser bridge] connect to ${path} failed: ${error.message}`)
        socket.destroy()
        finish(false)
      })
    })
  }

  private attachSocket(socket: Socket): void {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    socket.on('data', chunk => this.onData(chunk))
    socket.on('error', error => this.onDisconnect(`socket error: ${error.message}`))
    socket.on('close', () => this.onDisconnect('socket closed'))
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    let decoded: { messages: unknown[]; rest: Buffer }
    try {
      decoded = decodeFrames(this.buffer)
    } catch (error) {
      this.logger.warn(`[Browser bridge] malformed frame: ${(error as Error).message}`)
      this.buffer = Buffer.alloc(0)
      return
    }
    this.buffer = decoded.rest
    for (const message of decoded.messages) {
      this.onMessage(message)
    }
  }

  private onMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const record = message as Record<string, unknown>
    const requestId = record.requestId
    if (typeof requestId === 'number') {
      const pending = this.pending.get(requestId)
      if (!pending) return
      this.pending.delete(requestId)
      clearTimeout(pending.timer)
      pending.resolve(record as ToolResultPayload)
      return
    }
    if (record.method === 'notifications/message' && this.notificationHandler) {
      this.notificationHandler({
        method: String(record.method),
        params: record.params,
      })
    }
  }

  private onDisconnect(reason: string): void {
    this.socket = null
    this.buffer = Buffer.alloc(0)
    const error = new Error(`Browser bridge disconnected: ${reason}`)
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }

  private async ensureConnected(): Promise<boolean> {
    if (this.isConnected) return true
    if (this.connecting) return this.connecting
    const paths = [...new Set(this.paths)].filter(Boolean)
    this.connecting = (async () => {
      for (const path of paths) {
        if (await this.connectTo(path)) return true
      }
      this.logger.warn('[Browser bridge] no native messaging host found')
      return false
    })()
    try {
      return await this.connecting
    } finally {
      this.connecting = null
    }
  }

  async call(
    method: string,
    params: unknown,
    timeoutMs = this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<ToolResultPayload> {
    if (!(await this.ensureConnected())) {
      throw new Error('BROWSER_DISCONNECTED')
    }
    const requestId = this.nextRequestId++
    return new Promise<ToolResultPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`Browser tool ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timer })
      try {
        this.socket!.write(encodeFrame({ requestId, method, params }))
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error as Error)
      }
    })
  }

  close(): void {
    this.onDisconnect('client closed')
    this.socket?.destroy()
    this.socket = null
  }
}
