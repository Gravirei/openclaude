import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  PermissionDecision,
  PermissionRequestPayload,
} from '../utils/openClaudeInChrome/browser/types.js'
import { registerOpenClaudeInChromePermissionHandler } from '../utils/openClaudeInChrome/permissionBroker.js'

const PERMISSION_DIALOG_TIMEOUT_MS = 60_000

type PendingChromePermission = {
  id: number
  request: PermissionRequestPayload
  resolve: (decision: PermissionDecision) => void
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

function settle(
  entry: PendingChromePermission,
  decision: PermissionDecision,
): void {
  if (entry.settled) return
  entry.settled = true
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  entry.resolve(decision)
}

/**
 * Bridges extension permission_request events to the REPL dialog queue.
 */
export function useChromeSitePermissionRequests(): {
  pending: PermissionRequestPayload | null
  respond: (decision: PermissionDecision) => void
} {
  const [queue, setQueue] = useState<PendingChromePermission[]>([])
  const queueRef = useRef<PendingChromePermission[]>([])
  const nextIdRef = useRef(1)

  useEffect(() => {
    const unregister = registerOpenClaudeInChromePermissionHandler(
      request =>
        new Promise<PermissionDecision>(resolve => {
          const entry: PendingChromePermission = {
            id: nextIdRef.current++,
            request,
            resolve,
            timer: null,
            settled: false,
          }
          entry.timer = setTimeout(() => {
            const remaining = queueRef.current.filter(item => item.id !== entry.id)
            queueRef.current = remaining
            setQueue(remaining)
            settle(entry, 'deny')
          }, PERMISSION_DIALOG_TIMEOUT_MS)
          const next = [...queueRef.current, entry]
          queueRef.current = next
          setQueue(next)
        }),
    )
    return () => {
      unregister()
      const pending = queueRef.current
      queueRef.current = []
      for (const entry of pending) settle(entry, 'deny')
    }
  }, [])

  const respond = useCallback((decision: PermissionDecision) => {
    const [first, ...rest] = queueRef.current
    if (!first) return
    queueRef.current = rest
    setQueue(rest)
    settle(first, decision)
  }, [])

  return {
    pending: queue[0]?.request ?? null,
    respond,
  }
}
