import React, { useEffect, useRef, useState } from 'react'
import { Box, Link, Text } from '../ink.js'
import { saveGlobalConfig } from '../utils/config.js'
import { openInChrome } from '../utils/openClaudeInChrome/common.js'
import { OPENCLAUDE_CHROME_EXTENSION_README_URL } from '../utils/openClaudeInChrome/constants.js'
import { isChromeExtensionInstalled } from '../utils/openClaudeInChrome/setup.js'
import { Select } from './CustomSelect/select.js'
import { Dialog } from './design-system/Dialog.js'

type Props = {
  onDone(): void
}

type Choice = 'install' | 'later' | 'never'

const POLL_INTERVAL_MS = 1500

const OPTIONS = [
  { label: 'Install extension (open instructions)', value: 'install' },
  { label: 'Not now', value: 'later' },
  { label: "Don't ask again", value: 'never' },
]

export function OpenClaudeInChromeInstallPrompt({ onDone }: Props): React.ReactNode {
  const [installed, setInstalled] = useState(false)
  const doneRef = useRef(onDone)
  doneRef.current = onDone

  useEffect(() => {
    let active = true
    let completed = false
    const check = async (): Promise<void> => {
      if (completed) return
      const detected = await isChromeExtensionInstalled().catch(() => false)
      if (!active || completed) return
      setInstalled(detected)
      if (detected) {
        completed = true
        doneRef.current()
      }
    }
    void check()
    const timer = setInterval(() => {
      void check()
    }, POLL_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  const handleChoice = async (value: unknown): Promise<void> => {
    const choice = value as Choice
    if (choice === 'install') {
      await openInChrome(OPENCLAUDE_CHROME_EXTENSION_README_URL).catch(
        () => false,
      )
      return
    }
    if (choice === 'never') {
      saveGlobalConfig(current => ({
        ...current,
        openClaudeInChromeInstallPromptDismissed: true,
      }))
    }
    doneRef.current()
  }

  return (
    <Dialog
      title="OpenClaude in Chrome extension not detected"
      onCancel={() => doneRef.current()}
      color="chromeYellow"
    >
      <Box flexDirection="column" gap={1}>
        <Text>
          OpenClaude in Chrome is enabled, but the OpenClaude extension was not
          detected in Chrome, Edge, or another Chromium profile.
        </Text>
        <Text dimColor>
          Install the unpacked extension or packaged build following{' '}
          <Link url={OPENCLAUDE_CHROME_EXTENSION_README_URL} />. This dialog
          continues automatically once the extension is detected.
        </Text>
        <Select
          options={OPTIONS}
          onChange={handleChoice}
          onCancel={() => doneRef.current()}
          hideIndexes={true}
          isDisabled={installed}
        />
      </Box>
    </Dialog>
  )
}
