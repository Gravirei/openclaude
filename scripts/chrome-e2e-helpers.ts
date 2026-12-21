import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT } from '../src/utils/openClaudeInChrome/constants.js'

export const CHROME_E2E_EXTENSION_ID = OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT

export const CHROME_E2E_FIXTURE_PAGES = {
  index: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>OpenClaude Fixture</title>
</head>
<body>
  <h1>OpenClaude E2E Fixture</h1>
  <p id="fixture-marker">Fixture root page</p>
  <label for="name">Name field</label>
  <input id="name" name="name" aria-label="Name field" />
  <button id="click-button" type="button" aria-label="Click me">Click me</button>
  <div id="click-output">not clicked</div>
  <div id="shadow-host"></div>
  <iframe id="fixture-frame" title="Fixture Frame" src="/frame.html"></iframe>
  <label for="upload">Upload file</label>
  <input id="upload" type="file" aria-label="Upload file" />
  <div id="upload-status">no upload</div>
  <a id="second-link" href="/second.html">Second page</a>
  <script>
    console.log('fixture-console-message');
    fetch('/api/data', { headers: { Authorization: 'Bearer fixture-secret' } })
      .then(response => response.json())
      .then(data => { document.body.dataset.api = String(data.ok); })
      .catch(error => console.error('fixture-fetch-error', error));
    let clicks = 0;
    document.getElementById('click-button').addEventListener('click', () => {
      clicks += 1;
      document.getElementById('click-output').textContent = 'clicked ' + clicks;
    });
    const shadow = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    const shadowButton = document.createElement('button');
    shadowButton.id = 'shadow-button';
    shadowButton.textContent = 'Shadow Action';
    shadowButton.addEventListener('click', () => {
      document.getElementById('click-output').textContent = 'shadow clicked';
    });
    shadow.appendChild(shadowButton);
    document.getElementById('upload').addEventListener('change', event => {
      const file = event.target.files && event.target.files[0];
      document.getElementById('upload-status').textContent = file
        ? file.name + ':' + file.size
        : 'no upload';
    });
  </script>
</body>
</html>`,
  second: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>OpenClaude Fixture Second</title>
</head>
<body>
  <p id="fixture-marker">Fixture second page</p>
  <button id="second-button" type="button" aria-label="Second action">Second action</button>
</body>
</html>`,
  frame: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Fixture Frame</title></head>
<body>
  <p id="frame-marker">Frame content</p>
  <button id="frame-button" type="button" aria-label="Frame action">Frame action</button>
</body>
</html>`,
  api: JSON.stringify({ ok: true }),
} as const

export function getChromeE2EPage(
  path: string,
): { status: number; contentType: string; body: string } {
  if (path === '/' || path === '/index.html') {
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: CHROME_E2E_FIXTURE_PAGES.index,
    }
  }
  if (path === '/second.html') {
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: CHROME_E2E_FIXTURE_PAGES.second,
    }
  }
  if (path === '/frame.html') {
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: CHROME_E2E_FIXTURE_PAGES.frame,
    }
  }
  if (path === '/api/data') {
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: CHROME_E2E_FIXTURE_PAGES.api,
    }
  }
  return {
    status: 404,
    contentType: 'text/plain; charset=utf-8',
    body: 'Not found',
  }
}

export function getChromeE2EBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const explicit = env.OPENCLAUDE_CHROME_E2E_BINARY
  const candidates: string[] = []
  if (explicit) candidates.push(explicit)
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else if (platform === 'win32') {
    candidates.push(
      join(
        env.LOCALAPPDATA ?? '',
        'Google',
        'Chrome for Testing',
        'Application',
        'chrome.exe',
      ),
      join(
        env.PROGRAMFILES ?? 'C:\\Program Files',
        'Google',
        'Chrome',
        'Application',
        'chrome.exe',
      ),
      join(
        env.LOCALAPPDATA ?? '',
        'Microsoft',
        'Edge',
        'Application',
        'msedge.exe',
      ),
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome-for-testing',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
    )
  }
  const pathDirs = (env.PATH ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .filter(Boolean)
  const names =
    platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : [
          'google-chrome-for-testing',
          'google-chrome',
          'google-chrome-stable',
          'chromium',
          'chromium-browser',
          'microsoft-edge',
          'microsoft-edge-stable',
        ]
  for (const dir of pathDirs) {
    for (const name of names) {
      candidates.push(join(dir, name))
    }
  }
  return [...new Set(candidates)]
}

export function isLikelyBrandedChromePath(binaryPath: string): boolean {
  const basename = binaryPath.split(/[\\/]/).pop() ?? ''
  return /^(?:google-chrome(?:-stable|-beta|-unstable)?|Google Chrome|microsoft-edge(?:-stable|-beta)?|Microsoft Edge|msedge)(?:\.exe)?$/i.test(
    basename,
  )
}

export function findChromeE2EBinary(options: {
  explicit?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
} = {}): string | null {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const candidates = getChromeE2EBinaryCandidates(
    options.platform ?? process.platform,
    options.explicit
      ? { ...env, OPENCLAUDE_CHROME_E2E_BINARY: options.explicit }
      : env,
  )
  return candidates.find(candidate => candidate && exists(candidate)) ?? null
}

export function buildChromeLaunchArgs(options: {
  userDataDir: string
  extensionDir: string
  fixtureUrl: string
  headless?: boolean
  noSandbox?: boolean
  remoteDebuggingPort?: number
}): string[] {
  return [
    `--user-data-dir=${options.userDataDir}`,
    `--load-extension=${options.extensionDir}`,
    `--disable-extensions-except=${options.extensionDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1280,900',
    `--remote-debugging-port=${options.remoteDebuggingPort ?? 0}`,
    '--remote-allow-origins=*',
    ...(options.headless ? ['--headless=new'] : []),
    ...(options.noSandbox ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    options.fixtureUrl,
  ]
}

export function buildNativeHostManifest(options: {
  wrapperPath: string
  extensionId?: string
}): {
  name: string
  description: string
  path: string
  type: 'stdio'
  allowed_origins: string[]
} {
  const extensionId = options.extensionId ?? CHROME_E2E_EXTENSION_ID
  return {
    name: 'com.openclaude.browser_extension',
    description: 'OpenClaude in Chrome Native Host',
    path: options.wrapperPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }
}

/**
 * Native-messaging manifest directories Chromium-based browsers consult.
 * Includes Chrome for Testing locations in addition to the stable/beta paths
 * written by setup.ts.
 */
export function getChromeE2ENativeHostDirs(
  home: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support')
    return [
      join(base, 'Google', 'Chrome', 'NativeMessagingHosts'),
      join(base, 'Google', 'Chrome for Testing', 'NativeMessagingHosts'),
      join(base, 'Chromium', 'NativeMessagingHosts'),
      join(base, 'Microsoft Edge', 'NativeMessagingHosts'),
      join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
    ]
  }
  const base = join(home, '.config')
  return [
    join(base, 'google-chrome', 'NativeMessagingHosts'),
    join(base, 'google-chrome-for-testing', 'NativeMessagingHosts'),
    join(base, 'chrome', 'NativeMessagingHosts'),
    join(base, 'chromium', 'NativeMessagingHosts'),
    join(base, 'microsoft-edge', 'NativeMessagingHosts'),
    join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
  ]
}

export function parseDevToolsActivePort(
  contents: string,
): { port: number; browserPath: string } | null {
  const lines = contents
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length < 2) return null
  const port = Number(lines[0])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  if (!lines[1]!.startsWith('/devtools/browser/')) return null
  return { port, browserPath: lines[1]! }
}

export function selectExtensionServiceWorkerTarget(
  targets: unknown,
  extensionId: string = CHROME_E2E_EXTENSION_ID,
): { id?: string; url?: string; webSocketDebuggerUrl?: string } | null {
  if (!Array.isArray(targets)) return null
  const prefix = `chrome-extension://${extensionId}/`
  for (const target of targets) {
    if (!target || typeof target !== 'object') continue
    const record = target as Record<string, unknown>
    if (
      record.type === 'service_worker' &&
      typeof record.url === 'string' &&
      record.url.startsWith(prefix) &&
      typeof record.webSocketDebuggerUrl === 'string'
    ) {
      return {
        id: typeof record.id === 'string' ? record.id : undefined,
        url: record.url,
        webSocketDebuggerUrl: record.webSocketDebuggerUrl,
      }
    }
  }
  return null
}

export function extractRefForText(
  text: string,
  needle: string,
): string | null {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`\\[(e\\d+)\\][^\\n]*${escaped}`, 'i')
  const match = pattern.exec(text)
  return match?.[1] ?? null
}
