// Shared helpers for replaying browser_batch calls and shortcuts.

export const MAX_BATCH_CALLS = 25
export const MAX_SHORTCUT_STEPS = 25
export const MAX_AGGREGATE_IMAGES = 4
export const MAX_AGGREGATE_IMAGE_CHARS = 500_000
export const MAX_AGGREGATE_TEXT_CHARS = 150_000

export function normalizeContent(result) {
  if (typeof result === 'string') {
    return result.length > 0 ? [{ type: 'text', text: result }] : []
  }
  if (result && typeof result === 'object' && Array.isArray(result.content)) {
    const blocks = []
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text })
      } else if (
        block.type === 'image' &&
        typeof block.data === 'string' &&
        typeof block.mimeType === 'string'
      ) {
        blocks.push({
          type: 'image',
          data: block.data,
          mimeType: block.mimeType,
        })
      }
    }
    return blocks
  }
  if (result === undefined || result === null) return []
  return [{ type: 'text', text: String(result) }]
}

function isStep(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.tool === 'string' &&
    value.tool.length > 0 &&
    (value.input === undefined ||
      (value.input !== null &&
        typeof value.input === 'object' &&
        !Array.isArray(value.input)))
  )
}

export function normalizeShortcuts(raw) {
  if (!Array.isArray(raw)) return []
  const shortcuts = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!id || !name) continue
    const steps = Array.isArray(item.steps)
      ? item.steps
          .filter(isStep)
          .map(step => ({
            tool: step.tool,
            input: step.input ? { ...step.input } : {},
          }))
      : []
    shortcuts.push({
      id,
      name,
      description:
        typeof item.description === 'string' ? item.description : '',
      steps,
    })
  }
  return shortcuts
}

export function formatShortcutList(shortcuts) {
  return JSON.stringify(
    {
      shortcuts: shortcuts.map(shortcut => ({
        id: shortcut.id,
        name: shortcut.name,
        description: shortcut.description,
        stepCount: shortcut.steps.length,
      })),
    },
    null,
    2,
  )
}

/**
 * Replays tool steps sequentially through executeStep(tool, input, index).
 * Results are aggregated as content blocks in order with text/image caps.
 */
export async function replaySteps(steps, options = {}) {
  const {
    executeStep,
    maxSteps = MAX_BATCH_CALLS,
    continueOnError = false,
    rejectTools = [],
    maxImages = MAX_AGGREGATE_IMAGES,
    maxImageChars = MAX_AGGREGATE_IMAGE_CHARS,
    maxTextChars = MAX_AGGREGATE_TEXT_CHARS,
  } = options
  if (typeof executeStep !== 'function') {
    throw new Error('replaySteps requires an executeStep function')
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('No calls to execute')
  }
  if (steps.length > maxSteps) {
    throw new Error(`Too many calls: ${steps.length} exceeds limit of ${maxSteps}`)
  }
  const content = []
  let imageCount = 0
  let imageChars = 0
  let textChars = 0
  let completed = 0
  let failures = 0

  const addText = text => {
    const value = String(text ?? '')
    if (!value || textChars >= maxTextChars) return
    const remaining = maxTextChars - textChars
    if (value.length <= remaining) {
      content.push({ type: 'text', text: value })
      textChars += value.length
      return
    }
    const slice = value.slice(0, Math.max(0, remaining - 20))
    const marker = '\n... (truncated)'
    const finalText = `${slice}${marker}`
    content.push({ type: 'text', text: finalText })
    textChars += finalText.length
  }

  const appendResult = result => {
    for (const block of normalizeContent(result)) {
      if (block.type === 'text') {
        addText(block.text)
      } else if (block.type === 'image') {
        if (
          imageCount >= maxImages ||
          imageChars + block.data.length > maxImageChars
        ) {
          addText('[image omitted: result size limit reached]')
        } else {
          imageCount++
          imageChars += block.data.length
          content.push(block)
        }
      }
    }
  }

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]
    if (!isStep(step)) {
      throw new Error(`Invalid step at index ${index}`)
    }
    if (rejectTools.includes(step.tool)) {
      throw new Error(`Tool ${step.tool} is not allowed in this context`)
    }
    const input = step.input ? { ...step.input } : {}
    try {
      const result = await executeStep(step.tool, input, index)
      completed++
      appendResult(result)
    } catch (error) {
      failures++
      const message = String(error?.message || error)
      addText(`Step ${index + 1} (${step.tool}) failed: ${message}`)
      if (!continueOnError) {
        return { content, isError: true, completed, failures }
      }
    }
  }

  return {
    content,
    ...(failures > 0 && { isError: true }),
    completed,
    failures,
  }
}
