import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import { createPortal } from 'react-dom'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Copy,
  FilePlus2,
  FileText,
  FolderOpen,
  History,
  RefreshCw,
  Search,
  SendToBack,
  Terminal,
  X
} from 'lucide-react'
import type { DocOpenRequest, DocWorkspace, ProjectDocEntry } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { baseName, isImeComposing } from '../utils'
import { TodoPanel } from './TodoPanel'
import {
  applyDiskRead,
  isTabDirty,
  loadWorkspace,
  makeUntitledTab,
  normalizeDocId,
  restoreTabs,
  saveWorkspace,
  type DocTab
} from './docWorkspace'
import { useSnapshotWriter, type SnapshotFlusher } from './useSnapshotWriter'

const DEFAULT_WIDTH = 440
const MIN_WIDTH = 310
const DEFAULT_FONT_SIZE = 13
const DEFAULT_DOC_SPLIT_RATIO = 0.5
const MAX_RECENT_FILES = 12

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

/**
 * 优先走浏览器原生可撤销编辑通道插入/替换文本，确保 Tab / Shift+Tab 缩进后仍可按 Ctrl+Z 逐步撤销；
 * 若当前运行环境不支持 execCommand('insertText')，平滑回退到受控状态更新。
 */
function replaceTextareaRangeUndoable(
  ta: HTMLTextAreaElement,
  replaceStart: number,
  replaceEnd: number,
  insertStr: string,
  nextSelStart: number,
  nextSelEnd: number,
  fallbackUpdate: (nextValue: string) => void
): void {
  ta.focus()
  ta.setSelectionRange(replaceStart, replaceEnd)
  let ok = false
  try {
    ok = document.execCommand('insertText', false, insertStr)
  } catch {
    ok = false
  }
  if (!ok) {
    const val = ta.value
    const nextValue = `${val.slice(0, replaceStart)}${insertStr}${val.slice(replaceEnd)}`
    fallbackUpdate(nextValue)
    requestAnimationFrame(() => {
      ta.setSelectionRange(nextSelStart, nextSelEnd)
    })
    return
  }
  ta.setSelectionRange(nextSelStart, nextSelEnd)
}

interface DrawerProps {
  visible: boolean
  activeCwd: string
  hasActiveTerminal: boolean
  isMac: boolean
  externalOpenRequest?: DocOpenRequest | null
  flushRef?: MutableRefObject<(() => Promise<void>) | null>
  onClose: () => void
  onInsertPathToTerminal: (text: string, rawText?: boolean) => void
  onDirtyCountChange: (count: number) => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
}

export const DocDrawer = memo(function DocDrawer(props: DrawerProps) {
  const [workspace, setWorkspace] = useState<DocWorkspace | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    setError(null)
    void loadWorkspace()
      .then((data) => {
        if (!cancelled) setWorkspace(data)
      })
      .catch((err) => {
        if (!cancelled) setError(String(err))
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  if (workspace) return <WorkspaceEditor {...props} initialPersisted={workspace} />
  if (!props.visible) return null
  return (
    <aside className="w-80 shrink-0 border-r border-[var(--sm-border)] p-4 text-xs">
      {error ? (
        <div role="alert">
          <p className="break-words">无法恢复草稿，已暂停写入。{error}</p>
          <button className="mt-2 underline" onClick={() => setAttempt((n) => n + 1)}>
            重新读取
          </button>
        </div>
      ) : (
        '正在读取草稿…'
      )}
    </aside>
  )
})

function WorkspaceEditor({
  initialPersisted,
  visible,
  activeCwd,
  hasActiveTerminal,
  isMac,
  externalOpenRequest,
  flushRef,
  onClose,
  onInsertPathToTerminal,
  onDirtyCountChange,
  onToast
}: DrawerProps & { initialPersisted: DocWorkspace }) {
  const [width, setWidth] = useState<number>(() => {
    const w = initialPersisted.width
    return typeof w === 'number' && w >= MIN_WIDTH && w <= 960 ? w : DEFAULT_WIDTH
  })
  const [fontSize, setFontSize] = useState<number>(() => {
    const fs = initialPersisted.fontSize
    return typeof fs === 'number' && fs >= 11 && fs <= 20 ? fs : DEFAULT_FONT_SIZE
  })
  const [docSplitRatio, setDocSplitRatio] = useState<number>(() => {
    const r = initialPersisted.docSplitRatio
    return typeof r === 'number' && r >= 0.18 && r <= 0.82 ? r : DEFAULT_DOC_SPLIT_RATIO
  })
  const [draggingSplit, setDraggingSplit] = useState(false)
  const [recentPaths, setRecentPaths] = useState<string[]>(() =>
    Array.isArray(initialPersisted.recentPaths)
      ? initialPersisted.recentPaths
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .slice(0, MAX_RECENT_FILES)
      : []
  )
  const [tabs, setTabs] = useState(() => restoreTabs(initialPersisted, isMac))
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    const target = initialPersisted.activeTabId
    if (target && tabs.some((t) => t.id === target)) return target
    return tabs[0]?.id ?? ''
  })

  const [confirmCloseTabId, setConfirmCloseTabId] = useState<string | null>(null)
  const [openMenuPos, setOpenMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [tabCtxMenu, setTabCtxMenu] = useState<{ tabId: string; x: number; y: number } | null>(null)
  const [draggingTab, setDraggingTab] = useState<{
    domKey: string
    title: string
    dirty: boolean
    initialX: number
    initialY: number
  } | null>(null)
  const [projectDocs, setProjectDocs] = useState<ProjectDocEntry[]>([])
  const [externalDropActive, setExternalDropActive] = useState(false)

  // 页内搜索状态 (仅通过 Ctrl+F / ⌘F 呼出)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)

  const drawerRef = useRef<HTMLElement | null>(null)
  const docZoneRef = useRef<HTMLDivElement | null>(null)
  const todoFlushRef = useRef<SnapshotFlusher | null>(null)
  const tabBarRef = useRef<HTMLDivElement | null>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const tabGhostRef = useRef<HTMLDivElement | null>(null)
  const activeDragCleanupRef = useRef<(() => void) | null>(null)
  const suppressTabClickUntilRef = useRef<number>(0)

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.()
    }
  }, [])
  const openBtnRef = useRef<HTMLButtonElement | null>(null)
  const textareaMapRef = useRef<Map<string, HTMLTextAreaElement>>(new Map())
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const pointerInsideRef = useRef(false)
  const savingIdsRef = useRef<Set<string>>(new Set())
  const savingPathsRef = useRef(new Set<string>())
  const readRequests = useRef(new Map<string, symbol>())
  const [overwrite, setOverwrite] = useState<{ tab: DocTab; version: string } | null>(null)
  const handledOpenSeqRef = useRef<number>(0)

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const metaRef = useRef({ width, fontSize, docSplitRatio, recentPaths })
  metaRef.current = { width, fontSize, docSplitRatio, recentPaths }

  const mod = isMac ? '⌘' : 'Ctrl+'
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId]
  )
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab

  const getActiveTextarea = useCallback((): HTMLTextAreaElement | null => {
    const curr = activeTabRef.current
    if (!curr) return null
    return textareaMapRef.current.get(curr.domKey) ?? null
  }, [])

  const focusTabEditor = useCallback((domKey: string, jumpToLine?: number) => {
    requestAnimationFrame(() => {
      const ta = textareaMapRef.current.get(domKey)
      if (!ta) return
      ta.focus()
      if (jumpToLine && jumpToLine > 0) {
        const lines = ta.value.split('\n')
        const clampedLine = Math.min(jumpToLine, Math.max(1, lines.length))
        let offset = 0
        for (let i = 0; i < clampedLine - 1; i++) {
          offset += (lines[i]?.length ?? 0) + 1
        }
        const lineLen = lines[clampedLine - 1]?.length ?? 0
        ta.setSelectionRange(offset, offset + lineLen)
        const linePx = metaRef.current.fontSize * 1.62
        ta.scrollTop = Math.max(0, (clampedLine - 1) * linePx - ta.clientHeight * 0.32)
      }
    })
  }, [])

  const dirtyCount = useMemo(() => tabs.filter(isTabDirty).length, [tabs])
  useEffect(() => {
    onDirtyCountChange(dirtyCount)
  }, [dirtyCount, onDirtyCountChange])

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

  // 双击空白处（或按 Ctrl+N）创建新的 untitled 临时文件标签，保存时决定磁盘保存位置
  const createUntitledTab = useCallback(() => {
    if (Date.now() < suppressTabClickUntilRef.current) return
    const tab = makeUntitledTab('')
    setTabs((prev) => [...prev, tab])
    setActiveTabId(tab.id)
    focusTabEditor(tab.domKey)
  }, [focusTabEditor])

  // 按创建序号稳定排序编辑器节点，保证上方拖拽调整标签顺序时绝不触发 DOM insertBefore（100% 保留滚动条、焦点与 Ctrl+Z 撤销栈）
  const stableEditorTabs = useMemo(
    () =>
      [...tabs].sort((a, b) => {
        const seqA = Number(a.domKey.split('-').pop() ?? 0)
        const seqB = Number(b.domKey.split('-').pop() ?? 0)
        return seqA - seqB
      }),
    [tabs]
  )

  // 标签按住拖动换位（支持单排与多排跨行实时重排，防抖动且 Esc 可随时撤销）
  const handleTabPointerDown = useCallback(
    (sourceTab: DocTab, startEv: React.PointerEvent<HTMLDivElement>) => {
      if (startEv.button !== 0) return
      if ((startEv.target as HTMLElement | null)?.closest('button')) return
      if (tabsRef.current.length < 2) return

      const startX = startEv.clientX
      const startY = startEv.clientY
      const sourceDomKey = sourceTab.domKey
      const snapshotBeforeDrag = tabsRef.current
      let dragging = false
      let rafId: number | null = null
      let latestX = startX
      let latestY = startY

      const reorderTowardPointer = (cx: number, cy: number) => {
        const barBox = tabBarRef.current?.getBoundingClientRect()
        if (!barBox || cy < barBox.top - 28 || cy > barBox.bottom + 28) return

        const selfEl = tabElsRef.current.get(sourceDomKey)
        if (selfEl) {
          const selfBox = selfEl.getBoundingClientRect()
          if (
            cx >= selfBox.left &&
            cx <= selfBox.right &&
            cy >= selfBox.top - 3 &&
            cy <= selfBox.bottom + 3
          ) {
            return
          }
        }

        const curr = tabsRef.current
        const otherBoxes: Array<{ domKey: string; box: DOMRect }> = []
        for (const t of curr) {
          if (t.domKey === sourceDomKey) continue
          const el = tabElsRef.current.get(t.domKey)
          if (el) otherBoxes.push({ domKey: t.domKey, box: el.getBoundingClientRect() })
        }
        if (otherBoxes.length === 0) return

        // 优先匹配指针当前所在标签行；跨行时匹配垂直距离最近的行
        let rowMatches = otherBoxes.filter(({ box }) => cy >= box.top - 4 && cy <= box.bottom + 4)
        if (rowMatches.length === 0) {
          let bestDist = Infinity
          let nearestRowMid = 0
          for (const { box } of otherBoxes) {
            const midY = (box.top + box.bottom) / 2
            const d = Math.abs(cy - midY)
            if (d < bestDist) {
              bestDist = d
              nearestRowMid = midY
            }
          }
          rowMatches = otherBoxes.filter(
            ({ box }) => Math.abs((box.top + box.bottom) / 2 - nearestRowMid) <= 14
          )
        }
        if (rowMatches.length === 0) return

        rowMatches.sort((a, b) => a.box.left - b.box.left)

        let anchorDomKey: string | null = null
        let placeAfter = false

        for (const item of rowMatches) {
          if (cx >= item.box.left - 2 && cx <= item.box.right + 2) {
            anchorDomKey = item.domKey
            placeAfter = cx >= item.box.left + item.box.width / 2
            break
          }
        }
        if (!anchorDomKey) {
          const first = rowMatches[0]!
          const last = rowMatches[rowMatches.length - 1]!
          if (cx < first.box.left) {
            anchorDomKey = first.domKey
            placeAfter = false
          } else if (cx > last.box.right) {
            anchorDomKey = last.domKey
            placeAfter = true
          }
        }
        if (!anchorDomKey) return

        setTabs((prev) => {
          const dragged = prev.find((t) => t.domKey === sourceDomKey)
          if (!dragged) return prev
          const without = prev.filter((t) => t.domKey !== sourceDomKey)
          const anchorIdx = without.findIndex((t) => t.domKey === anchorDomKey)
          if (anchorIdx === -1) return prev
          const insertIdx = placeAfter ? anchorIdx + 1 : anchorIdx
          const next = [...without.slice(0, insertIdx), dragged, ...without.slice(insertIdx)]
          if (next.every((t, i) => t.domKey === prev[i]?.domKey)) return prev
          return next
        })
      }

      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null
        }
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setDraggingTab(null)
      }
      activeDragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!dragging && Math.hypot(latestX - startX, latestY - startY) > 5) {
          dragging = true
          document.body.style.cursor = 'grabbing'
          document.body.style.userSelect = 'none'
          setOpenMenuPos(null)
          setTabCtxMenu(null)
          setActiveTabId(sourceTab.id)
          setDraggingTab({
            domKey: sourceDomKey,
            title: sourceTab.title,
            dirty: isTabDirty(sourceTab),
            initialX: latestX,
            initialY: latestY
          })
        }
        if (!dragging) return
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            if (tabGhostRef.current) {
              tabGhostRef.current.style.transform = `translate3d(${latestX + 10}px, ${latestY + 10}px, 0)`
            }
            reorderTowardPointer(latestX, latestY)
          })
        }
      }

      const onUp = () => {
        const wasDragging = dragging
        cleanup()
        if (wasDragging) {
          suppressTabClickUntilRef.current = Date.now() + 260
          focusTabEditor(sourceDomKey)
        }
      }

      const onCancel = () => {
        cleanup()
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          // 只撤销顺序，不回滚拖拽期间的编辑、保存或磁盘回填。
          const order = snapshotBeforeDrag.map((t) => t.domKey)
          setTabs((prev) =>
            [...prev].sort((a, b) => order.indexOf(a.domKey) - order.indexOf(b.domKey))
          )
          suppressTabClickUntilRef.current = Date.now() + 260
          cleanup()
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [focusTabEditor]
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

  // 空状态或切换焦点终端目录时自动拉取当前目录常用文档，方便一键点开
  useEffect(() => {
    if (!visible || !isTauriRuntime() || !activeCwd) {
      if (!activeCwd) setProjectDocs([])
      return
    }
    if (tabs.length > 0) return
    void api
      .listProjectDocs(activeCwd)
      .then(setProjectDocs)
      .catch(() => setProjectDocs([]))
  }, [visible, activeCwd, tabs.length])

  const snapshot = useMemo<DocWorkspace>(
    () => ({
      width,
      fontSize,
      docSplitRatio,
      activeTabId,
      recentPaths,
      tabs: tabs
        .filter((t) => t.path !== null || isTabDirty(t))
        .map((t) => ({
          id: t.id,
          path: t.path,
          baseVersion: t.baseVersion,
          unsavedDraft: isTabDirty(t) ? t.draftContent : null
        }))
    }),
    [tabs, activeTabId, width, fontSize, docSplitRatio, recentPaths]
  )
  const {
    flush: flushDrafts,
    pending: draftsPending,
    error: draftError
  } = useSnapshotWriter(snapshot, saveWorkspace, 320)

  useEffect(() => {
    if (!flushRef) return
    flushRef.current = async () => {
      // 等待待办时可能又有文档输入，反之亦然。
      do {
        await Promise.all([flushDrafts(), todoFlushRef.current?.flush()])
        if (savingIdsRef.current.size) throw new Error('文档正在保存，请稍后再试')
      } while (draftsPending() || todoFlushRef.current?.pending())
    }
    return () => {
      flushRef.current = null
    }
  }, [flushRef, flushDrafts, draftsPending])

  // 打开本地文档到新标签（已打开则直接激活并按需跳转到指定行号）
  const openFilePath = useCallback(
    async (rawPath: string, jumpToLine?: number) => {
      const trimmed = rawPath.trim()
      if (!trimmed) return
      const id = normalizeDocId(trimmed, isMac)
      const existing = tabsRef.current.find((t) => t.id === id)
      if (existing) {
        setActiveTabId(id)
        rememberRecentPath(existing.path ?? trimmed)
        focusTabEditor(existing.domKey, jumpToLine)
        return
      }
      try {
        const res = await api.readDocFile(trimmed)
        const nextId = normalizeDocId(res.path, isMac)
        const raced = tabsRef.current.find((t) => t.id === nextId)
        if (raced) {
          setActiveTabId(nextId)
          rememberRecentPath(res.path)
          focusTabEditor(raced.domKey, jumpToLine)
          return
        }
        if (savingPathsRef.current.has(nextId)) {
          onToast('info', '该文件正在保存，请稍后打开')
          return
        }
        const nextTab = applyDiskRead(makeUntitledTab('', nextId), res, false)
        setTabs((prev) => (prev.some((t) => t.id === nextId) ? prev : [...prev, nextTab]))
        setActiveTabId(nextId)
        rememberRecentPath(res.path)
        focusTabEditor(nextTab.domKey, jumpToLine)
      } catch (err) {
        onToast('error', err instanceof Error ? err.message : String(err))
      }
    },
    [focusTabEditor, isMac, onToast, rememberRecentPath]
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
      const picked = await api.pickDocFiles(activeCwd || null)
      for (const p of picked) {
        await openFilePath(p)
      }
    } catch (err) {
      onToast('error', `打开文件失败：${String(err)}`)
    }
  }, [activeCwd, openFilePath, onToast])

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
    const check = async () => {
      const tab = activeTabRef.current
      if (
        !tab?.path ||
        tab.domKey !== key ||
        document.hidden ||
        savingIdsRef.current.has(key) ||
        readRequests.current.has(key)
      )
        return
      const stat = await api.statDocFile(tab.path).catch(() => null)
      if (!stat || cancelled || activeTabRef.current !== tab || savingIdsRef.current.has(key))
        return
      if (!stat.exists) {
        if (!tab.missingOnDisk) {
          setTabs((prev) => prev.map((t) => (t === tab ? { ...t, missingOnDisk: true } : t)))
        }
      } else if (tab.missingOnDisk || stat.mtimeMs !== tab.mtimeMs) {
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
    const timer = setInterval(check, 2500)
    window.addEventListener('focus', check)
    return () => {
      cancelled = true
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [
    visible,
    activeTab?.domKey,
    activeTab?.path,
    activeTab?.loading,
    activeTab?.loadFailed,
    readTab
  ])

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
      action: 'save' | 'close' | 'copy' | 'recreate' | 'overwrite' = 'save'
    ) => {
      const tab = tabsRef.current.find((t) => t.id === id)
      if (!tab || tab.loading || savingIdsRef.current.has(tab.domKey)) return
      const pick = !tab.path || action === 'copy'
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
        const lineEnding = tab.path ? tab.lineEnding : isMac ? 'lf' : 'crlf'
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
          protectedPaths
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

  // 右侧边框拖拽调宽（rAF 合并，顺滑不抖，含失焦/中断自动清理）
  const startResize = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      activeDragCleanupRef.current?.()
      const startX = e.clientX
      const startW = width
      let latestW = startW
      let rafId: number | null = null
      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null
        }
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
      }
      activeDragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.58))
        latestW = Math.max(MIN_WIDTH, Math.min(maxW, startW + (ev.clientX - startX)))
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            setWidth(latestW)
          })
        }
      }
      const onUp = () => {
        cleanup()
        setWidth(latestW)
      }
      const onCancel = () => {
        cleanup()
        setWidth(latestW)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
    },
    [width]
  )

  // 上方文件编辑区与下方每日待办区的上下分界拖拽调比（默认 50% / 50%，双击恢复对半）
  const startVerticalSplitResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const drawer = drawerRef.current
    if (!drawer) return
    activeDragCleanupRef.current?.()
    const box = drawer.getBoundingClientRect()
    const totalH = Math.max(1, box.height)
    const topOrigin = box.top
    setDraggingSplit(true)

    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'

    let rafId: number | null = null
    let latestY = e.clientY

    const clampRatio = (clientY: number) =>
      Math.max(0.18, Math.min(0.82, (clientY - topOrigin) / totalH))

    const cleanup = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (activeDragCleanupRef.current === cleanup) {
        activeDragCleanupRef.current = null
      }
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      setDraggingSplit(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
    }
    activeDragCleanupRef.current = cleanup

    const onMove = (ev: PointerEvent) => {
      latestY = ev.clientY
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        setDocSplitRatio(clampRatio(latestY))
      })
    }
    const onUp = (ev: PointerEvent) => {
      cleanup()
      setDocSplitRatio(clampRatio(ev.clientY))
    }
    const onCancel = () => {
      cleanup()
      setDocSplitRatio(clampRatio(latestY))
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
  }, [])

  // Ctrl + 滚轮独立缩放上方文档编辑区字号
  useEffect(() => {
    const el = docZoneRef.current
    if (!el) return
    let wheelAccum = 0
    const onWheel = (ev: WheelEvent) => {
      if (!(isMac ? ev.metaKey : ev.ctrlKey)) return
      ev.preventDefault()
      ev.stopPropagation()
      if (ev.deltaY === 0) return
      if (Math.abs(ev.deltaY) >= 40) {
        wheelAccum = 0
        setFontSize((prev) => Math.max(11, Math.min(20, prev + (ev.deltaY < 0 ? 1 : -1))))
      } else {
        wheelAccum += ev.deltaY
        if (Math.abs(wheelAccum) >= 45) {
          const step = wheelAccum < 0 ? 1 : -1
          wheelAccum = 0
          setFontSize((prev) => Math.max(11, Math.min(20, prev + step)))
        }
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => el.removeEventListener('wheel', onWheel, { capture: true })
  }, [isMac])

  // 打开文件夹下拉菜单时即时刷新当前焦点终端目录下的常用文档
  const toggleOpenMenu = useCallback(() => {
    setTabCtxMenu(null)
    if (openMenuPos) {
      setOpenMenuPos(null)
      return
    }
    const box = openBtnRef.current?.getBoundingClientRect()
    if (!box) return
    if (isTauriRuntime() && activeCwd) {
      void api
        .listProjectDocs(activeCwd)
        .then(setProjectDocs)
        .catch(() => setProjectDocs([]))
    } else {
      setProjectDocs([])
    }
    setOpenMenuPos(clampMenuCoords(box, 248, 320))
  }, [openMenuPos, activeCwd])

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

  // 页内查找匹配偏移
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const text = activeTab?.draftContent ?? ''
    if (!q || !text) return []
    const lower = text.toLowerCase()
    const hits: number[] = []
    let pos = 0
    while (hits.length < 500) {
      const idx = lower.indexOf(q, pos)
      if (idx === -1) break
      hits.push(idx)
      pos = idx + Math.max(1, q.length)
    }
    return hits
  }, [searchQuery, activeTab?.draftContent])

  useEffect(() => {
    setSearchIndex(0)
  }, [searchQuery, activeTab?.id])

  const revealMatchAt = useCallback(
    (idx: number) => {
      const start = searchMatches[idx]
      const len = searchQuery.trim().length
      const ta = getActiveTextarea()
      if (ta && start !== undefined && len > 0) {
        ta.setSelectionRange(start, start + len)
        const beforeLines = ta.value.slice(0, start).split('\n').length
        const linePx = fontSize * 1.62
        const targetY = Math.max(0, (beforeLines - 1) * linePx)
        if (targetY < ta.scrollTop + 24 || targetY > ta.scrollTop + ta.clientHeight - 48) {
          ta.scrollTop = Math.max(0, targetY - ta.clientHeight * 0.35)
        }
      }
    },
    [searchMatches, searchQuery, fontSize, getActiveTextarea]
  )

  useEffect(() => {
    if (!searchOpen || searchMatches.length === 0) return
    const clamped = Math.min(searchIndex, searchMatches.length - 1)
    revealMatchAt(clamped)
  }, [searchOpen, searchIndex, searchMatches.length, revealMatchAt])

  const jumpToMatch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return
      const nextIdx = (searchIndex + delta + searchMatches.length) % searchMatches.length
      setSearchIndex(nextIdx)
      revealMatchAt(nextIdx)
    },
    [searchMatches.length, searchIndex, revealMatchAt]
  )

  const openFindBar = useCallback(() => {
    if (!activeTabRef.current) return
    let picked = ''
    const ta = getActiveTextarea()
    if (ta && ta.selectionEnd > ta.selectionStart) {
      picked = ta.value.slice(ta.selectionStart, ta.selectionEnd)
    }
    const cleanPicked = picked.trim()
    if (cleanPicked && cleanPicked.length <= 80 && !cleanPicked.includes('\n')) {
      setSearchQuery(cleanPicked)
    }
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [getActiveTextarea])

  const closeFindBar = useCallback(() => {
    setSearchOpen(false)
    requestAnimationFrame(() => {
      getActiveTextarea()?.focus()
    })
  }, [getActiveTextarea])

  // 键盘监听：严格限定在上方文档编辑区（绝不误伤下方待办输入框与右侧终端）
  useEffect(() => {
    if (!visible) return
    const hasStrictDomFocus = (): boolean => {
      const activeEl = document.activeElement
      return Boolean(docZoneRef.current && activeEl && docZoneRef.current.contains(activeEl))
    }
    const ownsPanelFocus = (): boolean => {
      if (hasStrictDomFocus()) return true
      if (pointerInsideRef.current) {
        const activeEl = document.activeElement
        const tag = activeEl?.tagName
        const inOtherInput =
          (tag === 'INPUT' || tag === 'TEXTAREA') &&
          !activeEl?.classList.contains('xterm-helper-textarea')
        if (!inOtherInput) return true
      }
      return false
    }

    const onKeyDown = (e: KeyboardEvent) => {
      // Ctrl+Tab / Ctrl+Shift+Tab 循环切换已开文档标签（仅焦点严格在文档栏内生效）
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab') {
        const currTabs = tabsRef.current
        if (currTabs.length > 1 && hasStrictDomFocus()) {
          e.preventDefault()
          e.stopPropagation()
          const currIdx = currTabs.findIndex((t) => t.id === activeTabIdRef.current)
          const base = currIdx >= 0 ? currIdx : 0
          const nextIdx = (base + (e.shiftKey ? -1 : 1) + currTabs.length) % currTabs.length
          const nextTab = currTabs[nextIdx]
          if (nextTab) {
            setActiveTabId(nextTab.id)
            focusTabEditor(nextTab.domKey)
          }
        }
        return
      }

      const cmdOrCtrl = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!cmdOrCtrl || e.altKey || e.shiftKey) return

      // Ctrl+W / ⌘W 关闭当前文档标签：必须焦点严格在文档栏内，防止鼠标悬停文档栏但人在终端打字时误关标签！
      if (e.code === 'KeyW') {
        const curr = activeTabRef.current
        if (!curr || !hasStrictDomFocus()) return
        e.preventDefault()
        e.stopPropagation()
        requestCloseTab(curr.id)
        return
      }

      if (e.code === 'KeyN') {
        if (!ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        createUntitledTab()
        return
      }

      if (e.code === 'KeyF') {
        if (!activeTabRef.current || !ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        openFindBar()
        return
      }

      if (e.code === 'KeyS') {
        if (!activeTabRef.current || !ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        void saveTab()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible, isMac, createUntitledTab, focusTabEditor, openFindBar, requestCloseTab, saveTab])

  // 编辑器 Tab / Shift+Tab 2 空格缩进与多行反缩进（走原生可撤销文本替换，完整保留 Ctrl+Z 撤销栈）
  const handleEditorKeyDown = useCallback(
    (tab: DocTab, e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(e)) return
      if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return
      if (tab.readOnly) return
      e.preventDefault()
      const ta = e.currentTarget
      const val = ta.value
      const start = ta.selectionStart
      const end = ta.selectionEnd

      if (!e.shiftKey && start === end) {
        replaceTextareaRangeUndoable(ta, start, end, '  ', start + 2, start + 2, (nextVal) =>
          setTabs((prev) =>
            prev.map((t) => (t.id === tab.id ? { ...t, draftContent: nextVal } : t))
          )
        )
        return
      }

      const lineStart = val.lastIndexOf('\n', start - 1) + 1
      const lineEndIdx = val.indexOf('\n', end)
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx
      const block = val.slice(lineStart, blockEnd)
      const lines = block.split('\n')

      let deltaFirst = 0
      let deltaTotal = 0
      const transformed = lines.map((line, idx) => {
        if (e.shiftKey) {
          const removed = line.startsWith('  ')
            ? 2
            : line.startsWith('\t') || line.startsWith(' ')
              ? 1
              : 0
          if (idx === 0) deltaFirst = -removed
          deltaTotal -= removed
          return line.slice(removed)
        }
        if (idx === 0) deltaFirst = 2
        deltaTotal += 2
        return `  ${line}`
      })
      const joined = transformed.join('\n')
      const nextSelStart = Math.max(lineStart, start + deltaFirst)
      const nextSelEnd = Math.max(nextSelStart, end + deltaTotal)
      replaceTextareaRangeUndoable(
        ta,
        lineStart,
        blockEnd,
        joined,
        nextSelStart,
        nextSelEnd,
        (nextVal) =>
          setTabs((prev) =>
            prev.map((t) => (t.id === tab.id ? { ...t, draftContent: nextVal } : t))
          )
      )
    },
    []
  )

  const confirmTab = confirmCloseTabId
    ? (tabs.find((t) => t.id === confirmCloseTabId) ?? null)
    : null
  const ctxTab = tabCtxMenu ? (tabs.find((t) => t.id === tabCtxMenu.tabId) ?? null) : null

  return (
    <aside
      ref={drawerRef}
      tabIndex={-1}
      style={{ width: `${width}px` }}
      className={`${
        visible ? 'flex' : 'hidden'
      } relative z-20 h-full max-w-[58vw] shrink-0 flex-col border-r border-[var(--sm-border)] bg-[var(--sm-surface)] outline-none select-none`}
    >
      {/* 上半区：离线文件读写区（默认占 50%，可拖拽分界条自由调节比例） */}
      <div
        ref={docZoneRef}
        tabIndex={-1}
        onPointerEnter={() => {
          pointerInsideRef.current = true
        }}
        onPointerLeave={() => {
          pointerInsideRef.current = false
        }}
        style={{ flex: `${docSplitRatio} 1 0%` }}
        className="flex min-h-[120px] flex-col overflow-hidden outline-none"
      >
        {/* 1. Sublime 式紧凑多行标签栏：右上按钮仅占首行右侧，第 2、3、4… 排自动铺满全宽；支持按住拖动换位 */}
        <div
          ref={tabBarRef}
          onDoubleClick={createUntitledTab}
          className="max-h-[42%] min-h-[38px] shrink-0 overflow-y-auto border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-1.5 pt-[5.5px] pb-[1.5px] text-[0px] leading-none"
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
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setActiveTabId(tab.id)
                    focusTabEditor(tab.domKey)
                  }
                }}
                className={`group mr-1 mb-1 inline-flex h-[26px] max-w-[132px] cursor-pointer items-center gap-1 rounded-md border pr-1 pl-2 align-top text-[11.5px] leading-none transition-colors ${
                  isBeingDragged
                    ? 'border-dashed border-[var(--sm-border-strong)] bg-[var(--sm-inset)] text-[var(--sm-muted)] opacity-55'
                    : active
                      ? 'border-[var(--sm-border-strong)] bg-[var(--sm-surface)] font-medium text-[var(--sm-fg)] shadow-2xs'
                      : 'border-transparent text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
                }`}
              >
                <span className="truncate">{tab.title}</span>
                <button
                  type="button"
                  title={dirty ? '尚未保存，点击关闭' : '关闭标签'}
                  onClick={(e) => {
                    e.stopPropagation()
                    requestCloseTab(tab.id)
                  }}
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
                >
                  {dirty ? (
                    <>
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500 group-hover:hidden" />
                      <X className="hidden h-3 w-3 group-hover:block" />
                    </>
                  ) : (
                    <X
                      className={`h-3 w-3 ${active ? 'opacity-70' : 'opacity-0 group-hover:opacity-70'}`}
                    />
                  )}
                </button>
              </div>
            )
          })}
          <div className="clear-both" />
        </div>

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
                <button
                  className="underline"
                  onClick={() => void saveTab(activeTab.id, 'recreate')}
                >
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
              className="flex h-full flex-col items-center justify-center overflow-y-auto px-5 py-4 select-none"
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
                <div
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="mt-4 w-full max-w-[260px]"
                >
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
                <div
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="mt-6 w-full max-w-[280px]"
                >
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
      </div>

      {/* 上下分区可拖拽调节手柄（默认 50% / 50%，双击恢复对半） */}
      <div
        role="separator"
        title="上下拖拽调节文件区与待办区比例 · 双击恢复对半"
        onPointerDown={startVerticalSplitResize}
        onDoubleClick={() => setDocSplitRatio(DEFAULT_DOC_SPLIT_RATIO)}
        className="group/vsep relative z-20 h-px shrink-0 cursor-row-resize bg-[var(--sm-border-strong)] select-none"
      >
        <div className="absolute inset-x-0 -inset-y-[5px]" />
        <div
          className={`pointer-events-none absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 transition-colors ${
            draggingSplit
              ? 'bg-[var(--sm-fg-subtle)] duration-0'
              : 'bg-transparent delay-100 duration-150 group-hover/vsep:bg-[var(--sm-muted)]/55'
          }`}
        />
      </div>

      {/* 下半区：按日期分界、未完成自动顺延的每日待办区（默认占 50%） */}
      <div
        style={{ flex: `${1 - docSplitRatio} 1 0%` }}
        className="flex min-h-[120px] flex-col overflow-hidden"
      >
        <TodoPanel
          flushRef={todoFlushRef}
          hasActiveTerminal={hasActiveTerminal}
          onSendToTerminal={(txt) => onInsertPathToTerminal(txt, true)}
          onToast={onToast}
        />
      </div>

      {/* 右侧边缘无感拖拽调宽手柄 */}
      <div
        onPointerDown={startResize}
        className="absolute top-0 right-0 z-30 h-full w-1 cursor-col-resize transition-colors hover:bg-[var(--sm-border-strong)]"
      />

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

      {/* 标签右键菜单 */}
      {tabCtxMenu &&
        ctxTab &&
        createPortal(
          <div
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: `${tabCtxMenu.x}px`, top: `${tabCtxMenu.y}px` }}
            className="fixed z-50 w-[200px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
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
            className="fixed z-50 max-h-[72vh] w-[248px] overflow-y-auto rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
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
    </aside>
  )
}
