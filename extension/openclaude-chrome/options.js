const originInput = document.getElementById('origin')
const allowAll = document.getElementById('allowAll')
const list = document.getElementById('origins')
const actionList = document.getElementById('actionOrigins')
const status = document.getElementById('status')
const shortcutsList = document.getElementById('shortcuts')
const shortcutsJson = document.getElementById('shortcutsJson')
const SHORTCUT_STORAGE_KEY = 'openClaudeShortcuts'
const MAX_SHORTCUT_STEPS = 25

async function load() {
  const stored = await chrome.storage.local.get({
    allowedOrigins: [],
    allowedActionOrigins: [],
    allowAll: false,
    [SHORTCUT_STORAGE_KEY]: [],
  })
  allowAll.checked = stored.allowAll
  render(list, stored.allowedOrigins, saveOrigins)
  render(actionList, stored.allowedActionOrigins, saveActionOrigins)
  await renderShortcuts(stored[SHORTCUT_STORAGE_KEY] || [])
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tab?.url) {
    try {
      originInput.value = new URL(tab.url).origin
    } catch {
      // Leave blank for unsupported URLs.
    }
  }
}

function render(container, origins, saveFn) {
  container.replaceChildren()
  for (const origin of origins) {
    const li = document.createElement('li')
    li.textContent = origin
    const remove = document.createElement('button')
    remove.textContent = 'Remove'
    remove.style.marginLeft = '8px'
    remove.addEventListener('click', () => saveFn(origins.filter(o => o !== origin)))
    li.appendChild(remove)
    container.appendChild(li)
  }
}

function validateShortcutsInput(value) {
  if (!Array.isArray(value)) throw new Error('Shortcuts must be a JSON array')
  const seen = new Set()
  const normalized = []
  for (let index = 0; index < value.length; index++) {
    const item = value[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Shortcut ${index + 1} must be an object`)
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!id || !name) throw new Error(`Shortcut ${index + 1} requires id and name`)
    if (seen.has(id)) throw new Error(`Duplicate shortcut id: ${id}`)
    seen.add(id)
    if (!Array.isArray(item.steps) || item.steps.length === 0) {
      throw new Error(`Shortcut ${id} requires at least one step`)
    }
    if (item.steps.length > MAX_SHORTCUT_STEPS) {
      throw new Error(`Shortcut ${id} exceeds ${MAX_SHORTCUT_STEPS} steps`)
    }
    const steps = item.steps.map((step, stepIndex) => {
      if (!step || typeof step !== 'object' || typeof step.tool !== 'string' || !step.tool.trim()) {
        throw new Error(`Shortcut ${id} step ${stepIndex + 1} requires a tool name`)
      }
      if (
        step.tool.trim() === 'shortcuts_execute' ||
        step.tool.trim() === 'browser_batch' ||
        step.tool.trim() === 'set_permission_mode'
      ) {
        throw new Error(`Shortcut ${id} cannot call ${step.tool.trim()}`)
      }
      if (
        step.input !== undefined &&
        (step.input === null || typeof step.input !== 'object' || Array.isArray(step.input))
      ) {
        throw new Error(`Shortcut ${id} step ${stepIndex + 1} input must be an object`)
      }
      return { tool: step.tool.trim(), input: step.input ? step.input : {} }
    })
    normalized.push({
      id,
      name,
      description: typeof item.description === 'string' ? item.description : '',
      steps,
    })
  }
  return normalized
}

async function renderShortcuts(shortcuts) {
  shortcutsList.replaceChildren()
  for (const shortcut of shortcuts) {
    const li = document.createElement('li')
    li.textContent = `${shortcut.name} (${shortcut.id})`
    const meta = document.createElement('span')
    meta.className = 'shortcut-meta'
    meta.textContent = `${Array.isArray(shortcut.steps) ? shortcut.steps.length : 0} steps${shortcut.description ? ` — ${shortcut.description}` : ''}`
    li.appendChild(meta)
    const remove = document.createElement('button')
    remove.textContent = 'Remove'
    remove.style.marginLeft = '8px'
    remove.addEventListener('click', async () => {
      const stored = await chrome.storage.local.get({ [SHORTCUT_STORAGE_KEY]: [] })
      const remaining = (stored[SHORTCUT_STORAGE_KEY] || []).filter(item => item?.id !== shortcut.id)
      await chrome.storage.local.set({ [SHORTCUT_STORAGE_KEY]: remaining })
      status.textContent = 'Saved'
      await load()
    })
    li.appendChild(remove)
    shortcutsList.appendChild(li)
  }
  shortcutsJson.value = shortcuts.length ? JSON.stringify(shortcuts, null, 2) : ''
}

async function saveOrigins(origins) {
  await chrome.storage.local.set({
    allowedOrigins: [...new Set(origins)].filter(Boolean),
    allowAll: allowAll.checked,
  })
  status.textContent = 'Saved'
  await load()
}

async function saveActionOrigins(origins) {
  await chrome.storage.local.set({
    allowedActionOrigins: [...new Set(origins)].filter(Boolean),
  })
  status.textContent = 'Saved'
  await load()
}

document.getElementById('add').addEventListener('click', async () => {
  const value = originInput.value.trim()
  if (!value) return
  const stored = await chrome.storage.local.get({ allowedOrigins: [] })
  await saveOrigins([...stored.allowedOrigins, value])
})
document.getElementById('addAction').addEventListener('click', async () => {
  const value = originInput.value.trim()
  if (!value) return
  const stored = await chrome.storage.local.get({ allowedActionOrigins: [] })
  await saveActionOrigins([...stored.allowedActionOrigins, value])
})
document.getElementById('save').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get({ allowedOrigins: [] })
  await saveOrigins(stored.allowedOrigins)
})
allowAll.addEventListener('change', async () => {
  const stored = await chrome.storage.local.get({ allowedOrigins: [] })
  await saveOrigins(stored.allowedOrigins)
})
document.getElementById('saveShortcuts').addEventListener('click', async () => {
  try {
    const raw = shortcutsJson.value.trim()
    const parsed = raw ? JSON.parse(raw) : []
    const normalized = validateShortcutsInput(parsed)
    await chrome.storage.local.set({ [SHORTCUT_STORAGE_KEY]: normalized })
    status.textContent = 'Saved'
    await load()
  } catch (error) {
    status.textContent = `Shortcut error: ${error?.message || error}`
  }
})

load()
