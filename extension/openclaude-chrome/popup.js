const status = document.getElementById('status')
const prompt = document.getElementById('prompt')
const planElement = document.getElementById('plan')

async function loadPlan() {
  if (!chrome.storage.session?.get) return
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tab?.id) return
    const stored = await chrome.storage.session.get({ openClaudePlans: {} })
    const entry = stored.openClaudePlans?.[String(tab.id)]
    if (entry?.plan) {
      const steps =
        Array.isArray(entry.steps) && entry.steps.length > 0
          ? `\n(${entry.steps.length} steps)`
          : ''
      planElement.textContent = `Plan:\n${entry.plan}${steps}`
    }
  } catch {
    // storage.session may be unavailable; ignore plan display.
  }
}

chrome.runtime.sendMessage({ type: 'openclaude_status' }, response => {
  status.textContent = response?.connected
    ? 'Connected to OpenClaude'
    : 'Not connected — start OpenClaude with --chrome'
})

document.getElementById('send').addEventListener('click', async () => {
  const text = prompt.value.trim()
  if (!text) return
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  chrome.runtime.sendMessage(
    { type: 'openclaude_prompt', prompt: text, tabId: tab?.id },
    response => {
      status.textContent = response?.ok
        ? 'Prompt sent'
        : `Failed: ${response?.error || 'unknown error'}`
      if (response?.ok) prompt.value = ''
    },
  )
})

document.getElementById('options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage()
})

loadPlan()
