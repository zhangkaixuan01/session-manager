import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { DocOpenRequest, DocWorkspace, ProjectDocEntry } from '@shared/types'
import { api, isTauriRuntime } from '../../api'
import {
  applyDiskRead,
  isTabDirty,
  makeUntitledTab,
  normalizeDocId,
  type DocTab
} from '../docWorkspace'

const MAX_RECENT_FILES = 12

function clampMenuCoords(
  anchorRect: { left: number; right: number; top: number; bottom: number },
  menuW: number,
  estH: number
): { x: number; y: number } {
  const x = Math.max(8, Math.min(anchorRect.left, window.innerWidth - menuW - 8))
  const y =
    anchorRect.bottom + 4 + estH > window.innerHeight
      ? Math.max(8, anchorRect.top - estH - 4)
      : anchorRect.bottom + 4
  return { x, y }
}

export function useDocumentFiles({
  initialPersisted,
  visible,
  activeCwd,
  isMac,
  externalOpenRequest,
  onToast,
  tabs,
  setTabs,
  setActiveTabId,
  activation,
  docZoneRef,
  tabsRef,
  activeTab,
  activeTabRef,
  focusTabEditor
}: {
  initialPersisted: DocWorkspace
  visible: boolean
  activeCwd: string
  isMac: boolean
  externalOpenRequest: DocOpenRequest | null | undefined
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  tabs: DocTab[]
  setTabs: React.Dispatch<React.SetStateAction<DocTab[]>>
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>
  activation: React.RefObject<number>
  docZoneRef: React.RefObject<HTMLDivElement | null>
  tabsRef: React.RefObject<DocTab[]>
  activeTab: DocTab | null
  activeTabRef: React.RefObject<DocTab | null>
  focusTabEditor: (domKey: string, jumpToLine?: number) => void
}) {
  const [recentPaths, setRecentPaths] = useState<string[]>(() =>
    Array.isArray(initialPersisted.recentPaths)
      ? initialPersisted.recentPaths
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .slice(0, MAX_RECENT_FILES)
      : []
  )

  const [openMenuPos, setOpenMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [tabCtxMenu, setTabCtxMenu] = useState<{ tabId: string; x: number; y: number } | null>(null)

  const [project, setProject] = useState<{ cwd: string; docs: ProjectDocEntry[] } | null>(null)
  const projectDocs = project?.cwd === activeCwd ? project.docs : []
  const [externalDropActive, setExternalDropActive] = useState(false)

  const openBtnRef = useRef<HTMLButtonElement | null>(null)

  const savingIdsRef = useRef<Set<string>>(new Set())
  const savingPathsRef = useRef(new Set<string>())
  const readRequests = useRef(new Map<string, symbol>())

  const handledOpenSeqRef = useRef<number>(0)

  const visibleRef = useRef(visible)
  visibleRef.current = visible

  const rememberRecentPath = useCallback(
    (filePath: string) => {
      const norm = normalizeDocId(filePath, isMac)
      setRecentPaths((prev) =>
        [filePath, ...prev.filter((p) => normalizeDocId(p, isMac) !== norm)].slice(
          0,
          MAX_RECENT_FILES
        )
      )
    },
    [isMac]
  )

  // 按标签实例和请求顺序处理回填。自动重读期间发生的编辑必须保留。
  const readTab = useCallback(async (tab: DocTab, mode: 'restore' | 'auto' | 'discard') => {
    if (!tab.path || savingIdsRef.current.has(tab.domKey)) return
    const token = Symbol()
    readRequests.current.set(tab.domKey, token)
    const current = () => readRequests.current.get(tab.domKey) === token
    try {
      const file = await api.readDocFile(tab.path)
      if (!current()) return
      setTabs((prev) =>
        prev.map((t) => {
          if (t.domKey !== tab.domKey || t.path !== tab.path || t.baseVersion !== tab.baseVersion)
            return t
          if (mode !== 'restore' && t !== tab) {
            return isTabDirty(t) ? { ...t, externalChanged: true } : t
          }
          return applyDiskRead(t, file, mode === 'restore')
        })
      )
    } catch (err) {
      const stat = await api.statDocFile(tab.path).catch(() => null)
      if (!current()) return
      setTabs((prev) =>
        prev.map((t) =>
          t.domKey === tab.domKey && t.path === tab.path
            ? {
                ...t,
                loading: false,
                loadFailed: true,
                readOnly: true,
                missingOnDisk: stat?.exists === false,
                readOnlyReason:
                  stat?.exists === false ? '原文件不存在' : '读取失败，已暂停保存。' + String(err)
              }
            : t
        )
      )
    } finally {
      if (current()) readRequests.current.delete(tab.domKey)
    }
  }, [])

  useEffect(() => {
    if (!isTauriRuntime()) return
    for (const tab of tabsRef.current) {
      if (tab.loading) void readTab(tab, 'restore')
    }
  }, [readTab])

  // The menu and empty state share one request lifetime. Results never cross directories.
  const menuOpen = openMenuPos !== null
  const empty = tabs.length === 0
  useEffect(() => {
    if (!visible || !isTauriRuntime() || !activeCwd || (!empty && !menuOpen)) return
    let cancelled = false
    void api
      .listProjectDocs(activeCwd)
      .then((docs) => {
        if (!cancelled) setProject({ cwd: activeCwd, docs })
      })
      .catch(() => {
        if (!cancelled) setProject(null)
      })
    return () => {
      cancelled = true
    }
  }, [visible, activeCwd, empty, menuOpen])

  // 打开本地文档到新标签（已打开则直接激活并按需跳转到指定行号）
  const openFilePath = useCallback(
    async (rawPath: string, jumpToLine?: number, intent = ++activation.current) => {
      if (!rawPath.trim()) return
      const activate = (tab: DocTab) => {
        if (intent !== activation.current || !visibleRef.current) return
        setActiveTabId(tab.id)
        focusTabEditor(tab.domKey, jumpToLine)
      }
      const id = normalizeDocId(rawPath, isMac)
      const existing = tabsRef.current.find((t) => t.id === id)
      if (existing) {
        rememberRecentPath(existing.path ?? rawPath)
        activate(existing)
        return
      }
      try {
        const res = await api.readDocFile(rawPath)
        const nextId = normalizeDocId(res.path, isMac)
        const raced = tabsRef.current.find((t) => t.id === nextId)
        if (raced) {
          rememberRecentPath(res.path)
          activate(raced)
          return
        }
        if (savingPathsRef.current.has(nextId)) {
          onToast('info', '该文件正在保存，请稍后打开')
          return
        }
        const nextTab = applyDiskRead(makeUntitledTab('', nextId), res, false)
        setTabs((prev) => (prev.some((t) => t.id === nextId) ? prev : [...prev, nextTab]))
        rememberRecentPath(res.path)
        activate(nextTab)
      } catch (err) {
        onToast('error', err instanceof Error ? err.message : String(err))
      }
    },
    [activation, focusTabEditor, isMac, onToast, rememberRecentPath, setActiveTabId]
  )

  // 响应终端 Ctrl+点击文件路径打开文档并跳到目标行
  useEffect(() => {
    if (!externalOpenRequest || externalOpenRequest.seq === handledOpenSeqRef.current) return
    handledOpenSeqRef.current = externalOpenRequest.seq
    void openFilePath(externalOpenRequest.path, externalOpenRequest.line)
  }, [externalOpenRequest, openFilePath])

  const handlePickFiles = useCallback(async () => {
    setOpenMenuPos(null)
    if (!isTauriRuntime()) return
    try {
      const intent = ++activation.current
      const picked = await api.pickDocFiles(activeCwd || null)
      for (const p of picked) {
        await openFilePath(p, undefined, intent)
      }
    } catch (err) {
      onToast('error', `打开文件失败：${String(err)}`)
    }
  }, [activation, activeCwd, openFilePath, onToast])

  // 不修改保存基线。即使轮询没发现变化，后端写入时也会核对完整内容。
  useEffect(() => {
    if (
      !visible ||
      !isTauriRuntime() ||
      !activeTab?.path ||
      activeTab.loading ||
      activeTab.loadFailed
    )
      return
    const key = activeTab.domKey
    let cancelled = false
    let checking: symbol | null = null
    const check = async (checkVersion = false) => {
      const tab = activeTabRef.current
      if (
        !tab?.path ||
        tab.domKey !== key ||
        document.hidden ||
        savingIdsRef.current.has(key) ||
        readRequests.current.has(key) ||
        (checking && !checkVersion)
      )
        return
      const request = Symbol()
      checking = request
      const stat = await api.statDocFile(tab.path, checkVersion).catch(() => null)
      if (request !== checking) return
      checking = null
      if (
        !stat ||
        cancelled ||
        activeTabRef.current !== tab ||
        savingIdsRef.current.has(key) ||
        readRequests.current.has(key)
      )
        return
      if (!stat.exists) {
        if (!tab.missingOnDisk) {
          setTabs((prev) => prev.map((t) => (t === tab ? { ...t, missingOnDisk: true } : t)))
        }
      } else if (
        tab.missingOnDisk ||
        stat.mtimeMs !== tab.mtimeMs ||
        stat.sizeBytes !== tab.sizeBytes ||
        (stat.version != null && stat.version !== tab.baseVersion)
      ) {
        if (isTabDirty(tab)) {
          if (!tab.externalChanged || tab.missingOnDisk) {
            setTabs((prev) =>
              prev.map((t) =>
                t === tab ? { ...t, externalChanged: true, missingOnDisk: false } : t
              )
            )
          }
        } else {
          void readTab(tab, 'auto')
        }
      }
    }
    const onFocus = () => void check(true)
    const timer = setInterval(check, 2500)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      cancelled = true
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [
    visible,
    activeTab?.domKey,
    activeTab?.path,
    activeTab?.loading,
    activeTab?.loadFailed,
    readTab
  ])

  // 打开文件夹下拉菜单时即时刷新当前焦点终端目录下的常用文档
  const toggleOpenMenu = useCallback(() => {
    setTabCtxMenu(null)
    if (openMenuPos) {
      setOpenMenuPos(null)
      return
    }
    const box = openBtnRef.current?.getBoundingClientRect()
    if (!box) return
    setOpenMenuPos(clampMenuCoords(box, 248, 320))
  }, [openMenuPos])

  useEffect(() => {
    if (!openMenuPos && !tabCtxMenu) return
    const close = () => {
      setOpenMenuPos(null)
      setTabCtxMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [openMenuPos, tabCtxMenu])

  // 原生文件拖入文档面板即开
  const openFilePathRef = useRef(openFilePath)
  openFilePathRef.current = openFilePath
  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    const hitTestSelf = (physX: number, physY: number): boolean => {
      if (!visibleRef.current || !docZoneRef.current) return false
      const dpr = window.devicePixelRatio || 1
      const cx = physX / dpr
      const cy = physY / dpr
      const box = docZoneRef.current.getBoundingClientRect()
      return cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom
    }

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (cancelled) return
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over') {
          setExternalDropActive(hitTestSelf(payload.position.x, payload.position.y))
        } else if (payload.type === 'leave') {
          setExternalDropActive(false)
        } else if (payload.type === 'drop') {
          const hit = hitTestSelf(payload.position.x, payload.position.y)
          setExternalDropActive(false)
          if (hit && payload.paths.length > 0) {
            for (const p of payload.paths) {
              void openFilePathRef.current(p)
            }
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
      .catch(() => {})

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  return {
    recentPaths,
    openMenuPos,
    setOpenMenuPos,
    tabCtxMenu,
    setTabCtxMenu,
    projectDocs,
    externalDropActive,
    openBtnRef,
    savingIdsRef,
    savingPathsRef,
    readRequests,
    rememberRecentPath,
    readTab,
    openFilePath,
    handlePickFiles,
    toggleOpenMenu
  }
}
