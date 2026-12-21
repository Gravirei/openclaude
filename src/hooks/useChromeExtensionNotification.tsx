import { Text } from '../ink.js'
import { OPENCLAUDE_CHROME_EXTENSION_README_URL } from '../utils/openClaudeInChrome/constants.js'
import {
  isChromeExtensionInstalled,
  shouldEnableOpenClaudeInChrome,
} from '../utils/openClaudeInChrome/setup.js'
import { useStartupNotification } from './notifs/useStartupNotification.js'

const EXTENSION_URL = OPENCLAUDE_CHROME_EXTENSION_README_URL

function getChromeFlag(): boolean | undefined {
  if (process.argv.includes('--chrome')) return true
  if (process.argv.includes('--no-chrome')) return false
  return undefined
}

export function useChromeExtensionNotification(): void {
  useStartupNotification(checkExtension)
}

async function checkExtension() {
  const chromeFlag = getChromeFlag()
  if (!shouldEnableOpenClaudeInChrome(chromeFlag)) return null

  const installed = await isChromeExtensionInstalled()
  if (!installed) {
    return {
      key: 'openclaude-chrome-extension-not-detected',
      jsx: (
        <Text color="warning">
          OpenClaude in Chrome extension not detected · /chrome to reconfigure ·{' '}
          {EXTENSION_URL}
        </Text>
      ),
      priority: 'immediate' as const,
      timeoutMs: 4_000,
    }
  }

  if (chromeFlag === undefined) {
    return {
      key: 'openclaude-chrome-default-enabled',
      text: 'OpenClaude in Chrome enabled · /chrome',
      priority: 'low' as const,
    }
  }
  return null
}
