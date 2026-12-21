const connection = document.getElementById('connection')
const version = document.getElementById('version')
const protocol = document.getElementById('protocol')
const mode = document.getElementById('mode')
const readGrants = document.getElementById('readGrants')
const actionGrants = document.getElementById('actionGrants')
const denies = document.getElementById('denies')
const permissions = document.getElementById('permissions')
const message = document.getElementById('message')

function formatList(values) {
  if (!Array.isArray(values) || values.length === 0) return 'None'
  return values.join(', ')
}

function render(response) {
  const connected = Boolean(response?.connected)
  connection.textContent = connected
    ? 'Connected to OpenClaude'
    : 'Not connected — start OpenClaude with --chrome'
  connection.className = connected ? 'ok' : 'bad'
  const manifest = chrome.runtime.getManifest?.() || {}
  version.textContent = response?.extensionVersion || manifest.version || 'unknown'
  protocol.textContent = response?.protocolVersion != null
    ? `v${response.protocolVersion}`
    : 'unknown'
  mode.textContent = response?.permissionMode || 'ask'
  readGrants.textContent = formatList(response?.sessionGrants?.read)
  actionGrants.textContent = formatList(response?.sessionGrants?.action)
  const denied = [
    ...(response?.sessionDenies?.read || []).map(origin => `${origin} (read)`),
    ...(response?.sessionDenies?.action || []).map(origin => `${origin} (action)`),
  ]
  denies.textContent = denied.length ? denied.join(', ') : 'None'
  const manifestPermissions = Array.isArray(response?.permissions)
    ? response.permissions
    : Array.isArray(manifest.permissions)
      ? manifest.permissions
      : []
  const requiredPermissions = [
    'nativeMessaging',
    'tabs',
    'activeTab',
    'scripting',
    'storage',
    'debugger',
    'tabGroups',
  ]
  const missingPermissions = requiredPermissions.filter(
    permission => !manifestPermissions.includes(permission),
  )
  permissions.textContent = manifestPermissions.length
    ? manifestPermissions.join(', ') +
      (missingPermissions.length
        ? ` · Missing required: ${missingPermissions.join(', ')}`
        : '')
    : 'None'
  permissions.className = missingPermissions.length ? 'warn' : ''
  if (missingPermissions.length) {
    message.textContent = `Missing required permissions: ${missingPermissions.join(', ')}. Reload the extension or check manifest.json.`
  } else if (!connected) {
    message.textContent =
      'Not connected yet. Ensure OpenClaude is running with --chrome, then click Reconnect after reloading the extension.'
  } else {
    message.textContent = ''
  }
}

function refresh() {
  message.textContent = 'Checking…'
  chrome.runtime.sendMessage({ type: 'openclaude_status' }, response => {
    if (chrome.runtime.lastError || !response) {
      connection.textContent = 'Unable to query the extension background worker'
      connection.className = 'bad'
      message.textContent = chrome.runtime.lastError?.message || ''
      return
    }
    render(response)
  })
}

document.getElementById('refresh').addEventListener('click', refresh)
document.getElementById('reconnect').addEventListener('click', () => {
  message.textContent = 'Reconnecting…'
  chrome.runtime.sendMessage({ type: 'openclaude_reconnect' }, response => {
    message.textContent = response?.connected
      ? 'Reconnected to the native host.'
      : 'Reconnect requested; waiting for the CLI native host to start.'
    setTimeout(refresh, 400)
  })
})
document.getElementById('options').addEventListener('click', () => {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage()
  } else {
    window.open(chrome.runtime.getURL('options.html'))
  }
})

refresh()
setInterval(() => {
  if (document.visibilityState === 'visible') refresh()
}, 3000)
