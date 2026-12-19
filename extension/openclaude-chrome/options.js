const originInput = document.getElementById('origin')
const allowAll = document.getElementById('allowAll')
const list = document.getElementById('origins')
const actionList = document.getElementById('actionOrigins')
const status = document.getElementById('status')

async function load() {
  const stored = await chrome.storage.local.get({
    allowedOrigins: [],
    allowedActionOrigins: [],
    allowAll: false,
  })
  allowAll.checked = stored.allowAll
  render(list, stored.allowedOrigins, saveOrigins)
  render(actionList, stored.allowedActionOrigins, saveActionOrigins)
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

load()
