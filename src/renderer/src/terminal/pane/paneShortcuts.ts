import type { LivePaneRef } from './paneTypes'

// Commands shared by xterm and the structured composer. Leave native editing,
// focus navigation and IME handling to the currently focused input.
export function handlePaneShortcut(ev: KeyboardEvent, live: LivePaneRef['current']) {
  if (ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return false
  const mac = live.isMac
  if (ev.key === 'F2' || (mac && ev.metaKey && ev.shiftKey && ev.code === 'KeyR')) {
    ev.preventDefault()
    live.startInlineRename()
    return true
  }
  // Split right: Cmd+D on Mac, Alt+Shift+D or Ctrl+Shift+D on Windows
  if (
    (mac && ev.metaKey && !ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
    (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyD')
  ) {
    ev.preventDefault()
    live.onSplit(live.pane.id, 'horizontal', 'shell')
    return true
  }
  // Split down: Cmd+Shift+D on Mac, Alt+Shift+E or Ctrl+Shift+E on Windows
  if (
    (mac && ev.metaKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
    (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyE')
  ) {
    ev.preventDefault()
    live.onSplit(live.pane.id, 'vertical', 'shell')
    return true
  }
  // Maximize / Restore
  if (
    (mac && ev.metaKey && ev.shiftKey && ev.key === 'Enter') ||
    (!mac && ev.altKey && ev.shiftKey && ev.code === 'KeyZ')
  ) {
    ev.preventDefault()
    live.onToggleZoom(live.pane.id)
    return true
  }
  return false
}
