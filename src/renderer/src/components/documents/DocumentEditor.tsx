import type { useDocumentFiles } from './useDocumentFiles'
import type { useEditorShortcuts } from './useEditorShortcuts'
import {
  ChevronDown,
  ChevronUp,
  FileText,
  FolderOpen,
  History,
  Search,
  SendToBack,
  X
} from 'lucide-react'
import { baseName } from '../../utils'
import type { DocTab } from '../docWorkspace'

export function DocumentEditor({
  activeCwd,
  fontSize,
  setTabs,
  searchOpen,
  textareaMapRef,
  activeTab,
  createUntitledTab,
  stableEditorTabs,
  files,
  editor
}: {
  activeCwd: string
  fontSize: number
  setTabs: React.Dispatch<React.SetStateAction<DocTab[]>>
  searchOpen: boolean
  textareaMapRef: React.RefObject<Map<string, HTMLTextAreaElement>>
  activeTab: DocTab | null
  createUntitledTab: () => void
  stableEditorTabs: DocTab[]
  files: ReturnType<typeof useDocumentFiles>
  editor: ReturnType<typeof useEditorShortcuts>
}) {
  const { recentPaths, projectDocs, externalDropActive, openFilePath, handlePickFiles } = files
  const {
    searchQuery,
    setSearchQuery,
    searchIndex,
    searchInputRef,
    searchMatches,
    jumpToMatch,
    closeFindBar,
    handleEditorKeyDown
  } = editor

  return (
    <>
      {/* 页内查找栏 (Ctrl+F / ⌘F 呼出) */}
      {searchOpen && activeTab && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-2.5 py-1.5 text-xs">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--sm-faint)]" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                closeFindBar()
              } else if (e.key === 'Enter') {
                e.preventDefault()
                jumpToMatch(e.shiftKey ? -1 : 1)
              }
            }}
            placeholder="查找…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-faint)]"
          />
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--sm-muted)]">
            {searchQuery.trim()
              ? searchMatches.length > 0
                ? `${Math.min(searchIndex + 1, searchMatches.length)}/${searchMatches.length}`
                : '无匹配'
              : ''}
          </span>
          <button
            type="button"
            title="上一个 (Shift+Enter)"
            onClick={() => jumpToMatch(-1)}
            className="rounded p-0.5 text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="下一个 (Enter)"
            onClick={() => jumpToMatch(1)}
            className="rounded p-0.5 text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="关闭查找 (Esc)"
            onClick={closeFindBar}
            className="rounded p-0.5 text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 2. 主编辑/阅读区：每标签独立保留 textarea DOM 实例，切换标签不丢滚动位置、光标与 Ctrl+Z 撤销栈 */}
      <div className="relative min-h-0 flex-1 select-text">
        {!activeTab ? (
          <div
            onDoubleClick={createUntitledTab}
            className="flex h-full flex-col items-center justify-center-safe overflow-y-auto px-5 py-4 select-none"
          >
            <div className="flex max-w-[260px] flex-col items-center text-center">
              <div className="mb-2.5 flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--sm-border)] bg-[var(--sm-inset)] text-[var(--sm-muted)]">
                <FileText className="h-4 w-4" strokeWidth={1.75} />
              </div>
              <p className="text-xs font-medium text-[var(--sm-fg)]">双击空白处新建文件</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--sm-muted)]">
                也可拖入或选择本地文件
              </p>
              <button
                type="button"
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => void handlePickFiles()}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--sm-fg)] shadow-2xs transition-colors hover:bg-[var(--sm-hover-strong)]"
              >
                <FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />
                <span>打开本地文件…</span>
              </button>
            </div>

            {projectDocs.length > 0 ? (
              <div onDoubleClick={(e) => e.stopPropagation()} className="mt-4 w-full max-w-[260px]">
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[10.5px] text-[var(--sm-faint)]">
                  <SendToBack className="h-3 w-3 shrink-0" />
                  <span className="truncate">当前终端目录 · {baseName(activeCwd)}</span>
                </div>
                <div className="flex flex-col gap-0.5 rounded-lg border border-[var(--sm-border)] bg-[var(--sm-sidebar)]/60 p-1">
                  {projectDocs.slice(0, 6).map((doc) => (
                    <button
                      key={doc.path}
                      type="button"
                      title={doc.path}
                      onClick={() => void openFilePath(doc.path)}
                      className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[11.5px] text-[var(--sm-fg-subtle)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
                    >
                      <FileText className="h-3 w-3 shrink-0 text-[var(--sm-muted)]" />
                      <span className="truncate font-mono">{doc.relName}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : recentPaths.length > 0 ? (
              <div onDoubleClick={(e) => e.stopPropagation()} className="mt-6 w-full max-w-[280px]">
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[10.5px] text-[var(--sm-faint)]">
                  <History className="h-3 w-3 shrink-0" />
                  <span>最近打开</span>
                </div>
                <div className="flex flex-col gap-0.5 rounded-lg border border-[var(--sm-border)] bg-[var(--sm-sidebar)]/60 p-1">
                  {recentPaths.slice(0, 5).map((p) => (
                    <button
                      key={p}
                      type="button"
                      title={p}
                      onClick={() => void openFilePath(p)}
                      className="flex flex-col rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                    >
                      <span className="truncate text-[11.5px] font-medium text-[var(--sm-fg-subtle)]">
                        {baseName(p)}
                      </span>
                      <span className="truncate font-mono text-[10px] text-[var(--sm-faint)]">
                        {p}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          stableEditorTabs.map((tab) => {
            if (tab.loading) return null
            const isActive = tab.id === activeTab.id
            return (
              <textarea
                key={tab.domKey}
                ref={(el) => {
                  if (el) textareaMapRef.current.set(tab.domKey, el)
                  else textareaMapRef.current.delete(tab.domKey)
                }}
                value={tab.draftContent}
                readOnly={tab.readOnly}
                spellCheck={false}
                onChange={(e) => {
                  const val = e.target.value
                  setTabs((prev) =>
                    prev.map((t) => (t.id === tab.id ? { ...t, draftContent: val } : t))
                  )
                }}
                onKeyDown={(e) => handleEditorKeyDown(tab, e)}
                style={{ fontSize: `${fontSize}px` }}
                className={`${
                  isActive ? 'block' : 'hidden'
                } h-full w-full resize-none bg-transparent px-4 py-3 font-mono leading-[1.62] text-[var(--sm-fg)] outline-none`}
              />
            )
          })
        )}

        {externalDropActive && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-sky-500/10 backdrop-blur-[1px]">
            <div className="rounded-lg border border-sky-400/60 bg-[#12161f]/90 px-3 py-1.5 text-xs font-medium text-sky-200 shadow-lg">
              松手在文档栏中打开文件
            </div>
          </div>
        )}
      </div>
    </>
  )
}
