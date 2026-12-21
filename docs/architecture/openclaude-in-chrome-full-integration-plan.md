# Plan: OpenClaude in Chrome — full integration (parity follow-up)

Status: implementation plan. Scope is parity steps 1–4 and 6 from the gap review.
The extension side-panel / Cowork / Claude Desktop feature set (step 5) is
explicitly out of scope.

Milestone status: M0 (protocol/registry/chunking), M1 (CDP interaction and page
understanding), M2 (missing tools and session lifecycle), M3 (permissions
and safety), and M4 (startup/install/distribution/VS Code, `e83a7cea`) are
committed; M5 (verification and release) is implemented on this branch pending
final verification and commit. See `openclaude-in-chrome-verification.md` for
the automated coverage map, limits, platform matrix, and release checklist.

Branch: `feat/openclaude-in-chrome`.

## 1. Scope

In scope:

1. **Browser tool surface parity** — missing tools, richer arguments, batch,
   uploads, GIF, shortcuts, multi-browser selection.
2. **Interaction fidelity** — Chrome `debugger`/CDP for trusted input,
   cross-origin/shadow-DOM snapshots, real tab screenshots, console/network
   capture.
3. **Permissions and safety** — interactive per-site prompts, allow once/session/
   persistent, plan/auto/bypass mode behavior, high-risk/sensitive-input rules,
   config + admin-style deny/allow controls.
4. **Startup, installation and distribution** — stable extension ID, build/zip
   script, install/reconnect UX, config-based auto-enable (no GrowthBook
   requirement), `/chrome` cleanup, multi-browser selection, VS Code `@browser`
   and permission cards, WSL rejection.
5. **Verification and release** — unit/integration/E2E tests, CI matrix, docs,
   clean-install checks, issue/PR slicing.

Out of scope for this plan (deferred — see section 10): extension side panel,
Cowork sessions, Claude Desktop connectors, workflow recording UI, scheduled
tasks/alarms, 1Password/secure-desktop sign-in, contextual suggestions, session
history sync.

Intentional non-parity: no claude.ai login/subscription requirement, no Anthropic
bridge (`bridge.claudeusercontent.com`), no Anthropic telemetry.

## 2. Current baseline

- Local MCP server + protocol client: `src/utils/openClaudeInChrome/browser/`
  (`tools.ts`, `server.ts`, `protocol.ts`, `types.ts`, `index.ts`).
- MV3 extension: `extension/openclaude-chrome/` (`background.js`, `content.js`,
  `options.*`, `popup.*`).
- Native host: `src/utils/openClaudeInChrome/chromeNativeHost.ts` on Unix socket
  / Windows named pipe; wrapper via `launch.ts`; hosted as
  `com.openclaude.browser_extension`.
- Tools: `tabs_context_mcp`, `tabs_create_mcp`, `navigate`, `read_page`,
  `get_page_text`, `find`, `computer`, `javascript_tool`,
  `read_console_messages`, `read_network_requests`, `resize_window`.
- Names: server/skill `openclaude-in-chrome`, tool namespace
  `mcp__openclaude-in-chrome__*`, hidden MCP flag
  `--openclaude-in-chrome-mcp`.
- Permissions: static per-origin allowlists in extension options; ask-mode
  action allowlist (`allowedActionOrigins`); no interactive prompts.
- Extension uses content-script synthetic events (`MouseEvent`/`KeyboardEvent`)
  and `captureVisibleTab`; manifest permissions: `nativeMessaging`, `tabs`,
  `activeTab`, `scripting`, `storage`.
- Auto-enable still reads GrowthBook `tengu_chrome_auto_enable` (default false).

## 3. Target architecture

```
Chrome (MV3 extension: debugger/CDP + content-script fallback)
   ↕ nativeMessaging (length-prefixed JSON, <=1MB per frame)
OpenClaude native host (`--chrome-native-host`)
   ↕ socket / named pipe, framed JSON messages
Browser registry + bridge client
   ↕
Local MCP server (`--openclaude-in-chrome-mcp` or in-process)
   ↕ MCP (tools + custom notifications/requests)
CLI REPL / print mode / VS Code
```

Key additions:

- **Handshake**: extension identifies itself on connect
  (`protocolVersion`, `extensionVersion`, `deviceId`, `browser`, `profile`,
  `capabilities`); host sends identity to every MCP client.
- **Multi-browser registry**: the bridge client enumerates all host sockets,
  records identity, selects one active browser per CLI session.
- **Chunked transfer**: uploads, GIF export and other binary payloads move in
  <=512KB base64 chunks under the 1MB native-message limit, with size/hash
  limits and timeouts.
- **Permission relay**: extension sends `permission_request` over native
  messaging; host forwards it to the MCP client; CLI/VS Code render a prompt and
  send `permission_response` back.
- **Debugger sessions**: one `chrome.debugger` attachment per tab, managed by
  the service worker, detached on tab close/idle/extension suspend.

## 4. Milestones

### M0 — Protocol, handshake, multi-browser registry, chunking

**Protocol extensions** (`browser/protocol.ts`, `browser/types.ts`,
`chromeNativeHost.ts`, `browser/server.ts`):

- Add `protocolVersion` and a discriminated message schema with allowlisted
  types. Update host forwarding to preserve `requestId` for every client→Chrome
  message and forward arbitrary Chrome→client frames for the new types:
  - client→Chrome: `tool_request`, `permission_response`, `upload_chunk`,
    `session_reset`, `select_browser`
  - Chrome→client: `tool_response`, `notification`, `permission_request`,
    `identity`, `session_state`, `error`
- Add a generic host→client broadcast and a host→Chrome frame size guard.
- Implement chunked binary transfer:
  - `upload_begin` (id, size, sha256, name, mime) → `upload_chunk` (id, index,
    base64, <=512KB decoded) → `upload_complete`; ack every N chunks; timeout
    and cancel on disconnect; hard cap 10MB per transfer.
- Handshake:
  - Extension sends `identity` on native port connect
    (`deviceId` persisted in `chrome.storage.local`, browser from
    `navigator.userAgentData`, extension version from manifest, protocol version,
    capabilities).
  - Host stores identity and immediately sends `identity` to each connecting MCP
    client. Stale-host/socket states are skipped.
- Browser registry in `browser/protocol.ts` / `browser/server.ts`:
  - discover all socket paths, connect a probe client to each, read identity;
  - maintain `activeDeviceId`; route `bridge.call()` to that socket;
  - default to the only browser; if multiple and none selected, return a clear
    error asking for `select_browser` (agent) or `/chrome` (user).
- New tools: `list_connected_browsers`, `select_browser`, `switch_browser`
  (design in M2).
- Tests: host framing for all message types, identity broadcast, multi-socket
  selection, chunked upload limits/timeouts, protocol version rejection.
- `BrowserBridgeClient` reconnect/backoff when a socket disappears; keep
  existing `BROWSER_DISCONNECTED` guidance.

Exit: protocol tests and native-host integration test pass; existing tools
unchanged behaviorally.

### M1 — CDP interaction and page understanding

Manifest additions: `"debugger"` (required for trusted input/screenshots/CDP
capture). `"tabGroups"` and `"downloads"` added in M2 where needed.

**Debugger lifecycle** (`extension/openclaude-chrome/cdp.js` or equivalent):

- `attach(tabId)` with `chrome.debugger.attach(tabId, '1.3')`; track per-tab
  sessions; graceful fallback when attach fails (e.g. tab already debugged by
  DevTools) to content-script path with a warning.
- Detach on tab close, explicit close, or when the service worker sees no recent
  browser tool activity (idle timer). Handle `chrome.debugger.onDetach`.
- Show a clear one-time note in CLI/docs that Chrome displays its debugging
  infobar while attached.

**Refs and snapshots** (replace/extend `read_page`, `find`):

- Build refs from CDP `Accessibility.getFullAXTree` + `DOM.getBoxModel`, with
  content-script fallback. Each ref stores `{ref, backendNodeId, role, name,
  value, bounds, framePath}`; refs are per-tab snapshot-scoped.
- Support: `depth`, `filter` (`interactive`), `ref_id` subtree, same-origin and
  cross-origin iframes (via CDP frames), open shadow DOM; return a readable
  tree plus compact ref list.
- `get_page_text` keeps readable text extraction; add optional `tabId` already
  present.
- `find` ranks matches by accessible name/role/label/text; returns refs.

**Trusted input** (`computer`):

- Map actions to CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` /
  `Input.insertText`:
  - clicks (`left_click`, `right_click`, `double_click`, `triple_click`,
    `middle_click`), `hover`, `left_click_drag`, `scroll` (mouseWheel with
    `scroll_direction`/amount), `key` (key + modifiers, e.g. `Meta+A`),
    `type` (trusted insertion), `wait`, `scroll_to`, `zoom`, `screenshot`.
- Resolve ref → coordinates via `DOM.getBoxModel` (scroll into view first,
  account for viewport offset/devicePixelRatio).
- Keep content-script implementation only as fallback; browser events become
  `isTrusted`.

**Screenshots**:

- `computer action=screenshot` uses `Page.captureScreenshot`; args:
  `format` (`png`|`jpeg`), `quality`, `ref` or `coordinate` clip (element
  bounds), `full_page`.
- Optional `save_path` on screenshot (or a dedicated screenshot argument) writes
  the decoded image from the CLI/MCP side with safe path checks (existing `Read`
  permission rules, no credential filenames, path inside cwd by default) and
  returns both image content and the saved path.
- Keep image content MCP block format; respect 1MB chunk limit by returning
  images through chunked transfer or capped resolution.

**Console and network**:

- Attach `Runtime.enable`, `Log.enable`, `Network.enable` when debugging a tab.
- Per-tab ring buffers (e.g. 1000 entries) for console (`Runtime.consoleAPICalled`,
  `Log.entryAdded`) and network (`requestWillBeSent`, `responseReceived`,
  `loadingFinished`, `loadingFailed`).
- `read_console_messages`: `pattern`, `onlyErrors`, `limit`, `clear`, level
  filters; never include stack-by-default unless verbose.
- `read_network_requests`: `urlPattern`, method/status/type filters, `limit`,
  `clear`; capture method/status/url/duration/size/failure; redact
  `cookie`/`authorization`/`set-cookie` headers by default.
- Clear buffers on tab navigation, keep content-script fallback for pages where
  debugger attach is unavailable.

**Navigation**:

- `navigate` accepts `url` plus `action: 'goto' | 'back' | 'forward' | 'reload'`
  (or equivalent optional fields); wait for `Page.loadEventFired` with a timeout
  and return final URL/title; preserve existing `{url, tabId}` shape.

Tests: action mapping/coordinate transforms unit tests; fixture pages for
shadow DOM/iframe/console/network; real-browser integration test in M5.

Exit: all existing tools work through CDP fallback-free; refs clickable across
frames; screenshots from background tabs; console/network filtered and redacted.

### M2 — Missing tools

Tool registry (`browser/tools.ts`), server dispatch, extension handlers,
rendering summaries, docs, tests.

1. **`form_input`**
   - Schema: `{tabId?, ref, value, mode?}` (and/or array of field updates);
     value types: string, boolean (checkbox), array (select multiple).
   - Resolve ref, verify visible/enabled; set value through CDP
     (`DOM.focus` + native value setter + trusted input where possible); handle
     `<select>`, checkbox/radio, contenteditable, date/number; dispatch
     `input`/`change`.
   - Guard: never log values; password/OTP/credit-card fields require explicit
     per-action consent (M3 policy) or refuse in auto/skip modes; report
     validation errors.

2. **`tabs_close_mcp`**
   - Schema `{tabId}`. Track session-owned tab IDs in the extension; close
     owned tabs freely, otherwise require explicit permission.
   - Remove closed IDs from tracking/tab group.

3. **`browser_batch`**
   - Schema `{calls: [{tool, input}], continueOnError?}`; reject nested batches;
     cap at e.g. 25 calls.
   - Extension executes sequentially via the normal dispatcher so permission
     checks, site rules and refs apply per step; stop on first error unless
     `continueOnError`.
   - Aggregate text/image results in order (cap total images/size); render as
     one summary (`N calls`).
   - Plan-mode rules: prompt if the batch contains gif/new-tab/
     `tabs_context_mcp(createIfEmpty)`.

4. **`file_upload`** (and `upload_image` compatibility)
   - CLI/MCP-side reads local file(s): validate `realpath`, reject hard links
     (`nlink > 1`), reject credential names/paths (`.env`, `*.pem`, `*.key`,
     `.ssh`, etc.), enforce total <=10MB, honor `Read` deny rules via the
     CLI permission check (route path through the main-process permission
     checker before reading).
   - Transfer over M0 chunk protocol; extension reassembles bytes into `File`,
     finds input by ref (or file picker/drop target), uses `DataTransfer` +
     setter + `input`/`change` (or CDP drag-drop), never logs file bytes.
   - `upload_image` accepts an image from a prior screenshot/ref and does the
     same for image file inputs.

5. **`gif_creator`**
   - Schema: actions `start`, `add_frame`, `stop`, `export` with recording id;
     optional label/name; max duration/frames (e.g. 60s/100 frames) with memory
     cap.
   - Extension captures frames with `Page.captureScreenshot` (format jpeg/png
     quality configurable) around actions; encode GIF in the extension using a
     bundled tiny encoder (vendored JS, no CLI runtime dependency).
   - Export returns chunks to CLI or saves via `chrome.downloads`; CLI writes
     file after path/permission validation; report path and frame count.
   - Rendering summary + plan-mode prompt like official.

6. **`shortcuts_list` / `shortcuts_execute`**
   - Extension storage schema: `{id, name, description, steps:[{tool, input}]}`
     under `chrome.storage.local.openClaudeShortcuts`; options page lists/edits/
     imports JSON shortcuts (no scheduling/recording UI).
   - `shortcuts_list` returns metadata; `shortcuts_execute` replays steps through
     the normal dispatcher with permission checks, limits and error reporting.
   - Tests for storage, replay, permission denial, max steps.

7. **`update_plan`**
   - Schema `{tabId?, plan: string, steps?: [...]}`; store per tab/session in
     `chrome.storage.session`; expose current plan in popup/options and optionally
     a non-blocking page overlay (opt-in) — default: storage + ack, no page DOM
     mutation.

8. **Tab group + lifecycle**
   - Create a Chrome tab group per session using `tabGroups`; add session-created
     tabs; `tabs_context_mcp` accepts `createIfEmpty` and reports group tabs.
   - Cleanup: on MCP `mcp_disconnected` close only empty owned tabs and remove
     empty group; on explicit CLI `/clear` send `session_reset` notification so
     the extension closes owned tabs/group (matching official distinction).
   - CLI `/clear` hook in `main.tsx`/REPL; extension handles `session_reset`.

9. **Multi-browser tools**
   - `list_connected_browsers`: `{browsers:[{deviceId, browser, extensionVersion,
     profile?, selected}]}`.
   - `select_browser({deviceId})`: validate connected, switch bridge routing,
     persist selection for the CLI session (and surface in `/chrome`).
   - `switch_browser`: alias/cycle behavior; define accepted forms and return
     selected device; tests for multiple mock hosts.
   - `/chrome` browser picker reads the same registry; default when none chosen
     prompts the user to choose.

10. **Argument upgrades** on existing tools: `tabs_context_mcp` `createIfEmpty`,
    `navigate` actions, `read_page`/`find` filters, `computer` actions above,
    screenshot options.

Update `toolRendering.tsx` summaries and prompts (`prompt.ts`) to describe the
final tool set; keep tool names stable as above.

Exit: all listed tools tested at MCP level with mock extension; manual E2E on a
local fixture.

### M3 — Permissions and safety

**Consent model** (two layers kept, surfaced together):

- Site read consent: allows `read_page`, `get_page_text`, `find`,
  `read_console_messages`, `read_network_requests`, `tabs_context_mcp` reads.
- Interactive-action consent: `computer` (except screenshot/wait), `form_input`,
  `javascript_tool`, `navigate`, `tabs_create_mcp(url)`, `file_upload`.
- Decisions: `allow_once`, `allow_site_session`, `allow_site_persistent`
  (persists to options storage), `deny`, `deny_site_session`. Session grants
  live in the service worker and are cleared on disconnect/reload as appropriate.
- Default behavior when `permissionMode !== skip_all_permission_checks`: the
  extension asks instead of throwing a static error. `skip_all_permission_checks`
  bypasses extension prompts but never bypasses deny rules/blocklists/file upload
  guards.

**Permission relay flow**:

1. Extension checks local session/persistent grants; if absent, sends
   `permission_request {requestId, origin, category, toolName, risk, actionSummary}`
   (no page content/URLs beyond origin) and awaits `permission_response` with a
   timeout (e.g. 60s; tool call timeout 120s).
2. Native host forwards to MCP client. Browser MCP server forwards as a custom
   MCP notification/request to the client; `BrowserBridgeClient` exposes
   `onPermissionRequest`/`respondToPermission`.
3. CLI: new hook (REPL and print behavior) renders an interactive dialog with
   official-style choices:
   - Allow this action
   - Always allow actions on this site (session)
   - Always allow on this site (persistent; writes options)
   - Decline
   Print mode / non-interactive: auto-deny unless explicit allow rule/flag; emit
   a clear error message.
4. VS Code: route the request through the extension UI as a chat card (M4
   integration), with the same decisions.
5. Return decision to extension; extension caches and retries/continues the tool.

**Permission modes / CLI integration**:

- Stop importing all browser tools into `allowedTools` in explicit mode
  (`setup.ts`/`main.tsx`) — browser tools must go through the CLI permission
  system (allow/ask/deny rules) plus extension site consent. Keep
  `permissions.allow` `mcp__openclaude-in-chrome__*` shortcuts working.
- Map modes:
  - Manual / Accept edits / default: CLI tool approval + extension site prompt.
  - Auto: existing auto classifier handles CLI approval; when classifier
    approves a browser call, signal `skip_site_check` for that call (extension
    still enforces deny/blocklists).
  - Plan / `follow_a_plan`: prompt only for GIF recording, new tab,
    `tabs_context_mcp(createIfEmpty)`, and a batch containing those.
  - Full access / bypass: forward `skip_all_permission_checks`; extension skips
    site prompts but deny/blocklists and sensitive-input guards still apply.
- Project settings guard: project-scoped env must not enable Chrome (mirror
  official warning); only user settings / CLI flag / `/chrome` can enable.
  Validate how settings env is loaded and add a test.

**Policy engine** (`src/utils/openClaudeInChrome/policy.ts` + extension copy):

- Origin normalization (exact origin, wildcard/domain config support).
- Configurable lists: blocked origins (hard deny), high-risk origins (require
  explicit action confirmation every session/time), via global config and
  settings/deny rules; document.
- Built-in conservative hard blocks: credential-file upload blocks (above),
  sensitive fields in `form_input`/`computer type` (password,
  `autocomplete=one-time-code`, cc-number/cc-csc) require one-time confirmation
  and are never auto-saved; warn/confirm on high-risk categories (banking,
  trading, crypto, government, email account settings) using host heuristics
  configurable/overridable.
- Explicitly document unsupported safety parity: no Anthropic-hosted safety
  classifier/remote blocklist; classified/prompt-injection defense is local and
  conservative.
- Admin-style controls: document using `permissions.deny` and settings/managed
  settings; add `chromeSecurity` config block (blocked/high-risk lists) and
  expose in docs; if the repo has managed-settings support, add an
  `openClaudeInChrome` policy key.

**Security hardening**:

- Content script validates sender (`sender.id === chrome.runtime.id`) for
  messages; background validates tab/frame senders.
- Keep existing socket 0700/0600, `allowed_origins` lock, analytics allowlist,
  no page content in logs/analytics.
- Review new permission/message fields for path/content leakage.

Tests: CLI permission dialog logic, extension decision state machine,
allow-once/session/persistent semantics, deny rules, plan-mode prompt cases,
sensitive field guard, blocked origins, print-mode denial, project-env guard.

Exit: no browser action executes without either an explicit grant, a permission
decision, or `skip_all` mode; deny/blocklists always win; tests cover the flow
end-to-end with a mock host/extension.

### M4 — Startup, installation, distribution, VS Code

**Stable extension ID + packaging**:

- Generate a fixed extension key; add `"key"` to `manifest.json` so unpacked
  builds have a stable ID. Store the pinned ID (`OPENCLAUDE_CHROME_EXTENSION_ID_DEFAULT`)
  and include it in native-host `allowed_origins` alongside env/config overrides.
- Add `scripts/build-extension.ts`: validate manifest/JS syntax, sync manifest
  version with package version, zip `dist/openclaude-chrome-<version>.zip`
  (optionally CRX for local testing), checksum/print path. Test packaging in CI.
- Extension detection:
  - packed/store: manifest-name scan + pinned ID;
  - unpacked: read browser `Preferences`/`Secure Preferences`
    `extensions.settings[id]` entries (location unpacked/path) where readable,
    plus configured ID trust;
  - keep negative results uncached.
- Extension ID migration: if old `comb...`/Anthropic manifests or IDs exist,
  leave them untouched; document uninstall/reconnect path.

**Setup / install / reconnect UX**:

- First-install vs rewrite: persist `openClaudeInChromeNativeHostInstalled`;
  open the reconnect/options page only on first install (not every rewrite).
  Add a local extension status/reconnect page (`status.html` or options section)
  showing native host connection, version handshake, missing permission; use
  `chrome-extension://<id>/...` URL helper with README fallback.
- Extension install prompt in interactive sessions: when Chrome is requested/
  enabled and extension is not detected, show a dialog ("Install extension" /
  "Not now" / "Don't ask again") that opens the README/store URL, polls
  detection, and continues when connected; persist dismissal. Respect
  non-interactive mode (no prompt, clear guidance).
- `/chrome` menu rewrite:
  - remove dead `isClaudeAISubscriber` prop/branch and hardcoded `true`;
  - status: extension detected, connected browser list + selected browser,
    active permission mode, session grants summary;
  - actions: Install extension, Reconnect (re-probe sockets + trigger extension
    reconnect/wake), Manage permissions (options page), Choose browser, Toggle
    default enabled, Choose permission mode hint.
  - WSL: disable feature with clear message instead of only warning.
- Reconnect is explicit: extension service worker reconnects native port with
  backoff; CLI reconnect clears cached socket/selection and re-probes; make
  `/chrome` reconnect actually attempt a restart rather than only opening a URL.

**Startup gating (no GrowthBook requirement)**:

- Remove `tengu_chrome_auto_enable` dependency from `shouldAutoEnableOpenClaudeInChrome`
  (keep optional config override if needed for tests).
- New config semantics:
  - `openClaudeInChromeDefaultEnabled`: `true`/`false`/`undefined`.
  - interactive + extension installed + `undefined` → show startup dialog
    "OpenClaude in Chrome extension detected" (Yes, use my browser / No, keep off);
    persist the answer; `--no-chrome` overrides per session without changing
    config.
  - explicit (`--chrome`, env, config true) keeps full Chrome system prompt;
    auto mode keeps MCP config + skill hint only and no implicit tool
    allowlist. Both go through M3 permission layers.
- Keep env name `OPENCLAUDE_ENABLE_CFC`; document precedence; tests for explicit/
  auto/disabled and project-settings rejection.
- Version compatibility: extension sends version + protocol version; CLI checks
  minimum extension version / protocol compatibility and reports an upgrade
  message; define minimum in one shared constant/generated manifest field.

**VS Code integration**:

- Inspect `vscode-extension/` (currently no Chrome references) and add:
  - `@browser` mention handling in the chat prompt box → enable Chrome session
    and forward the task, matching CLI behavior;
  - `/chrome` dialog with connection status, reconnect, enabled-by-default switch
    shared with config, browser picker;
  - permission prompt cards for `permission_request` messages (routed through
    the CLI/VS Code bridge protocol);
  - `@browser:` existing-tab picker optional (if tab list can be obtained from
    extension; do after core).
- Platform/browser matrix:
  - supported: Chrome + Edge (official); best-effort Brave/Arc/Vivaldi/Opera;
    unsupported: WSL.
  - test native-host manifest paths/registry on macOS/Windows; document.

**Docs**:

- Update `docs/architecture/openclaude-in-chrome-plan.md` status + link this plan.
- Extension README: permissions (`debugger` warning), stable dev ID/build steps,
  permission modes, security notes, tool list.
- CLI/docs/web: `--chrome`/`--no-chrome`, `/chrome`, `--openclaude-in-chrome-mcp`
  (internal), settings/config keys, new tools, troubleshooting table.

Exit: clean install → interactive install/connect works on Linux/macOS/Windows;
auto prompt no longer depends on GrowthBook; VS Code `@browser` + prompts work
manually; docs updated.

### M5 — Verification and release

- **Unit tests**: tool schemas/validation, CDP action parsers/coordinate math,
  AX ref mapping, console/network filters + redaction, policy engine, file
  upload guards, GIF chunking/encoding, shortcuts store/replay, permission state
  machine, browser registry/handshake, protocol frames, config/startup gating,
  extension detection fixtures (Preferences/manifest layouts), extension mock
  harness (committed, not ad-hoc).
- **Integration tests**: native host subprocess for new message types +
  permission round-trip + chunk upload + multiple simulated hosts; MCP server
  batch/permission/upload/gif with fake host; clean-install verification update
  for new marker/args; build/packaging test.
- **Real-browser E2E** (Linux CI with xvfb or documented self-hosted runner):
  load unpacked extension, native host, CLI/headless harness against a local
  fixture site; cover tabs/group/close, navigate actions, form_input, trusted
  click, shadow DOM/iframe snapshot, console/network, screenshot/save, file
  upload, batch, GIF export, shortcuts, permission allow/deny/always, reconnect
  after service-worker idle, multi-browser selection with two Chromium instances,
  protocol/version mismatch, WSL/undefined states.
- **Platform matrix manual/CI**: Linux, macOS, Windows; Chrome + Edge supported;
  document Brave/Arc/Vivaldi/Opera results; WSL rejected.
- **Performance/limits**: context usage, frame sizes, image caps, GIF memory,
  console/network buffers, permission timeouts.
- **Release**: docs/config reference, web command/flag data, CHANGELOG/plan
  status, issue + PR slices, versioning of extension/native host, cleanup of
  temporary flags.

**Implementation status:** unit/integration coverage, limits tests, clean-install
registration checks, CI extension job, real-browser E2E (`scripts/chrome-e2e.ts`
+ `chrome-e2e.yml`) including simulated old-extension protocol mismatch and
WSL/startup-state checks, web data, and release docs are implemented. The E2E
suite passes locally with Chrome for Testing under Xvfb; the manual
platform/browser matrix in `openclaude-in-chrome-verification.md` remains the
release sign-off step.

## 5. Main files to add/modify

- `src/utils/openClaudeInChrome/`
  - `browser/protocol.ts`, `browser/server.ts`, `browser/tools.ts`,
    `browser/types.ts`, `browser/index.ts`
  - `browser/cdp.ts` (shared action/ref/coordinate helpers where testable)
  - `permissions.ts` (shared policy types/validation)
  - `chromeNativeHost.ts` (message forwarding, identity, chunk protocol)
  - `setup.ts`, `setupPortable.ts`, `startup.ts`, `launch.ts`, `common.ts`,
    `prompt.ts`, `toolRendering.tsx`, `mcpServer.ts`
  - `extension.ts` / helpers for build/packaging/detection if needed
- `extension/openclaude-chrome/`
  - `background.js` (or split `background/` modules), `cdp.js`, `dispatch.js`,
    `permissions.js`, `uploads.js`, `gif.js`, `shortcuts.js`, `content.js`,
    `options.*`, `popup.*`, `status.html`, `manifest.json`, `README.md`
  - bundled GIF encoder asset with license
- `src/hooks/useOpenClaudeInChromePermissions.tsx` (new) + wiring in
  `src/screens/REPL.tsx`, `src/main.tsx`, `src/services/mcp/client.ts`
- `src/commands/chrome/chrome.tsx`, `src/commands/chrome/index.ts`
- `src/components/OpenClaudeInChromeOnboarding.tsx` (install/status prompts)
- `src/utils/config.ts` (new config keys), `src/components/Settings/Config.tsx`
- `src/interactiveHelpers.tsx`, `src/skills/bundled/openClaudeInChrome*.ts`
- `vscode-extension/` (browser mention, `/chrome`, permission cards)
- `scripts/build-extension.ts`, `scripts/verify-clean-install.ts/.test.ts`
- docs, web data, tests (including committed extension mock harness and E2E).

## 6. New protocol messages (proposed schemas)

```txt
client -> host/Chrome:
  { type: 'tool_request', requestId, method, params }
  { type: 'permission_response', requestId, decision }
  { type: 'upload_begin', uploadId, size, sha256, name, mime }
  { type: 'upload_chunk', uploadId, index, dataBase64 }
  { type: 'upload_complete', uploadId }
  { type: 'session_reset' }
  { type: 'select_browser', deviceId }

Chrome -> host/client:
  { type: 'tool_response', requestId, content, isError? }
  { type: 'permission_request', requestId, origin, category, toolName, risk, actionSummary }
  { type: 'notification', method, params }
  { type: 'identity', protocolVersion, extensionVersion, deviceId, browser, profile, capabilities }
  { type: 'session_state', ... }  // e.g. grants summary / selected device
  { type: 'error', error, requestId? }
```

Rules: every frame <=1MB; client→Chrome `requestId` preserved; uploads <=10MB,
chunks <=512KB decoded, hash-verified, cancellable; permission timeout ~60s;
unknown message types rejected with `error`; protocol version mismatch refuses
connection with guidance.

## 7. Risks and decisions

- `chrome.debugger` shows Chrome's debugging banner and conflicts with open
  DevTools; decide fallback behavior and document.
- CDP attachment lifecycle vs MV3 service-worker idle: must detach/re-attach and
  keep buffers/pending requests consistent.
- Cross-origin iframe refs require CDP backendNodeIds; content-script fallback
  cannot cover all frames.
- Permission prompt needs both CLI TUI and VS Code surfaces; stdio vs in-process
  MCP paths must both carry the custom request.
- Binary chunking/GIF memory caps need clear limits; avoid loading >10MB into
  one frame.
- Stable extension key: unpacked ID must stay stable across rebuilds; store
  submission may assign a store ID later — keep configured-ID override.
- Auto-detect unpacked extension from Chrome Preferences is best-effort;
  configured ID remains authoritative.
- Local policy engine can approximate but not equal Anthropic's hosted safety
  classifier/remote blocklist; document clearly.
- No migration needed for config/tool names (feature was never live).

## 8. Exit criteria / validation contract

Per milestone:

```bash
bun run typecheck:fast
bun run typecheck:type-tests
bun run check:static
bun run web:typecheck
bun run test <focused files>
bun run test scripts/verify-clean-install.test.ts
node --check extension/openclaude-chrome/*.js
```

Manual matrix: Linux/macOS/Windows, Chrome + Edge (plus best-effort others),
explicit/auto/disabled, install prompt/reconnect, all tool families, permission
decisions, multi-browser, service-worker idle reconnect, extension update, WSL.

## 9. Suggested PR slicing

1. **M0** protocol/handshake/multi-browser/chunking + tests.
2. **M1** CDP integration (input, snapshots, screenshots, console/network,
   navigate) + tests.
3. **M2** missing tools (form_input, tabs_close, batch, upload, gif, shortcuts,
   update_plan, tab groups, multi-browser tools) + rendering/prompt updates.
4. **M3** interactive permission relay + CLI/VS Code UI + policy engine + safety
   guards + tests.
5. **M4** install/distribution/startup/config/`/chrome`/VS Code/version compat +
   docs.
6. **M5** E2E/CI/platform matrix/release checks; issue + PR finish.

Each PR keeps previous behavior working and leaves the validation contract green.

## 10. Future integration (deferred — scope 5)

These are official Claude in Chrome features that live in the extension's own UI
surface (side panel / Cowork / Claude Desktop) rather than the CLI's MCP tool
loop. They are intentionally not part of M0–M5 and can be layered on later once
the MCP automation core is complete:

- **Side panel / Cowork chat UI** — chat with Claude inside the Chrome side
  panel; Cowork-session panel; session history saved and synced across web,
  desktop, and mobile; skills, plugins, and connectors available in the panel.
- **Workflow recording** — classic side panel records a user demonstration and
  saves it as a reusable workflow/shortcut.
- **Saved shortcuts (`/`)** — create, edit, delete shortcuts from the extension
  UI and invoke them with `/` (the `shortcuts_list` / `shortcuts_execute` MCP
  tools are in M2; the creation/scheduling UI is deferred here).
- **Scheduled tasks** — recurring shortcuts/workflows daily, weekly, monthly, or
  yearly via the `alarms` permission and the clock control in the panel.
- **Background workflows** — multi-step tasks that continue while you use other
  tabs (Chrome must remain open), with notifications when Claude needs input or
  finishes.
- **Claude Desktop / Cowork integration** — Claude in Chrome as a connector in
  Claude Desktop; preferred-browser settings; secure credential form-flow
  (enter password/OTP in Claude Desktop, browser fills without Claude seeing it);
  1Password sign-in (macOS beta).
- **Panel extras** — site-aware navigation knowledge for Gmail, Slack, Google
  Calendar/Docs, GitHub; visual region/image-context capture; contextual prompt
  suggestions; notification sounds/offscreen handling; multi-tab drag-into-group
  UX.

Related pieces that remain in this plan: tab groups and session tab cleanup
(M2), shortcuts storage/replay tools (M2), and file upload (M2). Only the
extension-side UI/product layer above is deferred.
