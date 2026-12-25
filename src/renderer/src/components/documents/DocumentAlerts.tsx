import type { useDocumentFiles } from './useDocumentFiles'
import type { useDocumentSave } from './useDocumentSave'
import type { useDraftPersistence } from './useDraftPersistence'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { api } from '../../api'
import { isTabDirty, type DocTab } from '../docWorkspace'

export function DocumentAlerts({
  onToast,
  activeTab,
  confirmTab,
  files,
  saving,
  drafts
}: {
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  activeTab: DocTab | null
  confirmTab: DocTab | null
  files: ReturnType<typeof useDocumentFiles>
  saving: ReturnType<typeof useDocumentSave>
  drafts: ReturnType<typeof useDraftPersistence>
}) {
  const { readTab } = files
  const { setConfirmCloseTabId, overwrite, setOverwrite, closeTabImmediate, saveTab } = saving
  const { flushDrafts, draftError } = drafts

  return (
    <>
      {/* 未保存标签关闭确认条 */}
      {confirmTab && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11.5px]">
          <span className="flex items-center gap-1.5 truncate font-medium text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">「{confirmTab.title}」有未保存内容</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void saveTab(confirmTab.id, 'close')}
              disabled={
                confirmTab.readOnly ||
                confirmTab.loading ||
                confirmTab.externalChanged ||
                confirmTab.missingOnDisk
              }
              className="rounded bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              保存并关闭
            </button>
            <button
              type="button"
              onClick={() => closeTabImmediate(confirmTab.id)}
              className="rounded border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2 py-0.5 text-[11px] text-[var(--sm-fg)] hover:bg-[var(--sm-hover)]"
            >
              不保存
            </button>
            <button
              type="button"
              onClick={() => setConfirmCloseTabId(null)}
              className="rounded px-1.5 py-0.5 text-[11px] text-[var(--sm-muted)] hover:text-[var(--sm-fg)]"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {draftError && (
        <div role="alert" className="shrink-0 break-words bg-red-500/10 px-3 py-2 text-xs">
          草稿暂未保存。{draftError}
          <button className="ml-2 underline" onClick={() => void flushDrafts().catch(() => {})}>
            重试
          </button>
        </div>
      )}
      {activeTab &&
        (activeTab.externalChanged || activeTab.missingOnDisk || activeTab.readOnlyReason) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px]">
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="break-words">
              {activeTab.missingOnDisk
                ? '原文件不存在'
                : activeTab.readOnlyReason || '磁盘文件已被外部更新'}
            </span>
            {activeTab.loadFailed ? (
              <button className="underline" onClick={() => void readTab(activeTab, 'restore')}>
                重试读取
              </button>
            ) : (
              activeTab.externalChanged &&
              !activeTab.missingOnDisk && (
                <button className="underline" onClick={() => void readTab(activeTab, 'discard')}>
                  放弃草稿并重载
                </button>
              )
            )}
            {(!activeTab.readOnly || isTabDirty(activeTab)) && (
              <button className="underline" onClick={() => void saveTab(activeTab.id, 'copy')}>
                另存为…
              </button>
            )}
            {activeTab.missingOnDisk && (!activeTab.readOnly || isTabDirty(activeTab)) && (
              <button className="underline" onClick={() => void saveTab(activeTab.id, 'recreate')}>
                重新创建
              </button>
            )}
            {activeTab.externalChanged &&
              !activeTab.missingOnDisk &&
              !activeTab.readOnly &&
              (overwrite?.tab === activeTab ? (
                <>
                  <button
                    className="font-semibold text-red-600"
                    onClick={() => void saveTab(activeTab.id, 'overwrite')}
                  >
                    确认覆盖磁盘文件
                  </button>
                  <button onClick={() => setOverwrite(null)}>取消</button>
                </>
              ) : (
                <button
                  className="underline"
                  onClick={async () => {
                    if (!activeTab.path) return
                    try {
                      const file = await api.readDocFile(activeTab.path)
                      if (file.readOnly || !file.version) throw new Error('无法覆盖只读文件')
                      setOverwrite({ tab: activeTab, version: file.version })
                    } catch (err) {
                      onToast('error', String(err))
                    }
                  }}
                >
                  用草稿覆盖…
                </button>
              ))}
          </div>
        )}
    </>
  )
}
