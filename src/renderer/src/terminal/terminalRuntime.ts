import type { IWindowsPty } from '@xterm/xterm'

/**
 * Platform facts every terminal needs at construction time. Kept outside React props so a
 * restored workspace that boots on the first frame (before `app_info` resolves) still gets a
 * sane default, and live terminals pick up the precise value once it arrives.
 */
type Listener = (pty: IWindowsPty | undefined) => void

const isWindowsUa =
  typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent ?? '')

let windowsPty: IWindowsPty | undefined = isWindowsUa ? { backend: 'conpty' } : undefined
const listeners = new Set<Listener>()

/** ConPTY older than 21376 lacks reliable wrap markers; passing its build makes xterm misread wraps. */
export function buildWindowsPty(buildNumber: number | null | undefined): IWindowsPty {
  return typeof buildNumber === 'number' && buildNumber >= 21376
    ? { backend: 'conpty', buildNumber }
    : { backend: 'conpty' }
}

export function getWindowsPty(): IWindowsPty | undefined {
  return windowsPty
}

export function setWindowsPlatform(os: string | undefined, buildNumber: number | null | undefined) {
  const next = os === 'windows' ? buildWindowsPty(buildNumber) : undefined
  if (next?.backend === windowsPty?.backend && next?.buildNumber === windowsPty?.buildNumber) {
    return
  }
  windowsPty = next
  for (const listener of listeners) listener(next)
}

export function subscribeWindowsPty(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Live xterm paste entry points by pane id, so stage-level drops can use bracketed paste. */
const panePasters = new Map<string, (text: string) => void>()

export function registerPanePaster(paneId: string, paste: (text: string) => void): () => void {
  panePasters.set(paneId, paste)
  return () => {
    if (panePasters.get(paneId) === paste) panePasters.delete(paneId)
  }
}

/** Returns false when the pane has no mounted terminal (caller may fall back to a raw write). */
export function pasteIntoPane(paneId: string, text: string): boolean {
  const paste = panePasters.get(paneId)
  if (!paste) return false
  paste(text)
  return true
}
