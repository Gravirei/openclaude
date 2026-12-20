import type { PermissionRequestPayload } from './browser/types.js'

export type ChromePermissionDialogOption = {
  label: string
  value:
    | 'allow_once'
    | 'allow_site_session'
    | 'allow_site_persistent'
    | 'deny'
}

export type ChromePermissionDialogModel = {
  title: string
  subtitle: string
  originLabel: string
  actionSummary?: string
  warnings: string[]
  oneTimeOnly: boolean
  options: ChromePermissionDialogOption[]
}

export function buildChromePermissionDialogModel(
  request: PermissionRequestPayload,
): ChromePermissionDialogModel {
  const risk = typeof request.risk === 'string' ? request.risk : ''
  const highRiskLabel = risk.startsWith('high-risk:')
    ? risk.slice('high-risk:'.length) || 'configured'
    : null
  const sensitive = risk === 'sensitive'
  const plan = risk === 'plan'
  const oneTimeOnly = Boolean(highRiskLabel || sensitive || plan)

  const warnings: string[] = []
  if (highRiskLabel) {
    warnings.push(
      `High-risk site (${highRiskLabel}): each action requires a fresh confirmation and is never saved.`,
    )
  }
  if (sensitive) {
    warnings.push(
      'Sensitive field: one-time confirmation is required and is never saved.',
    )
  }
  if (plan) {
    warnings.push(
      'Plan mode asks for approval on GIF recording, new tabs, and session-tab creation.',
    )
  }

  const options: ChromePermissionDialogOption[] = [
    { label: 'Allow this action', value: 'allow_once' },
  ]
  if (!oneTimeOnly) {
    options.push(
      {
        label: 'Always allow actions on this site (session)',
        value: 'allow_site_session',
      },
      {
        label: 'Always allow on this site (persistent)',
        value: 'allow_site_persistent',
      },
    )
  }
  options.push({ label: 'Decline', value: 'deny' })

  const categoryLabel =
    request.category === 'read' ? 'Site read access' : 'Interactive action'

  return {
    title: 'OpenClaude in Chrome permission',
    subtitle: `${categoryLabel} · ${request.toolName}`,
    originLabel: request.origin || 'this browser',
    ...(request.actionSummary && { actionSummary: request.actionSummary }),
    warnings,
    oneTimeOnly,
    options,
  }
}
