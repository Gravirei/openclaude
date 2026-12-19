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
    description: 'Navigate a tab to a URL.',
    inputSchema: z.object({ url: z.string(), tabId }),
  },
  read_page: {
    description:
      'Read the current page as an accessibility-oriented snapshot with element references. Use the refs with the computer tool.',
    inputSchema: z.object({ tabId }),
  },
  get_page_text: {
    description: 'Get the plain text of the current page.',
    inputSchema: z.object({ tabId }),
  },
  find: {
    description: 'Find text on the current page and return matching elements with refs.',
    inputSchema: z.object({ query: z.string(), tabId }),
  },
  computer: {
    description:
      'Interact with the page: click by ref or coordinate, type, send keys, scroll, wait, drag, or take a screenshot. Prefer refs from read_page over raw coordinates.',
    inputSchema: z.object({
      action: z.enum([
        'left_click',
        'right_click',
        'double_click',
        'middle_click',
        'type',
        'key',
        'scroll',
        'wait',
        'left_click_drag',
        'screenshot',
      ]),
      coordinate: z.tuple([z.number(), z.number()]).optional(),
      ref: z.string().optional(),
      text: z.string().optional(),
      scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      duration: z.number().optional(),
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
      'Read console messages from a tab. Use pattern to filter with a regex-compatible string and avoid overwhelming output.',
    inputSchema: z.object({
      pattern: z.string().optional(),
      onlyErrors: z.boolean().optional(),
      tabId,
    }),
  },
  read_network_requests: {
    description: 'Read network requests observed on a tab, optionally filtered by URL pattern.',
    inputSchema: z.object({ urlPattern: z.string().optional(), tabId }),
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
