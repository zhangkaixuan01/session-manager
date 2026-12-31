import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import type { DocOpenRequest, DocWorkspace, TerminalPaneModel } from '@shared/types'
import { TodoPanel } from './TodoPanel'
import {
  type DocTab,
  isTabDirty,
  loadWorkspace,
  makeUntitledTab,
  restoreTabs
} from './docWorkspace'
import { DEFAULT_DOC_SPLIT_RATIO, useDocumentLayout } from './documents/useDocumentLayout'
import { useTabDrag } from './documents/useTabDrag'
import { useDocumentFiles } from './documents/useDocumentFiles'
import { useDocumentSave } from './documents/useDocumentSave'
import { useDraftPersistence } from './documents/useDraftPersistence'
import { useEditorShortcuts } from './documents/useEditorShortcuts'
import { DocumentTabs } from './documents/DocumentTabs'
import { DocumentAlerts } from './documents/DocumentAlerts'
import { DocumentEditor } from './documents/DocumentEditor'
import { DocumentMenus } from './documents/DocumentMenus'
import type { TodoPort } from '../feishu/todos'

interface DrawerProps {
  remoteTodos?: MutableRefObject<TodoPort | null>
  visible: boolean
  activeCwd: string
  activePane?: TerminalPaneModel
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
    <aside className="w-80 min-w-[256px] border-r border-[var(--sm-border)] p-4 text-xs">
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
  remoteTodos,
  visible,
  activeCwd,
  activePane,
  isMac,
  externalOpenRequest,
  flushRef,
  onClose,
  onInsertPathToTerminal,
  onDirtyCountChange,
  onToast
}: DrawerProps & { initialPersisted: DocWorkspace }) {
  const hasActiveTerminal = !!activePane && activePane.status !== 'exited'
  const {
    width,
    fontSize,
    docSplitRatio,
    setDocSplitRatio,
    draggingSplit,
    drawerRef,
    docZoneRef,
    activeDragCleanupRef,
    pointerInsideRef,
    startResize,
    startVerticalSplitResize
  } = useDocumentLayout({ initialPersisted, isMac })

  const [tabs, setTabs] = useState(() => restoreTabs(initialPersisted, isMac))
  const [activeTabId, setActiveId] = useState<string>(() => {
    const target = initialPersisted.activeTabId
    if (target && tabs.some((t) => t.id === target)) return target
    return tabs[0]?.id ?? ''
  })

  // Manual tab changes and typing supersede pending file-open requests.
  const activation = useRef(0)
  const setActiveTabId = useCallback((next: React.SetStateAction<string>) => {
    activation.current++
    setActiveId(next)
  }, [])

  // 页内搜索状态 (仅通过 Ctrl+F / ⌘F 呼出)
  const [searchOpen, setSearchOpen] = useState(false)

  const textareaMapRef = useRef<Map<string, HTMLTextAreaElement>>(new Map())

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId

  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize

  const mod = isMac ? '⌘' : 'Ctrl+'
  const activeTab = useMemo<DocTab | null>(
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
      if (activeTabRef.current?.domKey !== domKey) return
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
        const linePx = fontSizeRef.current * 1.62
        ta.scrollTop = Math.max(0, (clampedLine - 1) * linePx - ta.clientHeight * 0.32)
      }
    })
  }, [])

  const dirtyCount = useMemo(() => tabs.filter(isTabDirty).length, [tabs])
  useEffect(() => {
    onDirtyCountChange(dirtyCount)
  }, [dirtyCount, onDirtyCountChange])
  const files = useDocumentFiles({
    initialPersisted,
    visible,
    activeCwd,
    isMac,
    externalOpenRequest,
    onToast,
    tabs,
    setTabs,
    activation,
    setActiveTabId: setActiveId,
    docZoneRef,
    tabsRef,
    activeTab,
    activeTabRef,
    focusTabEditor
  })
  const {
    recentPaths,
    setOpenMenuPos,
    tabCtxMenu,
    setTabCtxMenu,
    savingIdsRef,
    savingPathsRef,
    readRequests,
    rememberRecentPath
  } = files

  const drag = useTabDrag({
    setTabs,
    setActiveTabId,
    setOpenMenuPos,
    setTabCtxMenu,
    activeDragCleanupRef,
    tabsRef,
    focusTabEditor
  })
  const { suppressTabClickUntilRef } = drag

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

  const drafts = useDraftPersistence({
    flushRef,
    width,
    fontSize,
    docSplitRatio,
    recentPaths,
    tabs,
    activeTabId,
    savingIdsRef
  })
  const { todoFlushRef } = drafts

  const saving = useDocumentSave({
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
  })
  const { confirmCloseTabId, saveTab, requestCloseTab } = saving

  const editor = useEditorShortcuts({
    visible,
    isMac,
    fontSize,
    setTabs,
    setActiveTabId,
    searchOpen,
    setSearchOpen,
    docZoneRef,
    pointerInsideRef,
    tabsRef,
    activeTabIdRef,
    activeTab,
    activeTabRef,
    getActiveTextarea,
    focusTabEditor,
    createUntitledTab,
    saveTab,
    requestCloseTab
  })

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
      } relative z-20 h-full max-w-[58vw] min-w-[300px] flex-col border-r border-[var(--sm-border)] bg-[var(--sm-surface)] outline-none select-none`}
    >
      {/* 上半区：离线文件读写区（默认占 50%，可拖拽分界条自由调节比例） */}
      <div
        ref={docZoneRef}
        onInputCapture={() => { activation.current++ }}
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
        <DocumentTabs
          hasActiveTerminal={hasActiveTerminal}
          isMac={isMac}
          onClose={onClose}
          onInsertPathToTerminal={onInsertPathToTerminal}
          tabs={tabs}
          setActiveTabId={setActiveTabId}
          activeTab={activeTab}
          focusTabEditor={focusTabEditor}
          createUntitledTab={createUntitledTab}
          files={files}
          saving={saving}
          drag={drag}
        />

        <DocumentAlerts
          onToast={onToast}
          activeTab={activeTab}
          confirmTab={confirmTab}
          files={files}
          saving={saving}
          drafts={drafts}
        />

        <DocumentEditor
          activeCwd={activeCwd}
          fontSize={fontSize}
          setTabs={setTabs}
          searchOpen={searchOpen}
          textareaMapRef={textareaMapRef}
          activeTab={activeTab}
          createUntitledTab={createUntitledTab}
          stableEditorTabs={stableEditorTabs}
          files={files}
          editor={editor}
        />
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
          remoteTodos={remoteTodos}
          flushRef={todoFlushRef}
          activePane={hasActiveTerminal ? activePane : undefined}
          onSendToTerminal={(txt) => onInsertPathToTerminal(txt, true)}
          onToast={onToast}
        />
      </div>

      {/* 右侧边缘无感拖拽调宽手柄 */}
      <div
        onPointerDown={startResize}
        className="absolute top-0 right-0 z-30 h-full w-1 cursor-col-resize transition-colors hover:bg-[var(--sm-border-strong)]"
      />

      <DocumentMenus
        activeCwd={activeCwd}
        hasActiveTerminal={hasActiveTerminal}
        isMac={isMac}
        onInsertPathToTerminal={onInsertPathToTerminal}
        onToast={onToast}
        tabs={tabs}
        mod={mod}
        createUntitledTab={createUntitledTab}
        ctxTab={ctxTab}
        files={files}
        saving={saving}
      />
    </aside>
  )
}
