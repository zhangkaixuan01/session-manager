import type { useDocumentFiles } from './useDocumentFiles'
import type { useDocumentSave } from './useDocumentSave'
import { createPortal } from 'react-dom'
import { Copy, FilePlus2, FolderOpen, History, SendToBack, Terminal } from 'lucide-react'
import { api } from '../../api'
import { baseName } from '../../utils'
import { isTabDirty, normalizeDocId, type DocTab } from '../docWorkspace'

export function DocumentMenus({
  activeCwd,
  hasActiveTerminal,
  isMac,
  onInsertPathToTerminal,
  onToast,
  tabs,
  mod,
  createUntitledTab,
  ctxTab,
  files,
  saving
}: {
  activeCwd: string
  hasActiveTerminal: boolean
  isMac: boolean
  onInsertPathToTerminal: (text: string, rawText?: boolean) => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  tabs: DocTab[]
  mod: '⌘' | 'Ctrl+'
  createUntitledTab: () => void
  ctxTab: DocTab | null
  files: ReturnType<typeof useDocumentFiles>
  saving: ReturnType<typeof useDocumentSave>
}) {
  const {
    recentPaths,
    openMenuPos,
    setOpenMenuPos,
    tabCtxMenu,
    setTabCtxMenu,
    projectDocs,
    openFilePath,
    handlePickFiles
  } = files
  const { saveTab, requestCloseTab, closeCleanOtherTabs } = saving

  return (
    <>
      {/* 标签右键菜单 */}
      {tabCtxMenu &&
        ctxTab &&
        createPortal(
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: `${tabCtxMenu.x}px`, top: `${tabCtxMenu.y}px` }}
            className="sm-menu fixed z-50 w-[200px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
          >
            {!ctxTab.loading && (!ctxTab.readOnly || isTabDirty(ctxTab)) && (
              <button
                type="button"
                onClick={() => {
                  setTabCtxMenu(null)
                  void saveTab(ctxTab.id, 'copy')
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--sm-hover-strong)]"
              >
                <FilePlus2 className="h-3.5 w-3.5 text-[var(--sm-muted)]" />
                另存为…
              </button>
            )}
            {ctxTab.path && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const p = ctxTab.path!
                    setTabCtxMenu(null)
                    void api.copyText(p).then(() => onToast('info', '已复制文件路径'))
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                >
                  <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                  <span>复制文件路径</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const p = ctxTab.path!
                    setTabCtxMenu(null)
                    void api.revealDocInFolder(p).catch((err) => onToast('error', String(err)))
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                  <span>{isMac ? '在 Finder 中定位' : '在资源管理器中定位'}</span>
                </button>
                {hasActiveTerminal && (
                  <button
                    type="button"
                    onClick={() => {
                      const p = ctxTab.path!
                      setTabCtxMenu(null)
                      onInsertPathToTerminal(p)
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                  >
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                    <span>插入路径到焦点终端</span>
                  </button>
                )}
                <div className="my-1 border-t border-[var(--sm-border)]" />
              </>
            )}
            {tabs.some((t) => t.id !== ctxTab.id && !isTabDirty(t)) && (
              <button
                type="button"
                onClick={() => {
                  setTabCtxMenu(null)
                  closeCleanOtherTabs(ctxTab.id)
                }}
                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
              >
                <span>关闭其他已保存标签</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setTabCtxMenu(null)
                requestCloseTab(ctxTab.id)
              }}
              className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-red-500 transition-colors hover:bg-red-500/12 dark:text-red-400"
            >
              <span>关闭标签</span>
              <span className="font-mono text-[10px] opacity-60">{mod}W</span>
            </button>
          </div>,
          document.body
        )}

      {/* 「新建 / 打开文档 / 当前项目快选 / 最近打开」下拉浮层 */}
      {openMenuPos &&
        createPortal(
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: `${openMenuPos.x}px`, top: `${openMenuPos.y}px` }}
            className="sm-menu fixed z-50 max-h-[72vh] w-[248px] overflow-y-auto rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
          >
            <button
              type="button"
              onClick={() => {
                setOpenMenuPos(null)
                createUntitledTab()
              }}
              className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
            >
              <span className="flex items-center gap-2">
                <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                <span>新建文件</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--sm-faint)]">{mod}N</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePickFiles()}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
              <span>打开本地文件…</span>
            </button>

            {projectDocs.length > 0 && (
              <>
                <div className="my-1 border-t border-[var(--sm-border)]" />
                <div className="flex items-center gap-1.5 px-3 py-1 text-[10.5px] text-[var(--sm-faint)]">
                  <SendToBack className="h-3 w-3 shrink-0" />
                  <span className="truncate">当前终端目录 · {baseName(activeCwd)}</span>
                </div>
                {projectDocs.slice(0, 12).map((doc) => (
                  <button
                    key={doc.path}
                    type="button"
                    title={doc.path}
                    onClick={() => {
                      setOpenMenuPos(null)
                      void openFilePath(doc.path)
                    }}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                  >
                    <span className="truncate font-mono text-[11.5px]">{doc.relName}</span>
                    {tabs.some((t) => t.id === normalizeDocId(doc.path, isMac)) && (
                      <span className="shrink-0 text-[10px] text-emerald-500">已开</span>
                    )}
                  </button>
                ))}
              </>
            )}

            {recentPaths.length > 0 && (
              <>
                <div className="my-1 border-t border-[var(--sm-border)]" />
                <div className="flex items-center gap-1.5 px-3 py-1 text-[10.5px] text-[var(--sm-faint)]">
                  <History className="h-3 w-3 shrink-0" />
                  <span>最近打开</span>
                </div>
                {recentPaths.slice(0, 8).map((p) => (
                  <button
                    key={p}
                    type="button"
                    title={p}
                    onClick={() => {
                      setOpenMenuPos(null)
                      void openFilePath(p)
                    }}
                    className="flex w-full flex-col px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                  >
                    <span className="truncate text-[11.5px] font-medium">{baseName(p)}</span>
                    <span className="truncate font-mono text-[10px] text-[var(--sm-faint)]">
                      {p}
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>,
          document.body
        )}
    </>
  )
}
