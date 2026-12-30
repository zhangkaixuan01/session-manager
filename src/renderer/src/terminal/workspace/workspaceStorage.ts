import type {
  PaneAgentKind,
  ProviderId,
  PtyLaunchKind,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { collectLeafIds, pruneMissingLeaves } from '../splitTree'
import { isProviderId, providerToLaunchKind, sessionKey } from '../../utils'

export const STORAGE_LAYOUT_KEY = 'sm-terminal-workspace-v1'
export const STORAGE_RECENT_DIRS_KEY = 'sm-recent-dirs-v1'
export const DEFAULT_TERMINAL_FONT_SIZE = 13.5

export interface PersistedPaneSnapshot {
  collapsed?: boolean
  structured?: boolean
  id: string
  cwd: string
  agentKind: PaneAgentKind
  launchKind?: PtyLaunchKind
  customTitle: string | null
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  boundSourcePath: string | null
  conversion?: TerminalPaneModel['conversion']
  fontSize?: number
}

export interface PersistedWorkspaceSnapshot {
  version?: 1
  layout: SplitLayoutNode | null
  panes: PersistedPaneSnapshot[]
  activePaneId: string | null
  selectedDir: string
}

// A terminated pane can remain visible while a new pane owns its former session.
// Never let traversal order choose which copy resumes. Older snapshots lack a
// process state, so prefer the selected pane in an otherwise tied pair.
export function uniqueBindings(
  snapshot: PersistedWorkspaceSnapshot,
  live?: Record<string, TerminalPaneModel>
): PersistedWorkspaceSnapshot {
  const owners = new Map<string, string>()
  const key = (p: PersistedPaneSnapshot) =>
    p.boundProviderId && p.boundSessionId
      ? sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId.trim() })
      : null
  const priority = (id: string) =>
    (live?.[id]?.status === 'exited' ? 0 : 2) + Number(snapshot.activePaneId === id)
  for (const pane of snapshot.panes) {
    if (live?.[pane.id]?.historyDeleted) continue
    const binding = key(pane)
    if (!binding) continue
    const previous = owners.get(binding)
    if (!previous || priority(pane.id) > priority(previous)) owners.set(binding, pane.id)
  }
  let activePaneId = snapshot.activePaneId
  const panes = snapshot.panes.filter((p) => {
    if (live?.[p.id]?.historyDeleted) {
      if (activePaneId === p.id) activePaneId = null
      return false
    }
    const binding = key(p)
    if (!binding) return true
    const owner = owners.get(binding)!
    if (activePaneId === p.id) activePaneId = owner
    return p.id === owner
  })
  if (panes.length === snapshot.panes.length) return snapshot
  const layout = pruneMissingLeaves(snapshot.layout, new Set(panes.map((p) => p.id)))
  return { ...snapshot, panes, layout, activePaneId }
}

let paneSeq = 1
export function mintPaneId(): string {
  return `pane-${Date.now().toString(36)}-${paneSeq++}`
}

export function launchKindToAgent(kind: PtyLaunchKind): PaneAgentKind {
  if (kind === 'claude' || kind === 'claude-worktree') return 'claude'
  if (kind === 'codex') return 'codex'
  if (kind === 'gemini') return 'gemini'
  return 'shell'
}

export function loadRecentDirs(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_RECENT_DIRS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 8)
    }
  } catch {
    // ignore corrupt localStorage
  }
  return []
}

export const BACKUP_LAYOUT_KEY = STORAGE_LAYOUT_KEY + '-backup'

function validateTree(node: SplitLayoutNode, ids: Set<string>, splits: Set<string>) {
  if (node.type === 'leaf' && ids.delete(node.paneId)) return
  if (
    node.type !== 'split' ||
    typeof node.id !== 'string' ||
    !node.id ||
    splits.has(node.id) ||
    !['horizontal', 'vertical'].includes(node.direction) ||
    !Number.isFinite(node.ratio) ||
    node.ratio <= 0 ||
    node.ratio >= 1
  ) {
    throw new Error('分屏结构无效')
  }
  splits.add(node.id)
  validateTree(node.first, ids, splits)
  validateTree(node.second, ids, splits)
}

export function parseLayout(raw: string): PersistedWorkspaceSnapshot {
  const parsed = JSON.parse(raw) as PersistedWorkspaceSnapshot
  if ((parsed.version !== undefined && parsed.version !== 1) || !Array.isArray(parsed.panes))
    throw new Error('布局格式或版本不受支持')
  const ids = new Set<string>()
  for (const pane of parsed.panes) {
    if (typeof pane?.id !== 'string' || !pane.id || ids.has(pane.id) || pane.id in Object.prototype)
      throw new Error('窗格标识无效')
    if (
      (pane.cwd != null && typeof pane.cwd !== 'string') ||
      (pane.agentKind != null && pane.agentKind !== 'shell' && !isProviderId(pane.agentKind)) ||
      (pane.launchKind != null &&
        !['shell', 'claude', 'codex', 'gemini', 'claude-worktree'].includes(pane.launchKind)) ||
      ((pane.boundSessionId != null || pane.boundProviderId != null) &&
        (typeof pane.boundSessionId !== 'string' ||
          !pane.boundSessionId.trim() ||
          !isProviderId(pane.boundProviderId)))
    )
      throw new Error('窗格启动信息不完整')
    ids.add(pane.id)
  }
  if (parsed.layout !== null) validateTree(parsed.layout, ids, new Set())
  if (ids.size) throw new Error('布局缺少窗格')
  return parsed
}

export function writeLayout(snapshot: PersistedWorkspaceSnapshot, expected: string | null) {
  const next = JSON.stringify(snapshot)
  const prev = localStorage.getItem(STORAGE_LAYOUT_KEY)
  if (prev === next) return next
  if (prev !== expected) throw Error('存储中的布局已变化，请先重新打开应用核对。')
  parseLayout(next)
  if (prev !== null) {
    parseLayout(prev)
    localStorage.setItem(BACKUP_LAYOUT_KEY, prev)
  }
  localStorage.setItem(STORAGE_LAYOUT_KEY, next)
  return next
}

export function loadInitialWorkspace(): {
  raw: string | null
  layout: SplitLayoutNode | null
  panes: Record<string, TerminalPaneModel>
  activePaneId: string | null
  selectedDir: string
} {
  try {
    const raw = localStorage.getItem(STORAGE_LAYOUT_KEY)
    if (raw === null) return { raw, layout: null, panes: {}, activePaneId: null, selectedDir: '' }
    const parsed = uniqueBindings(parseLayout(raw))
    const panes: Record<string, TerminalPaneModel> = {}
    const now = Date.now()
    for (const p of parsed.panes) {
      if (!p || typeof p.id !== 'string') continue
      const savedProvider: ProviderId | null = isProviderId(p.boundProviderId)
        ? p.boundProviderId
        : null
      const savedSessionId =
        typeof p.boundSessionId === 'string' && p.boundSessionId.trim() !== ''
          ? p.boundSessionId.trim()
          : null
      const hasBoundSession = Boolean(savedProvider && savedSessionId)

      const restoredAgentKind: PaneAgentKind = hasBoundSession
        ? savedProvider!
        : isProviderId(p.agentKind)
          ? p.agentKind
          : 'shell'

      const restoredLaunchKind: PtyLaunchKind = hasBoundSession
        ? providerToLaunchKind(savedProvider!)
        : p.launchKind === 'claude' ||
            p.launchKind === 'codex' ||
            p.launchKind === 'gemini' ||
            p.launchKind === 'shell'
          ? p.launchKind
          : restoredAgentKind !== 'shell'
            ? providerToLaunchKind(restoredAgentKind)
            : 'shell'

      // 下次启动时自动恢复上次的分屏布局、目录、任务命名，并直接 resume 已绑定的 Claude / Codex 会话
      panes[p.id] = {
        id: p.id,
        collapsed: p.collapsed === true || undefined,
        cwd: typeof p.cwd === 'string' ? p.cwd : '',
        agentKind: restoredAgentKind,
        launchKind: restoredLaunchKind,
        preferStructured:
          (p.structured === true && ['codex', 'gemini'].includes(restoredLaunchKind)) || undefined,
        customTitle:
          typeof p.customTitle === 'string' && p.customTitle.trim() !== '' ? p.customTitle : null,
        conversion:
          isProviderId(p.conversion?.source) &&
          isProviderId(p.conversion?.target) &&
          typeof p.conversion?.sessionId === 'string' &&
          !!p.conversion.sessionId.trim() &&
          typeof p.conversion.cwd === 'string' &&
          (typeof p.conversion.path === 'string' || p.conversion.path === null) &&
          Array.isArray(p.conversion.warnings) &&
          p.conversion.warnings.every((w) => typeof w === 'string')
            ? p.conversion
            : undefined,
        boundSessionId: hasBoundSession ? savedSessionId : null,
        boundProviderId: hasBoundSession ? savedProvider : null,
        boundSourcePath:
          hasBoundSession && typeof p.boundSourcePath === 'string' ? p.boundSourcePath : null,
        fontSize:
          typeof p.fontSize === 'number' && p.fontSize >= 10 && p.fontSize <= 22
            ? p.fontSize
            : DEFAULT_TERMINAL_FONT_SIZE,
        status: 'idle',
        attention: null,
        unreadDone: false,
        turnSeq: 0,
        settledDoneTurnSeq: 0,
        settledNeedsInputTurnSeq: 0,
        incarnation: 1,
        createdAt: now
      }
    }
    const validIds = new Set(Object.keys(panes))
    const cleanLayout = pruneMissingLeaves(parsed.layout, validIds)
    const leaves = collectLeafIds(cleanLayout)
    if (!cleanLayout || leaves.length === 0) {
      return {
        raw,
        layout: null,
        panes: {},
        activePaneId: null,
        selectedDir: typeof parsed.selectedDir === 'string' ? parsed.selectedDir : ''
      }
    }
    const visible = leaves.filter((id) => !panes[id].collapsed)
    const active =
      parsed.activePaneId && visible.includes(parsed.activePaneId) ? parsed.activePaneId : visible[0]
    // 焦点窗格 0ms 立即启动，其余后台恢复分屏按 90ms 梯次错峰启动（上限 450ms），削平冷启动瞬时进程创建尖峰
    let bgOrder = 1
    for (const leafId of leaves) {
      const model = panes[leafId]
      if (!model) continue
      model.bootDelayMs = leafId === active ? 0 : Math.min(450, bgOrder++ * 90)
    }
    return {
      raw,
      layout: cleanLayout,
      panes,
      activePaneId: active ?? null,
      selectedDir: typeof parsed.selectedDir === 'string' ? parsed.selectedDir : ''
    }
  } catch {
    return { raw: null, layout: null, panes: {}, activePaneId: null, selectedDir: '' }
  }
}
