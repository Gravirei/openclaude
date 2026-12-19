const status = document.getElementById('status')
const prompt = document.getElementById('prompt')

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
