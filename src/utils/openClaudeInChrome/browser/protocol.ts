import { createConnection, type Socket } from 'node:net'
import { BROWSER_PROTOCOL_VERSION } from './types.js'
import {
  OPENCLAUDE_CHROME_MIN_EXTENSION_VERSION,
} from '../constants.js'
import {
  isExtensionVersionCompatible,
} from '../extensionVersion.js'
import type {
  BrowserIdentity,
  Logger,
  NotificationHandler,
  PermissionDecision,
  PermissionMode,
  PermissionRequestHandler,
  PermissionRequestPayload,
  SessionState,
  ToolResultPayload,
  UploadResult,
} from './types.js'

const MAX_FRAME_SIZE = 1024 * 1024
const DEFAULT_CONNECT_TIMEOUT_MS = 2_000
const DEFAULT_CALL_TIMEOUT_MS = 120_000
const DEFAULT_IDENTITY_TIMEOUT_MS = 1_000
const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000

/** Whole-file ceiling for binary transfers (matching the official 10 MB limit). */
export const MAX_UPLOAD_SIZE = 10 * 1024 * 1024
/** Raw bytes per upload chunk; base64 stays comfortably under the 1 MB frame cap. */
export const UPLOAD_CHUNK_SIZE = 512 * 1024

type PendingCall = {
  resolve: (value: ToolResultPayload) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type IdentityWaiter = {
  resolve: (identity: BrowserIdentity | null) => void
  timer: ReturnType<typeof setTimeout>
}

type SessionStateWaiter = {
  resolve: (state: SessionState | null) => void
  timer: ReturnType<typeof setTimeout>
}

type UploadAckWaiter = {
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type UploadResultWaiter = {
  resolve: (result: UploadResult) => void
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

export function splitUploadChunks(data: Buffer): string[] {
  if (data.length > MAX_UPLOAD_SIZE) {
    throw new Error(`Upload exceeds the ${MAX_UPLOAD_SIZE}-byte limit`)
  }
  const chunks: string[] = []
  for (let offset = 0; offset < data.length; offset += UPLOAD_CHUNK_SIZE) {
    chunks.push(
      data.subarray(offset, offset + UPLOAD_CHUNK_SIZE).toString('base64'),
    )
  }
  return chunks
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function parsePermissionMode(value: unknown): PermissionMode | undefined {
  return value === 'ask' ||
    value === 'follow_a_plan' ||
    value === 'skip_site_check' ||
    value === 'skip_all_permission_checks'
    ? value
    : undefined
}

export function parseSessionState(
  record: Record<string, unknown>,
): SessionState | null {
  if (
    !record.sessionGrants ||
    typeof record.sessionGrants !== 'object' ||
    !record.sessionDenies ||
    typeof record.sessionDenies !== 'object'
  ) {
    return null
  }
  const grants = record.sessionGrants as Record<string, unknown>
  const denies = record.sessionDenies as Record<string, unknown>
  const permissionMode = parsePermissionMode(record.permissionMode)
  return {
    ...(permissionMode && { permissionMode }),
    sessionGrants: {
      read: stringList(grants.read),
      action: stringList(grants.action),
    },
    sessionDenies: {
      read: stringList(denies.read),
      action: stringList(denies.action),
    },
    ...(typeof record.extensionVersion === 'string' && {
      extensionVersion: record.extensionVersion,
    }),
    ...(typeof record.protocolVersion === 'number' && {
      protocolVersion: record.protocolVersion,
    }),
  }
}

function parsePermissionRequest(
  record: Record<string, unknown>,
): PermissionRequestPayload | null {
  if (
    typeof record.requestId !== 'number' ||
    typeof record.origin !== 'string' ||
    (record.category !== 'read' && record.category !== 'action') ||
    typeof record.toolName !== 'string'
  ) {
    return null
  }
  return {
    requestId: record.requestId,
    origin: record.origin,
    category: record.category,
    toolName: record.toolName,
    ...(typeof record.risk === 'string' && { risk: record.risk }),
    ...(typeof record.actionSummary === 'string' && {
      actionSummary: record.actionSummary,
    }),
  }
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
  private permissionRequestHandler: PermissionRequestHandler | null = null
  private identity: BrowserIdentity | null = null
  private identityChecked = false
  private identityWaiters: IdentityWaiter[] = []
  private sessionState: SessionState | null = null
  private sessionStateWaiters: SessionStateWaiter[] = []
  private identityProtocolError: string | null = null
  private uploadAckWaiters = new Map<string, Map<number, UploadAckWaiter>>()
  private uploadResultWaiters = new Map<string, UploadResultWaiter>()

  constructor(
    private readonly paths: string[],
    private readonly logger: Logger,
    private readonly options: {
      connectTimeoutMs?: number
      callTimeoutMs?: number
      identityTimeoutMs?: number
    } = {},
  ) {}

  setNotificationHandler(handler: NotificationHandler): void {
    this.notificationHandler = handler
  }

  setPermissionRequestHandler(handler: PermissionRequestHandler): void {
    this.permissionRequestHandler = handler
  }

  get identityInfo(): BrowserIdentity | null {
    return this.identity
  }

  get sessionStateInfo(): SessionState | null {
    return this.sessionState
  }

  waitForSessionState(timeoutMs: number): Promise<SessionState | null> {
    if (this.sessionState) return Promise.resolve(this.sessionState)
    if (!this.isConnected) return Promise.resolve(null)
    return new Promise(resolve => {
      const waiter: SessionStateWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.sessionStateWaiters = this.sessionStateWaiters.filter(
            item => item !== waiter,
          )
          resolve(null)
        }, timeoutMs),
      }
      this.sessionStateWaiters.push(waiter)
    })
  }

  get protocolError(): string | null {
    return this.identityProtocolError
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed
  }

  hasPendingCalls(): boolean {
    return this.pending.size > 0
  }

  async connect(): Promise<boolean> {
    return this.ensureConnected()
  }

  /**
   * Resolves with the extension's handshake identity once it arrives, or null
   * if the extension did not send one within the timeout.
   */
  waitForIdentity(
    timeoutMs = this.options.identityTimeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS,
  ): Promise<BrowserIdentity | null> {
    if (this.identity) return Promise.resolve(this.identity)
    if (!this.isConnected) return Promise.resolve(null)
    return new Promise(resolve => {
      const waiter: IdentityWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.identityWaiters = this.identityWaiters.filter(w => w !== waiter)
          resolve(null)
        }, timeoutMs),
      }
      this.identityWaiters.push(waiter)
    })
  }

  private async checkProtocol(): Promise<void> {
    if (!this.identityChecked) {
      await this.waitForIdentity(
        this.options.identityTimeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS,
      )
      this.identityChecked = true
    }
    if (this.identityProtocolError) {
      throw new Error(`BROWSER_PROTOCOL_INCOMPATIBLE: ${this.identityProtocolError}`)
    }
    if (!this.identity) {
      throw new Error(
        'BROWSER_PROTOCOL_INCOMPATIBLE: extension did not complete the identity handshake. Rebuild/reload the OpenClaude in Chrome extension.',
      )
    }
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
    this.identity = null
    this.sessionState = null
    this.identityChecked = false
    this.identityProtocolError = null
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

  private handleIdentity(record: Record<string, unknown>): void {
    const protocolVersion =
      typeof record.protocolVersion === 'number' ? record.protocolVersion : 0
    const identity: BrowserIdentity = {
      protocolVersion,
      extensionVersion:
        typeof record.extensionVersion === 'string'
          ? record.extensionVersion
          : 'unknown',
      deviceId: typeof record.deviceId === 'string' ? record.deviceId : '',
      browser: typeof record.browser === 'string' ? record.browser : 'unknown',
      ...(typeof record.profile === 'string' && { profile: record.profile }),
      ...(Array.isArray(record.capabilities) && {
        capabilities: record.capabilities.filter(
          (value): value is string => typeof value === 'string',
        ),
      }),
    }
    if (identity.protocolVersion !== BROWSER_PROTOCOL_VERSION) {
      this.identityProtocolError =
        `Extension protocol v${identity.protocolVersion || '?'} does not match ` +
        `CLI protocol v${BROWSER_PROTOCOL_VERSION}. Rebuild/reload the OpenClaude in Chrome extension.`
      this.logger.warn(`[Browser bridge] ${this.identityProtocolError}`)
    } else if (!isExtensionVersionCompatible(identity.extensionVersion)) {
      this.identityProtocolError =
        `Extension version v${identity.extensionVersion || 'unknown'} is older than ` +
        `required v${OPENCLAUDE_CHROME_MIN_EXTENSION_VERSION}. ` +
        `Update/reload the OpenClaude in Chrome extension (run npm run build:extension or reload the unpacked extension).`
      this.logger.warn(`[Browser bridge] ${this.identityProtocolError}`)
    }
    this.identity = identity
    const waiters = this.identityWaiters
    this.identityWaiters = []
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(identity)
    }
  }

  private handleUploadAck(record: Record<string, unknown>): void {
    const uploadId = record.uploadId
    const index = record.index
    if (typeof uploadId !== 'string' || typeof index !== 'number') return
    const map = this.uploadAckWaiters.get(uploadId)
    const waiter = map?.get(index)
    if (!waiter) return
    map!.delete(index)
    if (map!.size === 0) this.uploadAckWaiters.delete(uploadId)
    clearTimeout(waiter.timer)
    waiter.resolve()
  }

  private handleUploadResult(record: Record<string, unknown>): void {
    const uploadId = record.uploadId
    if (typeof uploadId !== 'string') return
    const waiter = this.uploadResultWaiters.get(uploadId)
    if (!waiter) return
    this.uploadResultWaiters.delete(uploadId)
    clearTimeout(waiter.timer)
    waiter.resolve({
      ok: record.ok === true,
      ...(typeof record.error === 'string' && { error: record.error }),
      ...(typeof record.size === 'number' && { size: record.size }),
      ...(typeof record.sha256 === 'string' && { sha256: record.sha256 }),
    })
  }

  private onMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const record = message as Record<string, unknown>
    if (record.type === 'identity') {
      this.handleIdentity(record)
      return
    }
    if (record.type === 'permission_request') {
      const request = parsePermissionRequest(record)
      if (request) this.permissionRequestHandler?.(request)
      return
    }
    if (record.type === 'upload_ack') {
      this.handleUploadAck(record)
      return
    }
    if (record.type === 'upload_result') {
      this.handleUploadResult(record)
      return
    }
    if (record.type === 'session_state') {
      const state = parseSessionState(record)
      if (state) {
        this.sessionState = state
        const waiters = this.sessionStateWaiters
        this.sessionStateWaiters = []
        for (const waiter of waiters) {
          clearTimeout(waiter.timer)
          waiter.resolve(state)
        }
      }
      return
    }
    if (record.type === 'error') {
      const requestId = record.requestId
      if (typeof requestId === 'number') {
        const pending = this.pending.get(requestId)
        if (pending) {
          this.pending.delete(requestId)
          clearTimeout(pending.timer)
          pending.reject(
            new Error(
              typeof record.error === 'string'
                ? record.error
                : 'Browser extension error',
            ),
          )
          return
        }
      }
      this.logger.warn(
        `[Browser bridge] extension error: ${
          typeof record.error === 'string' ? record.error : 'unknown error'
        }`,
      )
      return
    }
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

  private rejectUploadWaiters(uploadId: string, error: Error): void {
    const ackMap = this.uploadAckWaiters.get(uploadId)
    if (ackMap) {
      for (const waiter of ackMap.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(error)
      }
      this.uploadAckWaiters.delete(uploadId)
    }
    const resultWaiter = this.uploadResultWaiters.get(uploadId)
    if (resultWaiter) {
      clearTimeout(resultWaiter.timer)
      resultWaiter.reject(error)
      this.uploadResultWaiters.delete(uploadId)
    }
  }

  private onDisconnect(reason: string): void {
    this.socket = null
    this.buffer = Buffer.alloc(0)
    this.identity = null
    this.sessionState = null
    this.identityChecked = false
    this.identityProtocolError = null
    const error = new Error(`Browser bridge disconnected: ${reason}`)
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
    const waiters = this.identityWaiters
    this.identityWaiters = []
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    const stateWaiters = this.sessionStateWaiters
    this.sessionStateWaiters = []
    for (const waiter of stateWaiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    for (const uploadId of new Set([
      ...this.uploadAckWaiters.keys(),
      ...this.uploadResultWaiters.keys(),
    ])) {
      this.rejectUploadWaiters(uploadId, error)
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

  private async sendControl(message: Record<string, unknown>): Promise<void> {
    if (!(await this.ensureConnected())) {
      throw new Error('BROWSER_DISCONNECTED')
    }
    await this.checkProtocol()
    this.socket!.write(encodeFrame(message))
  }

  async respondToPermission(
    requestId: number,
    decision: PermissionDecision,
  ): Promise<void> {
    await this.sendControl({
      type: 'permission_response',
      requestId,
      decision,
    })
  }

  private waitForUploadAck(
    uploadId: string,
    index: number,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const map = this.uploadAckWaiters.get(uploadId)
        map?.delete(index)
        if (map?.size === 0) this.uploadAckWaiters.delete(uploadId)
        reject(new Error(`Upload chunk ${index} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      let map = this.uploadAckWaiters.get(uploadId)
      if (!map) {
        map = new Map<number, UploadAckWaiter>()
        this.uploadAckWaiters.set(uploadId, map)
      }
      map.set(index, { resolve, reject, timer })
    })
  }

  private waitForUploadResult(
    uploadId: string,
    timeoutMs: number,
  ): Promise<UploadResult> {
    return new Promise<UploadResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.uploadResultWaiters.delete(uploadId)
        reject(new Error(`Upload ${uploadId} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.uploadResultWaiters.set(uploadId, { resolve, reject, timer })
    })
  }

  async uploadBlob(options: {
    data: Buffer
    name: string
    mime?: string
    sha256?: string
    uploadId?: string
    timeoutMs?: number
  }): Promise<{ uploadId: string; result: UploadResult }> {
    if (options.data.length > MAX_UPLOAD_SIZE) {
      throw new Error(`Upload exceeds the ${MAX_UPLOAD_SIZE}-byte limit`)
    }
    const uploadId =
      options.uploadId ?? `upload-${Date.now()}-${this.nextRequestId++}`
    const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS
    const chunks = splitUploadChunks(options.data)
    try {
      await this.sendControl({
        type: 'upload_begin',
        uploadId,
        size: options.data.length,
        name: options.name,
        ...(options.mime && { mime: options.mime }),
        ...(options.sha256 && { sha256: options.sha256 }),
      })
      for (let index = 0; index < chunks.length; index++) {
        const ack = this.waitForUploadAck(uploadId, index, timeoutMs)
        await this.sendControl({
          type: 'upload_chunk',
          uploadId,
          index,
          dataBase64: chunks[index],
        })
        await ack
      }
      const resultPromise = this.waitForUploadResult(uploadId, timeoutMs)
      await this.sendControl({ type: 'upload_complete', uploadId })
      const result = await resultPromise
      return { uploadId, result }
    } catch (error) {
      this.rejectUploadWaiters(uploadId, error as Error)
      throw error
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
    await this.checkProtocol()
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
