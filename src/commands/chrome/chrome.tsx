import React, { useState } from 'react';
import { type OptionWithDescription, Select } from '../../components/CustomSelect/select.js';
import { Dialog } from '../../components/design-system/Dialog.js';
import { Box, Text } from '../../ink.js';
import { openInChrome } from '../../utils/openClaudeInChrome/common.js';
import { getSelectedBrowser, summarizeSessionState } from '../../utils/openClaudeInChrome/chromeStatus.js';
import { listConnectedBrowsers, reconnectOpenClaudeInChrome, selectConnectedBrowser } from '../../utils/openClaudeInChrome/browsers.js';
import type { BrowserInfo } from '../../utils/openClaudeInChrome/browser/types.js';
import { OPENCLAUDE_CHROME_EXTENSION_README_URL } from '../../utils/openClaudeInChrome/constants.js';
import { openOpenClaudeChromeExtensionPage } from '../../utils/openClaudeInChrome/extensionPage.js';
import { isChromeExtensionInstalled } from '../../utils/openClaudeInChrome/setup.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { env } from '../../utils/env.js';

type MenuAction =
  | 'install-extension'
  | 'reconnect'
  | 'manage-permissions'
  | 'open-status'
  | 'toggle-default';

type Props = {
  onDone: (result?: string) => void;
  isExtensionInstalled: boolean;
  configEnabled: boolean | undefined;
  isWSL: boolean;
  browsers?: BrowserInfo[];
  selectedDeviceId?: string;
};

function OpenClaudeInChromeMenu({
  onDone,
  isExtensionInstalled: initialInstalled,
  configEnabled,
  isWSL,
  browsers: initialBrowsers = [],
  selectedDeviceId: initialSelectedDeviceId,
}: Props) {
  const [installed, setInstalled] = useState(initialInstalled);
  const [enabledByDefault, setEnabledByDefault] = useState(configEnabled ?? false);
  const [browsers, setBrowsers] = useState(initialBrowsers);
  const [selectedDeviceId, setSelectedDeviceId] = useState(initialSelectedDeviceId);
  const [message, setMessage] = useState<string | null>(null);
  const [showInstallHint, setShowInstallHint] = useState(false);
  const [busy, setBusy] = useState(false);

  const selectedBrowser = getSelectedBrowser(browsers, selectedDeviceId);
  const grants = summarizeSessionState(selectedBrowser?.sessionState);
  const isConnected = browsers.length > 0;

  async function handleAction(action: string) {
    if (busy) return;
    if (action.startsWith('browser:')) {
      const deviceId = action.slice('browser:'.length);
      setBusy(true);
      try {
        await selectConnectedBrowser(deviceId);
        setSelectedDeviceId(deviceId);
        setBrowsers(await listConnectedBrowsers().catch(() => browsers));
        setMessage(`Selected browser ${deviceId.slice(0, 8)}`);
      } catch (error) {
        setMessage(`Failed to select browser: ${String((error as Error)?.message || error)}`);
      } finally {
        setBusy(false);
      }
      return;
    }
    switch (action as MenuAction) {
      case 'install-extension':
        setShowInstallHint(true);
        setMessage('Opening extension installation instructions…');
        await openInChrome(OPENCLAUDE_CHROME_EXTENSION_README_URL).catch(() => false);
        setMessage(
          'Install the extension in Chrome, then choose "Reconnect extension" here.',
        );
        void isChromeExtensionInstalled()
          .then(value => {
            setInstalled(value);
            if (value) setShowInstallHint(false);
          })
          .catch(() => {});
        return;
      case 'reconnect':
        setBusy(true);
        setMessage('Re-probing browser sockets and asking the extension to reconnect…');
        try {
          const result = await reconnectOpenClaudeInChrome();
          setBrowsers(result.browsers);
          setInstalled(result.extensionInstalled);
          setSelectedDeviceId(getGlobalConfig().openClaudeInChromeSelectedBrowserDeviceId);
          if (result.reconnectedHosts > 0) setShowInstallHint(false);
          const parts = [`Reconnected: ${result.browsers.length} browser(s) connected`];
          if (result.reconnectedHosts > 0) {
            parts.push(`triggered ${result.reconnectedHosts} host reconnect(s)`);
          }
          if (result.selectionCleared) {
            parts.push('cleared disconnected browser selection');
          }
          parts.push(
            result.extensionInstalled ? 'extension detected' : 'extension not detected',
          );
          setMessage(parts.join(' · '));
        } catch (error) {
          setMessage(`Reconnect failed: ${String((error as Error)?.message || error)}`);
        } finally {
          setBusy(false);
        }
        return;
      case 'manage-permissions':
        setMessage('Opening extension site permissions and shortcuts…');
        await openOpenClaudeChromeExtensionPage('options.html').catch(() => false);
        return;
      case 'open-status':
        setMessage('Opening extension connection status page…');
        await openOpenClaudeChromeExtensionPage('status.html').catch(() => false);
        return;
      case 'toggle-default': {
        const newValue = !enabledByDefault;
        saveGlobalConfig(current => ({
          ...current,
          openClaudeInChromeDefaultEnabled: newValue,
        }));
        setEnabledByDefault(newValue);
        setMessage(`Enabled by default: ${newValue ? 'Yes' : 'No'}`);
        return;
      }
      default:
        return;
    }
  }

  if (isWSL) {
    return (
      <Dialog title="OpenClaude in Chrome (Beta)" onCancel={() => onDone()} color="chromeYellow">
        <Box flexDirection="column" gap={1}>
          <Text color="error">
            OpenClaude in Chrome is not supported in WSL at this time.
          </Text>
          <Text dimColor>
            Run OpenClaude on a native Windows, macOS, or Linux host instead.
          </Text>
        </Box>
      </Dialog>
    );
  }

  const options: OptionWithDescription<string>[] = [];
  const requiresExtensionSuffix = installed ? '' : ' (requires extension)';
  if (!installed) {
    options.push({
      label: 'Install Chrome extension',
      value: 'install-extension',
    });
  }
  options.push(
    {
      label: (
        <>
          <Text>Manage permissions</Text>
          <Text dimColor={true}>{requiresExtensionSuffix}</Text>
        </>
      ),
      value: 'manage-permissions',
    },
    {
      label: (
        <>
          <Text>Reconnect extension</Text>
          <Text dimColor={true}>{requiresExtensionSuffix}</Text>
        </>
      ),
      value: 'reconnect',
    },
    {
      label: 'Open connection status page',
      value: 'open-status',
    },
    {
      label: `Enabled by default: ${enabledByDefault ? 'Yes' : 'No'}`,
      value: 'toggle-default',
    },
  );

  const browserOptions: OptionWithDescription<string>[] = browsers.map(browser => ({
    label: (
      <Text>
        Browser: {browser.browser} ({browser.deviceId.slice(0, 8)})
        {selectedBrowser?.deviceId === browser.deviceId ? ' ✓' : ''}
      </Text>
    ),
    value: `browser:${browser.deviceId}`,
  }));

  return (
    <Dialog title="OpenClaude in Chrome (Beta)" onCancel={() => onDone()} color="chromeYellow">
      <Box flexDirection="column" gap={1}>
        <Text>
          OpenClaude in Chrome works with the OpenClaude extension to let you control
          your browser directly from OpenClaude. Navigate websites, fill forms,
          capture screenshots, record GIFs, and debug with console logs and network
          requests.
        </Text>
        <Box flexDirection="column">
          <Text>
            Status:{' '}
            {isConnected ? (
              <Text color="success">Connected</Text>
            ) : (
              <Text color="inactive">Not connected</Text>
            )}
          </Text>
          <Text>
            Extension:{' '}
            {installed ? (
              <Text color="success">Detected</Text>
            ) : (
              <Text color="warning">Not detected</Text>
            )}
          </Text>
          <Text>
            Connected browsers: {browsers.length}
            {browsers.length > 0
              ? ` (${browsers
                  .map(browser => `${browser.browser}:${browser.deviceId.slice(0, 8)}`)
                  .join(', ')})`
              : ''}
          </Text>
          <Text>
            Selected browser:{' '}
            {selectedBrowser
              ? `${selectedBrowser.browser} (${selectedBrowser.deviceId.slice(0, 8)})`
              : selectedDeviceId
                ? `${selectedDeviceId.slice(0, 8)} (not connected)`
                : 'none'}
          </Text>
          <Text>Permission mode: {grants.permissionMode}</Text>
          <Text dimColor={true}>Session read grants: {grants.readGrants}</Text>
          <Text dimColor={true}>Session action grants: {grants.actionGrants}</Text>
          <Text dimColor={true}>Session denies: {grants.denies}</Text>
        </Box>
        <Select
          options={[...options, ...browserOptions]}
          onChange={handleAction}
          onCancel={() => onDone()}
          hideIndexes={true}
          isDisabled={busy}
        />
        {message ? <Text color="warning">{message}</Text> : null}
        {showInstallHint ? (
          <Text color="warning">
            Once installed, select "Reconnect extension" to connect.
          </Text>
        ) : null}
        <Text>
          <Text dimColor={true}>Usage: </Text>
          <Text>openclaude --chrome</Text>
          <Text dimColor={true}> or </Text>
          <Text>openclaude --no-chrome</Text>
          <Text dimColor={true}>
            {' '}
            · Permission mode is changed by the agent via set_permission_mode;
            site permissions are managed in extension options.
          </Text>
        </Text>
      </Box>
    </Dialog>
  );
}

export const call = async function (onDone: (result?: string) => void): Promise<React.ReactNode> {
  const isExtensionInstalled = await isChromeExtensionInstalled();
  const config = getGlobalConfig();
  const isWSL = env.isWslEnvironment();
  const browsers = await listConnectedBrowsers().catch(() => []);
  return (
    <OpenClaudeInChromeMenu
      onDone={onDone}
      isExtensionInstalled={isExtensionInstalled}
      configEnabled={config.openClaudeInChromeDefaultEnabled}
      isWSL={isWSL}
      browsers={browsers}
      selectedDeviceId={config.openClaudeInChromeSelectedBrowserDeviceId}
    />
  );
};
