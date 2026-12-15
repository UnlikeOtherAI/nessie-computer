import { logExtensionFault } from './error-logging.js'

const nativeHost = 'works.nessie.executor.browser_import'
const content = document.querySelector('#content')

let offer = null
let port = null
let terminal = false

const status = (message) => {
  content.replaceChildren()
  const paragraph = document.createElement('p')
  paragraph.id = 'status'
  paragraph.textContent = message
  content.append(paragraph)
}

const permissionPattern = (origin) => `${new URL(origin).origin}/*`

const copyCookie = (cookie) => ({
  domain: cookie.domain,
  expirationDate: cookie.expirationDate,
  hostOnly: cookie.hostOnly,
  httpOnly: cookie.httpOnly,
  name: cookie.name,
  path: cookie.path,
  sameSite: cookie.sameSite,
  secure: cookie.secure,
  session: cookie.session,
  value: cookie.value,
})

/** Keep only cookies which Chrome would send to this exact selected host. */
const appliesToSelectedHost = (cookie, origin) => {
  const host = new URL(origin).hostname.toLowerCase()
  const domain = cookie.domain.replace(/^\./, '').toLowerCase()
  return cookie.hostOnly ? domain === host : host === domain || host.endsWith(`.${domain}`)
}

const selectedOrigins = () => [...content.querySelectorAll('input[type="checkbox"]:checked')]
  .map((input) => input.value)

const renderOffer = () => {
  if (!offer) return
  content.replaceChildren()
  const description = document.createElement('p')
  description.textContent = `Copy sessions into ${offer.destination.agentName} for ${offer.destination.userName}. ${offer.destination.retention}`
  content.append(description)
  const explanation = document.createElement('p')
  explanation.textContent = 'Choose each HTTPS site to copy. Nessie never receives passwords, history, or your whole browser profile. Some services also need their separate sign-in site selected.'
  content.append(explanation)
  const sites = document.createElement('fieldset')
  const legend = document.createElement('legend')
  legend.textContent = 'Sites to import'
  sites.append(legend)
  for (const origin of offer.origins) {
    const label = document.createElement('label')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.value = origin
    checkbox.addEventListener('change', updateImportButton)
    label.append(checkbox, document.createTextNode(` ${origin}`))
    sites.append(label)
  }
  content.append(sites)
  const importButton = document.createElement('button')
  importButton.type = 'button'
  importButton.id = 'import'
  importButton.disabled = true
  importButton.textContent = 'Import selected sites'
  importButton.addEventListener('click', async () => {
    try {
      await importSelectedSites()
    } catch {
      logExtensionFault('import_failed')
      status('The selected sites could not be imported. Sign in manually in Nessie instead.')
    }
  })
  content.append(importButton)
}

const updateImportButton = () => {
  const button = content.querySelector('#import')
  if (button) button.disabled = selectedOrigins().length === 0
}

const importSelectedSites = async () => {
  if (!offer || !port) return
  const origins = selectedOrigins()
  if (origins.length === 0) return
  const connection = port
  const requestId = offer.requestId
  let patterns
  const button = content.querySelector('#import')
  if (button) button.disabled = true
  try {
    patterns = origins.map(permissionPattern)
    const granted = await chrome.permissions.request({ origins: patterns, permissions: ['cookies'] })
    if (port !== connection || terminal) return
    if (!granted) {
      status('Chrome did not grant access to the selected sites. Nothing was imported.')
      return
    }
    const imports = []
    for (const origin of origins) {
      // `getAll({url})` hides cookies below the root path. Read only from the
      // extension's just-granted selected-host permissions, then retain the
      // entries Chrome would send to this selected host at any safe path.
      const cookies = (await chrome.cookies.getAll({})).filter((cookie) => appliesToSelectedHost(cookie, origin))
      if (port !== connection || terminal) return
      if (cookies.some((cookie) => cookie.partitionKey !== undefined)) {
        status('This site has partitioned cookies, which this first import does not support. Sign in manually in Nessie instead.')
        return
      }
      imports.push({ cookies: cookies.map(copyCookie), origin })
    }
    connection.postMessage({
      cookies: { imports, version: 1 },
      requestId,
      selectedOrigins: origins,
      type: 'browser_cookie_import.submit.v1',
    })
    status('Importing the selected site sessionsÃ¢â‚¬Â¦')
  } catch {
    if (port === connection && !terminal) {
      logExtensionFault('import_failed')
      status('The selected sites could not be imported. Sign in manually in Nessie instead.')
    }
  } finally {
    if (patterns) {
      try {
        await chrome.permissions.remove({ origins: patterns, permissions: ['cookies'] })
      } catch {
        logExtensionFault('import_permission_cleanup_failed')
      }
    }
  }
}

const parseOffer = (frame) => {
  if (!frame || typeof frame.requestId !== 'string' || !frame.requestId
      || !Array.isArray(frame.origins) || frame.origins.length === 0 || frame.origins.length > 20
      || !frame.destination || typeof frame.destination.agentName !== 'string'
      || typeof frame.destination.userName !== 'string' || typeof frame.destination.retention !== 'string') {
    throw new Error('Invalid import offer')
  }
  for (const origin of frame.origins) {
    if (typeof origin !== 'string') throw new Error('Invalid origin')
    const parsed = new URL(origin)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password
        || (origin !== parsed.origin && origin !== `${parsed.origin}/`)) throw new Error('Invalid origin')
  }
  return frame
}

const closeImport = () => {
  terminal = true
  const connection = port
  port = null
  try {
    connection?.disconnect()
  } catch {
    logExtensionFault('import_disconnected')
  }
}

const handleNativeMessage = (frame) => {
  if (terminal || !port) return
  if (frame?.type === 'browser_cookie_import.offer.v1' && !offer) {
    try {
      offer = parseOffer(frame)
      renderOffer()
      return
    } catch {
      logExtensionFault('import_offer_invalid')
    }
  } else if (frame?.type === 'browser_cookie_import.accepted.v1' && offer && frame.requestId === offer.requestId) {
    closeImport()
    status('Imported. Nessie will verify the selected sites when it next opens this private browser.')
    return
  } else if (!frame || typeof frame.type !== 'string') {
    logExtensionFault('import_offer_invalid')
  }
  closeImport()
  status('No import is ready, or it expired. Start a new import from Nessie.')
}

try {
  const connection = chrome.runtime.connectNative(nativeHost)
  port = connection
  connection.onDisconnect.addListener(() => {
    const failed = Boolean(chrome.runtime.lastError)
    if (port !== connection || terminal) return
    port = null
    terminal = true
    if (failed || offer) logExtensionFault('import_disconnected')
    if (offer) {
      status('The Nessie desktop companion disconnected. Start a new import from Nessie.')
    } else {
      status('The Nessie desktop companion is unavailable. Start the import again after it is running.')
    }
  })
  connection.onMessage.addListener(handleNativeMessage)
  connection.postMessage({ type: 'browser_cookie_import.hello.v1' })
} catch {
  logExtensionFault('import_disconnected')
  closeImport()
  status('The Nessie desktop companion is unavailable. Start the import again after it is running.')
}
