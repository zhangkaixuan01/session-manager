import type { useDocumentFiles } from './useDocumentFiles'
import type { useDocumentSave } from './useDocumentSave'
import type { useTabDrag } from './useTabDrag'
import { createPortal } from 'react-dom'
import { ChevronDown, FolderOpen, Terminal, X } from 'lucide-react'
import { isTabDirty, type DocTab } from '../docWorkspace'

export function DocumentTabs({
  hasActiveTerminal,
  isMac,
  onClose,
  onInsertPathToTerminal,
  tabs,
  setActiveTabId,
  activeTab,
  focusTabEditor,
  createUntitledTab,
  files,
  saving,
  drag
}: {
  hasActiveTerminal: boolean
  isMac: boolean
  onClose: () => void
  onInsertPathToTerminal: (text: string, rawText?: boolean) => void
  tabs: DocTab[]
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>
  activeTab: DocTab | null
  focusTabEditor: (domKey: string, jumpToLine?: number) => void
  createUntitledTab: () => void
  files: ReturnType<typeof useDocumentFiles>
  saving: ReturnType<typeof useDocumentSave>
  drag: ReturnType<typeof useTabDrag>
}) {
  const { setOpenMenuPos, setTabCtxMenu, openBtnRef, toggleOpenMenu } = files
  const { requestCloseTab } = saving
  const {
    draggingTab,
    tabBarRef,
    tabElsRef,
    tabGhostRef,
    suppressTabClickUntilRef,
    handleTabPointerDown
  } = drag

  return (
    <>
      {/* 1. Sublime 式紧凑多行标签栏：右上按钮仅占首行右侧，第 2、3、4… 排自动铺满全宽；支持按住拖动换位 */}
      <div
        ref={tabBarRef}
        onDoubleClick={createUntitledTab}
        className="max-h-[42%] min-h-[38px] shrink-0 overflow-y-auto border-b border-[var(--sm-border)] bg-[var(--sm-heading)] px-1.5 pt-[5.5px] pb-[1.5px] text-[0px] leading-none"
      >
        <div
          className="float-right mb-1 ml-1 flex h-[26px] items-center gap-0.5 text-xs leading-normal"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {activeTab?.path && hasActiveTerminal && (
            <button
              type="button"
              title="将当前文件路径插入右侧焦点终端"
              onClick={() => activeTab.path && onInsertPathToTerminal(activeTab.path)}
              className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              <Terminal className="h-3.5 w-3.5" strokeWidth={1.8} />
            </button>
          )}
          <button
            ref={openBtnRef}
            type="button"
            title="新建或打开文件"
            onClick={toggleOpenMenu}
            className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 text-[11px] text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
            <ChevronDown className="h-3 w-3 opacity-70" />
          </button>
          <button
            type="button"
            title={`收起文档与待办 (${isMac ? '⌘⇧B' : 'Ctrl+Shift+B'})`}
            onClick={onClose}
            className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>
        </div>

        {tabs.map((tab) => {
          const active = tab.id === activeTab?.id
          const dirty = isTabDirty(tab)
          const isBeingDragged = draggingTab?.domKey === tab.domKey
          return (
            <div
              key={tab.domKey}
              ref={(el) => {
                if (el) tabElsRef.current.set(tab.domKey, el)
                else tabElsRef.current.delete(tab.domKey)
              }}
              role="tab"
              tabIndex={0}
              aria-selected={active}
              title={tab.path ?? tab.title}
              onPointerDown={(e) => handleTabPointerDown(tab, e)}
              onClick={() => {
                if (Date.now() < suppressTabClickUntilRef.current) return
                setActiveTabId(tab.id)
                focusTabEditor(tab.domKey)
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setOpenMenuPos(null)
                const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 208))
                const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 210))
                setTabCtxMenu({ tabId: tab.id, x, y })
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault()
                  requestCloseTab(tab.id)
                }
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setActiveTabId(tab.id)
                  focusTabEditor(tab.domKey)
                }
              }}
              className={`group mr-1 mb-1 inline-flex h-[26px] max-w-[132px] cursor-pointer items-center gap-1 rounded-lg border pr-1 pl-2 align-top text-xs leading-none transition-colors ${
                isBeingDragged
                  ? 'border-dashed border-[var(--sm-border-strong)] bg-[var(--sm-inset)] text-[var(--sm-muted)] opacity-55'
                  : active
                    ? 'border-[var(--sm-border)] bg-[var(--sm-control)] font-medium text-[var(--sm-fg)] shadow-sm'
                    : 'border-transparent text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
              }`}
            >
              <span className="truncate">
                {tab.title.replace(/^ +| +$/g, (spaces) => '␠'.repeat(spaces.length))}
              </span>
              <button
                type="button"
                title={dirty ? '尚未保存，点击关闭' : '关闭标签'}
                onClick={(e) => {
                  e.stopPropagation()
                  requestCloseTab(tab.id)
                }}
                className="group/close flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
              >
                {dirty ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 group-hover/close:hidden group-focus-visible/close:hidden" />
                    <X className="hidden h-3 w-3 group-hover/close:block group-focus-visible/close:block" />
                  </>
                ) : (
                  <X
                    className={`h-3 w-3 ${active ? 'opacity-70' : 'opacity-0 group-hover:opacity-70 group-focus-visible/close:opacity-100'}`}
                  />
                )}
              </button>
            </div>
          )
        })}
        <div className="clear-both" />
      </div>

      {/* 标签拖拽换位跟随浮标（GPU translate3d 直驱） */}
      {draggingTab &&
        createPortal(
          <div
            ref={tabGhostRef}
            style={{
              left: 0,
              top: 0,
              transform: `translate3d(${draggingTab.initialX + 10}px, ${draggingTab.initialY + 10}px, 0)`,
              willChange: 'transform'
            }}
            className="pointer-events-none fixed z-50 inline-flex h-[26px] max-w-[148px] items-center gap-1.5 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] px-2.5 text-[11.5px] font-medium text-[var(--sm-fg)] shadow-xl"
          >
            <span className="truncate">{draggingTab.title}</span>
            {draggingTab.dirty && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
            )}
          </div>,
          document.body
        )}
    </>
  )
}
