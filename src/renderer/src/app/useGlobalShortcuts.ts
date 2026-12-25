import { useEffect } from 'react'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'

export function useGlobalShortcuts({
  setSidebarCollapsed,
  setQuickOpen,
  handleToggleDocDrawer,
  isMac,
  focusNeighborPane,
  jumpToNextAttentionPane,
  handleReopenClosedPane
}: {
  setSidebarCollapsed: React.Dispatch<React.SetStateAction<boolean>>
  setQuickOpen: React.Dispatch<React.SetStateAction<boolean>>
  handleToggleDocDrawer: () => void
  isMac: boolean
  focusNeighborPane: TerminalWorkspace['focusNeighborPane']
  jumpToNextAttentionPane: TerminalWorkspace['jumpToNextAttentionPane']
  handleReopenClosedPane: () => void
}) {
  // 全局窗口快捷键（当焦点不在 xterm 内部时也能使用 Ctrl+K / Ctrl+B / Alt+U / Alt+方向键）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (e.defaultPrevented) return
      const cmdOrCtrl = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault()
        setQuickOpen((v) => !v)
      } else if (cmdOrCtrl && e.shiftKey && !e.altKey && e.code === 'KeyT') {
        e.preventDefault()
        handleReopenClosedPane()
      } else if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyB') {
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
      } else if (cmdOrCtrl && e.shiftKey && !e.altKey && e.code === 'KeyB') {
        e.preventDefault()
        handleToggleDocDrawer()
      } else if (
        (!isMac && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyU') ||
        (isMac && ((e.metaKey && e.shiftKey) || (e.altKey && !e.metaKey)) && e.code === 'KeyU')
      ) {
        e.preventDefault()
        jumpToNextAttentionPane()
      } else if (
        e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        (!e.metaKey || isMac) &&
        (e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown')
      ) {
        const target = e.target as HTMLElement | null
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
        e.preventDefault()
        const dirMap = {
          ArrowLeft: 'left',
          ArrowRight: 'right',
          ArrowUp: 'up',
          ArrowDown: 'down'
        } as const
        focusNeighborPane(dirMap[e.key])
      }
    }
    window.addEventListener('keydown', onKeyDown)
    const onGlobalWheel = (e: WheelEvent) => {
      if (e.ctrlKey || (isMac && e.metaKey)) {
        e.preventDefault()
      }
    }
    window.addEventListener('wheel', onGlobalWheel, { passive: false })
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('wheel', onGlobalWheel)
    }
  }, [
    isMac,
    jumpToNextAttentionPane,
    focusNeighborPane,
    handleReopenClosedPane,
    handleToggleDocDrawer
  ])
}
