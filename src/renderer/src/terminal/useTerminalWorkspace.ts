import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BoundSessionLiveState,
  PaneAgentKind,
  PaneAttentionKind,
  PaneRuntimeStatus,
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import {
  clusterLayoutByProject,
  collectLeafIds,
  equalizeSplits,
  findDirectionalNeighbor,
  pickReplacementFocus,
  pruneMissingLeaves,
  removeLeaf,
  splitLeaf,
  splitProjectAware,
  updateSplitRatio
} from './splitTree'
import { normalizeProjectKey, projectRootFromCwd } from '../utils'

const STORAGE_LAYOUT_KEY = 'sm-terminal-workspace-v1'
const STORAGE_RECENT_DIRS_KEY = 'sm-recent-dirs-v1'
export const DEFAULT_TERMINAL_FONT_SIZE = 13.5

interface PersistedPaneSnapshot {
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

interface PersistedWorkspaceSnapshot {
  layout: SplitLayoutNode | null
  panes: PersistedPaneSnapshot[]
  activePaneId: string | null
  selectedDir: string
}

let paneSeq = 1
function mintPaneId(): string {
  return `pane-${Date.now().toString(36)}-${paneSeq++}`
}

function launchKindToAgent(kind: PtyLaunchKind): PaneAgentKind {
  if (kind === 'claude' || kind === 'claude-worktree') return 'claude'
  if (kind === 'codex') return 'codex'
  return 'shell'
}

function loadRecentDirs(): string[] {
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

function loadInitialWorkspace(): {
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
      const savedProvider: ProviderId | null =
        p.boundProviderId === 'claude' || p.boundProviderId === 'codex' ? p.boundProviderId : null
      const savedSessionId =
        typeof p.boundSessionId === 'string' && p.boundSessionId.trim() !== ''
          ? p.boundSessionId.trim()
          : null
      const hasBoundSession = Boolean(savedProvider && savedSessionId)

      const restoredAgentKind: PaneAgentKind = hasBoundSession
        ? savedProvider!
        : p.agentKind === 'claude' || p.agentKind === 'codex'
          ? p.agentKind
          : 'shell'

      const restoredLaunchKind: PtyLaunchKind = hasBoundSession
        ? savedProvider === 'claude'
          ? 'claude'
          : 'codex'
        : p.launchKind === 'claude' || p.launchKind === 'codex' || p.launchKind === 'shell'
          ? p.launchKind
          : restoredAgentKind === 'claude'
            ? 'claude'
            : restoredAgentKind === 'codex'
              ? 'codex'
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

export interface CreatePaneInput {
  cwd?: string | null
  launchKind: PtyLaunchKind
  /** 新建会话默认传 null（无名字，后续可随时改名）；从历史恢复时带入已有标题 */
  customTitle?: string | null
  boundSessionId?: string | null
  boundProviderId?: ProviderId | null
  boundSourcePath?: string | null
  worktreeName?: string | null
  preferredAnchorPaneId?: string | null
  split?: {
    targetPaneId?: string | null
    direction: SplitDirection
    placeFirst?: boolean
  }
}

export function useTerminalWorkspace(defaultHomeDir?: string | null, isMac = false) {
  const initial = useMemo(() => loadInitialWorkspace(), [])
  const [layout, setLayout] = useState<SplitLayoutNode | null>(initial.layout)
  const [panes, setPanes] = useState<Record<string, TerminalPaneModel>>(initial.panes)
  const [activePaneId, setActivePaneIdState] = useState<string | null>(initial.activePaneId)
  const [zoomedPaneId, setZoomedPaneId] = useState<string | null>(null)
  const [flashingPaneId, setFlashingPaneId] = useState<string | null>(null)
  const [recentDirs, setRecentDirs] = useState<string[]>(() => loadRecentDirs())
  const [selectedDir, setSelectedDir] = useState<string>(initial.selectedDir)

  const panesRef = useRef<Record<string, TerminalPaneModel>>(initial.panes)
  panesRef.current = panes
  const paneRectsRef = useRef<
    Record<string, { left: number; top: number; width: number; height: number }>
  >({})

  const reportPaneRects = useCallback(
    (rects: Record<string, { left: number; top: number; width: number; height: number }>) => {
      paneRectsRef.current = rects
    },
    []
  )

  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusRequestSeq = useRef(1)
  const [focusPulse, setFocusPulse] = useState<{ paneId: string; seq: number } | null>(null)

  const effectiveDefaultDir = useMemo(() => {
    if (selectedDir.trim() !== '') return selectedDir
    if (activePaneId && panes[activePaneId]?.cwd) return panes[activePaneId].cwd
    if (recentDirs[0]) return recentDirs[0]
    return defaultHomeDir ?? ''
  }, [selectedDir, activePaneId, panes, recentDirs, defaultHomeDir])

  const rememberDir = useCallback((dir: string | null | undefined) => {
    const clean = (dir ?? '').trim().replace(/[\\/]+$/, '')
    if (!clean) return
    setSelectedDir(clean)
    setRecentDirs((prev) => {
      const next = [clean, ...prev.filter((d) => d.toLowerCase() !== clean.toLowerCase())].slice(0, 8)
      try {
        localStorage.setItem(STORAGE_RECENT_DIRS_KEY, JSON.stringify(next))
      } catch {
        // ignore quota errors
      }
      return next
    })
  }, [])

  const triggerFlash = useCallback((paneId: string) => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    setFlashingPaneId(paneId)
    flashTimerRef.current = setTimeout(() => {
      setFlashingPaneId((curr) => (curr === paneId ? null : curr))
    }, 550)
  }, [])

  const adjustPaneFontSize = useCallback((paneId: string, delta: number | 'reset') => {
    setPanes((prev) => {
      const target = prev[paneId]
      if (!target) return prev
      const curr = target.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE
      const next =
        delta === 'reset'
          ? DEFAULT_TERMINAL_FONT_SIZE
          : Math.min(22, Math.max(10, Math.round((curr + delta) * 2) / 2))
      if (next === curr) return prev
      return {
        ...prev,
        [paneId]: { ...target, fontSize: next }
      }
    })
  }, [])

  const clearPaneAttention = useCallback((paneId: string) => {
    setPanes((prev) => {
      const target = prev[paneId]
      if (!target || (!target.unreadDone && !target.attention)) return prev
      return {
        ...prev,
        [paneId]: { ...target, unreadDone: false, attention: null }
      }
    })
  }, [])

  const focusPane = useCallback(
    (paneId: string, withFlash = false) => {
      setActivePaneIdState(paneId)
      setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
      clearPaneAttention(paneId)
      setZoomedPaneId((currZoom) => (currZoom && currZoom !== paneId ? null : currZoom))
      if (withFlash) triggerFlash(paneId)
    },
    [clearPaneAttention, triggerFlash]
  )

  // Persist workspace snapshot whenever layout, panes metadata, or selectedDir updates (and flush on unload)
  const persistSnapshot = useCallback(() => {
    try {
      const leafIds = collectLeafIds(layout)
      const persistedPanes: PersistedPaneSnapshot[] = leafIds
        .map((id) => panes[id])
        .filter((p): p is TerminalPaneModel => Boolean(p))
        .map((p) => ({
          id: p.id,
          cwd: p.cwd,
          agentKind: p.agentKind,
          launchKind: p.launchKind === 'claude-worktree' ? 'claude' : p.launchKind,
          customTitle: p.customTitle,
          boundSessionId: p.boundSessionId ?? null,
          boundProviderId: p.boundProviderId ?? null,
          boundSourcePath: p.boundSourcePath ?? null,
          fontSize: p.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE
        }))
      const payload: PersistedWorkspaceSnapshot = {
        layout: leafIds.length > 0 ? layout : null,
        panes: persistedPanes,
        activePaneId,
        selectedDir
      }
      localStorage.setItem(STORAGE_LAYOUT_KEY, JSON.stringify(payload))
    } catch {
      // ignore storage failure
    }
  }, [layout, panes, activePaneId, selectedDir])

  useEffect(() => {
    persistSnapshot()
  }, [persistSnapshot])

  useEffect(() => {
    const onBeforeUnload = () => persistSnapshot()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [persistSnapshot])

  const createPane = useCallback(
    (input: CreatePaneInput): string => {
      const id = mintPaneId()
      const cwd = (input.cwd ?? effectiveDefaultDir).trim()
      if (cwd) rememberDir(cwd)
      const newPane: TerminalPaneModel = {
        id,
        cwd,
        agentKind: launchKindToAgent(input.launchKind),
        launchKind: input.launchKind,
        customTitle:
          input.customTitle && input.customTitle.trim() !== '' ? input.customTitle.trim() : null,
        boundSessionId: input.boundSessionId ?? null,
        boundProviderId: input.boundProviderId ?? null,
        boundSourcePath: input.boundSourcePath ?? null,
        worktreeName: input.worktreeName ?? null,
        fontSize: DEFAULT_TERMINAL_FONT_SIZE,
        status: 'idle',
        attention: null,
        unreadDone: false,
        incarnation: 1,
        createdAt: Date.now()
      }

      panesRef.current = { ...panesRef.current, [id]: newPane }
      setPanes((prev) => ({ ...prev, [id]: newPane }))
      setLayout((prevLayout) => {
        if (input.split?.targetPaneId) {
          return splitLeaf(
            prevLayout,
            input.split.targetPaneId,
            id,
            input.split.direction,
            input.split.placeFirst ?? false
          )
        }
        const getPaneProject = (paneId: string) => {
          const rawDir = paneId === id ? cwd : (panesRef.current[paneId]?.cwd ?? '')
          return {
            key: normalizeProjectKey(rawDir, isMac),
            dir: projectRootFromCwd(rawDir)
          }
        }
        return splitProjectAware(
          prevLayout,
          id,
          normalizeProjectKey(cwd, isMac),
          input.preferredAnchorPaneId ?? activePaneId,
          getPaneProject,
          paneRectsRef.current
        )
      })
      setZoomedPaneId(null)
      setActivePaneIdState(id)
      setFocusPulse({ paneId: id, seq: focusRequestSeq.current++ })
      return id
    },
    [activePaneId, effectiveDefaultDir, isMac, rememberDir]
  )

  /** 打开历史会话：若已在某个窗格运行则直接聚焦闪烁（防双开写坏同一份会话），否则新建/分屏恢复 */
  const openSessionInTerminal = useCallback(
    (
      session: SessionMeta,
      split?: { targetPaneId?: string | null; direction: SplitDirection; placeFirst?: boolean }
    ): { reused: boolean; paneId: string } => {
      const existing = Object.values(panes).find(
        (p) =>
          p.boundSessionId &&
          p.boundSessionId.toLowerCase() === session.sessionId.toLowerCase() &&
          p.status !== 'exited'
      )
      if (existing) {
        focusPane(existing.id, true)
        return { reused: true, paneId: existing.id }
      }
      const inheritedTitle =
        session.title && session.titleSource !== 'dir' ? session.title : null
      const paneId = createPane({
        cwd: session.projectDir ?? effectiveDefaultDir,
        launchKind: session.providerId === 'claude' ? 'claude' : 'codex',
        customTitle: inheritedTitle,
        boundSessionId: session.sessionId,
        boundProviderId: session.providerId,
        boundSourcePath: session.sourcePath,
        split
      })
      return { reused: false, paneId }
    },
    [panes, focusPane, createPane, effectiveDefaultDir]
  )

  const removePaneState = useCallback((paneId: string) => {
    setLayout((prevLayout) => {
      const nextFocus = pickReplacementFocus(prevLayout, paneId)
      const nextLayout = removeLeaf(prevLayout, paneId)
      setActivePaneIdState((curr) => (curr === paneId ? nextFocus : curr))
      if (nextFocus) {
        setFocusPulse({ paneId: nextFocus, seq: focusRequestSeq.current++ })
      }
      return nextLayout
    })
    setZoomedPaneId((curr) => (curr === paneId ? null : curr))
    setPanes((prev) => {
      const copy = { ...prev }
      delete copy[paneId]
      return copy
    })
  }, [])

  const updatePaneMeta = useCallback(
    (
      paneId: string,
      patch: Partial<
        Pick<
          TerminalPaneModel,
          | 'cwd'
          | 'shellLabel'
          | 'customTitle'
          | 'agentKind'
          | 'launchKind'
          | 'boundSessionId'
          | 'boundProviderId'
          | 'boundSourcePath'
        >
      >
    ) => {
      setPanes((prev) => {
        const target = prev[paneId]
        if (!target) return prev
        return { ...prev, [paneId]: { ...target, ...patch } }
      })
    },
    []
  )

  const restartPane = useCallback((paneId: string) => {
    setPanes((prev) => {
      const target = prev[paneId]
      if (!target) return prev
      return {
        ...prev,
        [paneId]: {
          ...target,
          status: 'idle',
          attention: null,
          unreadDone: false,
          incarnation: target.incarnation + 1
        }
      }
    })
    setActivePaneIdState(paneId)
    setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
  }, [])

  const reportPaneStatus = useCallback(
    (
      paneId: string,
      nextStatus: PaneRuntimeStatus,
      detectedAgent?: PaneAgentKind | null,
      needsInputHint = false
    ) => {
      setPanes((prev) => {
        const target = prev[paneId]
        if (!target) return prev
        const isWindowBlurred =
          typeof document !== 'undefined' ? !document.hasFocus() : false
        const isPaneBackground = activePaneId !== paneId || isWindowBlurred
        const becameIdleAfterWork = target.status === 'working' && nextStatus === 'idle'

        let nextAttention: PaneAttentionKind = target.attention ?? null
        if (nextStatus === 'working') {
          if (needsInputHint && isPaneBackground) {
            nextAttention = 'needs-input'
          } else if (!needsInputHint) {
            nextAttention = null
          }
        } else if (nextStatus === 'exited') {
          nextAttention = null
        } else if (needsInputHint && isPaneBackground) {
          nextAttention = 'needs-input'
        } else if (becameIdleAfterWork && isPaneBackground) {
          nextAttention = nextAttention === 'needs-input' ? 'needs-input' : 'done'
        }

        const nextUnread = nextAttention !== null
        const nextAgent =
          detectedAgent && target.agentKind === 'shell' ? detectedAgent : target.agentKind
        if (
          target.status === nextStatus &&
          target.unreadDone === nextUnread &&
          (target.attention ?? null) === nextAttention &&
          target.agentKind === nextAgent
        ) {
          return prev
        }
        return {
          ...prev,
          [paneId]: {
            ...target,
            status: nextStatus,
            attention: nextAttention,
            unreadDone: nextUnread,
            agentKind: nextAgent
          }
        }
      })
    },
    [activePaneId]
  )

  const focusNeighborPane = useCallback(
    (dir: 'left' | 'right' | 'up' | 'down') => {
      const leaves = collectLeafIds(layout)
      if (leaves.length <= 1) return
      const fromId = activePaneId && leaves.includes(activePaneId) ? activePaneId : leaves[0]
      if (!fromId) return
      if (zoomedPaneId) {
        const idx = leaves.indexOf(fromId)
        const delta = dir === 'left' || dir === 'up' ? -1 : 1
        const nextId = leaves[(idx + delta + leaves.length) % leaves.length]
        if (nextId) focusPane(nextId, true)
        return
      }
      const neighbor = findDirectionalNeighbor(paneRectsRef.current, fromId, dir)
      if (neighbor) {
        focusPane(neighbor, true)
      }
    },
    [layout, activePaneId, zoomedPaneId, focusPane]
  )

  const attentionQueues = useMemo(() => {
    const leaves = collectLeafIds(layout)
    const needsInputIds: string[] = []
    const doneIds: string[] = []
    for (const id of leaves) {
      const p = panes[id]
      if (!p) continue
      if (p.attention === 'needs-input') {
        needsInputIds.push(id)
      } else if (p.attention === 'done' || p.unreadDone) {
        doneIds.push(id)
      }
    }
    return {
      needsInputIds,
      doneIds,
      orderedIds: [...needsInputIds, ...doneIds]
    }
  }, [layout, panes])

  const jumpToNextAttentionPane = useCallback(() => {
    const queue = attentionQueues.orderedIds
    if (queue.length === 0) return
    const nextId = queue.find((id) => id !== activePaneId) ?? queue[0]
    if (nextId) {
      focusPane(nextId, true)
    }
  }, [attentionQueues.orderedIds, activePaneId, focusPane])

  const setSplitRatio = useCallback((splitId: string, ratio: number) => {
    setLayout((prev) => updateSplitRatio(prev, splitId, ratio))
  }, [])

  const equalizeAllPanes = useCallback(() => {
    setLayout((prev) => equalizeSplits(prev))
  }, [])

  const groupPanesByProject = useCallback(() => {
    setLayout((prev) =>
      clusterLayoutByProject(prev, (paneId) => {
        const rawDir = panesRef.current[paneId]?.cwd ?? ''
        return {
          key: normalizeProjectKey(rawDir, isMac),
          dir: projectRootFromCwd(rawDir)
        }
      })
    )
  }, [isMac])

  const hasScatteredProjects = useMemo(() => {
    if (!layout) return false
    const leaves = collectLeafIds(layout)
    if (leaves.length < 3) return false
    const seenFinished = new Set<string>()
    let prevKey = ''
    for (const id of leaves) {
      const key = normalizeProjectKey(panes[id]?.cwd ?? '', isMac)
      if (!key) {
        prevKey = ''
        continue
      }
      if (key !== prevKey) {
        if (seenFinished.has(key)) return true
        if (prevKey) seenFinished.add(prevKey)
        prevKey = key
      }
    }
    return false
  }, [layout, panes, isMac])

  const toggleZoomPane = useCallback((paneId: string) => {
    setZoomedPaneId((curr) => (curr === paneId ? null : paneId))
    setActivePaneIdState(paneId)
    setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
  }, [])

  const boundSessionIds = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId) {
        map.set(p.boundSessionId.toLowerCase(), p.id)
      }
    }
    return map
  }, [panes])

  const boundSessionStates = useMemo(() => {
    const map = new Map<string, BoundSessionLiveState>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId) {
        map.set(p.boundSessionId.toLowerCase(), {
          paneId: p.id,
          status: p.status,
          attention: p.attention ?? (p.unreadDone ? 'done' : null)
        })
      }
    }
    return map
  }, [panes])

  return {
    layout,
    panes,
    activePaneId,
    zoomedPaneId,
    flashingPaneId,
    focusPulse,
    recentDirs,
    selectedDir: effectiveDefaultDir,
    boundSessionIds,
    boundSessionStates,
    attentionQueues,
    rememberDir,
    adjustPaneFontSize,
    clearPaneAttention,
    focusPane,
    focusNeighborPane,
    jumpToNextAttentionPane,
    createPane,
    restartPane,
    openSessionInTerminal,
    removePaneState,
    updatePaneMeta,
    reportPaneStatus,
    setSplitRatio,
    equalizeAllPanes,
    groupPanesByProject,
    hasScatteredProjects,
    reportPaneRects,
    flushSnapshot: persistSnapshot,
    toggleZoomPane
  }
}
