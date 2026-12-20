# OpenClaude in Chrome (development extension)

Unpacked MV3 extension that lets OpenClaude drive your real Chrome tabs. It is the
browser side of the independent implementation described in
`docs/architecture/openclaude-in-chrome-plan.md`.

## Install (developer mode)

1. Open `chrome://extensions`, enable **Developer mode**.
2. Choose **Load unpacked** and select this directory.
3. Open `chrome://extensions` again and copy the extension's ID
   (e.g. `abcdefghijklmnopabcdefghijklmnop`).
4. Tell OpenClaude the ID so the native host manifest allows it:

   ```bash
   export OPENCLAUDE_CHROME_EXTENSION_ID=<your extension ID>
   openclaude --chrome
   ```

   Or persist it in `~/.openclaude.json` as `browserExtensionId`.

5. Reload Chrome once after the native host manifest is installed. Check the
   extension popup: it should say **Connected to OpenClaude**.

## Permissions

Site consent has two layers: **read** access (page text, snapshots, DOM,
console/network reads, and tab metadata from `tabs_context_mcp`) and **action**
access (click/type/scroll, forms, navigation, new tabs with URLs, uploads,
JavaScript, GIF recording). Blank tabs (`about:blank`) do not require a site
permission. `tabs_context_mcp` omits tabs whose origins are blocked or have not
been granted read consent.

In the default CLI **ask** mode, the extension asks the running OpenClaude
session before the first read or action on an origin. The CLI shows a dialog
with these choices:

- Allow this action
- Always allow actions on this site (session)
- Always allow on this site (persistent; stored in the extension options)
- Decline

High-risk origins, sensitive fields, and plan-mode prompts are one-time only
and are never saved. Session grants live in the service worker and clear when
the MCP session disconnects or `/clear` runs.

The extension's **Site permissions** options page remains the persistent
allowlist and works even when no interactive CLI is attached (for example
`--print` or headless runs, which auto-deny unknown prompts). "Allow all sites"
applies to read access only and is not recommended.

Permission modes map as follows:

- default / accept edits: CLI tool approval plus extension site prompts (`ask`)
- plan: only GIF recording, new tabs, and `tabs_context_mcp(createIfEmpty)`
  prompt (`follow_a_plan`)
- auto: CLI auto classifier approves calls, then the extension skips site
  checks for that approved call (`skip_site_check`)
- full access / bypass: `skip_all_permission_checks` skips extension site
  prompts, but blocked origins, high-risk handling where applicable, and
  sensitive-field guards still apply

### Security policy

Blocked and high-risk origins are configured in CLI settings or
`~/.openclaude.json` (`chromeSecurity`, or `openClaudeInChrome.security` for
settings/managed policy). Supported fields:

```json
{
  "chromeSecurity": {
    "blockedOrigins": ["https://bank.example.com", "*.internal.example"],
    "highRiskOrigins": ["https://admin.example.com"],
    "trustedHighRiskOrigins": ["*.trusted-partner.com"],
    "highRiskHeuristics": true
  }
}
```

- `blockedOrigins` are hard-denied in every mode, including full access.
- `highRiskOrigins` require a fresh one-time action confirmation every time in
  ask mode; auto/full access skip site prompts as described above, and
  high-risk grants are never persisted.
- `trustedHighRiskOrigins` opt an origin out of built-in high-risk heuristics.
- Built-in heuristics flag banking, trading, crypto, government, and email
  account origins by host pattern. Set `highRiskHeuristics: false` to disable
  them. High-risk actions are never persisted to the allowlist.

User `settings.json`, flag settings, and managed policy settings are merged in
that order (managed policy has the highest priority); project/local settings
are ignored so an untrusted repository cannot weaken origin policy.
`permissions.deny` rules for `mcp__openclaude-in-chrome__*` remain the CLI-side
hard deny control. Project-scoped `env` cannot set `OPENCLAUDE_ENABLE_CFC` or
`OPENCLAUDE_CHROME_PERMISSION_MODE`; only user settings, flag/policy settings,
the CLI flag, or `/chrome` can enable the feature or change its permission
mode.

Safety parity is intentionally local and conservative: OpenClaude does not
call an Anthropic-hosted safety classifier or remote blocklist. Sensitive
fields (passwords, one-time codes, card numbers/CSC) always require explicit
one-time confirmation and are refused outright in full access mode.


## Tools

Core tools: `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`, `navigate`,
`read_page`, `get_page_text`, `find`, `computer`, `javascript_tool`,
`read_console_messages`, `read_network_requests`, `resize_window`.

M2 tools: `form_input`, `browser_batch`, `file_upload`, `upload_image`,
`gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan`,
`list_connected_browsers`, `select_browser`, `switch_browser`.

- `navigate` supports `action: "goto" | "back" | "forward" | "reload"` and waits
  for the page load to finish, returning the final URL and title.
- `read_page` uses the Chrome accessibility tree over CDP with
  `depth`, `filter: "interactive"`, and `ref_id` subtree support, including
  same-origin frames and open shadow DOM. Refs stay scoped to the tab snapshot.
- `find` ranks matches by accessible name/role/value/description and returns
  refs (including on-demand refs for matching text nodes).
- `computer` supports `left_click`, `right_click`, `double_click`,
  `triple_click`, `middle_click`, `hover`, `left_click_drag`, `type`, `key`
  (combos like `Meta+A`), `scroll`, `scroll_to`, `wait`, `zoom`, and
  `screenshot`. Input is dispatched through CDP so events are trusted.
- Screenshots support `format` (`png`/`jpeg`), `quality`, `full_page`,
  `ref`/`clip` regions, and `save_path` (written by the CLI under the working
  directory after credential and symlink checks). Images are scaled down to fit
  the 1 MB bridge frame limit.
- Console and network reads use CDP `Runtime`, `Log`, and `Network` events with
  per-tab 1000-entry ring buffers, filtering, `clear`, and header redaction
  (`cookie`, `authorization`, `set-cookie`, and similar headers are never
  returned). Buffers reset on main-frame navigation.

- `form_input` fills text/textarea/select/checkbox/radio/contenteditable
  fields, refreshes stale refs, and requires `confirm_sensitive` for
  password/OTP/credit-card fields (refused in full access mode).
- `browser_batch` runs up to 25 page tool calls in order (no nested batches or
  permission-mode changes), stopping on the first error unless
  `continueOnError` is set.
- `file_upload` and `upload_image` stream files to the extension in chunks
  (10 MB total cap). The CLI rejects missing files, directories, hard links,
  credential-like names, symlinks escaping the working directory, and files
  blocked by Read deny/ask rules. Uploads work through CDP or the content
  script fallback and are consumed once attached to the page.
- `gif_creator` records viewport frames (`start`, `add_frame`, `stop`,
  `export`; 100 frames / 60 s / 64 MB caps) and encodes GIF89a locally. Export
  downloads chunked bytes and writes them under the working directory with the
  same safe-path checks as screenshots.
- `shortcuts_list` / `shortcuts_execute` replay user-defined shortcuts from
  the options page (`openClaudeShortcuts`; max 25 steps, no nested shortcut
  execution).
- `update_plan` stores a per-tab plan and step list that the popup displays.
- `list_connected_browsers`, `select_browser`, and `switch_browser` show and
  change which connected browser profile serves tool calls; `/chrome` also
  lists connected browsers.

## Tab lifecycle and session reset

Tabs opened by OpenClaude (`tabs_create_mcp`, `tabs_context_mcp` with
`createIfEmpty`, or owned by the session) are tracked and grouped under an
**OpenClaude** tab group. `tabs_close_mcp` closes owned tabs without extra
consent and requires the interactive-action allowlist for other tabs. On
`/clear`, the CLI sends `session_reset`, which clears uploads/downloads/GIF
buffers, detaches CDP, removes session plans, and closes all session-owned
tabs. Disconnecting the CLI (`mcp_disconnected`) clears transient state and
closes only empty owned tabs.

Chrome shows its "debugging this browser" infobar while the extension is
attached through the `debugger` permission. The extension detaches on tab
close, idle timeout, `session_reset`, and when the CLI disconnects. When the
debugger cannot attach (for example because DevTools is already open on the
tab), page tools fall back to the content script; console/network capture in
that fallback covers only the current page lifetime.

## Sending prompts

The extension popup can send a prompt to the running OpenClaude session over the
native messaging bridge. OpenClaude enqueues it as a user prompt (see
`usePromptsFromOpenClaudeInChrome`).

## Security notes

- Only the native host named `com.openclaude.browser_extension` can connect.
- Runtime messages are accepted only from the same extension ID, and content
  script messages only from the background service worker.
- Page content is exposed to the agent for allowed origins only.
- Permission requests sent to the CLI contain only request id, origin,
  category, tool name, optional risk tag, and a short action summary — never
  page content or full URLs. The same is true for analytics.
- Blocked/high-risk origin policy is merged from CLI global config, settings,
  and managed policy settings, then enforced in the extension before any
  action.
- No telemetry or page data is sent to Anthropic or any third party.
