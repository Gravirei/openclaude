import { describe, expect, test } from 'bun:test'
import {
  BROWSER_TOOLS,
  getBrowserTool,
  parseBrowserToolArgs,
} from './tools.js'

describe('browser tool registry', () => {
  test('exposes the MVP tool names used by prompts and rendering', () => {
    expect(BROWSER_TOOLS.map(tool => tool.name)).toEqual([
      'tabs_context_mcp',
      'tabs_create_mcp',
      'navigate',
      'read_page',
      'get_page_text',
      'find',
      'computer',
      'javascript_tool',
      'read_console_messages',
      'read_network_requests',
      'resize_window',
    ])
    expect(getBrowserTool('tabs_context_mcp')).toBeDefined()
    expect(getBrowserTool('gif_creator')).toBeUndefined()
  })

  test('accepts valid arguments and rejects invalid ones', () => {
    expect(parseBrowserToolArgs('navigate', { url: 'https://example.test' }).success).toBe(true)
    expect(parseBrowserToolArgs('navigate', { action: 'reload', tabId: 3 }).success).toBe(true)
    expect(parseBrowserToolArgs('computer', { action: 'left_click', ref: 'e12' }).success).toBe(true)
    expect(
      parseBrowserToolArgs('computer', {
        action: 'screenshot',
        format: 'jpeg',
        quality: 80,
        full_page: true,
        save_path: 'shots/page.jpg',
      }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('computer', { action: 'triple_click', coordinate: [1, 2] }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('computer', { action: 'left_click_drag', start_ref: 'e1', ref: 'e2' })
        .success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('read_page', { filter: 'interactive', depth: 2, ref_id: 'e1' }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('read_console_messages', { level: 'error', limit: 10, clear: true })
        .success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('read_network_requests', {
        method: 'GET',
        status: '4xx',
        resourceType: 'xhr',
        limit: 5,
        clear: true,
      }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('computer', { action: 'explode' }).success).toBe(false)
    expect(parseBrowserToolArgs('read_page', { filter: 'bogus' }).success).toBe(false)
    expect(parseBrowserToolArgs('unknown_tool', {}).success).toBe(false)
  })
})
