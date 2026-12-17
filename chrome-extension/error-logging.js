// Enable in an extension DevTools console with
// localStorage.setItem('nessie.extension.faults', '1') in the popup,
// or set globalThis.NESSIE_EXTENSION_FAULT_LOG = true in the worker console.
// Diagnostics stay in the extension console and contain only fixed codes.
const codes = new Set([
  'tab_attach_failed', 'tab_cleanup_failed', 'native_post_failed', 'native_frame_invalid',
  'native_disconnected', 'native_disconnect_failed',
  'import_offer_invalid', 'import_failed', 'import_permission_cleanup_failed', 'import_disconnected',
])
const seen = new Set()

export const logExtensionFault = (code) => {
  try {
    const enabled = globalThis.NESSIE_EXTENSION_FAULT_LOG === true
      || globalThis.localStorage?.getItem('nessie.extension.faults') === '1'
    if (!enabled || !codes.has(code) || seen.has(code)) return
    seen.add(code)
    console.warn('[Nessie Connected Browser]', code)
  } catch {
    // Diagnostics cannot interfere with browser actions.
  }
}
