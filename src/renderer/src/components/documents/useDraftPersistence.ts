import { useEffect, useMemo, useRef } from 'react'
import type { DocWorkspace } from '@shared/types'
import { isTabDirty, saveWorkspace, type DocTab } from '../docWorkspace'
import { useSnapshotWriter, type SnapshotFlusher } from '../useSnapshotWriter'

export function useDraftPersistence({
  flushRef,
  width,
  fontSize,
  docSplitRatio,
  recentPaths,
  tabs,
  activeTabId,
  savingIdsRef
}: {
  flushRef: React.MutableRefObject<(() => Promise<void>) | null> | undefined
  width: number
  fontSize: number
  docSplitRatio: number
  recentPaths: string[]
  tabs: DocTab[]
  activeTabId: string
  savingIdsRef: React.RefObject<Set<string>>
}) {
  const todoFlushRef = useRef<SnapshotFlusher | null>(null)

  const snapshot = useMemo<DocWorkspace>(
    () => ({
      width,
      fontSize,
      docSplitRatio,
      activeTabId,
      recentPaths,
      tabs: tabs
        .filter((t) => t.path !== null || isTabDirty(t))
        .map((t) => ({
          id: t.id,
          path: t.path,
          baseVersion: t.baseVersion,
          unsavedDraft: isTabDirty(t) ? t.draftContent : null
        }))
    }),
    [tabs, activeTabId, width, fontSize, docSplitRatio, recentPaths]
  )
  const {
    flush: flushDrafts,
    pending: draftsPending,
    error: draftError
  } = useSnapshotWriter(snapshot, saveWorkspace, 320)

  useEffect(() => {
    if (!flushRef) return
    flushRef.current = async () => {
      // 等待待办时可能又有文档输入，反之亦然。
      do {
        const writes = await Promise.allSettled([flushDrafts(), todoFlushRef.current?.flush()])
        const failures = writes.flatMap(w => w.status === 'rejected' ? [String(w.reason)] : [])
        if (failures.length) throw new Error(failures.join('。'))
        if (savingIdsRef.current.size) throw new Error('文档正在保存，请稍后再试')
      } while (draftsPending() || todoFlushRef.current?.pending())
    }
    return () => {
      flushRef.current = null
    }
  }, [flushRef, flushDrafts, draftsPending])

  return { todoFlushRef, flushDrafts, draftError }
}
