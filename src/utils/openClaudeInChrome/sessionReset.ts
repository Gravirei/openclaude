import { createConnection } from 'node:net'
import { encodeFrame } from './browser/protocol.js'
import { getAllSocketPaths, getSecureSocketPath } from './common.js'

export function sendSessionResetToPath(
  path: string,
  timeoutMs = 400,
): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const socket = createConnection(path)
    const timer = setTimeout(() => {
      socket.destroy()
      finish(false)
    }, timeoutMs)
    socket.once('connect', () => {
      try {
        socket.write(encodeFrame({ type: 'session_reset' }))
        finish(true)
      } catch {
        finish(false)
      }
      socket.end()
    })
    socket.once('error', () => {
      socket.destroy()
      finish(false)
    })
  })
}

/**
 * Sends the extension's session_reset control message to any connected native
 * host so session-owned tabs/group are cleaned up on CLI /clear.
 */
export async function sendOpenClaudeInChromeSessionReset(): Promise<number> {
  const paths = [
    ...new Set([getSecureSocketPath(), ...getAllSocketPaths()]),
  ].filter(Boolean)
  const results = await Promise.all(
    paths.map(path => sendSessionResetToPath(path).catch(() => false)),
  )
  return results.filter(Boolean).length
}
