/**
 * Shared OpenClaude in Chrome config helpers for the VS Code extension.
 * Reads and updates the same global config file as the CLI so the
 * "enabled by default" switch and browser selection stay in sync.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_EXTENSION_ID = 'nalmapldajbieakehplbphdcbncecpin';
const EXTENSION_README_URL =
  'https://github.com/Twigpine/openclaude/blob/main/extension/openclaude-chrome/README.md';

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function resolveGlobalConfigPath(options = {}) {
  if (options.configPath) return options.configPath;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const configuredDir = env.OPENCLAUDE_CONFIG_DIR
    ? expandHome(String(env.OPENCLAUDE_CONFIG_DIR), home)
    : home;
  const legacyPath = path.join(configuredDir, '.config.json');
  const existsSync = options.existsSync || fs.existsSync;
  try {
    if (existsSync(legacyPath)) return legacyPath;
  } catch {
    // Fall back to the current config filename.
  }
  return path.join(configuredDir, '.openclaude.json');
}

function readGlobalConfig(options = {}) {
  const configPath = resolveGlobalConfigPath(options);
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Missing or malformed config behaves like an empty config.
  }
  return {};
}

function writeGlobalConfig(config, options = {}) {
  const configPath = resolveGlobalConfigPath(options);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

function updateGlobalConfig(updater, options = {}) {
  const current = readGlobalConfig(options);
  const next = updater(current) || current;
  writeGlobalConfig(next, options);
  return next;
}

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSY_ENV_VALUES = new Set(['0', 'false', 'no', 'off']);

function isEnvTruthy(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  const normalized = String(value).toLowerCase().trim();
  return TRUTHY_ENV_VALUES.has(normalized);
}

function isEnvDefinedFalsy(value) {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return !value;
  if (!value) return false;
  const normalized = String(value).toLowerCase().trim();
  return FALSY_ENV_VALUES.has(normalized);
}

/**
 * Mirrors the CLI precedence: --chrome (forced by @browser), env
 * OPENCLAUDE_ENABLE_CFC, then global config openClaudeInChromeDefaultEnabled.
 * Unrecognized/empty env values fall through to config like the CLI.
 */
function isChromeDefaultEnabled(options = {}) {
  const env = options.env || process.env;
  if (options.force === true) return true;
  const rawEnv = env.OPENCLAUDE_ENABLE_CFC;
  if (rawEnv !== undefined) {
    if (isEnvDefinedFalsy(rawEnv)) return false;
    if (isEnvTruthy(rawEnv)) return true;
  }
  const config = options.config || readGlobalConfig(options);
  return config.openClaudeInChromeDefaultEnabled === true;
}

function parseBrowserMention(text) {
  const raw = String(text ?? '');
  const match = /(^|\s)@browser(?::)?(?=\s|$)/i.exec(raw);
  if (!match) return { mentioned: false, text: raw };
  const before = raw.slice(0, match.index);
  const after = raw.slice(match.index + match[0].length);
  const cleaned = `${before}${match[1] || ''} ${after}`.replace(/\s+/g, ' ').trim();
  return { mentioned: true, text: cleaned || raw.trim() };
}

function getChromeExtensionId(options = {}) {
  const env = options.env || process.env;
  const config = options.config || readGlobalConfig(options);
  return env.OPENCLAUDE_CHROME_EXTENSION_ID || config.browserExtensionId || DEFAULT_EXTENSION_ID;
}

function getChromeExtensionPageUrl(page = 'status.html', options = {}) {
  const safePage = String(page).replace(/^\/+/, '');
  return `chrome-extension://${getChromeExtensionId(options)}/${safePage}`;
}

function summarizeChromeSessionState(state) {
  if (!state || typeof state !== 'object') {
    return 'Permission mode: ask · no session grants';
  }
  const grants = state.sessionGrants || {};
  const denies = state.sessionDenies || {};
  const read = Array.isArray(grants.read) && grants.read.length ? grants.read.join(', ') : 'none';
  const action = Array.isArray(grants.action) && grants.action.length ? grants.action.join(', ') : 'none';
  const denied = [
    ...(Array.isArray(denies.read) ? denies.read.map(origin => `${origin} (read)`) : []),
    ...(Array.isArray(denies.action) ? denies.action.map(origin => `${origin} (action)`) : []),
  ];
  return `Permission mode: ${state.permissionMode || 'ask'} · read grants: ${read} · action grants: ${action} · denies: ${denied.length ? denied.join(', ') : 'none'}`;
}

module.exports = {
  DEFAULT_EXTENSION_ID,
  EXTENSION_README_URL,
  resolveGlobalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
  updateGlobalConfig,
  isEnvDefinedFalsy,
  isEnvTruthy,
  isChromeDefaultEnabled,
  parseBrowserMention,
  getChromeExtensionId,
  getChromeExtensionPageUrl,
  summarizeChromeSessionState,
};
