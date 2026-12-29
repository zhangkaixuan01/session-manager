import { useSyncExternalStore } from 'react'
import type { TerminalPaneModel as Pane } from '@shared/types'

type Ref = Pick<Pane, 'id' | 'incarnation'>
export type InterruptedInput = {
  seq: number
  stage: 'paste-unknown' | 'pasted' | 'enter-refused' | 'submit-unknown'
}
type PaneInfo = {
  number?: string
  project?: string
  selected?: boolean
  state?: string
  interrupted?: InterruptedInput
  binding?: 'manual' | 'foreign'
}

// The desktop mirrors the bot's identifiers only for this connection. Do not
// persist chat contents or bind a number to a new process in a reused pane.
const panes = new Map<string, PaneInfo>()
const listeners = new Set<() => void>()
let selection: Ref | undefined
let projects: ReadonlySet<string> = new Set()
let prompts = false
const key = (p: Ref) => p.id + ':' + p.incarnation
const changed = () => listeners.forEach((notify) => notify())
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

export function publishPaneInfo(p: Ref, patch: Partial<PaneInfo>) {
  const previous = panes.get(key(p))
  if (
    Object.keys(patch).every((k) => previous?.[k as keyof PaneInfo] === patch[k as keyof PaneInfo])
  )
    return
  panes.set(key(p), { ...previous, ...patch })
  changed()
}

export function selectFeishuPane(p?: Ref) {
  if (selection && p && key(selection) === key(p) && panes.get(key(p))?.selected) return
  if (selection) publishPaneInfo(selection, { selected: false })
  selection = p && { id: p.id, incarnation: p.incarnation }
  if (p) publishPaneInfo(p, { selected: true })
}

export function forgetPaneInfo(p: Ref) {
  if (selection && key(selection) === key(p)) selection = undefined
  if (panes.delete(key(p))) changed()
}

export function setPaneProjects(next: ReadonlySet<string>, allowPrompts: boolean) {
  projects = next
  prompts = allowPrompts
  if (!next.size) {
    selection = undefined
    for (const [id, { binding, interrupted }] of panes) {
      // A new pairing must not silently clear a pending local safety check.
      if (binding || interrupted) panes.set(id, { binding, interrupted })
      else panes.delete(id)
    }
  }
  changed()
}

export const projectShared = (cwd: string) => projects.has(cwd)
export const promptsShared = () => prompts
export const paneInfo = (p: Ref) => panes.get(key(p))
export const requiresBindingReview = (p: Ref) => !!paneInfo(p)?.binding

export function useFeishuPane(p: Ref) {
  return useSyncExternalStore(subscribe, () => paneInfo(p))
}
export function useProjectShared(cwd: string) {
  return useSyncExternalStore(subscribe, () => projectShared(cwd))
}
export function usePromptsShared() {
  return useSyncExternalStore(subscribe, promptsShared)
}

// Desktop lookup is read-only. Never allocate a bot number or change the chat target here.
export function feishuNumber(p: Pane) {
  if (p.status === 'exited' || p.agentKind === 'shell' || !projectShared(p.cwd)) return
  return paneInfo(p)?.number
}

export function useFeishuNumber(p?: Pane) {
  return useSyncExternalStore(subscribe, () => p && feishuNumber(p))
}

export function useNumberedPane(panes: Pane[], number?: string) {
  return useSyncExternalStore(subscribe, () =>
    number ? panes.find((p) => feishuNumber(p) === number) : undefined
  )
}
