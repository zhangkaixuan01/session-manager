import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import {
  collectLeafIds,
  equalizeSplits,
  pickReplacementFocus,
  pruneMissingLeaves,
  removeLeaf,
  splitLeaf,
  updateSplitRatio
} from './splitTree'

const STORAGE_LAYOUT_KEY = 'sm-terminal-workspace-v1'
const STORAGE_RECENT_DIRS_KEY = 'sm-recent-dirs-v1'

interface PersistedPaneSnapshot {
  id: string
  cwd: string
  agentKind: PaneAgentKind
  launchKind?: PtyLaunchKind
  customTitle: string | null
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  boundSourcePath: string | null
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
        status: 'idle',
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
  split?: {
    targetPaneId?: string | null
    direction: SplitDirection
    placeFirst?: boolean
  }
}

export function useTerminalWorkspace(defaultHomeDir?: string | null) {
  const initial = useMemo(() => loadInitialWorkspace(), [])
  const [layout, setLayout] = useState<SplitLayoutNode | null>(initial.layout)
  const [panes, setPanes] = useState<Record<string, TerminalPaneModel>>(initial.panes)
  const [activePaneId, setActivePaneIdState] = useState<string | null>(initial.activePaneId)
  const [zoomedPaneId, setZoomedPaneId] = useState<string | null>(null)
  const [flashingPaneId, setFlashingPaneId] = useState<string | null>(null)
  const [recentDirs, setRecentDirs] = useState<string[]>(() => loadRecentDirs())
  const [selectedDir, setSelectedDir] = useState<string>(initial.selectedDir)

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

  const focusPane = useCallback((paneId: string, withFlash = false) => {
    setActivePaneIdState(paneId)
    setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
    setPanes((prev) => {
      const target = prev[paneId]
      if (!target || !target.unreadDone) return prev
      return {
        ...prev,
        [paneId]: { ...target, unreadDone: false }
      }
    })
    setZoomedPaneId((currZoom) => (currZoom && currZoom !== paneId ? null : currZoom))
    if (withFlash) triggerFlash(paneId)
  }, [triggerFlash])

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
          boundSourcePath: p.boundSourcePath ?? null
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
        status: 'idle',
        unreadDone: false,
        incarnation: 1,
        createdAt: Date.now()
      }

      setPanes((prev) => ({ ...prev, [id]: newPane }))
      setLayout((prevLayout) => {
        const direction = input.split?.direction ?? 'horizontal'
        const target = input.split?.targetPaneId ?? activePaneId
        const placeFirst = input.split?.placeFirst ?? false
        return splitLeaf(prevLayout, target, id, direction, placeFirst)
      })
      setZoomedPaneId(null)
      setActivePaneIdState(id)
      setFocusPulse({ paneId: id, seq: focusRequestSeq.current++ })
      return id
    },
    [activePaneId, effectiveDefaultDir, rememberDir]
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

  const reportPaneStatus = useCallback(
    (paneId: string, nextStatus: PaneRuntimeStatus, detectedAgent?: PaneAgentKind | null) => {
      setPanes((prev) => {
        const target = prev[paneId]
        if (!target) return prev
        const becameIdleAfterWork = target.status === 'working' && nextStatus === 'idle'
        const isBackground = activePaneId !== paneId
        const nextUnread = becameIdleAfterWork && isBackground ? true : target.unreadDone
        const nextAgent =
          detectedAgent && target.agentKind === 'shell' ? detectedAgent : target.agentKind
        if (
          target.status === nextStatus &&
          target.unreadDone === nextUnread &&
          target.agentKind === nextAgent
        ) {
          return prev
        }
        return {
          ...prev,
          [paneId]: {
            ...target,
            status: nextStatus,
            unreadDone: nextUnread,
            agentKind: nextAgent
          }
        }
      })
    },
    [activePaneId]
  )

  const setSplitRatio = useCallback((splitId: string, ratio: number) => {
    setLayout((prev) => updateSplitRatio(prev, splitId, ratio))
  }, [])

  const equalizeAllPanes = useCallback(() => {
    setLayout((prev) => equalizeSplits(prev))
  }, [])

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
    rememberDir,
    focusPane,
    createPane,
    openSessionInTerminal,
    removePaneState,
    updatePaneMeta,
    reportPaneStatus,
    setSplitRatio,
    equalizeAllPanes,
    toggleZoomPane
  }
}
