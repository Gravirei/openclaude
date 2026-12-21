import { describe, expect, test } from 'bun:test'
import {
  CHROME_E2E_EXTENSION_ID,
  buildChromeLaunchArgs,
  buildNativeHostManifest,
  extractRefForText,
  findChromeE2EBinary,
  getChromeE2ENativeHostDirs,
  getChromeE2EPage,
  isLikelyBrandedChromePath,
  parseDevToolsActivePort,
  selectExtensionServiceWorkerTarget,
} from './chrome-e2e-helpers.js'

describe('Chrome E2E helpers', () => {
  test('serves fixture pages with the controls the suite drives', () => {
    const index = getChromeE2EPage('/')
    expect(index.status).toBe(200)
    expect(index.body).toContain('Fixture root page')
    expect(index.body).toContain('Shadow Action')
    expect(index.body).toContain('attachShadow')
    expect(index.body).toContain('/frame.html')
    expect(index.body).toContain('type="file"')
    expect(index.body).toContain("console.log('fixture-console-message')")
    expect(index.body).toContain("fetch('/api/data'")
    expect(index.body).toContain('/second.html')
    expect(getChromeE2EPage('/frame.html').body).toContain('Frame content')
    expect(getChromeE2EPage('/second.html').body).toContain(
      'Fixture second page',
    )
    expect(JSON.parse(getChromeE2EPage('/api/data').body)).toEqual({
      ok: true,
    })
    expect(getChromeE2EPage('/missing')).toEqual({
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      body: 'Not found',
    })
  })

  test('resolves Chrome binaries from explicit, platform, and PATH candidates', () => {
    expect(
      findChromeE2EBinary({
        explicit: '/custom/chrome',
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        exists: path => path === '/custom/chrome',
      }),
    ).toBe('/custom/chrome')
    expect(
      findChromeE2EBinary({
        platform: 'linux',
        env: { PATH: '/opt/chromium/bin' },
        exists: path => path === '/opt/chromium/bin/chromium',
      }),
    ).toBe('/opt/chromium/bin/chromium')
    expect(
      findChromeE2EBinary({
        platform: 'darwin',
        env: { PATH: '' },
        exists: path =>
          path === '/Applications/Chromium.app/Contents/MacOS/Chromium',
      }),
    ).toBe('/Applications/Chromium.app/Contents/MacOS/Chromium')
    expect(
      findChromeE2EBinary({
        platform: 'linux',
        env: { PATH: '/nonexistent' },
        exists: () => false,
      }),
    ).toBeNull()
  })

  test('identifies branded browsers that reject --load-extension', () => {
    expect(isLikelyBrandedChromePath('/usr/bin/google-chrome-stable')).toBe(true)
    expect(isLikelyBrandedChromePath('/usr/bin/microsoft-edge')).toBe(true)
    expect(isLikelyBrandedChromePath('/usr/bin/microsoft-edge-stable')).toBe(true)
    expect(
      isLikelyBrandedChromePath(
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ),
    ).toBe(true)
    expect(
      isLikelyBrandedChromePath(
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ),
    ).toBe(true)
    expect(
      isLikelyBrandedChromePath(
        '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      ),
    ).toBe(false)
    expect(isLikelyBrandedChromePath('/tmp/cft/chrome-linux64/chrome')).toBe(false)
    expect(isLikelyBrandedChromePath('/usr/bin/chromium')).toBe(false)
  })

  test('builds launch args that load the unpacked extension and fixture page', () => {
    const args = buildChromeLaunchArgs({
      userDataDir: '/tmp/profile',
      extensionDir: '/repo/extension/openclaude-chrome',
      fixtureUrl: 'http://127.0.0.1:4321/',
      headless: true,
      noSandbox: true,
      remoteDebuggingPort: 9333,
    })
    expect(args).toContain('--user-data-dir=/tmp/profile')
    expect(args).toContain(
      '--load-extension=/repo/extension/openclaude-chrome',
    )
    expect(args).toContain(
      '--disable-extensions-except=/repo/extension/openclaude-chrome',
    )
    expect(args).toContain('--headless=new')
    expect(args).toContain('--no-sandbox')
    expect(args).toContain('--remote-debugging-port=9333')
    expect(args.at(-1)).toBe('http://127.0.0.1:4321/')
    expect(args.join(' ')).not.toContain('--disable-extensions ')
  })

  test('builds a native-host manifest for the pinned extension ID', () => {
    expect(
      buildNativeHostManifest({ wrapperPath: '/tmp/wrapper' }),
    ).toEqual({
      name: 'com.openclaude.browser_extension',
      description: 'OpenClaude in Chrome Native Host',
      path: '/tmp/wrapper',
      type: 'stdio',
      allowed_origins: [
        `chrome-extension://${CHROME_E2E_EXTENSION_ID}/`,
      ],
    })
    expect(
      buildNativeHostManifest({
        wrapperPath: '/tmp/wrapper',
        extensionId: 'custom-id',
      }).allowed_origins,
    ).toEqual(['chrome-extension://custom-id/'])
    expect(getChromeE2ENativeHostDirs('/home/test', 'linux')).toContain(
      '/home/test/.config/google-chrome-for-testing/NativeMessagingHosts',
    )
    expect(getChromeE2ENativeHostDirs('/home/test', 'darwin')).toContain(
      '/home/test/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts',
    )
  })

  test('parses DevToolsActivePort and selects the extension service worker', () => {
    expect(
      parseDevToolsActivePort('9222\n/devtools/browser/abc-123\n'),
    ).toEqual({ port: 9222, browserPath: '/devtools/browser/abc-123' })
    expect(parseDevToolsActivePort('not-a-port\n/devtools/browser/abc')).toBeNull()
    expect(parseDevToolsActivePort('9222\n/browser/abc')).toBeNull()
    expect(
      selectExtensionServiceWorkerTarget(
        [
          { type: 'page', url: 'http://127.0.0.1/' },
          {
            type: 'service_worker',
            url: `chrome-extension://${CHROME_E2E_EXTENSION_ID}/background.js`,
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
          },
        ],
        CHROME_E2E_EXTENSION_ID,
      ),
    ).toEqual({
      id: undefined,
      url: `chrome-extension://${CHROME_E2E_EXTENSION_ID}/background.js`,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    })
    expect(
      selectExtensionServiceWorkerTarget([], CHROME_E2E_EXTENSION_ID),
    ).toBeNull()
  })

  test('extracts element refs for labels in page snapshots', () => {
    const snapshot = [
      'root [e1] RootWebArea "OpenClaude Fixture"',
      '  [e2] textbox "Name field"',
      '  [e3] button "Click me"',
      '  [e4] button "Shadow Action"',
    ].join('\n')
    expect(extractRefForText(snapshot, 'Name field')).toBe('e2')
    expect(extractRefForText(snapshot, 'Click me')).toBe('e3')
    expect(extractRefForText(snapshot, 'Missing')).toBeNull()
  })
})
