# OpenClaude in Chrome — verification and release reference

Companion to `openclaude-in-chrome-full-integration-plan.md` (M5). It records
what is automated, how to run it, the enforced limits, the platform/browser
matrix, and the release checklist.

## Test layers

### Unit tests

Run all Chrome-focused unit tests with:

```bash
bun run scripts/run-tests.ts --feature=UNATTENDED_RETRY --max-concurrency=1 \
  src/utils/openClaudeInChrome \
  src/cli/structuredIO.chromePermission.test.ts \
  scripts/chrome-e2e.test.ts \
  scripts/verify-clean-install.test.ts
```

Coverage by area:

| Area | Tests |
| --- | --- |
| Tool schemas / validation | `browser/tools.test.ts`, `browser/server*.test.ts` |
| CDP parsers, coordinates, AX refs, screenshots, console/network filters + header redaction | `browser/cdpHelpers.test.ts`, `browser/screenshot.test.ts`, `browser/backgroundM2.test.ts` |
| Policy engine + settings-source precedence | `policy.test.ts`, `securityConfig.test.ts`, `browser/backgroundM2.test.ts` |
| File-upload guards + chunk transfer | `browser/fileUpload.test.ts`, `browser/serverM2.test.ts`, `browser/backgroundM2.test.ts` |
| GIF encoder + recording limits | `browser/gifEncoder.test.ts`, `browser/backgroundM2.test.ts`, `browser/limits.test.ts` |
| Shortcuts store/replay + batch aggregation | `browser/steps.test.ts`, `browser/backgroundM2.test.ts` |
| Permission state machine, interactive relay, plan/ask/skip modes | `browser/backgroundM2.test.ts`, `browser/serverM3.test.ts`, `structuredIO.chromePermission.test.ts`, `permissionPrompt.test.ts` |
| Registry, handshake, protocol frames, chunking, version compatibility | `browser/protocol.test.ts`, `browser/registry.test.ts`, `browser/server.test.ts`, `extensionVersion.test.ts` |
| Config/startup gating, detection fixtures (Preferences/Secure Preferences/manifest layouts), packaging | `setup.test.ts`, `setupPortable.test.ts`, `startup.test.ts`, `buildExtension.test.ts`, `extensionPackaging.ts` |
| Area | Tests |
| --- | --- |
| Extension mock harness (committed, not ad-hoc) | `browser/backgroundM2.test.ts` (includes `javascript_tool` expression/statement/error paths) |
| Frame/upload/image/buffer/replay caps | `browser/limits.test.ts` |
| WSL platform gate and undefined startup states | `startup.test.ts`, `setup.test.ts` |

### Integration tests

- **Native host subprocess** (`chromeNativeHost.test.ts`): real
  `runChromeNativeHost` over the Unix socket with a fake-Chrome side on stdio;
  identity/session-state replay, requestId forwarding, multi-client permission
  routing, permission request → response round-trip, chunked upload
  begin/chunk/ack/complete/result, oversized chunk/upload rejection, reconnect
  control, last-client disconnect cleanup.
- **MCP server with fake extension host** (`browser/server*.test.ts`,
  `backgroundM2.test.ts`): tool list/calls, notifications, screenshots/save
  paths, browser listing/selection/cycling, file/upload_image/gif download
  chunks, permission broker allow/deny/timeouts, security policy propagation.
- **Packaging** (`buildExtension.test.ts`, `scripts/build-extension.ts`):
  manifest validation (MV3, pinned key), synced version, `node --check` on
  every extension script, deterministic extension ID, zip + checksum.
- **Clean install** (`scripts/verify-clean-install.ts`): installed CLI
  `--chrome --init-only` receipt/wrapper checks plus, on Linux/macOS, temp-HOME
  native-host manifest verification (pinned `allowed_origins`, wrapper target,
  all browser manifest dirs) and the
  `openClaudeInChromeNativeHostInstalled` config marker. Windows skips
  registration to avoid writing HKCU during verification.

### Real-browser E2E

```bash
bun run build:extension
# Linux CI / local:
xvfb-run -a bun run test:chrome-e2e
# or with a display already available:
bun run test:chrome-e2e
```

Requirements:

- A browser that still supports `--load-extension` (Chrome for Testing or
  Chromium; branded Chrome 137+ rejects the flag). Point the harness at it
  with `OPENCLAUDE_CHROME_E2E_BINARY`. If the auto-detected binary looks like
  branded Chrome/Edge, the harness skips unless that env var is set or
  `OPENCLAUDE_CHROME_E2E_ALLOW_BRANDED_CHROME=1`.
- A display (`DISPLAY` under Xvfb) or `OPENCLAUDE_CHROME_E2E_HEADLESS=1`
  (`--headless=new`, best effort; CI uses Xvfb).
- `OPENCLAUDE_CHROME_E2E_REQUIRED=1` makes a missing browser/display fail
  instead of skipping (workflow `chrome-e2e.yml` sets this).
- `OPENCLAUDE_CHROME_E2E_NO_SANDBOX=1` adds `--no-sandbox` (also automatic
  when running as root). `OPENCLAUDE_CHROME_E2E_KEEP_TMP=1` keeps the temp
  profile/screenshots for debugging.

The harness serves a local fixture site (no external network), writes an
isolated HOME/config dir with a native-host wrapper (running the real
`chromeNativeHost.ts` via Bun) and native-host manifests (pinned extension ID),
launches the browser with the unpacked extension, and runs the real local MCP
server in-process over an in-memory MCP transport. Scenarios:

1. Extension identity handshake and connected-browser listing.
2. Tabs: create, owned/session-group metadata, close owned tab.
3. Permissions: deny, allow-once (not persisted), allow-site-session,
   allow-site-persistent; the native-host process is then terminated so the
   extension reconnects with backoff (simulating a service-worker idle
   disconnect); session grants must clear while the persistent grant still
   applies.
4. Snapshots: accessibility tree with shadow DOM and same-origin iframe,
   `find` refs.
5. `form_input` plus trusted CDP click on regular and shadow-DOM buttons.
6. `navigate` goto/back/forward/reload and `get_page_text`.
7. Console and network capture against the fixture server (no secret header
   leak in output).
8. Screenshot with `save_path` (PNG bytes, 850k base64 cap).
9. `file_upload` through the chunked bridge and page change handler.
10. `browser_batch` aggregation and `update_plan`.
11. `gif_creator` start/add_frame/stop/export saved as GIF89a.
12. Shortcuts: seed via the service-worker DevTools target, `shortcuts_list`
    and `shortcuts_execute`.
13. Multi-browser: launch a second Chrome profile, list two devices,
    `select_browser` routing, close it and confirm registry cleanup.
14. Protocol/version mismatch: connect a simulated old-extension framed socket
    with the previous protocol/version, confirm the browser is marked
    incompatible, and tool calls return upgrade/reload guidance.
15. WSL and undefined startup states: assert the WSL platform gate rejects
    WSL with the explicit warning, and undefined config defaults to disabled
    while `--chrome`/`--no-chrome` override it.
16. Disconnect guidance after closing all browsers.

E2E expectations for extension/protocol versions are derived from the loaded
`manifest.json` and `BROWSER_PROTOCOL_VERSION` so release version bumps do not
break the suite. Mismatch/WSL checks use a simulated framed socket and the
platform-gate helper rather than launching a second browser build or a WSL
runtime.

## Performance and limits

| Limit | Value | Enforcement |
| --- | --- | --- |
| Native-message / socket frame | 1 MB (encoded body) | `protocol.ts` encode/decode, native host framing |
| Upload total | 10 MB | protocol split/upload, native host begin check, extension upload start |
| Upload chunk | 512 KB raw decoded | protocol split, native host chunk check, extension chunk handler |
| Completed upload/download cache | last 5 entries each | extension background |
| Screenshot payload | 850,000 base64 chars | extension capture/zoom cap + CDP capture; server saves image content |
| Console buffer | 1,000 entries per tab | CDP manager ring buffer; default output limit 200 |
| Network buffer | 1,000 entries per tab | CDP manager ring buffer; default output limit 100 |
| AX snapshot refs | 400 max (350 candidate tasks) | CDP manager |
| Tool text blocks | 200,000 chars per value | CDP manager truncation |
| GIF recording | 100 frames / 60 s / 64 MB RGBA | extension `appendGifFrame` |
| GIF/video download chunks | 512 KB chunks, metadata capped at 400 chunks in server | extension download store + server export |
| Batch / shortcut replay | 25 steps; 4 images; 500,000 image chars; 150,000 text chars | `steps.js` replay + extension handlers |
| Permission prompt timeout | 60 s extension / 60 s default CLI control request | extension `requestExtensionPermission`, `StructuredIO.requestChromePermission` |
| Tool call timeout | 120 s default | `BrowserBridgeClient.call` |
| Upload result timeout | 30 s per control step | `BrowserBridgeClient.uploadBlob` |
| Extension compatibility | min `0.39.0`, protocol `2` | `extensionVersion.ts` + registry/protocol checks |

## Platform and browser matrix

| Platform | Chrome | Edge | Other Chromium (Brave/Arc/Vivaldi/Chromium/Opera) |
| --- | --- | --- | --- |
| Linux | Automated E2E with Chrome for Testing in CI (`chrome-e2e.yml`) + local manual E2E verified | Supported (same manifest locations); manual smoke recommended | Best effort; manifests written to known config dirs; not all combinations tested |
| macOS | Supported (native-messaging manifest under `~/Library/Application Support/Google/Chrome/...`); manual verification required before release | Supported; manual verification required | Best effort; Arc macOS path included; manual verification required |
| Windows | Supported (named-pipe socket + HKCU native-host registry keys); clean-install verification skips registry writes; manual verification required | Supported (separate registry key); manual verification required | Best effort; Opera Roaming path handled; manual verification required |
| WSL | Rejected with a clear message (`--chrome` ignored with warning; `/chrome` explains unsupported) | Rejected | Rejected |

Manual release matrix checklist (record results in the PR):

- Linux / macOS / Windows with Chrome and Edge: fresh install, `--chrome`
  interactive install prompt, extension status page, reconnect after extension
  reload, all tool families, permission allow/deny/always, multi-browser
  picker, service-worker idle reconnect, extension update mismatch message,
  WSL rejection.
- Brave/Arc/Vivaldi/Opera best-effort smoke: extension loads, native host
  connects, tab listing and page read work; deviations documented in the
  extension README/troubleshooting.

## Release checklist

1. Focused Chrome tests, `bun run typecheck:fast`,
   `bun run typecheck:type-tests`, `bun run check:static`,
   `bun run web:typecheck`, `bun run build:extension` all pass.
2. `bun run test:chrome-e2e` passes under Xvfb (CI workflow green).
3. `bun run install:verify` passes after `bun run build` (temp-HOME native-host
   manifest + marker checks included on Linux/macOS).
4. Versioning: extension `manifest.json` version is synced by
   `scripts/build-extension.ts` from `package.json`; minimum supported
   extension version (`src/utils/openClaudeInChrome/constants.ts`) and protocol
   version (`browser/types.ts`) are bumped together if the wire contract
   changes. The native host still reports `1.0.0` on `get_status`; its framing
   is versioned by the handshake protocol version.
5. `CHANGELOG.md` is generated by release-please from conventional commits
   (`feat(chrome): ...`); do not hand-edit generated release entries.
6. Issue/PR slicing follows `openclaude-in-chrome-full-integration-plan.md`
   section 9 (M0–M5 per-commit slices); the tracking issue/PR are opened after
   local validation, as decided for this branch.
7. Side-panel/Cowork/Claude Desktop features remain deferred in plan section
   10 and are not part of M5.
