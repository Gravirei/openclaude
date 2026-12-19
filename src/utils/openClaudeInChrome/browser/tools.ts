import { z } from 'zod/v4'

/**
 * The browser tool registry owned by OpenClaude.
 *
 * Tool names deliberately match the prompts and TUI rendering already in the
 * repo (`prompt.ts`, `toolRendering.tsx`) so those layers need no rewrites.
 * This is the MVP set; phase 4 adds form_input/upload_image/gif_creator/
 * update_plan/shortcuts_* once the extension implements them.
 */

const tabId = z.number().int().positive().optional()

const definitions = {
  tabs_context_mcp: {
    description:
      'List the tabs in the user\'s Chrome window, including tab IDs and titles. Call this first in a browser session and never reuse tab IDs from an earlier session.',
    inputSchema: z.object({}),
  },
  tabs_create_mcp: {
    description: 'Create a new tab in the user\'s Chrome, optionally navigating to a URL.',
    inputSchema: z.object({ url: z.string().optional() }),
  },
  navigate: {
    description:
      'Navigate a tab: go to a URL (action "goto", default), or go back, forward, or reload. Waits for the page load to finish and returns the final URL and title.',
    inputSchema: z.object({
      url: z.string().optional(),
      action: z.enum(['goto', 'back', 'forward', 'reload']).optional(),
      tabId,
    }),
  },
  read_page: {
    description:
      'Read the current page as an accessibility-oriented snapshot with element references. Supports depth, filter="interactive", and ref_id for a subtree. Use the refs with the computer tool.',
    inputSchema: z.object({
      tabId,
      depth: z.number().int().min(0).optional(),
      filter: z.enum(['all', 'interactive']).optional(),
      ref_id: z.string().optional(),
    }),
  },
  get_page_text: {
    description: 'Get the plain text of the current page.',
    inputSchema: z.object({ tabId }),
  },
  find: {
    description:
      'Find elements matching text by accessible name, role, value, or description and return matching refs.',
    inputSchema: z.object({ query: z.string(), tabId }),
  },
  computer: {
    description:
      'Interact with the page: click by ref or coordinate, hover, drag, type, send keys, scroll, scroll_to, wait, zoom, or take a screenshot. Prefer refs from read_page over raw coordinates. Screenshots support format (png/jpeg), quality, full_page, ref/clip regions, and save_path to write the image under the working directory.',
    inputSchema: z.object({
      action: z.enum([
        'left_click',
        'right_click',
        'double_click',
        'triple_click',
        'middle_click',
        'hover',
        'type',
        'key',
        'scroll',
        'scroll_to',
        'wait',
        'left_click_drag',
        'zoom',
        'screenshot',
      ]),
      coordinate: z.tuple([z.number(), z.number()]).optional(),
      start_coordinate: z.tuple([z.number(), z.number()]).optional(),
      ref: z.string().optional(),
      start_ref: z.string().optional(),
      text: z.string().optional(),
      scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      scroll_amount: z.number().optional(),
      duration: z.number().optional(),
      format: z.enum(['png', 'jpeg']).optional(),
      quality: z.number().int().min(0).max(100).optional(),
      full_page: z.boolean().optional(),
      clip: z
        .tuple([z.number(), z.number(), z.number(), z.number()])
        .optional(),
      zoom_size: z.number().positive().optional(),
      save_path: z.string().optional(),
      tabId,
    }),
  },
  javascript_tool: {
    description:
      'Execute JavaScript in the page context and return the result. Do not use it to trigger browser dialogs (alerts/confirms/prompts), which block the extension.',
    inputSchema: z.object({ text: z.string(), tabId }),
  },
  read_console_messages: {
    description:
      'Read console messages from a tab. Use pattern (regex string), level or onlyErrors to filter, limit to cap results, verbose for stacks, and clear to reset the buffer.',
    inputSchema: z.object({
      pattern: z.string().optional(),
      onlyErrors: z.boolean().optional(),
      level: z
        .enum(['log', 'info', 'warn', 'warning', 'error', 'debug'])
        .optional(),
      limit: z.number().int().positive().optional(),
      verbose: z.boolean().optional(),
      clear: z.boolean().optional(),
      tabId,
    }),
  },
  read_network_requests: {
    description:
      'Read network requests observed on a tab. Filter by urlPattern, method, status, or resourceType; cap with limit; clear to reset the buffer. Sensitive headers are redacted.',
    inputSchema: z.object({
      urlPattern: z.string().optional(),
      method: z.string().optional(),
      status: z.union([z.number().int(), z.string()]).optional(),
      resourceType: z.string().optional(),
      type: z.string().optional(),
      limit: z.number().int().positive().optional(),
      clear: z.boolean().optional(),
      tabId,
    }),
  },
  resize_window: {
    description: 'Resize the browser window in which the tab lives.',
    inputSchema: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      tabId,
    }),
  },
} as const

export type BrowserToolName = keyof typeof definitions
export type ChromeToolName = BrowserToolName

export type BrowserToolDefinition = {
  name: BrowserToolName
  description: string
  inputSchema: (typeof definitions)[BrowserToolName]['inputSchema']
}

export const BROWSER_TOOLS: BrowserToolDefinition[] = (
  Object.keys(definitions) as BrowserToolName[]
).map(name => ({
  name,
  description: definitions[name].description,
  inputSchema: definitions[name].inputSchema,
}))

const byName = new Map<BrowserToolName, BrowserToolDefinition>(
  BROWSER_TOOLS.map(tool => [tool.name, tool]),
)

export function getBrowserTool(name: string): BrowserToolDefinition | undefined {
  return byName.get(name as BrowserToolName)
}

export function parseBrowserToolArgs(
  name: string,
  args: unknown,
): { success: true; value: unknown } | { success: false; error: string } {
  const tool = getBrowserTool(name)
  if (!tool) return { success: false, error: `Unknown browser tool: ${name}` }
  const result = tool.inputSchema.safeParse(args ?? {})
  if (!result.success) {
    return { success: false, error: result.error.message }
  }
  return { success: true, value: result.data }
}
