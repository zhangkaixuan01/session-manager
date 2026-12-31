import { cleanDirectory, normalizeProjectKey, projectRootFromCwd } from '../utils'
import { useCallback, useMemo, useRef, useState } from 'react'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  SplitDropZone,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { clusterLayoutByProject } from './projectLayout'
import {
  collectLeafIds,
  equalizeSplits,
  findDirectionalNeighbor,
  moveLeaf,
  pickReplacementFocus,
  updateSplitRatio
} from './splitTree'
import { confirmMatchedTurn, reducePaneStatus, type TurnEvidence } from './desktopNotice'
import {
  STORAGE_RECENT_DIRS_KEY,
  DEFAULT_TERMINAL_FONT_SIZE,
  loadRecentDirs,
  loadInitialWorkspace
} from './workspace/workspaceStorage'
import { useWorkspaceSnapshot } from './workspace/useWorkspaceSnapshot'
import { usePaneLifecycle } from './workspace/usePaneLifecycle'
import { useBoundSessions } from './workspace/useBoundSessions'
export { DEFAULT_TERMINAL_FONT_SIZE } from './workspace/workspaceStorage'
export type { CreatePaneInput } from './workspace/usePaneLifecycle'

export function useTerminalWorkspace(
  defaultHomeDir?: string | null,
  isMac = false,
  onConflict?: (kind: 'info', message: string) => void
) {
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
  const layoutRef = useRef<SplitLayoutNode | null>(initial.layout)
  layoutRef.current = layout
  const activePaneIdRef = useRef<string | null>(initial.activePaneId)
  activePaneIdRef.current = activePaneId
  const zoomedPaneIdRef = useRef<string | null>(null)
  zoomedPaneIdRef.current = zoomedPaneId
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
  const effectiveDefaultDirRef = useRef(effectiveDefaultDir)
  effectiveDefaultDirRef.current = effectiveDefaultDir

  const rememberDir = useCallback(
    (dir: string | null | undefined) => {
      const clean = cleanDirectory(dir ?? '')
      if (!clean) return
      setSelectedDir(clean)
      setRecentDirs((prev) => {
        const rest = prev.filter((d) => (isMac ? d !== clean : d.toLowerCase() !== clean.toLowerCase()))
        const next = [clean, ...rest].slice(0, 8)
        try {
          localStorage.setItem(STORAGE_RECENT_DIRS_KEY, JSON.stringify(next))
        } catch {
          // ignore quota errors
        }
        return next
      })
    },
    [isMac]
  )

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
      // 「待确认」是持续阻塞态：只看一眼不算处理，等用户真正输入或 Agent 恢复运行才消警
      if (target.attention === 'needs-input') return prev
      return {
        ...prev,
        [paneId]: { ...target, unreadDone: false, attention: null }
      }
    })
  }, [])

  const focusPane = useCallback(
    (paneId: string, withFlash = false) => {
      const pane = panesRef.current[paneId]
      if (!pane) return
      // 侧栏、快速切换、系统通知和待处理跳转都复用原来的终端。
      if (pane.collapsed) {
        setPanes((prev) =>
          prev[paneId]?.collapsed
            ? { ...prev, [paneId]: { ...prev[paneId], collapsed: undefined } }
            : prev
        )
      }
      setActivePaneIdState(paneId)
      setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
      clearPaneAttention(paneId)
      setZoomedPaneId((currZoom) => (currZoom && currZoom !== paneId ? null : currZoom))
      if (withFlash) triggerFlash(paneId)
    },
    [clearPaneAttention, triggerFlash]
  )

  const collapsePane = useCallback(
    (paneId: string) => {
      const current = panesRef.current
      if (!current[paneId] || current[paneId].collapsed) return
      setPanes((prev) =>
        prev[paneId] ? { ...prev, [paneId]: { ...prev[paneId], collapsed: true } } : prev
      )
      if (activePaneIdRef.current !== paneId) return
      const next = pickReplacementFocus(layoutRef.current, paneId, current)
      setZoomedPaneId(null)
      if (next) focusPane(next)
      else {
        setActivePaneIdState(null)
        setFocusPulse(null)
      }
    },
    [focusPane]
  )

  const expandAllPanes = useCallback(() => {
    const target = activePaneIdRef.current ?? collectLeafIds(layoutRef.current)[0]
    if (!target) return
    setPanes((prev) => {
      const next = { ...prev }
      for (const p of Object.values(prev)) {
        if (p.collapsed) next[p.id] = { ...p, collapsed: undefined }
      }
      return next
    })
    setZoomedPaneId(null)
    focusPane(target)
  }, [focusPane])

  const { snapshotError, persistSnapshot } = useWorkspaceSnapshot({
    initialRaw: initial.raw,
    layout,
    panes,
    activePaneId,
    selectedDir,
    panesRef,
    layoutRef,
    activePaneIdRef,
    effectiveDefaultDirRef
  })

  const {
    createPane,
    openSessionInTerminal,
    reopenClosedPane,
    forgetDeletedSession,
    removePaneState,
    updatePaneMeta,
    restartPane
  } = usePaneLifecycle({
    onConflict,
    isMac,
    setLayout,
    setPanes,
    setActivePaneIdState,
    setZoomedPaneId,
    panesRef,
    layoutRef,
    activePaneIdRef,
    paneRectsRef,
    focusRequestSeq,
    setFocusPulse,
    effectiveDefaultDirRef,
    rememberDir,
    focusPane
  })

  const confirmMatchedReply = useCallback((match: TerminalPaneModel, evidence: TurnEvidence) => {
    setPanes((prev) => {
      const target = prev[match.id]
      if (!target) return prev
      const updated = confirmMatchedTurn(target, match, evidence)
      return updated === target ? prev : { ...prev, [match.id]: updated }
    })
  }, [])

  const reportPaneStatus = useCallback(
    (
      paneId: string,
      nextStatus: PaneRuntimeStatus,
      detectedAgent?: PaneAgentKind | null,
      needsInputHint = false,
      signal?: PaneStatusSignal,
      turnSeq?: number
    ) => {
      setPanes((prev) => {
        const target = prev[paneId]
        if (!target) return prev
        const isWindowBlurred = typeof document !== 'undefined' ? !document.hasFocus() : false
        const isPaneBackground = activePaneIdRef.current !== paneId || isWindowBlurred
        const updated = reducePaneStatus(target, {
          nextStatus,
          detectedAgent,
          needsInputHint,
          signal,
          turnSeq,
          isPaneBackground
        })
        if (updated === target) return prev
        return {
          ...prev,
          [paneId]: updated
        }
      })
    },
    []
  )

  const focusNeighborPane = useCallback(
    (dir: 'left' | 'right' | 'up' | 'down') => {
      const leaves = collectLeafIds(layoutRef.current).filter((id) => !panesRef.current[id]?.collapsed)
      if (leaves.length <= 1) return
      const currActive = activePaneIdRef.current
      const fromId = currActive && leaves.includes(currActive) ? currActive : leaves[0]
      if (!fromId) return
      if (zoomedPaneIdRef.current) {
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
    [focusPane]
  )

  const attentionQueues = useMemo(() => {
    const leaves = collectLeafIds(layout)
    const needsInputIds: string[] = []
    const doneIds: string[] = []
    const unverifiedIds: string[] = []
    const errorIds: string[] = []
    for (const id of leaves) {
      const p = panes[id]
      if (!p) continue
      if (p.attention === 'needs-input') {
        needsInputIds.push(id)
      } else if (p.attention === 'error') {
        errorIds.push(id)
      } else if (p.attention === 'unverified') {
        unverifiedIds.push(id)
      } else if (p.attention === 'done' || p.unreadDone) {
        doneIds.push(id)
      }
    }
    return {
      needsInputIds,
      doneIds,
      unverifiedIds,
      errorIds,
      orderedIds: [...needsInputIds, ...errorIds, ...unverifiedIds, ...doneIds]
    }
  }, [layout, panes])
  const attentionOrderedIdsRef = useRef<string[]>([])
  attentionOrderedIdsRef.current = attentionQueues.orderedIds

  const jumpToNextAttentionPane = useCallback(() => {
    const queue = attentionOrderedIdsRef.current
    if (queue.length === 0) return
    const active = activePaneIdRef.current
    const index = active ? queue.indexOf(active) : -1
    const nextId = queue[(index + 1) % queue.length]
    if (nextId) {
      focusPane(nextId, true)
    }
  }, [focusPane])

  const setSplitRatio = useCallback((splitId: string, ratio: number) => {
    setLayout((prev) => updateSplitRatio(prev, splitId, ratio))
  }, [])

  const moveOrSwapPane = useCallback(
    (sourcePaneId: string, targetPaneId: string, zone: SplitDropZone) => {
      if (!sourcePaneId || !targetPaneId || sourcePaneId === targetPaneId) return
      setLayout((prev) => moveLeaf(prev, sourcePaneId, targetPaneId, zone))
      focusPane(sourcePaneId, true)
    },
    [focusPane]
  )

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

  const { boundSessionIds, boundSessionStates } = useBoundSessions({ panes })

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
    collapsePane,
    expandAllPanes,
    focusNeighborPane,
    jumpToNextAttentionPane,
    createPane,
    restartPane,
    openSessionInTerminal,
    reopenClosedPane,
    forgetDeletedSession,
    removePaneState,
    updatePaneMeta,
    confirmMatchedReply,
    reportPaneStatus,
    setSplitRatio,
    moveOrSwapPane,
    equalizeAllPanes,
    groupPanesByProject,
    hasScatteredProjects,
    reportPaneRects,
    snapshotError,
    flushSnapshot: useCallback(() => persistSnapshot(true), [persistSnapshot]),
    toggleZoomPane
  }
}

export type TerminalWorkspace = ReturnType<typeof useTerminalWorkspace>
