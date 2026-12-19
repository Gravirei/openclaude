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

OpenClaude cannot read a page until you allow that origin in the extension's
**Site permissions** options page. Tab listing and blank new tabs do not require
a site permission. "Allow all sites" is available but not recommended.

Interactive actions (clicking, typing, scrolling, navigation, opening a URL in
a new tab, and `javascript_tool`) require a second per-origin allowlist while
OpenClaude is in the default **ask** mode: add the origin under **Interactive
actions** in the options page. Switching OpenClaude to full access (for example
by switching the CLI permission mode) sends `skip_all_permission_checks` and
bypasses this check.

## Tools

Core tools: `tabs_context_mcp`, `tabs_create_mcp`, `navigate`,
`read_page`, `get_page_text`, `find`, `computer`, `javascript_tool`,
`read_console_messages`, `read_network_requests`, `resize_window`.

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
- Page content is exposed to the agent for allowed origins only.
- No telemetry or page data is sent to Anthropic or any third party.
