import { useCallback, useState } from 'react'
import { api } from '../../api'
import { baseName } from '../../utils'
import { isTabDirty, normalizeDocId, type DocTab } from '../docWorkspace'

function suggestUntitledFileName(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!firstLine) return 'untitled.md'
  const heading = firstLine.replace(/^#{1,6}\s+/, '').trim()
  const cleaned = heading
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 36)
    .replace(/^[.-]+|[.-]+$/g, '')
  if (!cleaned) return 'untitled.md'
  return /\.[a-z0-9]{1,8}$/i.test(cleaned) ? cleaned : `${cleaned}.md`
}

export function useDocumentSave({
  activeCwd,
  isMac,
  onToast,
  setTabs,
  setActiveTabId,
  setSearchOpen,
  savingIdsRef,
  savingPathsRef,
  readRequests,
  tabsRef,
  activeTabIdRef,
  activeTabRef,
  focusTabEditor,
  rememberRecentPath
}: {
  activeCwd: string
  isMac: boolean
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  setTabs: React.Dispatch<React.SetStateAction<DocTab[]>>
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>
  savingIdsRef: React.RefObject<Set<string>>
  savingPathsRef: React.RefObject<Set<string>>
  readRequests: React.RefObject<Map<string, symbol>>
  tabsRef: React.RefObject<DocTab[]>
  activeTabIdRef: React.RefObject<string>
  activeTabRef: React.RefObject<DocTab | null>
  focusTabEditor: (domKey: string, jumpToLine?: number) => void
  rememberRecentPath: (filePath: string) => void
}) {
  const [oversized, setOversized] = useState<Set<string>>(() => new Set())
  const [confirmCloseTabId, setConfirmCloseTabId] = useState<string | null>(null)

  const [overwrite, setOverwrite] = useState<{ tab: DocTab; version: string } | null>(null)

  const closeTabImmediate = useCallback(
    (tabId: string, savedDomKey?: string) => {
      const current = tabsRef.current.find((t) => t.id === tabId)
      if (!savedDomKey && current && savingIdsRef.current.has(current.domKey)) return
      setConfirmCloseTabId((curr) => (curr === tabId ? null : curr))
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId)
        if (
          idx === -1 ||
          (savedDomKey && (prev[idx].domKey !== savedDomKey || isTabDirty(prev[idx])))
        )
          return prev
        const next = prev.filter((t) => t.id !== tabId)
        // 首次保存会改变路径 ID，关闭时仍应按同一个编辑器定位相邻标签。
        if (activeTabRef.current?.domKey === prev[idx].domKey) {
          const replacement = next[Math.min(idx, next.length - 1)]
          setActiveTabId(replacement?.id ?? '')
          if (replacement) {
            focusTabEditor(replacement.domKey)
          }
        }
        if (next.length === 0) {
          setSearchOpen(false)
        }
        return next
      })
    },
    [focusTabEditor]
  )

  const saveTab = useCallback(
    async (
      id = activeTabIdRef.current,
      action: 'save' | 'close' | 'copy' | 'recreate' | 'overwrite' | 'export' = 'save'
    ) => {
      const tab = tabsRef.current.find((t) => t.id === id)
      if (!tab || tab.loading || savingIdsRef.current.has(tab.domKey)) return
      const exporting = action === 'export'
      const pick = !tab.path || action === 'copy' || exporting
      if (!pick && action !== 'recreate') {
        if (tab.readOnly || tab.missingOnDisk) {
          onToast('info', tab.readOnlyReason ?? '原文件不存在，请另存为或明确重新创建')
          return
        }
        if (action === 'overwrite') {
          if (overwrite?.tab !== tab) return
        } else if (tab.externalChanged || !tab.baseVersion) {
          onToast('info', '原文件有变化，请先处理冲突或另存为')
          return
        }
        if (!isTabDirty(tab)) {
          if (action === 'close') closeTabImmediate(id)
          return
        }
      }
      if (action === 'recreate' && !tab.missingOnDisk) return
      // 只读预览可能只有文件开头，只有恢复出的用户草稿可另存或重建。
      if (tab.readOnly && !isTabDirty(tab)) return
      savingIdsRef.current.add(tab.domKey)
      readRequests.current.delete(tab.domKey)
      let reserved: string | null = null
      try {
        const path = pick
          ? await api.pickSaveDocFile(
              activeCwd || null,
              tab.path ? tab.title : suggestUntitledFileName(tab.draftContent)
            )
          : tab.path
        if (!path) return
        const nextId = normalizeDocId(path, isMac)
        if (
          savingPathsRef.current.has(nextId) ||
          (pick && tabsRef.current.some((t) => t.id === nextId))
        ) {
          onToast('error', '目标文件已在标签中打开或正在保存，请选择其他路径')
          return
        }
        reserved = nextId
        savingPathsRef.current.add(nextId)
        let expectedVersion = action === 'recreate' ? null : tab.baseVersion
        if (pick) {
          expectedVersion = null
          if ((await api.statDocFile(path)).exists) {
            if (exporting) throw new Error('导出副本请使用新文件名，已有文件不会被覆盖')
            const target = await api.readDocFile(path)
            if (target.readOnly || !target.version)
              throw new Error('目标为只读文件，请选择其他路径')
            expectedVersion = target.version
          }
        } else if (action === 'overwrite') {
          expectedVersion = overwrite!.version
        }
        const latest = tabsRef.current.find((t) => t.domKey === tab.domKey)
        if (!latest || latest.id !== id) return
        const content = latest.draftContent
        const lineEnding = tab.path
          ? tab.lineEnding === 'mixed' && (pick || action === 'recreate')
            ? 'lf'
            : tab.lineEnding
          : isMac
            ? 'lf'
            : 'crlf'
        const hasBom = tab.hasBom
        const protectedPaths = tabsRef.current.flatMap((t) =>
          t.path && (pick || t.domKey !== tab.domKey) ? [t.path] : []
        )
        const result = await api.writeDocFile({
          path,
          content,
          lineEnding,
          hasBom,
          expectedVersion,
          protectedPaths,
          ...(exporting ? { exportOnly: true } : {})
        })
        if (exporting) {
          onToast('success', '已导出完整副本，原标签仍保留草稿')
          return
        }
        setOversized((prev) => {
          if (!prev.has(tab.domKey)) return prev
          const next = new Set(prev)
          next.delete(tab.domKey)
          return next
        })
        if (!result.version) throw new Error('保存结果缺少版本信息，请重新检查文件')
        // 仅确认提交时的内容。写入期间的后续输入继续保留在 draftContent。
        setTabs((prev) =>
          prev.map((t) =>
            t.domKey !== tab.domKey
              ? t
              : {
                  ...t,
                  id: nextId,
                  path,
                  title: baseName(path),
                  savedContent: content,
                  baseVersion: result.version,
                  mtimeMs: result.mtimeMs,
                  sizeBytes: result.sizeBytes,
                  lineEnding,
                  hasBom,
                  readOnly: false,
                  readOnlyReason: null,
                  missingOnDisk: false,
                  externalChanged: false,
                  loadFailed: false
                }
          )
        )
        if (activeTabIdRef.current === id) setActiveTabId(nextId)
        setConfirmCloseTabId((curr) => (curr === id ? null : curr))
        setOverwrite(null)
        if (pick) rememberRecentPath(path)
        if (action === 'close') closeTabImmediate(nextId, tab.domKey)
      } catch (err) {
        if (String(err).includes('超过 2 MiB'))
          setOversized((prev) => new Set(prev).add(tab.domKey))
        if (!pick && String(err).includes('已被外部修改')) {
          setTabs((prev) =>
            prev.map((t) => (t.domKey === tab.domKey ? { ...t, externalChanged: true } : t))
          )
        }
        setOverwrite(null)
        onToast('error', String(err))
      } finally {
        savingIdsRef.current.delete(tab.domKey)
        if (reserved) savingPathsRef.current.delete(reserved)
      }
    },
    [activeCwd, closeTabImmediate, isMac, onToast, overwrite, rememberRecentPath]
  )

  const requestCloseTab = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab) return
      if (isTabDirty(tab)) {
        setActiveTabId(tabId)
        setConfirmCloseTabId(tabId)
        return
      }
      closeTabImmediate(tabId)
    },
    [closeTabImmediate]
  )

  const closeCleanOtherTabs = useCallback(
    (keepTabId: string) => {
      setTabs((prev) =>
        prev.filter(
          (t) => t.id === keepTabId || isTabDirty(t) || savingIdsRef.current.has(t.domKey)
        )
      )
      setActiveTabId(keepTabId)
      const kept = tabsRef.current.find((t) => t.id === keepTabId)
      if (kept) focusTabEditor(kept.domKey)
    },
    [focusTabEditor]
  )

  return {
    oversized,
    confirmCloseTabId,
    setConfirmCloseTabId,
    overwrite,
    setOverwrite,
    closeTabImmediate,
    saveTab,
    requestCloseTab,
    closeCleanOtherTabs
  }
}
