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

MVP: `tabs_context_mcp`, `tabs_create_mcp`, `navigate`, `read_page`,
`get_page_text`, `find`, `computer` (click/type/key/scroll/wait/drag/screenshot),
`javascript_tool`, `read_console_messages`, `read_network_requests`,
`resize_window`.

Console and network reads are collected by the content script from the current
page lifetime; they are not a full DevTools trace.

## Sending prompts

The extension popup can send a prompt to the running OpenClaude session over the
native messaging bridge. OpenClaude enqueues it as a user prompt (see
`usePromptsFromOpenClaudeInChrome`).

## Security notes

- Only the native host named `com.openclaude.browser_extension` can connect.
- Page content is exposed to the agent for allowed origins only.
- No telemetry or page data is sent to Anthropic or any third party.
