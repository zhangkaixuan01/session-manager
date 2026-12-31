import { ownerOf, findSlot, restoreSlot, type Slot } from '../paneIdentity'
import { forgetPaneInfo } from '../../feishu/paneInfo'
import { useCallback, useRef } from 'react'
import type {
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { pickReplacementFocus, removeLeaf, splitLeaf } from '../splitTree'
import { splitProjectAware } from '../projectLayout'
import { differentHistory, normalizeProjectKey, projectRootFromCwd, providerToLaunchKind } from '../../utils'
import { DEFAULT_TERMINAL_FONT_SIZE, mintPaneId, launchKindToAgent } from './workspaceStorage'

const MAX_CLOSED_PANES = 10

/** 最近关闭的窗格快照（仅内存），供 Ctrl+Shift+T / ⌘⇧T 原位恢复 */
interface ClosedPaneSnapshot {
  structured?: boolean
  slot: Slot | null
  cwd: string
  launchKind: PtyLaunchKind
  customTitle: string | null
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  conversion?: TerminalPaneModel['conversion']
  boundSourcePath: string | null
  fontSize?: number
  anchorPaneId: string | null
}

export interface CreatePaneInput {
  background?: boolean
  structured?: boolean
  forkSessionId?: string
  slot?: Slot | null
  cwd?: string | null
  launchKind: PtyLaunchKind
  /** 新建会话默认传 null（无名字，后续可随时改名）；从历史恢复时带入已有标题 */
  customTitle?: string | null
  boundSessionId?: string | null
  boundProviderId?: ProviderId | null
  conversion?: TerminalPaneModel['conversion']
  boundSourcePath?: string | null
  worktreeName?: string | null
  preferredAnchorPaneId?: string | null
  split?: {
    targetPaneId?: string | null
    direction: SplitDirection
    placeFirst?: boolean
  }
}

export function usePaneLifecycle({
  isMac,
  onConflict,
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
}: {
  isMac: boolean
  onConflict?: (kind: 'info', message: string) => void
  setLayout: React.Dispatch<React.SetStateAction<SplitLayoutNode | null>>
  setPanes: React.Dispatch<React.SetStateAction<Record<string, TerminalPaneModel>>>
  setActivePaneIdState: React.Dispatch<React.SetStateAction<string | null>>
  setZoomedPaneId: React.Dispatch<React.SetStateAction<string | null>>
  panesRef: React.RefObject<Record<string, TerminalPaneModel>>
  layoutRef: React.RefObject<SplitLayoutNode | null>
  activePaneIdRef: React.RefObject<string | null>
  paneRectsRef: React.RefObject<
    Record<string, { left: number; top: number; width: number; height: number }>
  >
  focusRequestSeq: React.RefObject<number>
  setFocusPulse: React.Dispatch<React.SetStateAction<{ paneId: string; seq: number } | null>>
  effectiveDefaultDirRef: React.RefObject<string>
  rememberDir: (dir: string | null | undefined) => void
  focusPane: (paneId: string, withFlash?: boolean) => void
}) {
  const closedPanesRef = useRef<ClosedPaneSnapshot[]>([])

  const createPane = useCallback(
    (input: CreatePaneInput): string => {
      const owner = ownerOf(panesRef.current, input.boundProviderId, input.boundSessionId)
      if (owner) {
        if (!input.background) focusPane(owner.id, true)
        return owner.id
      }
      const id = mintPaneId()
      const cwd = input.cwd ?? effectiveDefaultDirRef.current
      if (cwd && !input.background) rememberDir(cwd)
      const newPane: TerminalPaneModel = {
        id,
        cwd,
        agentKind: launchKindToAgent(input.launchKind),
        launchKind: input.launchKind,
        preferStructured: input.structured,
        structured: input.structured,
        forkSessionId: input.forkSessionId,
        customTitle:
          input.customTitle && input.customTitle.trim() !== '' ? input.customTitle.trim() : null,
        boundSessionId: input.boundSessionId ?? null,
        boundProviderId: input.boundProviderId ?? null,
        conversion: input.conversion,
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
      if (input.background && activePaneIdRef.current) return id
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
    ): { reused: boolean; paneId: string; conflict?: boolean } => {
      const existing = ownerOf(panesRef.current, session.providerId, session.sessionId)
      if (existing) {
        if (differentHistory(existing, session.sourcePath, session.projectDir)) {
          return { reused: false, paneId: existing.id, conflict: true }
        }
        focusPane(existing.id, true)
        return { reused: true, paneId: existing.id }
      }
      const inheritedTitle =
        session.titleSource === 'dir' ? null : (session.editableTitle ?? session.title)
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
          if (differentHistory(existing, snap.boundSourcePath, snap.cwd)) {
            closedPanesRef.current = [snap, ...rest]
            onConflict?.('info', '同一会话 ID 的另一份历史已打开，请先关闭对应窗格再恢复')
            return true
          }
          focusPane(existing.id, true)
          return true
        }
      }
      const anchorAlive = snap.anchorPaneId && panesRef.current[snap.anchorPaneId]
      const id = createPane({
        slot: snap.slot,
        cwd: snap.cwd,
        structured: snap.structured,
        launchKind: snap.launchKind,
        customTitle: snap.customTitle,
        boundSessionId: snap.boundSessionId,
        boundProviderId: snap.boundProviderId,
        conversion: snap.conversion,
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
  }, [createPane, focusPane, onConflict])

  const forgetDeletedSession = useCallback((session: SessionMeta) => {
    const matches = (provider: ProviderId | null, id: string | null, path: string | null) =>
      provider === session.providerId &&
      id?.toLowerCase() === session.sessionId.toLowerCase() &&
      (!path || path === session.sourcePath)
    const wasDeleted = (p: ClosedPaneSnapshot | TerminalPaneModel) =>
      matches(p.boundProviderId, p.boundSessionId, p.boundSourcePath)
    const clearConversion = <T extends ClosedPaneSnapshot | TerminalPaneModel>(p: T): T => {
      const copy = p.conversion
      return copy && matches(copy.target, copy.sessionId, copy.path)
        ? { ...p, conversion: undefined }
        : p
    }
    closedPanesRef.current = closedPanesRef.current.filter((p) => !wasDeleted(p)).map(clearConversion)
    // Keep the terminal output available for copying. Exclude this record
    // from restart, reopen and the next persisted layout.
    setPanes((prev) => {
      let next = prev
      for (const p of Object.values(prev)) {
        const cleaned = clearConversion(p)
        const deleted = p.status === 'exited' && wasDeleted(p)
        if (deleted || p !== cleaned) {
          if (next === prev) next = { ...prev }
          next[p.id] = deleted
            ? { ...cleaned, historyDeleted: true, boundSourcePath: null }
            : cleaned
        }
      }
      return next
    })
  }, [])

  const removePaneState = useCallback((paneId: string) => {
    const closing = panesRef.current[paneId]
    const anchorPaneId = pickReplacementFocus(layoutRef.current, paneId)
    if (closing) forgetPaneInfo(closing)
    if (closing && !closing.historyDeleted) {
      closedPanesRef.current = [
        {
          slot: findSlot(layoutRef.current, paneId),
          cwd: closing.cwd,
          structured: closing.preferStructured,
          launchKind: closing.boundProviderId
            ? providerToLaunchKind(closing.boundProviderId)
            : closing.launchKind === 'claude-worktree'
              ? 'claude'
              : closing.launchKind,
          customTitle: closing.customTitle,
          boundSessionId: closing.boundSessionId,
          boundProviderId: closing.boundProviderId,
          conversion: closing.conversion,
          boundSourcePath: closing.boundSourcePath,
          fontSize: closing.fontSize,
          anchorPaneId
        },
        ...closedPanesRef.current
      ].slice(0, MAX_CLOSED_PANES)
    }
    if (activePaneIdRef.current === paneId) {
      const nextFocus = pickReplacementFocus(layoutRef.current, paneId, panesRef.current)
      setActivePaneIdState(nextFocus)
      setFocusPulse(nextFocus ? { paneId: nextFocus, seq: focusRequestSeq.current++ } : null)
    }
    setLayout((prevLayout) => removeLeaf(prevLayout, paneId))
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
          | 'structured'
          | 'shellLabel'
          | 'detectionPaused'
          | 'conversion'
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
        if (incarnation !== undefined) {
          if (target.incarnation !== incarnation || target.status === 'exited' || target.detectionPaused)
            return prev
          // Discovery may fill a missing path for a protocol identity, never
          // replace a manual selection or a newer session in the same pane.
          const completesBinding =
            !target.boundSourcePath && !!patch.boundSourcePath &&
            target.boundProviderId === patch.boundProviderId &&
            target.boundSessionId === patch.boundSessionId
          if (target.boundSessionId && !completesBinding) return prev
        }
        if (
          patch.boundSessionId &&
          ownerOf(prev, patch.boundProviderId, patch.boundSessionId, paneId)
        )
          return prev
        const next = { ...target, ...patch }
        if ('boundSessionId' in patch) next.historyDeleted = undefined
        return { ...prev, [paneId]: next }
      })
    },
    []
  )

  const restartPane = useCallback(
    (paneId: string) => {
      const current = panesRef.current[paneId]
      if (!current || current.status !== 'exited' || current.historyDeleted) return
      const owner = ownerOf(
        panesRef.current,
        current.boundProviderId,
        current.boundSessionId,
        paneId
      )
      if (owner) {
        if (differentHistory(owner, current.boundSourcePath, current.cwd)) {
          onConflict?.('info', '同一会话 ID 的另一份历史已打开，请先关闭对应窗格再重启')
          return
        }
        focusPane(owner.id, true)
        return
      }
      forgetPaneInfo(current)
      setPanes((prev) => {
        const target = prev[paneId]
        if (
          !target ||
          target.historyDeleted ||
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
            turnOutcome: undefined,
            promptPending: false,
            shellLabel: undefined,
            detectionPaused: false,
            quietBlock: undefined,
            blockSeq: undefined,
            incarnation: target.incarnation + 1
          }
        }
      })
      setActivePaneIdState(paneId)
      setFocusPulse({ paneId, seq: focusRequestSeq.current++ })
    },
    [focusPane, onConflict]
  )

  return {
    createPane,
    openSessionInTerminal,
    reopenClosedPane,
    forgetDeletedSession,
    removePaneState,
    updatePaneMeta,
    restartPane
  }
}
