import React, { useRef } from 'react'
import { Box, Text } from '../ink.js'
import { saveGlobalConfig } from '../utils/config.js'
import { Select } from './CustomSelect/select.js'
import { Dialog } from './design-system/Dialog.js'

type Props = {
  onDone(enable: boolean): void
}

const OPTIONS = [
  { label: 'Yes, use my browser', value: 'yes' },
  { label: 'No, keep off', value: 'no' },
]

export function OpenClaudeInChromeStartupPrompt({ onDone }: Props): React.ReactNode {
  const doneRef = useRef(onDone)
  doneRef.current = onDone

  const handleChoice = (value: unknown): void => {
    const enable = value === 'yes'
    saveGlobalConfig(current => ({
      ...current,
      openClaudeInChromeDefaultEnabled: enable,
    }))
    doneRef.current(enable)
  }

  return (
    <Dialog
      title="OpenClaude in Chrome extension detected"
      onCancel={() => handleChoice('no')}
      color="chromeYellow"
    >
      <Box flexDirection="column" gap={1}>
        <Text>
          OpenClaude can control Chrome through the detected OpenClaude in Chrome
          extension. Browser access still goes through site permission prompts
          and can be overridden with --chrome or --no-chrome.
        </Text>
        <Select
          options={OPTIONS}
          onChange={handleChoice}
          onCancel={() => handleChoice('no')}
          hideIndexes={true}
        />
      </Box>
    </Dialog>
  )
}
