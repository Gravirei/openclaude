import type {
  PermissionDecision,
  PermissionRequestPayload,
} from './browser/types.js'

export type ChromePermissionHandler = (
  request: PermissionRequestPayload,
) => Promise<PermissionDecision> | PermissionDecision

let currentHandler: ChromePermissionHandler | null = null

/**
 * Registers the interactive CLI handler used for extension site-consent
 * prompts. The returned function removes the handler if it is still current.
 */
export function registerOpenClaudeInChromePermissionHandler(
  handler: ChromePermissionHandler,
): () => void {
  currentHandler = handler
  return () => {
    if (currentHandler === handler) currentHandler = null
  }
}

export function hasOpenClaudeInChromePermissionHandler(): boolean {
  return currentHandler !== null
}

/**
 * Requests a decision for an extension permission_request. Non-interactive
 * sessions (for example --print) have no registered handler and therefore
 * auto-deny unless the extension already has a persistent/session grant.
 */
export async function requestOpenClaudeInChromePermission(
  request: PermissionRequestPayload,
): Promise<PermissionDecision> {
  if (!currentHandler) return 'deny'
  try {
    const decision = await currentHandler(request)
    if (
      decision === 'allow_once' ||
      decision === 'allow_site_session' ||
      decision === 'allow_site_persistent' ||
      decision === 'deny' ||
      decision === 'deny_site_session'
    ) {
      return decision
    }
    return 'deny'
  } catch {
    return 'deny'
  }
}
