import { useState, useCallback, useEffect } from 'react'
import type { SessionMeta } from '@shared/types'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'

// Narrow layouts and temporary zoom must not modify saved drawer sizes/open state.
export function usePanelLayout({
  workspace,
  docDrawerOpen,
  previewing,
  toggleDocs,
  openFile
}: {
  workspace: TerminalWorkspace
  docDrawerOpen: boolean
  previewing: SessionMeta | null
  toggleDocs: () => void
  openFile: (path: string, line?: number) => void
}) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1160)
  const [expandRail, setExpandRail] = useState(false)
  const { zoomedPaneId, toggleZoomPane } = workspace
  const showDocs = !zoomedPaneId && docDrawerOpen && !previewing
  const showPreview = !zoomedPaneId && !!previewing
  const hasPanel = showDocs || showPreview
  // Keep the row mounted between the first (preview) and second (resume) click.
  const compact = narrow && showDocs
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth < 1160)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => setExpandRail(false), [compact])
  const toggleSidebar = useCallback(() => {
    if (zoomedPaneId) {
      toggleZoomPane(zoomedPaneId)
      setSidebarCollapsed(false)
    } else if (compact) setExpandRail((v) => !v)
    else setSidebarCollapsed((v) => !v)
  }, [compact, zoomedPaneId, toggleZoomPane])
  const handleToggleDocDrawer = useCallback(() => {
    if (zoomedPaneId) {
      toggleZoomPane(zoomedPaneId)
      if (docDrawerOpen && !previewing) return
    }
    toggleDocs()
  }, [zoomedPaneId, toggleZoomPane, toggleDocs, docDrawerOpen, previewing])
  const handleOpenDocFromTerminal = useCallback(
    (path: string, line?: number) => {
      if (zoomedPaneId) toggleZoomPane(zoomedPaneId)
      openFile(path, line)
    },
    [zoomedPaneId, toggleZoomPane, openFile]
  )
  return {
    collapsed: !!zoomedPaneId || (compact ? !expandRail : sidebarCollapsed),
    toggleSidebar,
    handleToggleDocDrawer,
    handleOpenDocFromTerminal,
    showDocs,
    showPreview,
    // The inspector needs 300px plus its gutter, even with a wide saved sidebar.
    stageStyle: { minWidth: hasPanel ? 'min(100% - 307px, clamp(310px, 100vw - 640px, 520px))' : 0 }
  }
}
