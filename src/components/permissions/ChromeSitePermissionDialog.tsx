import React, { useMemo } from 'react'
import { Box, Text } from '../../ink.js'
import type {
  PermissionDecision,
  PermissionRequestPayload,
} from '../../utils/openClaudeInChrome/browser/types.js'
import { buildChromePermissionDialogModel } from '../../utils/openClaudeInChrome/permissionPrompt.js'
import { Select } from '../CustomSelect/select.js'
import { PermissionDialog } from './PermissionDialog.js'

type Props = {
  request: PermissionRequestPayload
  onResponse: (decision: PermissionDecision) => void
}

export function ChromeSitePermissionDialog({
  request,
  onResponse,
}: Props): React.ReactNode {
  const model = useMemo(
    () => buildChromePermissionDialogModel(request),
    [request],
  )

  return (
    <PermissionDialog title={model.title} subtitle={model.subtitle}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>
          Origin: <Text bold>{model.originLabel}</Text>
        </Text>
        {model.actionSummary ? (
          <Text dimColor>{model.actionSummary}</Text>
        ) : null}
        {model.warnings.map(warning => (
          <Box key={warning} marginTop={1}>
            <Text color="warning">{warning}</Text>
          </Box>
        ))}
        <Box marginTop={1}>
          <Select
            options={model.options}
            onChange={value =>
              onResponse(value as PermissionDecision)
            }
            onCancel={() => onResponse('deny')}
          />
        </Box>
      </Box>
    </PermissionDialog>
  )
}
