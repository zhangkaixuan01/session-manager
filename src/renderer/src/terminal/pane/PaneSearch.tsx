import type { PaneControls } from './usePaneControls'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'

export function PaneSearch({
  controls,
  runSearch
}: {
  controls: PaneControls
  runSearch: (forward: boolean, query: string) => void
}) {
  const {
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchInputRef,
    restoreTerminalFocus
  } = controls

  return (
    <>
      {/* 迷你终端搜索框 (Ctrl+F / ⌘F) */}
      {searchOpen && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute top-2 right-2 left-2 z-20 ml-auto flex max-w-64 items-center gap-1 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 px-2 py-1 text-[var(--sm-fg)] shadow-lg backdrop-blur-xs"
        >
          <Search className="h-3.5 w-3.5 shrink-0 opacity-60" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              runSearch(true, e.target.value)
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') {
                runSearch(!e.shiftKey, searchQuery)
              } else if (e.key === 'Escape') {
                setSearchOpen(false)
                restoreTerminalFocus()
              }
            }}
            placeholder="查找终端输出…"
            className="min-w-0 flex-1 bg-transparent text-xs outline-none"
          />
          <button
            type="button"
            title="上一个 (Shift+Enter)"
            onClick={() => runSearch(false, searchQuery)}
            className="rounded p-0.5 opacity-70 hover:opacity-100"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="下一个 (Enter)"
            onClick={() => runSearch(true, searchQuery)}
            className="rounded p-0.5 opacity-70 hover:opacity-100"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="关闭搜索 (Esc)"
            onClick={() => {
              setSearchOpen(false)
              restoreTerminalFocus()
            }}
            className="rounded p-0.5 opacity-70 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  )
}
