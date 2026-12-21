# Plan: Independent "OpenClaude in Chrome" (option 2)

Status: **implemented through M4 on this branch** (see
`docs/architecture/openclaude-in-chrome-full-integration-plan.md` for the
milestone breakdown; M5 verification/release pending).

Branch: `feat/openclaude-in-chrome`, based on `upstream/main` at `d70d40a1` (canonical
latest main; the fork's `main` is stale/divergent and was not used as the base).

## 1. Objective and non-goals

Make browser automation **actually work** with a stack OpenClaude owns:

- an MV3 Chrome extension that drives the user's real Chrome (existing tabs, logged-in
  sessions, per-site permissions),
- a local MCP server replacing the stubbed private `@ant/claude-for-chrome-mcp`,
- reuse of the already-implemented native messaging host and all existing OpenClaude UX
  (`--chrome`, `/chrome`, onboarding, skill, prompts, tool rendering, startup gating),
- zero dependency on Anthropic private packages, the `bridge.claudeusercontent.com`
  bridge, claude.ai login, or a claude.ai subscription.

Non-goals:

- byte-for-byte parity with the Anthropic extension or its pairing/telemetry,
- `gif_creator`, `upload_image`, and `shortcuts_*` in the MVP (phase 4),
- changes to unrelated features.

## 2. Why this is feasible from the current state

| Component | Disposition |
| --- | --- |
| `src/utils/openClaudeInChrome/chromeNativeHost.ts` | **Keep.** Complete pure-TypeScript native messaging host: length-prefixed Chrome stdio ↔ Unix socket / Windows named pipe ↔ MCP clients. |
| `src/utils/openClaudeInChrome/launch.ts` | **Keep.** CLI entrypoint resolution and native-host wrapper generation (fixed in #2146). |
| `src/utils/openClaudeInChrome/common.ts` | **Keep/modify.** Browser path detection, `openInChrome`, socket paths, tab tracking. Replace extension IDs. |
| `src/utils/openClaudeInChrome/startup.ts` | **Keep/modify.** `explicit`/`auto` config merge. Replace subscriber gate inputs. |
| `src/utils/openClaudeInChrome/prompt.ts`, `toolRendering.tsx` | **Keep/modify.** Prompt and TUI rendering. Align tool list. |
| `src/commands/chrome/chrome.tsx`, `OpenClaudeInChromeOnboarding.tsx`, `useChromeExtensionNotification.tsx` | **Keep/modify.** Rebrand URLs/copy and enablement checks. |
| `src/services/mcp/client.ts` (in-process path, ~1806-1825) | **Keep.** Point the import at the local server module. |
| `src/utils/attachments.ts`, `src/services/api/claude.ts` | **Keep.** ToolSearch instruction injection stays valid. |
| `@ant/claude-for-chrome-mcp` | **Replace** with a local module providing `BROWSER_TOOLS` + `createOpenClaudeInChromeMcpServer`. |
| `src/utils/openClaudeInChrome/mcpServer.ts` | **Modify.** Drop bridge/OAuth/lightning; keep context glue (permission mode, pairing, allowlisted analytics, disconnect guidance). |
| `src/hooks/usePromptsFromOpenClaudeInChrome.tsx` | **Restore.** The notification effect is stripped by a build-time `external !== 'ant'` gate; recover it from the embedded sourcemap and gate on our own enablement. |
| `scripts/build.ts` stub list, `src/optionalModules.d.ts` ambient module, `@ant` mocks in tests | **Delete.** |

## 3. Target architecture

```
Chrome (our MV3 extension, nativeMessaging port)
    ↕  4-byte little-endian length-prefixed JSON  (existing ChromeNativeHost)
OpenClaude wrapper: <cli> --chrome-native-host
    ↕  socket / named pipe: /tmp/claude-mcp-browser-bridge-<user>/<pid>.sock
Our MCP server (stdio subprocess or in-process linked transport)
    ↕  @modelcontextprotocol/sdk
REPL + openclaude-in-chrome skill + custom tool rendering
```

Permissions are enforced twice: in the extension service worker (site consent,
session/persistent grants, policy engine, sensitive-field guards) and in the
CLI (tool approval rules plus `ask` / `follow_a_plan` / `skip_site_check` /
`skip_all_permission_checks`, synced with `set_permission_mode` and extended
with an interactive CLI permission dialog for extension `permission_request`
round-trips).

## 4. Tool set

Keep the existing names so prompts and rendering need minimal changes. Define them in one
local module with zod schemas and a handler map.

MVP (phases 2-3): `tabs_context_mcp`, `tabs_create_mcp`, `navigate`, `read_page`,
`get_page_text`, `find`, `computer` (click/type/key/scroll/wait), `javascript_tool`,
`read_console_messages`, `read_network_requests`, `resize_window`.

Phase 4: `form_input`, `upload_image`, `update_plan`, `gif_creator`, `shortcuts_list`,
`shortcuts_execute`. If a tool is dropped permanently, remove its name from both
`prompt.ts` and `toolRendering.tsx` deliberately — no dead tool names.

## 5. Phases

### Phase 0 — governance and decisions (before code)

CONTRIBUTING requires an issue first for large features/dependencies. Open an issue with
this plan and confirm:

- maintainers accept a first-party browser extension and a new build flag,
- extension ID and distribution path (unpacked dev build vs Chrome Web Store),
- branding: "OpenClaude in Chrome", own URLs, no Anthropic trademarks.

Exit: issue filed and decisions recorded.

### Phase 1 — local MCP server (no extension yet)

- Add `src/utils/openClaudeInChrome/browser/tools.ts`: `BROWSER_TOOLS`, zod input schemas,
  shared `ChromeToolName` type (move it out of `toolRendering.tsx`).
- Add `src/utils/openClaudeInChrome/browser/server.ts`: `createOpenClaudeInChromeMcpServer(context)`
  using the already-present `@modelcontextprotocol/sdk` (v1.32.1); correlate requests with
  `tool_response` messages on the socket; reuse the disconnect guidance text.
- Add `src/utils/openClaudeInChrome/browser/context.ts`: keep the context shape consumed by
  `services/mcp/client.ts`; remove `bridgeConfig`, OAuth token getters, and
  `callAnthropicMessages`.
- Tests: schemas, request/response correlation, permission-mode validation, analytics
  allowlist (no page content forwarded), disconnect errors.

Exit: no `@ant` import left in `src/`; focused tests pass.

### Phase 2 — MV3 extension MVP

- New top-level `extension/openclaude-chrome/` (outside `src/`, so the CLI bundler does not
  include it): `manifest.json`, service worker (nativeMessaging connect + tool dispatch +
  permission checks), content script (DOM snapshot, click/type, screenshots), options page
  (site allowlist, connection status), install/reconnect page.
- Speak the exact message types from `chromeNativeHost.ts`: `ping`, `get_status`,
  `tool_request`, `tool_response`, `notification`, `mcp_connected`, `mcp_disconnected`,
  `error`.
- Rename native host identifier to `com.openclaude.browser_extension` in both the manifest
  and `setup.ts`; `allowed_origins` list only our dev/store extension IDs.
- Tests: message framing, dispatch, permission denial. Manual: load unpacked, connect,
  one tool round-trip (`tabs_context_mcp`).

Exit: extension connects and one tool round-trip succeeds.

### Phase 3 — CLI integration rewiring

- `setup.ts`: local `BROWSER_TOOLS`, new native host ID/origins, own reconnect/permission
  URLs, gate on config opt-in (`--chrome` / env / config) instead of
  `isClaudeAISubscriber()`.
- `main.tsx`: change `resolveOpenClaudeInChromeStartupMode()` inputs; keep explicit/auto
  semantics and the reserved MCP name check.
- `mcpServer.ts`: local server factory; delete bridge, OAuth and lightning paths.
- `services/mcp/client.ts`: keep in-process transport, change import only.
- `skills/bundled/openClaudeInChromeAccess.ts` + `index.ts`: same enablement gate as startup.
- `prompt.ts` / `toolRendering.tsx`: align final tool names and summaries.
- Restore the notification effect in `usePromptsFromOpenClaudeInChrome.tsx` from the sourcemap
  in commit `d2542c9a` (replace the Ant-only condition with our gate; keep the
  `set_permission_mode` sync effect).
- Build: remove the `@ant` stub and ambient declaration; **no new runtime dependency** is
  needed (MCP SDK is already present). Replace `@ant` mocks in tests with the local module.
- Docs: update `docs/`, `web/src/data/commands.ts` and `cliFlags.ts`.

Exit: full validation (section 8) and an end-to-end CLI → extension tool call.

### Phase 4 — parity polish

`form_input`, `upload_image`, `update_plan`, `gif_creator`, `shortcuts_*`; site-level
permission UX; local device pairing (replace Claude account pairing with a config-held ID).

### Phase 5 — distribution

Packaging/signing the extension, versioning with the CLI, install docs, and a browser
support matrix (start with Chrome; add Brave/Edge/Chromium/Vivaldi/Opera only as tested).

## 6. Security and privacy

- Native messaging `allowed_origins` locked to our extension IDs; keep the existing 0700
  socket directory and 0600 socket permissions.
- Content script messages accepted only from our extension's origins; background service
  worker validates `sender.id === chrome.runtime.id`; no arbitrary web page can invoke
  tools.
- Two-layer site consent (read and action) enforced in the service worker. In default ask
  mode unknown origins prompt the CLI with allow-once, allow-site-session,
  allow-site-persistent, deny, and deny-site-session decisions. Session grants clear on
  `/clear` or MCP disconnect; persistent grants live in extension options. Tab metadata
  from `tabs_context_mcp` also requires read consent; blocked/unapproved tabs are omitted
  (blank `about:blank` tabs are exempt). Permission requests are routed by the native host
  only to the MCP client whose tool request triggered them.
- Permission modes: browser tools are not implicitly allowed at the CLI level (`setup.ts`
  and the bundled skill declare no `allowedTools`; explicit `permissions.allow
  mcp__openclaude-in-chrome__*` shortcuts still work). Plan prompts only for GIF recording,
  new tabs, and `tabs_context_mcp(createIfEmpty)`; auto skips site prompts after the CLI
  classifier approves the call; full access skips site prompts but never blocked origins
  or sensitive-field guards. Print/non-interactive sessions auto-deny prompts without a
  registered handler.
- Local policy engine (`src/utils/openClaudeInChrome/policy.ts`, mirrored in
  `extension/openclaude-chrome/policy.js`): origin normalization, wildcard/domain
  patterns, hard-blocked origins, configured high-risk origins, trusted overrides, and
  built-in banking/trading/crypto/government/email host heuristics. Configure via
  `~/.openclaude.json` `chromeSecurity` or trusted settings
  `chromeSecurity`/`openClaudeInChrome.security` (user, flag, managed policy; project and
  local settings are ignored so a repository cannot weaken policy). `permissions.deny`
  rules remain the CLI-side hard deny control.
- Sensitive fields (password, one-time code, card number/CSC) require one-time
  confirmation in `form_input`/`computer type`, are never persisted, and are refused in
  full access mode. The CDP typing path checks the focused element directly and fails
  closed if the safety probe cannot complete. Credential-like file uploads remain blocked.
- Project/local `settings.json` `env` cannot enable Chrome or raise its permission mode
  (`OPENCLAUDE_ENABLE_CFC`, `OPENCLAUDE_CHROME_PERMISSION_MODE`); only user settings,
  flag/policy settings, the CLI flag, or `/chrome` can.
- Safety parity is local and conservative: there is no Anthropic-hosted safety
  classifier or remote blocklist.
- Keep the analytics allowlist (`bridge_status`, `error_type`, `tool_name`);
  never forward page content, URLs, or error messages. Permission requests contain only
  request id, origin, category, tool name, optional risk tag, and action summary.
- No Anthropic bridge/OAuth tokens and no third-party telemetry.
- Document clearly that browser content is exposed to the agent.

## 7. Risks and open questions

- Extension distribution: unpacked needs developer mode; Web Store review requires clean
  branding (another reason to drop "Claude" from user-facing names).
- Changing extension IDs invalidates installed native host manifests; include migration.
- Tool schema parity is a design choice; keep names stable to avoid rewriting prompts.
- Add a dedicated build flag (for example `BROWSER_EXTENSION`) rather than reusing
  `WEB_BROWSER_TOOL` or `CHICAGO_MCP`, which stay false.
- Effort: phases 1-3 roughly 1-3 weeks; phases 4-5 another 1-2 weeks. The extension is the
  long pole.

## 8. Validation contract

On this base tests are colocated (for example `src/utils/openClaudeInChrome/startup.test.ts`);
follow the existing style — no forced `test/` subdirectory.

```bash
bun run check:static
bun run typecheck:fast
bun run typecheck:type-tests
node bin/openclaude --version
bun run test <focused new and touched files>
bun run test scripts/test/verify-clean-install.test.ts   # install hygiene, new flag
```

Manual matrix: macOS/Linux/Windows/WSL with the supported browser set, explicit and auto
modes, permission prompts, reconnect after manifest update, and disconnect recovery.
