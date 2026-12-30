import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '../../api'
import type { SplitLayoutNode, TerminalPaneModel } from '@shared/types'
import { collectLeafIds } from '../splitTree'
import {
  writeLayout,
  uniqueBindings,
  DEFAULT_TERMINAL_FONT_SIZE,
  type PersistedPaneSnapshot,
  type PersistedWorkspaceSnapshot
} from './workspaceStorage'

export function useWorkspaceSnapshot({
  initialRaw,
  layout,
  panes,
  activePaneId,
  selectedDir,
  panesRef,
  layoutRef,
  activePaneIdRef,
  effectiveDefaultDirRef
}: {
  initialRaw: string | null
  layout: SplitLayoutNode | null
  panes: Record<string, TerminalPaneModel>
  activePaneId: string | null
  selectedDir: string
  panesRef: React.RefObject<Record<string, TerminalPaneModel>>
  layoutRef: React.RefObject<SplitLayoutNode | null>
  activePaneIdRef: React.RefObject<string | null>
  effectiveDefaultDirRef: React.RefObject<string>
}) {
  // Persist workspace snapshot with 280ms debounce during high-frequency drag/zoom/status updates,
  // while keeping flushSnapshot() synchronous and immediate on window close / beforeunload.
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const expected = useRef(initialRaw)
  const marked = useRef(false)
  const firstDir = useRef(selectedDir)
  const untouched = useRef(!layout)
  const markSaved = useCallback(() => {
    if (marked.current) return
    marked.current = true
    void api.markWorkspaceSaved().catch(() => { marked.current = false })
  }, [])
  useEffect(() => {
    if (initialRaw !== null) markSaved()
  }, [initialRaw, markSaved])
  useLayoutEffect(() => {
    if (layout || selectedDir !== firstDir.current) untouched.current = false
  }, [layout, selectedDir])
  const persistSnapshot = useCallback((strict = false) => {
    try {
      const currentLayout = layoutRef.current
      // A transiently empty WebView store must not overwrite the old layout,
      // even on strict exit or beforeunload. Closing the last pane is an edit.
      if (!currentLayout && untouched.current) return
      const currentPanes = panesRef.current
      const leafIds = collectLeafIds(currentLayout)
      const persistedPanes: PersistedPaneSnapshot[] = leafIds
        .map((id) => currentPanes[id])
        .filter((p): p is TerminalPaneModel => Boolean(p))
        .map((p) => ({
          id: p.id,
          collapsed: p.collapsed || undefined,
          cwd: p.cwd,
          agentKind: p.agentKind,
          structured: p.preferStructured,
          launchKind: p.launchKind === 'claude-worktree' ? 'claude' : p.launchKind,
          customTitle: p.customTitle,
          conversion: p.conversion,
          boundSessionId: p.boundSessionId ?? null,
          boundProviderId: p.boundProviderId ?? null,
          boundSourcePath: p.boundSourcePath ?? null,
          fontSize: p.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE
        }))
      const payload: PersistedWorkspaceSnapshot = {
        version: 1,
        layout: leafIds.length > 0 ? currentLayout : null,
        panes: persistedPanes,
        activePaneId: activePaneIdRef.current,
        selectedDir: effectiveDefaultDirRef.current
      }
      expected.current = writeLayout(uniqueBindings(payload, currentPanes), expected.current)
      markSaved()
      setSnapshotError(null)
    } catch (e) {
      const message = '终端布局保存失败，' + String(e)
      setSnapshotError(message)
      if (strict) throw new Error(message)
    }
  }, [markSaved])

  useEffect(() => {
    const timer = setTimeout(persistSnapshot, 280)
    return () => clearTimeout(timer)
  }, [layout, panes, activePaneId, selectedDir, persistSnapshot])

  useEffect(() => {
    const onBeforeUnload = () => persistSnapshot()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [persistSnapshot])
  return { snapshotError, persistSnapshot }
}
