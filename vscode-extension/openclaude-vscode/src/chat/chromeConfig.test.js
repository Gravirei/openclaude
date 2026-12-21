const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  parseBrowserMention,
  readGlobalConfig,
  updateGlobalConfig,
  isChromeDefaultEnabled,
  getChromeExtensionPageUrl,
  summarizeChromeSessionState,
} = require('./chromeConfig');

test('parseBrowserMention detects @browser tokens and strips them from the forwarded task', () => {
  assert.deepEqual(parseBrowserMention('open this page @browser'), {
    mentioned: true,
    text: 'open this page',
  });
  assert.deepEqual(parseBrowserMention('@browser: check the docs'), {
    mentioned: true,
    text: 'check the docs',
  });
  assert.deepEqual(parseBrowserMention('email me at foo@browser.test'), {
    mentioned: false,
    text: 'email me at foo@browser.test',
  });
  assert.deepEqual(parseBrowserMention('@browser'), {
    mentioned: true,
    text: '@browser',
  });
});

test('global config helpers read and update the CLI config file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaude-vscode-chrome-'));
  const configPath = path.join(dir, '.openclaude.json');
  try {
    assert.deepEqual(readGlobalConfig({ configPath }), {});
    updateGlobalConfig(
      current => ({
        ...current,
        openClaudeInChromeDefaultEnabled: true,
        openClaudeInChromeSelectedBrowserDeviceId: 'device-1',
      }),
      { configPath },
    );
    assert.deepEqual(readGlobalConfig({ configPath }), {
      openClaudeInChromeDefaultEnabled: true,
      openClaudeInChromeSelectedBrowserDeviceId: 'device-1',
    });
    updateGlobalConfig(
      current => ({ ...current, openClaudeInChromeDefaultEnabled: false }),
      { configPath },
    );
    assert.equal(
      readGlobalConfig({ configPath }).openClaudeInChromeDefaultEnabled,
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config path respects OPENCLAUDE_CONFIG_DIR and legacy .config.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaude-vscode-chrome-'));
  try {
    const env = { OPENCLAUDE_CONFIG_DIR: dir };
    assert.equal(
      readGlobalConfig({ env, home: '/unused' }).openClaudeInChromeDefaultEnabled,
      undefined,
    );
    fs.writeFileSync(
      path.join(dir, '.openclaude.json'),
      JSON.stringify({ openClaudeInChromeDefaultEnabled: true }),
    );
    assert.equal(
      readGlobalConfig({ env, home: '/unused' }).openClaudeInChromeDefaultEnabled,
      true,
    );
    fs.writeFileSync(
      path.join(dir, '.config.json'),
      JSON.stringify({ openClaudeInChromeDefaultEnabled: false }),
    );
    assert.equal(
      readGlobalConfig({ env, home: '/unused' }).openClaudeInChromeDefaultEnabled,
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isChromeDefaultEnabled mirrors CLI precedence', () => {
  assert.equal(
    isChromeDefaultEnabled({ force: true, env: { OPENCLAUDE_ENABLE_CFC: '0' } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: '0' }, config: { openClaudeInChromeDefaultEnabled: true } }),
    false,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: 'off' }, config: { openClaudeInChromeDefaultEnabled: true } }),
    false,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: '' }, config: { openClaudeInChromeDefaultEnabled: true } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: 'unknown' }, config: { openClaudeInChromeDefaultEnabled: true } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: 'unknown' }, config: { openClaudeInChromeDefaultEnabled: false } }),
    false,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: 'yes' }, config: { openClaudeInChromeDefaultEnabled: false } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: { OPENCLAUDE_ENABLE_CFC: '1' }, config: { openClaudeInChromeDefaultEnabled: false } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: {}, config: { openClaudeInChromeDefaultEnabled: true } }),
    true,
  );
  assert.equal(
    isChromeDefaultEnabled({ env: {}, config: {} }),
    false,
  );
});

test('extension page URLs use the pinned ID and summary formats grants', () => {
  assert.equal(
    getChromeExtensionPageUrl('status.html', { env: {}, config: {} }),
    'chrome-extension://nalmapldajbieakehplbphdcbncecpin/status.html',
  );
  assert.equal(
    getChromeExtensionPageUrl('/options.html', {
      env: { OPENCLAUDE_CHROME_EXTENSION_ID: 'custom-id' },
      config: {},
    }),
    'chrome-extension://custom-id/options.html',
  );
  assert.match(
    summarizeChromeSessionState({
      permissionMode: 'follow_a_plan',
      sessionGrants: { read: ['https://a.test'], action: [] },
      sessionDenies: { read: [], action: ['https://b.test'] },
    }),
    /follow_a_plan.*https:\/\/a\.test.*https:\/\/b\.test \(action\)/,
  );
});
