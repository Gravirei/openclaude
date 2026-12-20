import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { useEffect, useRef } from 'react'
import { z } from 'zod/v4'
import { callIdeRpc } from '../services/mcp/client.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
} from '../services/mcp/types.js'
import type { PermissionMode } from '../types/permissions.js'
import {
  OPENCLAUDE_IN_CHROME_MCP_SERVER_NAME,
  isTrackedOpenClaudeInChromeTabId,
} from '../utils/openClaudeInChrome/common.js'
import { lazySchema } from '../utils/lazySchema.js'
import { logError } from '../utils/log.js'
import { enqueuePendingNotification } from '../utils/messageQueueManager.js'

// JSON-RPC notification sent by the OpenClaude in Chrome extension popup.
const browserPromptNotificationSchema = lazySchema(() =>
  z.object({
    method: z.literal('notifications/message'),
    params: z.object({
      prompt: z.string(),
      image: z
        .object({
          type: z.literal('base64'),
          media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
          data: z.string(),
        })
        .optional(),
      tabId: z.number().optional(),
    }),
  }),
)

export type OpenClaudeInChromePermissionMode =
  | 'ask'
  | 'follow_a_plan'
  | 'skip_site_check'
  | 'skip_all_permission_checks'

export function getOpenClaudeInChromePermissionMode(
  toolPermissionMode: PermissionMode,
): OpenClaudeInChromePermissionMode {
  switch (toolPermissionMode) {
    case 'fullAccess':
    case 'bypassPermissions':
      return 'skip_all_permission_checks'
    case 'plan':
      return 'follow_a_plan'
    case 'auto':
      return 'skip_site_check'
    default:
      return 'ask'
  }
}

/**
 * Listens for prompt notifications from the OpenClaude Chrome extension,
 * enqueues them as user prompts, and syncs permission mode to the extension.
 */
export function usePromptsFromOpenClaudeInChrome(
  mcpClients: MCPServerConnection[],
  toolPermissionMode: PermissionMode,
): void {
  const mcpClientRef = useRef<ConnectedMCPServer | undefined>(undefined)

  useEffect(() => {
    const mcpClient = findBrowserClient(mcpClients)
    if (mcpClientRef.current !== mcpClient) {
      mcpClientRef.current = mcpClient
    }
    if (!mcpClient) return

    mcpClient.client.setNotificationHandler(
      browserPromptNotificationSchema(),
      notification => {
        if (mcpClientRef.current !== mcpClient) return
        const { tabId, prompt, image } = notification.params
        // Only accept prompts from tabs we have actually interacted with, so
        // an unrelated extension notification cannot inject a user prompt.
        if (typeof tabId !== 'number' || !isTrackedOpenClaudeInChromeTabId(tabId)) {
          return
        }
        try {
          if (image) {
            const contentBlocks: ContentBlockParam[] = [
              { type: 'text', text: prompt },
              {
                type: 'image',
                source: {
                  type: image.type,
                  media_type: image.media_type,
                  data: image.data,
                },
              },
            ]
            enqueuePendingNotification({ value: contentBlocks, mode: 'prompt' })
          } else {
            enqueuePendingNotification({ value: prompt, mode: 'prompt' })
          }
        } catch (error) {
          logError(error)
        }
      },
    )
  }, [mcpClients])

  useEffect(() => {
    const chromeClient = findBrowserClient(mcpClients)
    if (!chromeClient) return
    const chromeMode = getOpenClaudeInChromePermissionMode(toolPermissionMode)
    void callIdeRpc(
      'set_permission_mode',
      { mode: chromeMode },
      chromeClient,
    )
  }, [mcpClients, toolPermissionMode])
}

function findBrowserClient(
  clients: MCPServerConnection[],
): ConnectedMCPServer | undefined {
  return clients.find(
    (client): client is ConnectedMCPServer =>
      client.type === 'connected' &&
      client.name === OPENCLAUDE_IN_CHROME_MCP_SERVER_NAME,
  )
}
