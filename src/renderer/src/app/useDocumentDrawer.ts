import { useCallback, useMemo, useRef, useState } from 'react'
import type { DocOpenRequest, SessionMeta } from '@shared/types'
import { api } from '../api'
import { formatPastedPath } from '../utils'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import { pasteIntoPane } from '../terminal/terminalRuntime'
import type { PushToast } from '../components/Toast'

const DOC_DRAWER_OPEN_KEY = 'sm-doc-drawer-open-v1'

function loadInitialDocState(): { open: boolean; dirtyCount: number } {
  try {
    const open = localStorage.getItem(DOC_DRAWER_OPEN_KEY) === 'on'
    let dirtyCount = Number(localStorage.getItem('sm-doc-dirty-count-v2')) || 0
    const raw = localStorage.getItem('sm-doc-workspace-v1')
    if (raw) {
      const parsed = JSON.parse(raw) as { tabs?: Array<{ unsavedDraft?: unknown }> }
      if (Array.isArray(parsed?.tabs)) {
        dirtyCount = parsed.tabs.filter((t) => typeof t?.unsavedDraft === 'string').length
      }
    }
    return { open, dirtyCount }
  } catch {
    return { open: false, dirtyCount: 0 }
  }
}

export function useDocumentDrawer({
  previewing,
  setPreviewing,
  push,
  isMac,
  activePaneId,
  focusPane
}: {
  previewing: SessionMeta | null
  setPreviewing: React.Dispatch<React.SetStateAction<SessionMeta | null>>
  push: PushToast
  isMac: boolean
  activePaneId: TerminalWorkspace['activePaneId']
  focusPane: TerminalWorkspace['focusPane']
}) {
  const initialDocState = useMemo(() => loadInitialDocState(), [])
  const [docDrawerOpen, setDocDrawerOpen] = useState<boolean>(initialDocState.open)
  const [docDrawerMounted, setDocDrawerMounted] = useState<boolean>(
    initialDocState.open || initialDocState.dirtyCount > 0
  )
  const [docDirtyCount, setDocDirtyCount] = useState<number>(initialDocState.dirtyCount)
  const [docOpenRequest, setDocOpenRequest] = useState<DocOpenRequest | null>(null)
  const docOpenSeqRef = useRef<number>(1)
  const flushDocRef = useRef<(() => Promise<void>) | null>(null)

  const handleToggleDocDrawer = useCallback(() => {
    if (previewing !== null && docDrawerOpen) {
      setPreviewing(null)
      return
    }
    const next = !docDrawerOpen
    if (next) {
      setDocDrawerMounted(true)
      setPreviewing(null)
    }
    setDocDrawerOpen(next)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, next ? 'on' : 'off')
    } catch {
      // ignore
    }
  }, [docDrawerOpen, previewing])
  const handleCloseDocDrawer = useCallback(() => {
    setDocDrawerOpen(false)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, 'off')
    } catch {
      // ignore
    }
  }, [])
  const handleOpenDocFromTerminal = useCallback((filePath: string, line?: number) => {
    setDocDrawerMounted(true)
    setPreviewing(null)
    setDocDrawerOpen(true)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, 'on')
    } catch {
      // ignore
    }
    setDocOpenRequest({
      path: filePath,
      line,
      seq: docOpenSeqRef.current++
    })
  }, [])

  const handleInsertDocPathToTerminal = useCallback(
    (text: string, rawText = false) => {
      const targetId = activePaneId
      if (!targetId) {
        push('info', '请先在右侧开启一个终端窗格')
        return
      }
      const payload = rawText ? text : `${formatPastedPath(text, isMac)} `
      focusPane(targetId)
      if (!pasteIntoPane(targetId, payload)) {
        void api.ptyWrite(targetId, payload).catch(() => {})
      }
    },
    [activePaneId, focusPane, isMac, push]
  )
  return {
    docDrawerOpen,
    docDrawerMounted,
    mountForTodos: () => setDocDrawerMounted(true),
    docDirtyCount,
    setDocDirtyCount,
    docOpenRequest,
    flushDocRef,
    handleToggleDocDrawer,
    handleCloseDocDrawer,
    handleOpenDocFromTerminal,
    handleInsertDocPathToTerminal
  }
}
