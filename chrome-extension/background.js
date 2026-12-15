import { logExtensionFault } from './error-logging.js'

const nativeHost = 'works.nessie.executor.browser'
let active = null

const ownsTab = (session) => active === session && !session.cleanup

const clear = (session) => {
  if (active !== session) return
  session.cleanup ??= Promise.resolve().then(async () => {
    try {
      if (!session.disconnected) session.port.disconnect()
    } finally {
      // Finish any in-flight attach or badge update before clearing the tab.
      await session.setup.catch(() => undefined)
      if (session.attached) await chrome.debugger.detach({ tabId: session.tabId }).catch(() => undefined)
      await chrome.action.setBadgeText({ text: '', tabId: session.tabId }).catch(() => undefined)
      if (active === session) active = null
    }
  }).catch(() => {
    if (active === session) active = null
    logExtensionFault('tab_cleanup_failed')
  })
  return session.cleanup
}

const post = (session, frame) => {
  if (!ownsTab(session)) return
  try {
    session.port.postMessage(frame)
  } catch {
    logExtensionFault('native_post_failed')
    void clear(session)
  }
}

const setUpTab = async (session) => {
  const target = { tabId: session.tabId }
  await chrome.debugger.attach(target, '1.3')
  session.attached = true
  if (!ownsTab(session)) return
  await chrome.action.setBadgeText({ ...target, text: 'ON' })
  if (!ownsTab(session)) return
  await chrome.action.setBadgeBackgroundColor({ ...target, color: '#b45309' })
  if (!ownsTab(session)) return
  post(session, { type: 'connected_browser.tab_selected', tabId: session.tabId })
}

const attachCurrentTab = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tab?.id === undefined || !/^https:\/\//.test(tab.url ?? '')) return
  if (active) await clear(active)
  if (active) return
  const port = chrome.runtime.connectNative(nativeHost)
  const session = { attached: false, cleanup: null, disconnected: false, port, tabId: tab.id }
  active = session
  session.setup = setUpTab(session)
  port.onDisconnect.addListener(() => {
    // Chrome exposes lastError only during this callback.
    const failed = Boolean(chrome.runtime.lastError)
    session.disconnected = true
    if (ownsTab(session)) logExtensionFault(failed ? 'native_disconnect_failed' : 'native_disconnected')
    void clear(session)
  })
  port.onMessage.addListener((frame) => {
    if (!ownsTab(session)) return
    if (!frame || typeof frame.type !== 'string') {
      logExtensionFault('native_frame_invalid')
      return
    }
    if (frame.type === 'connected_browser.stop') {
      void clear(session)
    } else if (['connected_browser.observe', 'connected_browser.act'].includes(frame.type)) {
      // Only typed commands are accepted. No arbitrary DevTools calls are forwarded.
      post(session, { type: 'connected_browser.rejected', reason: 'typed_handler_unavailable' })
    }
  })
  try {
    await session.setup
  } catch {
    if (ownsTab(session)) logExtensionFault('tab_attach_failed')
    await clear(session)
  }
}

chrome.action.onClicked.addListener(async () => {
  try {
    await attachCurrentTab()
  } catch {
    logExtensionFault('tab_attach_failed')
  }
})
chrome.debugger.onDetach.addListener(({ tabId }) => {
  const session = active
  if (session?.tabId !== tabId) return
  session.attached = false
  post(session, { type: 'connected_browser.stopped' })
  void clear(session)
})
chrome.tabs.onRemoved.addListener((tabId) => {
  const session = active
  if (session?.tabId !== tabId) return
  post(session, { type: 'connected_browser.stopped' })
  void clear(session)
})
