import { ownerOf } from '../paneIdentity'
import type {
  PaneAgentKind,
  ProviderId,
  PtyLaunchKind,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { collectLeafIds, pruneMissingLeaves } from '../splitTree'
import { isProviderId, providerToLaunchKind } from '../../utils'

export const STORAGE_LAYOUT_KEY = 'sm-terminal-workspace-v1'
export const STORAGE_RECENT_DIRS_KEY = 'sm-recent-dirs-v1'
export const DEFAULT_TERMINAL_FONT_SIZE = 13.5

export interface PersistedPaneSnapshot {
  id: string
  cwd: string
  agentKind: PaneAgentKind
  launchKind?: PtyLaunchKind
  customTitle: string | null
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  boundSourcePath: string | null
  fontSize?: number
}

export interface PersistedWorkspaceSnapshot {
  layout: SplitLayoutNode | null
  panes: PersistedPaneSnapshot[]
  activePaneId: string | null
  selectedDir: string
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

export function loadInitialWorkspace(): {
  layout: SplitLayoutNode | null
  panes: Record<string, TerminalPaneModel>
  activePaneId: string | null
  selectedDir: string
} {
  try {
    const raw = localStorage.getItem(STORAGE_LAYOUT_KEY)
    if (!raw) {
      return { layout: null, panes: {}, activePaneId: null, selectedDir: '' }
    }
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceSnapshot>
    if (!parsed.layout || !Array.isArray(parsed.panes) || parsed.panes.length === 0) {
      return {
        layout: null,
        panes: {},
        activePaneId: null,
        selectedDir: typeof parsed.selectedDir === 'string' ? parsed.selectedDir : ''
      }
    }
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
      if (ownerOf(panes, savedProvider, savedSessionId)) continue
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
        cwd: typeof p.cwd === 'string' ? p.cwd : '',
        agentKind: restoredAgentKind,
        launchKind: restoredLaunchKind,
        customTitle:
          typeof p.customTitle === 'string' && p.customTitle.trim() !== '' ? p.customTitle : null,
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
        layout: null,
        panes: {},
        activePaneId: null,
        selectedDir: typeof parsed.selectedDir === 'string' ? parsed.selectedDir : ''
      }
    }
    const active =
      parsed.activePaneId && leaves.includes(parsed.activePaneId) ? parsed.activePaneId : leaves[0]
    // 焦点窗格 0ms 立即启动，其余后台恢复分屏按 90ms 梯次错峰启动（上限 450ms），削平冷启动瞬时进程创建尖峰
    let bgOrder = 1
    for (const leafId of leaves) {
      const model = panes[leafId]
      if (!model) continue
      model.bootDelayMs = leafId === active ? 0 : Math.min(450, bgOrder++ * 90)
    }
    return {
      layout: cleanLayout,
      panes,
      activePaneId: active ?? null,
      selectedDir: typeof parsed.selectedDir === 'string' ? parsed.selectedDir : ''
    }
  } catch {
    return { layout: null, panes: {}, activePaneId: null, selectedDir: '' }
  }
}
