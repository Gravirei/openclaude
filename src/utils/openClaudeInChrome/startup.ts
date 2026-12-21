import type { ScopedMcpServerConfig } from '../../services/mcp/types.js'
import {
  OPENCLAUDE_IN_CHROME_SKILL_HINT,
  OPENCLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER,
} from './prompt.js'
import type { setupOpenClaudeInChrome } from './setup.js'

type OpenClaudeInChromeSetupResult = ReturnType<typeof setupOpenClaudeInChrome>

export type OpenClaudeInChromeStartupMode = 'disabled' | 'explicit' | 'auto'

export const OPENCLAUDE_IN_CHROME_WSL_WARNING =
  'Warning: OpenClaude in Chrome is not supported in WSL at this time; ignoring --chrome.\n'

export function resolveOpenClaudeInChromePlatformGate({
  isWSL,
  chromeFlag,
}: {
  isWSL: boolean
  chromeFlag?: boolean
}): { supported: boolean; warning?: string } {
  if (!isWSL) return { supported: true }
  return {
    supported: false,
    ...(chromeFlag === true && { warning: OPENCLAUDE_IN_CHROME_WSL_WARNING }),
  }
}

export function resolveOpenClaudeInChromeStartupMode({
  explicitEnabled,
  autoEnabled,
  hasOpenClaudeInChromeAccess,
}: {
  explicitEnabled: boolean
  autoEnabled: boolean
  hasOpenClaudeInChromeAccess: boolean
}): OpenClaudeInChromeStartupMode {
  if (!hasOpenClaudeInChromeAccess) {
    return 'disabled'
  }
  if (explicitEnabled) {
    return 'explicit'
  }
  if (autoEnabled) {
    return 'auto'
  }
  return 'disabled'
}

export function mergeOpenClaudeInChromeStartupConfig({
  mode,
  setupResult,
  dynamicMcpConfig,
  appendSystemPrompt,
  hasWebBrowserTool,
}: {
  mode: Exclude<OpenClaudeInChromeStartupMode, 'disabled'>
  setupResult: OpenClaudeInChromeSetupResult
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>
  appendSystemPrompt?: string
  hasWebBrowserTool: boolean
}): {
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>
  allowedTools: string[]
  appendSystemPrompt?: string
} {
  const nextDynamicMcpConfig = {
    ...dynamicMcpConfig,
    ...setupResult.mcpConfig,
  }

  if (mode === 'explicit') {
    return {
      dynamicMcpConfig: nextDynamicMcpConfig,
      allowedTools: setupResult.allowedTools,
      appendSystemPrompt: appendSystemPrompt
        ? `${setupResult.systemPrompt}\n\n${appendSystemPrompt}`
        : setupResult.systemPrompt,
    }
  }

  const hint = hasWebBrowserTool
    ? OPENCLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER
    : OPENCLAUDE_IN_CHROME_SKILL_HINT

  return {
    dynamicMcpConfig: nextDynamicMcpConfig,
    allowedTools: [],
    appendSystemPrompt: appendSystemPrompt
      ? `${appendSystemPrompt}\n\n${hint}`
      : hint,
  }
}
