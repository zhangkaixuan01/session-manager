import { sessionKey, cleanDirectory } from '../utils'
import { ownerOf, findSlot, restoreSlot, type Slot } from './paneIdentity'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BoundSessionLiveState,
  PaneAgentKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitDropZone,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import {
  clusterLayoutByProject,
  collectLeafIds,
  equalizeSplits,
  findDirectionalNeighbor,
  moveLeaf,
  pickReplacementFocus,
  pruneMissingLeaves,
  removeLeaf,
  splitLeaf,
  splitProjectAware,
  updateSplitRatio
} from './splitTree'
import {
  isProviderId,
  normalizeProjectKey,
  projectRootFromCwd,
  providerToLaunchKind
} from '../utils'
import { reducePaneStatus } from './desktopNotice'

const STORAGE_LAYOUT_KEY = 'sm-terminal-workspace-v1'
const STORAGE_RECENT_DIRS_KEY = 'sm-recent-dirs-v1'
export const DEFAULT_TERMINAL_FONT_SIZE = 13.5
const MAX_CLOSED_PANES = 10

/** 最近关闭的窗格快照（仅内存），供 Ctrl+Shift+T / ⌘⇧T 原位恢复 */
interface ClosedPaneSnapshot {
  slot: Slot | null
  cwd: string
  launchKind: PtyLaunchKind
  customTitle: string | null
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  boundSourcePath: string | null
  fontSize?: number
  anchorPaneId: string | null
}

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
  if (kind === 'gemini') return 'gemini'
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

export interface CreatePaneInput {
  slot?: Slot | null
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
  const layoutRef = useRef<SplitLayoutNode | null>(initial.layout)
  layoutRef.current = layout
  const activePaneIdRef = useRef<string | null>(initial.activePaneId)
  activePaneIdRef.current = activePaneId
  const zoomedPaneIdRef = useRef<string | null>(null)
  zoomedPaneIdRef.current = zoomedPaneId
  const paneRectsRef = useRef<
    Record<string, { left: number; top: number; width: number; height: number }>
  >({})
  const closedPanesRef = useRef<ClosedPaneSnapshot[]>([])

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

  const rememberDir = useCallback((dir: string | null | undefined) => {
    const clean = cleanDirectory(dir ?? '')
    if (!clean) return
    setSelectedDir(clean)
    setRecentDirs((prev) => {
      const next = [clean, ...prev.filter((d) => d.toLowerCase() !== clean.toLowerCase())].slice(
        0,
        8
      )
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
      setActivePaneIdState(paneId)
      setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
      clearPaneAttention(paneId)
      setZoomedPaneId((currZoom) => (currZoom && currZoom !== paneId ? null : currZoom))
      if (withFlash) triggerFlash(paneId)
    },
    [clearPaneAttention, triggerFlash]
  )

  // Persist workspace snapshot with 280ms debounce during high-frequency drag/zoom/status updates,
  // while keeping flushSnapshot() synchronous and immediate on window close / beforeunload.
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const persistSnapshot = useCallback((strict = false) => {
    try {
      const currentLayout = layoutRef.current
      const currentPanes = panesRef.current
      const leafIds = collectLeafIds(currentLayout)
      const persistedPanes: PersistedPaneSnapshot[] = leafIds
        .map((id) => currentPanes[id])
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
        layout: leafIds.length > 0 ? currentLayout : null,
        panes: persistedPanes,
        activePaneId: activePaneIdRef.current,
        selectedDir: effectiveDefaultDirRef.current
      }
      localStorage.setItem(STORAGE_LAYOUT_KEY, JSON.stringify(payload))
      setSnapshotError(null)
    } catch (e) {
      const message = '终端布局保存失败，' + String(e)
      setSnapshotError(message)
      if (strict) throw new Error(message)
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(persistSnapshot, 280)
    return () => clearTimeout(timer)
  }, [layout, panes, activePaneId, selectedDir, persistSnapshot])

  useEffect(() => {
    const onBeforeUnload = () => persistSnapshot()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [persistSnapshot])

  const createPane = useCallback(
    (input: CreatePaneInput): string => {
      const owner = ownerOf(panesRef.current, input.boundProviderId, input.boundSessionId)
      if (owner) {
        focusPane(owner.id, true)
        return owner.id
      }
      const id = mintPaneId()
      const cwd = (input.cwd ?? effectiveDefaultDirRef.current).trim()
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
        bootDelayMs: 0,
        status: 'idle',
        attention: null,
        unreadDone: false,
        turnSeq: 0,
        settledDoneTurnSeq: 0,
        settledNeedsInputTurnSeq: 0,
        incarnation: 1,
        createdAt: Date.now()
      }

      panesRef.current = { ...panesRef.current, [id]: newPane }
      setPanes((prev) => ({ ...prev, [id]: newPane }))
      setLayout((prevLayout) => {
        if (input.slot && prevLayout) {
          const restored = restoreSlot(prevLayout, input.slot, id)
          if (restored) return restored
        }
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
          input.preferredAnchorPaneId ?? activePaneIdRef.current,
          getPaneProject,
          paneRectsRef.current
        )
      })
      setZoomedPaneId(null)
      setActivePaneIdState(id)
      setFocusPulse({ paneId: id, seq: focusRequestSeq.current++ })
      return id
    },
    [isMac, rememberDir, focusPane]
  )

  /** 打开历史会话：若已在某个窗格运行则直接聚焦闪烁（防双开写坏同一份会话），否则新建/分屏恢复 */
  const openSessionInTerminal = useCallback(
    (
      session: SessionMeta,
      split?: { targetPaneId?: string | null; direction: SplitDirection; placeFirst?: boolean }
    ): { reused: boolean; paneId: string } => {
      const existing = ownerOf(panesRef.current, session.providerId, session.sessionId)
      if (existing) {
        focusPane(existing.id, true)
        return { reused: true, paneId: existing.id }
      }
      const inheritedTitle = session.title && session.titleSource !== 'dir' ? session.title : null
      const paneId = createPane({
        cwd: session.projectDir ?? effectiveDefaultDirRef.current,
        launchKind: providerToLaunchKind(session.providerId),
        customTitle: inheritedTitle,
        boundSessionId: session.sessionId,
        boundProviderId: session.providerId,
        boundSourcePath: session.sourcePath,
        split
      })
      return { reused: false, paneId }
    },
    [focusPane, createPane]
  )

  /** 恢复最近一次关闭的窗格；已绑定的会话会自动 resume。没有可恢复的窗格时返回 false */
  const reopenClosedPane = useCallback((): boolean => {
    while (closedPanesRef.current.length > 0) {
      const [snap, ...rest] = closedPanesRef.current
      closedPanesRef.current = rest
      if (!snap) break
      // 同一会话已在别的窗格打开（比如用户已双击重开）时只跳转，不重复开
      if (snap.boundSessionId) {
        const existing = ownerOf(panesRef.current, snap.boundProviderId, snap.boundSessionId)
        if (existing) {
          focusPane(existing.id, true)
          return true
        }
      }
      const anchorAlive = snap.anchorPaneId && panesRef.current[snap.anchorPaneId]
      const id = createPane({
        slot: snap.slot,
        cwd: snap.cwd,
        launchKind: snap.launchKind,
        customTitle: snap.customTitle,
        boundSessionId: snap.boundSessionId,
        boundProviderId: snap.boundProviderId,
        boundSourcePath: snap.boundSourcePath,
        split: anchorAlive
          ? { targetPaneId: snap.anchorPaneId, direction: 'horizontal' }
          : undefined
      })
      if (snap.fontSize && snap.fontSize !== DEFAULT_TERMINAL_FONT_SIZE) {
        const size = snap.fontSize
        setPanes((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], fontSize: size } } : prev))
      }
      return true
    }
    return false
  }, [createPane, focusPane])

  const removePaneState = useCallback((paneId: string) => {
    const closing = panesRef.current[paneId]
    const anchorPaneId = pickReplacementFocus(layoutRef.current, paneId)
    if (closing) {
      closedPanesRef.current = [
        {
          slot: findSlot(layoutRef.current, paneId),
          cwd: closing.cwd,
          launchKind: closing.boundProviderId
            ? providerToLaunchKind(closing.boundProviderId)
            : closing.launchKind === 'claude-worktree'
              ? 'claude'
              : closing.launchKind,
          customTitle: closing.customTitle,
          boundSessionId: closing.boundSessionId,
          boundProviderId: closing.boundProviderId,
          boundSourcePath: closing.boundSourcePath,
          fontSize: closing.fontSize,
          anchorPaneId
        },
        ...closedPanesRef.current
      ].slice(0, MAX_CLOSED_PANES)
    }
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
      >,
      incarnation?: number
    ) => {
      setPanes((prev) => {
        const target = prev[paneId]
        if (!target) return prev
        if (
          incarnation !== undefined &&
          (target.incarnation !== incarnation ||
            target.status === 'exited' ||
            target.boundSessionId)
        )
          return prev
        if (
          patch.boundSessionId &&
          ownerOf(prev, patch.boundProviderId, patch.boundSessionId, paneId)
        )
          return prev
        return { ...prev, [paneId]: { ...target, ...patch } }
      })
    },
    []
  )

  const restartPane = useCallback(
    (paneId: string) => {
      const current = panesRef.current[paneId]
      if (!current || current.status !== 'exited') return
      const owner = ownerOf(
        panesRef.current,
        current.boundProviderId,
        current.boundSessionId,
        paneId
      )
      if (owner) {
        focusPane(owner.id, true)
        return
      }
      setPanes((prev) => {
        const target = prev[paneId]
        if (
          !target ||
          target.status !== 'exited' ||
          ownerOf(prev, target.boundProviderId, target.boundSessionId, paneId)
        )
          return prev
        return {
          ...prev,
          [paneId]: {
            ...target,
            createdAt: Date.now(),
            bootDelayMs: 0,
            status: 'idle',
            attention: null,
            unreadDone: false,
            turnSeq: 0,
            settledDoneTurnSeq: 0,
            settledNeedsInputTurnSeq: 0,
            incarnation: target.incarnation + 1
          }
        }
      })
      setActivePaneIdState(paneId)
      setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
    },
    [focusPane]
  )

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
      const leaves = collectLeafIds(layoutRef.current)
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
    const errorIds: string[] = []
    for (const id of leaves) {
      const p = panes[id]
      if (!p) continue
      if (p.attention === 'needs-input') {
        needsInputIds.push(id)
      } else if (p.attention === 'error') {
        errorIds.push(id)
      } else if (p.attention === 'done' || p.unreadDone) {
        doneIds.push(id)
      }
    }
    return {
      needsInputIds,
      doneIds,
      errorIds,
      orderedIds: [...needsInputIds, ...errorIds, ...doneIds]
    }
  }, [layout, panes])
  const attentionOrderedIdsRef = useRef<string[]>([])
  attentionOrderedIdsRef.current = attentionQueues.orderedIds

  const jumpToNextAttentionPane = useCallback(() => {
    const queue = attentionOrderedIdsRef.current
    if (queue.length === 0) return
    const nextId = queue.find((id) => id !== activePaneIdRef.current) ?? queue[0]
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

  const prevBoundIdsRef = useRef<Map<string, string>>(new Map())
  const boundSessionIds = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId && p.boundProviderId && p.status !== 'exited') {
        map.set(sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId }), p.id)
      }
    }
    const prev = prevBoundIdsRef.current
    if (prev.size === map.size) {
      let same = true
      for (const [k, v] of map) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevBoundIdsRef.current = map
    return map
  }, [panes])

  const prevBoundStatesRef = useRef<Map<string, BoundSessionLiveState>>(new Map())
  const boundSessionStates = useMemo(() => {
    const map = new Map<string, BoundSessionLiveState>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId && p.boundProviderId && p.status !== 'exited') {
        map.set(sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId }), {
          paneId: p.id,
          status: p.status,
          attention: p.attention ?? (p.unreadDone ? 'done' : null)
        })
      }
    }
    const prev = prevBoundStatesRef.current
    if (prev.size === map.size) {
      let same = true
      for (const [k, nextVal] of map) {
        const prevVal = prev.get(k)
        if (
          !prevVal ||
          prevVal.paneId !== nextVal.paneId ||
          prevVal.status !== nextVal.status ||
          prevVal.attention !== nextVal.attention
        ) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevBoundStatesRef.current = map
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
    reopenClosedPane,
    removePaneState,
    updatePaneMeta,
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
