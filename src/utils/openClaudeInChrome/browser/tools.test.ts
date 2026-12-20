import { describe, expect, test } from 'bun:test'
import {
  BROWSER_TOOLS,
  getBrowserTool,
  parseBrowserToolArgs,
} from './tools.js'

describe('browser tool registry', () => {
  test('exposes the full browser tool set used by prompts and rendering', () => {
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
      'form_input',
      'tabs_close_mcp',
      'browser_batch',
      'file_upload',
      'upload_image',
      'gif_creator',
      'shortcuts_list',
      'shortcuts_execute',
      'update_plan',
      'list_connected_browsers',
      'select_browser',
      'switch_browser',
    ])
    expect(getBrowserTool('tabs_context_mcp')).toBeDefined()
    expect(getBrowserTool('gif_creator')).toBeDefined()
    expect(getBrowserTool('browser_task')).toBeUndefined()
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
    expect(
      parseBrowserToolArgs('tabs_context_mcp', { createIfEmpty: true }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('form_input', { ref: 'e1', value: true }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('form_input', {
        fields: [{ ref: 'e1', value: ['a', 'b'] }],
        confirm_sensitive: true,
      }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('form_input', { ref: 'e1' }).success).toBe(true)
    expect(parseBrowserToolArgs('tabs_close_mcp', { tabId: 4 }).success).toBe(true)
    expect(parseBrowserToolArgs('tabs_close_mcp', {}).success).toBe(false)
    expect(
      parseBrowserToolArgs('browser_batch', {
        calls: [
          { tool: 'read_page', input: { tabId: 1 } },
          { tool: 'find', input: { query: 'x' } },
        ],
        continueOnError: true,
      }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('browser_batch', { calls: [] }).success).toBe(false)
    expect(
      parseBrowserToolArgs('file_upload', {
        tabId: 1,
        ref: 'e1',
        file_paths: ['a.txt', 'b.txt'],
      }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('upload_image', {
        tabId: 1,
        ref: 'e1',
        source_ref: 'e2',
      }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('gif_creator', {
        action: 'export',
        tabId: 1,
        recording_id: 'g1',
        save_path: 'out.gif',
      }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('shortcuts_list', {}).success).toBe(true)
    expect(
      parseBrowserToolArgs('shortcuts_execute', {
        shortcut_id: 's1',
        tabId: 1,
      }).success,
    ).toBe(true)
    expect(
      parseBrowserToolArgs('update_plan', {
        tabId: 1,
        plan: 'do things',
        steps: ['one', { tool: 'read_page' }],
      }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('list_connected_browsers', {}).success).toBe(true)
    expect(
      parseBrowserToolArgs('select_browser', { deviceId: 'dev-1' }).success,
    ).toBe(true)
    expect(parseBrowserToolArgs('switch_browser', {}).success).toBe(true)
  })
})
