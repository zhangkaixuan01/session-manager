import type { TerminalPaneModel as Pane } from '@shared/types'
import { baseName, providerShortLabel } from '../utils'
import { short } from './cards'
import type { WorkspaceData, Settings } from './bot'
import { samePane, type Address } from './replies'
import { paneInfo, publishPaneInfo, requiresBindingReview, selectFeishuPane } from './paneInfo'
import { projectLabel, sharedSessionTitle } from './history'
import { capabilities } from './terminal'

type Sessions = WorkspaceData['allSessions']
// Reuse the lookup for the current immutable React Query snapshot only. Never
// cache a permission decision: projects and pane bindings can change separately.
const indexes = new WeakMap<Sessions, Map<string, Sessions>>()
function matching(p: Pane, sessions: Sessions) {
  if (!p.boundSessionId) return
  let index = indexes.get(sessions)
  if (!index) {
    index = new Map()
    for (const s of sessions) {
      const key = s.providerId + ':' + s.sessionId.toLowerCase()
      const entries = index.get(key)
      if (entries) entries.push(s)
      else index.set(key, [s])
    }
    indexes.set(sessions, index)
  }
  const rows = index.get(p.boundProviderId + ':' + p.boundSessionId.toLowerCase())
  // A duplicate ID in a shared directory cannot authorize the source bound
  // in another one. Protocol-only sessions can still start before discovery.
  if (rows && rows.length > 1 && p.boundSourcePath)
    return rows.filter((s) => s.sourcePath === p.boundSourcePath)
  return rows
}

// Session discovery may finish after a picker or a launch confirmation was sent.
export function canSharePane(p: Pane, projects: string[], sessions: Sessions) {
  if (!projects.includes(p.cwd) || requiresBindingReview(p)) return false
  const matches = matching(p, sessions)
  return !matches || matches.some((s) => s.projectDir === p.cwd)
}

export class Targets {
  private numbers = new Map<string, number>()
  private selected?: Address
  private latestSelectionAt = 0
  private origins = new Map<string, { pane: Address; task: string }>()
  epoch = 0
  constructor(
    private config: Settings,
    private data: () => WorkspaceData
  ) {}
  get panes() {
    return Object.values(this.data().workspace.panes).filter(
      (p) =>
        p.agentKind !== 'shell' && p.status !== 'exited' && this.config.projects.includes(p.cwd)
    )
  }
  get current() {
    const selected = this.selected
    return selected && paneInfo(selected)?.selected
      ? this.panes.find((p) => samePane(selected, p) && this.canShare(p))
      : undefined
  }
  late(at?: number) {
    return at !== undefined && at < this.latestSelectionAt
  }
  noteSelection(at = Date.now()) {
    this.latestSelectionAt = Math.max(at, this.latestSelectionAt)
  }
  select(p?: Address, at = Date.now()) {
    this.epoch++
    this.noteSelection(at)
    this.selected = p
    selectFeishuPane(p)
  }
  resolve(snapshot: Address) {
    const pane = this.panes.find((p) => samePane(snapshot, p))
    if (!pane) throw Error('窗格已退出、重启或换绑，请刷新会话。')
    return pane
  }
  canShare(p: Pane) {
    return canSharePane(p, this.config.projects, this.data().allSessions)
  }
  remember(id: string, pane: Pane, task: string) {
    this.origins.set(id, {
      pane: {
        id: pane.id,
        incarnation: pane.incarnation,
        cwd: pane.cwd,
        agentKind: pane.agentKind,
        boundSessionId: pane.boundSessionId
      },
      task
    })
    if (this.origins.size > 200) this.origins.delete(this.origins.keys().next().value!)
  }
  quoted(parentId: string) {
    const ref = this.origins.get(parentId)
    if (!ref) return
    const pane = this.panes.find(
      (p) => samePane(ref.pane, p) && ref.pane.boundSessionId === p.boundSessionId
    )
    if (pane && this.canShare(pane)) return { pane, task: ref.task }
  }
  numbered(number: number) {
    return this.panes.find((p) => this.numbers.get(p.id + ':' + p.incarnation) === number)
  }
  number(p: Pane) {
    const key = p.id + ':' + p.incarnation
    if (!this.numbers.has(key)) this.numbers.set(key, this.numbers.size + 1)
    const number = '#' + this.numbers.get(key)
    publishPaneInfo(p, { number, project: this.project(p) })
    return number
  }
  project(p: Pane) {
    return short(projectLabel(p.cwd, this.config.projects), 45)
  }
  detail(p: Pane, state: string) {
    const access = capabilities(p)
    const mode =
      !access.writable || !this.canShare(p)
        ? state === '仅查看' || state === '正在启动'
          ? ''
          : '仅查看'
        : access.remotePrompts
          ? '飞书可确认'
          : '本机确认'
    return [this.project(p), state, mode].filter(Boolean).join(' · ')
  }
  label(p: Pane) {
    const session = matching(p, this.data().allSessions)?.find((s) => s.projectDir === p.cwd)
    const name = !this.canShare(p)
      ? this.project(p)
      : p.customTitle || (session && session.title) || baseName(p.cwd)
    return (
      this.number(p) +
      ' ' +
      short(sharedSessionTitle(name), 38) +
      ' · ' +
      (p.agentKind === 'shell' ? 'Shell' : providerShortLabel(p.agentKind))
    )
  }
  identity(origin: Pane) {
    const current = this.current
    const active = samePane(origin, current)
    const source = this.panes.find((p) => samePane(origin, p)) ?? origin
    return {
      source: (active ? '🟢 ' : '⚪ ') + this.label(source),
      destination: active
        ? ''
        : current
          ? '当前选中 🟢 ' + this.label(current)
          : '未选中会话，发「##」查看并选择。'
    }
  }
}
