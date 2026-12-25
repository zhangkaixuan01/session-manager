import { sessionKey } from './utils'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type {
  DocOpenRequest,
  ProviderAvailability,
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  TerminalPaneModel,
  UpdateCheckResult
} from '@shared/types'
import { api, isTauriRuntime } from './api'
import { applyTheme, loadTheme, saveTheme, type Theme } from './theme'
import {
  baseName,
  formatPastedPath,
  isMacPlatform,
  providerDotClass,
  providerLabel,
  providerToLaunchKind
} from './utils'
import { collectLeafIds, dropZoneToSplit, resolveDropZone } from './terminal/splitTree'
import { useTerminalWorkspace } from './terminal/useTerminalWorkspace'
import { pasteIntoPane, setWindowsPlatform } from './terminal/terminalRuntime'
import {
  loadDesktopNotifyEnabled,
  saveDesktopNotifyEnabled,
  useDesktopNotifications
} from './terminal/useDesktopNotifications'
import {
  TerminalStage,
  type HoveredPaneDropTarget,
  type SessionDragState
} from './terminal/TerminalStage'
import {
  SessionDrawer,
  type DrawerSessionActions,
  type ProviderFilter
} from './components/SessionDrawer'
import { ToastStack, useToasts } from './components/Toast'

const loadPreviewDrawer = () => import('./components/PreviewDrawer')
const PreviewDrawer = lazy(() => loadPreviewDrawer().then((m) => ({ default: m.PreviewDrawer })))
const DocDrawer = lazy(() =>
  import('./components/DocDrawer').then((m) => ({ default: m.DocDrawer }))
)
const QuickPalette = lazy(() =>
  import('./components/QuickPalette').then((m) => ({ default: m.QuickPalette }))
)
const RenameDialog = lazy(() =>
  import('./components/RenameDialog').then((m) => ({ default: m.RenameDialog }))
)
const ConfirmDialog = lazy(() =>
  import('./components/ConfirmDialog').then((m) => ({ default: m.ConfirmDialog }))
)
const DeleteConfirmDialog = lazy(() =>
  import('./components/ConfirmDialog').then((m) => ({ default: m.DeleteConfirmDialog }))
)
const UpdateDialog = lazy(() =>
  import('./components/UpdateDialog').then((m) => ({ default: m.UpdateDialog }))
)

const AUTO_UPDATE_LAST_CHECK_KEY = 'sm-auto-update-last-check-v1'
const AUTO_UPDATE_CACHED_KEY = 'sm-auto-update-cached-v1'
const AUTO_UPDATE_SKIPPED_VER_KEY = 'sm-auto-update-skipped-ver-v1'
const AUTO_UPDATE_COOLDOWN_MS = 12 * 60 * 60 * 1000
const PINNED_SESSIONS_KEY = 'sm-pinned-sessions-v1'
const DOC_DRAWER_OPEN_KEY = 'sm-doc-drawer-open-v1'

function loadInitialDocState(): { open: boolean; dirtyCount: number } {
  try {
    const open = localStorage.getItem(DOC_DRAWER_OPEN_KEY) === 'on'
    let dirtyCount = Number(localStorage.getItem('sm-doc-dirty-count-v2')) || 0
    const raw = localStorage.getItem('sm-doc-workspace-v1')
    if (raw) {
      const parsed = JSON.parse(raw) as { tabs?: Array<{ unsavedDraft?: unknown }> }
      if (Array.isArray(parsed?.tabs)) {
        dirtyCount = parsed.tabs.filter((t) => typeof t?.unsavedDraft === 'string').length
      }
    }
    return { open, dirtyCount }
  } catch {
    return { open: false, dirtyCount: 0 }
  }
}

function loadPinnedKeys(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PINNED_SESSIONS_KEY) ?? '[]')
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // ignore corrupt cache
  }
  return new Set()
}

function isStrictlyNewerSemver(
  candidateRaw: string | null | undefined,
  currentRaw: string | null | undefined
): boolean {
  if (!candidateRaw || !currentRaw) return false
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const a = parse(candidateRaw)
  const b = parse(currentRaw)
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av > bv
  }
  return false
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(() => loadTheme())
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const initialDocState = useMemo(() => loadInitialDocState(), [])
  const [docDrawerOpen, setDocDrawerOpen] = useState<boolean>(initialDocState.open)
  const [docDrawerMounted, setDocDrawerMounted] = useState<boolean>(
    initialDocState.open || initialDocState.dirtyCount > 0
  )
  const [docDirtyCount, setDocDirtyCount] = useState<number>(initialDocState.dirtyCount)
  const [docOpenRequest, setDocOpenRequest] = useState<DocOpenRequest | null>(null)
  const docOpenSeqRef = useRef<number>(1)
  const flushDocRef = useRef<(() => Promise<void>) | null>(null)
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [quickOpen, setQuickOpen] = useState(false)
  const [pinnedKeys, setPinnedKeys] = useState<Set<string>>(() => loadPinnedKeys())

  const [previewing, setPreviewing] = useState<SessionMeta | null>(null)
  const handleToggleDocDrawer = useCallback(() => {
    if (previewing !== null && docDrawerOpen) {
      setPreviewing(null)
      return
    }
    const next = !docDrawerOpen
    if (next) {
      setDocDrawerMounted(true)
      setPreviewing(null)
    }
    setDocDrawerOpen(next)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, next ? 'on' : 'off')
    } catch {
      // ignore
    }
  }, [docDrawerOpen, previewing])
  const handleCloseDocDrawer = useCallback(() => {
    setDocDrawerOpen(false)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, 'off')
    } catch {
      // ignore
    }
  }, [])
  const handleOpenDocFromTerminal = useCallback((filePath: string, line?: number) => {
    setDocDrawerMounted(true)
    setPreviewing(null)
    setDocDrawerOpen(true)
    try {
      localStorage.setItem(DOC_DRAWER_OPEN_KEY, 'on')
    } catch {
      // ignore
    }
    setDocOpenRequest({
      path: filePath,
      line,
      seq: docOpenSeqRef.current++
    })
  }, [])
  const [renaming, setRenaming] = useState<SessionMeta | null>(null)
  const [deleteCheck, setDeleteCheck] = useState<{ confirmation: string; paths: string[] } | null>(
    null
  )
  const [deleting, setDeleting] = useState<SessionMeta | null>(null)
  const [exitPrompt, setExitPrompt] = useState<'busy' | { error: string } | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<UpdateCheckResult | null>(null)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  const [sessionDrag, setSessionDrag] = useState<SessionDragState | null>(null)
  const [hoveredDropTarget, setHoveredDropTarget] = useState<HoveredPaneDropTarget | null>(null)
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  const visibleOrderedRef = useRef<SessionMeta[]>([])
  const suppressClickUntilRef = useRef<number>(0)
  const allowForceExitRef = useRef<boolean>(false)
  const prevAttentionTotalRef = useRef<number>(0)

  const { toasts, push, dismiss } = useToasts()
  const queryClient = useQueryClient()

  const appInfoQuery = useQuery({
    queryKey: ['appInfo'],
    queryFn: () => api.appInfo(),
    staleTime: Infinity
  })
  const isMac = useMemo(() => isMacPlatform(appInfoQuery.data?.os), [appInfoQuery.data?.os])

  useEffect(() => {
    if (appInfoQuery.data?.os) {
      setWindowsPlatform(appInfoQuery.data.os, appInfoQuery.data.windowsBuildNumber)
    }
  }, [appInfoQuery.data?.os, appInfoQuery.data?.windowsBuildNumber])

  const workspace = useTerminalWorkspace(appInfoQuery.data?.homeDir, isMac)
  const {
    activePaneId,
    clearPaneAttention,
    createPane,
    flushSnapshot,
    focusNeighborPane,
    focusPane,
    jumpToNextAttentionPane,
    openSessionInTerminal,
    rememberDir,
    reopenClosedPane,
    updatePaneMeta
  } = workspace
  const flushSnapshotRef = useRef(flushSnapshot)
  flushSnapshotRef.current = flushSnapshot
  const [desktopNotifyEnabled, setDesktopNotifyEnabled] = useState(loadDesktopNotifyEnabled)
  useDesktopNotifications(workspace.panes, desktopNotifyEnabled, focusPane)
  const handleToggleDesktopNotify = useCallback(() => {
    const next = !desktopNotifyEnabled
    setDesktopNotifyEnabled(next)
    saveDesktopNotifyEnabled(next)
    push('info', next ? '已开启系统通知' : '已关闭系统通知（任务栏与窗格提醒仍保留）')
  }, [desktopNotifyEnabled, push])
  const handleReopenClosedPane = useCallback(() => {
    if (!reopenClosedPane()) push('info', '没有可恢复的已关闭窗格')
  }, [reopenClosedPane, push])
  const workspacePanesRef = useRef(workspace.panes)
  workspacePanesRef.current = workspace.panes
  const selectedDirRef = useRef(workspace.selectedDir)
  selectedDirRef.current = workspace.selectedDir

  // 并行轮询三大引擎本地会话列表（窗口在后台挂机时暂停高频扫描以实现 0 CPU 占用）
  const claudeQuery = useQuery({
    queryKey: ['sessions', 'claude'],
    queryFn: () => api.listSessions('claude'),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false
  })
  const codexQuery = useQuery({
    queryKey: ['sessions', 'codex'],
    queryFn: () => api.listSessions('codex'),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
  const geminiQuery = useQuery({
    queryKey: ['sessions', 'gemini'],
    queryFn: () => api.listSessions('gemini'),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })

  // 搜索框输入 >=2 个字符时，220ms 防抖触发 Rust 后端流式全文检索对话正文
  useEffect(() => {
    const trimmed = keyword.trim()
    if (trimmed.length < 2) {
      setDebouncedKeyword('')
      return
    }
    const timer = setTimeout(() => setDebouncedKeyword(trimmed), 220)
    return () => clearTimeout(timer)
  }, [keyword])

  const contentSearchQuery = useQuery({
    queryKey: ['session-content-search', 'sidebar', providerFilter, debouncedKeyword],
    queryFn: () => api.searchSessionContents(debouncedKeyword, 'sidebar', providerFilter),
    enabled: debouncedKeyword.length >= 2,
    retry: false,
    staleTime: 20_000,
    gcTime: 30_000
  })

  const claudeSessions = useMemo(() => claudeQuery.data ?? [], [claudeQuery.data])
  const codexSessions = useMemo(() => codexQuery.data ?? [], [codexQuery.data])
  const geminiSessions = useMemo(() => geminiQuery.data ?? [], [geminiQuery.data])

  useEffect(() => {
    if (!previewing) return
    const query =
      previewing.providerId === 'claude'
        ? claudeQuery
        : previewing.providerId === 'codex'
          ? codexQuery
          : geminiQuery
    if (!query.isSuccess || query.isFetching) return
    const current = query.data.find((s) => sessionKey(s) === sessionKey(previewing))
    if (current === previewing) return
    setPreviewing(current ?? null)
    if (!current) push('info', '会话已从列表移除')
  }, [previewing, claudeQuery, codexQuery, geminiQuery, push])

  const allSessions = useMemo(() => {
    const merged = [...claudeSessions, ...codexSessions, ...geminiSessions]
    const bound = workspace.boundSessionIds
    return merged.sort((a, b) => {
      const aLive = a.running || bound.has(sessionKey(a))
      const bLive = b.running || bound.has(sessionKey(b))
      if (aLive !== bLive) return bLive ? 1 : -1
      const aPinned = pinnedKeys.has(sessionKey(a))
      const bPinned = pinnedKeys.has(sessionKey(b))
      if (aPinned !== bPinned) return bPinned ? 1 : -1
      const ta = a.lastActiveAt ?? a.createdAt ?? 0
      const tb = b.lastActiveAt ?? b.createdAt ?? 0
      return tb - ta
    })
  }, [claudeSessions, codexSessions, geminiSessions, workspace.boundSessionIds, pinnedKeys])

  const togglePinned = useCallback((s: SessionMeta) => {
    setPinnedKeys((prev) => {
      const next = new Set(prev)
      const key = sessionKey(s)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      try {
        localStorage.setItem(PINNED_SESSIONS_KEY, JSON.stringify([...next]))
      } catch {
        // ignore storage quota errors
      }
      return next
    })
  }, [])

  const counts = useMemo(
    () => ({
      all: claudeSessions.length + codexSessions.length + geminiSessions.length,
      claude: claudeSessions.length,
      codex: codexSessions.length,
      gemini: geminiSessions.length
    }),
    [claudeSessions.length, codexSessions.length, geminiSessions.length]
  )

  const openPaneList = useMemo(
    () =>
      collectLeafIds(workspace.layout)
        .map((id) => workspace.panes[id])
        .filter((p): p is TerminalPaneModel => Boolean(p)),
    [workspace.layout, workspace.panes]
  )

  // 三引擎全对称自适应可见度：已安装可执行文件 OR 本地有历史会话 OR 当前已开窗格绑定
  const cachedInstalled = useMemo(() => {
    try {
      const raw = localStorage.getItem('sm-installed-providers-v1')
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<ProviderAvailability['installed']>
      if (
        typeof parsed.claude === 'boolean' &&
        typeof parsed.codex === 'boolean' &&
        typeof parsed.gemini === 'boolean'
      ) {
        return { claude: parsed.claude, codex: parsed.codex, gemini: parsed.gemini }
      }
    } catch {
      // ignore corrupt cache
    }
    return null
  }, [])

  useEffect(() => {
    const detected = appInfoQuery.data?.installedProviders
    if (!detected) return
    try {
      localStorage.setItem('sm-installed-providers-v1', JSON.stringify(detected))
    } catch {
      // ignore storage quota errors
    }
  }, [appInfoQuery.data?.installedProviders])

  const providerAvailability = useMemo<ProviderAvailability>(() => {
    const detected = appInfoQuery.data?.installedProviders ?? cachedInstalled
    const installed = detected ?? {
      claude: !isTauriRuntime() || counts.claude > 0,
      codex: !isTauriRuntime() || counts.codex > 0,
      gemini: counts.gemini > 0
    }
    const openUses = { claude: false, codex: false, gemini: false }
    for (const p of openPaneList) {
      if (p.agentKind !== 'shell') openUses[p.agentKind] = true
      if (p.boundProviderId) openUses[p.boundProviderId] = true
    }
    return {
      installed,
      visible: {
        claude: installed.claude || counts.claude > 0 || openUses.claude,
        codex: installed.codex || counts.codex > 0 || openUses.codex,
        gemini: installed.gemini || counts.gemini > 0 || openUses.gemini
      },
      detecting: isTauriRuntime() && appInfoQuery.isLoading && !detected
    }
  }, [
    appInfoQuery.data?.installedProviders,
    appInfoQuery.isLoading,
    cachedInstalled,
    counts,
    openPaneList
  ])

  useEffect(() => {
    if (providerFilter !== 'all' && !providerAvailability.visible[providerFilter]) {
      setProviderFilter('all')
    }
  }, [providerFilter, providerAvailability.visible])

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

  // 注意力雷达窗口级同步：应用处于后台时若有 Agent 待确认或已完成，同步任务栏计数标题与轻量图标高亮；回到前台自动消警
  const needsInputCount = workspace.attentionQueues.needsInputIds.length
  const doneCount = workspace.attentionQueues.doneIds.length
  const errorCount = workspace.attentionQueues.errorIds.length
  useEffect(() => {
    if (workspace.snapshotError) push('error', workspace.snapshotError)
  }, [workspace.snapshotError, push])

  useEffect(() => {
    const total = needsInputCount + doneCount + errorCount
    const prefix =
      needsInputCount > 0
        ? `(${needsInputCount} 待确认) `
        : errorCount > 0
          ? `(${errorCount} 失败) `
          : doneCount > 0
            ? `(${doneCount} 已完成) `
            : ''
    const nextTitle = `${prefix}Session Manager`
    document.title = nextTitle

    const increased = total > prevAttentionTotalRef.current
    prevAttentionTotalRef.current = total
    const isBackgroundWindow = typeof document !== 'undefined' ? !document.hasFocus() : false

    if (isTauriRuntime()) {
      void api.setWindowAttention(nextTitle, increased && isBackgroundWindow).catch(() => {})
    }
  }, [needsInputCount, doneCount, errorCount])

  useEffect(() => {
    const onWinFocus = () => {
      if (activePaneId) {
        clearPaneAttention(activePaneId)
      }
      if (isTauriRuntime()) {
        void api.setWindowAttention(document.title, false).catch(() => {})
      }
    }
    window.addEventListener('focus', onWinFocus)
    return () => window.removeEventListener('focus', onWinFocus)
  }, [activePaneId, clearPaneAttention])

  const flushBeforeExit = useCallback(async () => {
    flushSnapshotRef.current()
    await flushDocRef.current?.()
  }, [])

  // 主窗口关闭前检查是否有活跃运行的子进程（仅首次挂载注册一次，空闲终端直接落盘退出不打扰）
  useEffect(() => {
    if (!isTauriRuntime()) return
    allowForceExitRef.current = false
    let unlisten: (() => void) | null = null
    let disposed = false
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (allowForceExitRef.current) return
        const busy = await api.ptyHasAnyBusy().catch(() => true)
        if (busy) {
          event.preventDefault()
          setExitPrompt('busy')
          return
        }
        try {
          await flushBeforeExit()
        } catch (err) {
          event.preventDefault()
          setExitPrompt({ error: String(err) })
        }
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [flushBeforeExit])

  const renameMutation = useMutation({
    scope: { id: 'session-rename' },
    mutationFn: (args: {
      providerId: ProviderId
      sessionId: string
      sourcePath: string
      title: string
    }) =>
      api.renameSession({
        providerId: args.providerId,
        sessionId: args.sessionId,
        sourcePath: args.sourcePath,
        newTitle: args.title
      }),
    onError: (error) => push('error', String(error)),
    onSuccess: (result, vars) => {
      if (result.ok) {
        // 同步已绑定同一 sessionId 的终端窗格顶栏名称
        const paneId = workspace.boundSessionIds.get(sessionKey(vars))
        if (paneId) {
          workspace.updatePaneMeta(paneId, { customTitle: vars.title })
        }
        for (const w of result.warnings) push('info', w)
      } else {
        push('error', result.error ?? '重命名失败')
      }
      setRenaming(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions', vars.providerId] })
    }
  })

  const deleteMutation = useMutation({
    mutationFn: (args: { session: SessionMeta }) => {
      if (workspace.boundSessionIds.has(sessionKey(args.session))) {
        return Promise.reject(new Error('该会话当前已在右侧终端打开，请先关闭对应终端窗格后再删除'))
      }
      return api.deleteSession(
        {
          providerId: args.session.providerId,
          sourcePath: args.session.sourcePath
        },
        deleteCheck?.confirmation
      )
    },
    onError: (error) => {
      push('error', error instanceof Error ? error.message : String(error))
      setDeleting(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions'] })
    },
    onSuccess: (result, { session }) => {
      if (result.confirmation && result.paths) {
        setDeleteCheck({ confirmation: result.confirmation, paths: result.paths })
        return
      }
      if (result.ok) {
        push('success', `已移入回收站：${session.title ?? session.sessionId.slice(0, 10)}`)
        if (previewing && sessionKey(previewing) === sessionKey(session)) setPreviewing(null)
      } else {
        push('error', result.error ?? '删除失败')
      }
      setDeleting(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions', session.providerId] })
    }
  })

  const handleOpenSessionInTerminal = useCallback(
    (
      session: SessionMeta,
      split?: { targetPaneId?: string | null; direction: SplitDirection; placeFirst?: boolean }
    ) => {
      setPreviewing(null)
      const { reused } = openSessionInTerminal(session, split)
      if (reused) {
        push('info', '该会话已在终端中开启，已为您跳转聚焦')
      }
    },
    [openSessionInTerminal, push]
  )

  const handleConvertAndOpenSplit = useCallback(
    async (
      source: {
        providerId: ProviderId
        sessionId: string
        sourcePath: string
        title: string | null
        projectDir: string | null
      },
      direction: SplitDirection = 'horizontal',
      targetPaneId?: string | null,
      targetProvider?: ProviderId
    ) => {
      try {
        const res = await api.convertSession({
          providerId: source.providerId,
          targetProvider,
          sessionId: source.sessionId,
          sourcePath: source.sourcePath,
          title: source.title ?? undefined
        })
        if (!res.ok || !res.newSessionId || !res.targetProvider) {
          push('error', res.error ?? '转换失败')
          return
        }
        for (const w of res.warnings) push('info', w)
        void queryClient.invalidateQueries({ queryKey: ['sessions'] })
        createPane({
          cwd: res.projectDir ?? source.projectDir ?? selectedDirRef.current,
          launchKind: providerToLaunchKind(res.targetProvider),
          customTitle: res.newTitle ?? null,
          boundSessionId: res.newSessionId,
          boundProviderId: res.targetProvider,
          boundSourcePath: res.newSourcePath ?? null,
          split: targetPaneId ? { targetPaneId, direction } : undefined
        })
        push('success', `已转换为 ${providerLabel(res.targetProvider)} 会话并在分屏启动`)
      } catch (err) {
        push('error', `转换失败：${String(err)}`)
      }
    },
    [createPane, queryClient, push]
  )

  const handlePickDirectory = useCallback(
    async (launchAfterPick?: PtyLaunchKind) => {
      try {
        const picked = await api.pickDirectory(selectedDirRef.current)
        if (!picked) return
        rememberDir(picked)
        if (launchAfterPick) {
          createPane({
            cwd: picked,
            launchKind: launchAfterPick,
            customTitle: null
          })
        } else {
          push('info', `已切换启动目录：${baseName(picked)}`)
        }
      } catch (err) {
        push('error', `选择目录失败：${String(err)}`)
      }
    },
    [rememberDir, createPane, push]
  )

  const handleRenamePane = useCallback(
    (pane: TerminalPaneModel, nextTitle: string | null) => {
      if (pane.customTitle === nextTitle) return
      if (
        nextTitle !== null &&
        pane.boundSessionId &&
        pane.boundProviderId &&
        pane.boundSourcePath
      ) {
        renameMutation.mutate({
          providerId: pane.boundProviderId,
          sessionId: pane.boundSessionId,
          sourcePath: pane.boundSourcePath,
          title: nextTitle
        })
      } else updatePaneMeta(pane.id, { customTitle: nextTitle })
    },
    [updatePaneMeta, renameMutation]
  )

  // Pointer Events 内部拖拽历史会话至右侧分屏（GPU translate3d 直驱幽灵胶囊，0 React 全树重渲染）
  const startPointerDrag = useCallback(
    (session: SessionMeta, startEvent: React.PointerEvent) => {
      const startX = startEvent.clientX
      const startY = startEvent.clientY
      let dragging = false
      let currentTarget: HoveredPaneDropTarget | null = null
      let dragRafId: number | null = null
      let latestX = startX
      let latestY = startY

      const computeTarget = (cx: number, cy: number): HoveredPaneDropTarget | null => {
        const els = document.elementsFromPoint(cx, cy)
        for (const el of els) {
          if (el instanceof HTMLElement && el.dataset.paneCardId) {
            const box = el.getBoundingClientRect()
            return {
              paneId: el.dataset.paneCardId,
              zone: resolveDropZone(box, cx, cy)
            }
          }
        }
        for (const el of els) {
          if (el instanceof HTMLElement && 'terminalStage' in el.dataset) {
            return { paneId: null, zone: 'center' }
          }
        }
        return null
      }

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        const dist = Math.hypot(latestX - startX, latestY - startY)
        if (!dragging && dist > 6) {
          dragging = true
          setPreviewing(null)
          setSessionDrag({ session, clientX: latestX, clientY: latestY })
        }
        if (dragging && dragRafId === null) {
          dragRafId = requestAnimationFrame(() => {
            dragRafId = null
            if (dragGhostRef.current) {
              dragGhostRef.current.style.transform = `translate3d(${latestX + 12}px, ${latestY + 12}px, 0)`
            }
            const nextTarget = computeTarget(latestX, latestY)
            const changed =
              (currentTarget?.paneId ?? null) !== (nextTarget?.paneId ?? null) ||
              (currentTarget?.zone ?? null) !== (nextTarget?.zone ?? null)
            currentTarget = nextTarget
            if (changed) {
              setHoveredDropTarget(nextTarget)
            }
          })
        }
      }

      const cleanupDrag = () => {
        if (dragRafId !== null) {
          cancelAnimationFrame(dragRafId)
          dragRafId = null
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setSessionDrag(null)
        setHoveredDropTarget(null)
      }

      const onCancel = () => {
        if (dragging) {
          suppressClickUntilRef.current = Date.now() + 180
        }
        cleanupDrag()
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          onCancel()
        }
      }

      const onUp = () => {
        const wasDragging = dragging
        const dropTarget = currentTarget
        cleanupDrag()
        if (wasDragging) {
          suppressClickUntilRef.current = Date.now() + 180
          if (dropTarget) {
            if (dropTarget.paneId === null) {
              handleOpenSessionInTerminal(session)
            } else {
              const { direction, placeFirst } = dropZoneToSplit(dropTarget.zone)
              handleOpenSessionInTerminal(session, {
                targetPaneId: dropTarget.paneId,
                direction,
                placeFirst
              })
            }
          }
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [handleOpenSessionInTerminal]
  )

  const handlePrefetchPreview = useCallback(
    (s: SessionMeta) => {
      void loadPreviewDrawer()
      void queryClient.prefetchQuery({
        queryKey: ['preview', s.providerId, s.sourcePath, s.lastActiveAt],
        queryFn: () => api.previewSession({ providerId: s.providerId, sourcePath: s.sourcePath }),
        staleTime: 30_000
      })
    },
    [queryClient]
  )

  const drawerActions = useMemo<DrawerSessionActions>(
    () => ({
      onPreview: (s) => {
        if (Date.now() < suppressClickUntilRef.current) return
        setPreviewing((curr) => (curr?.sessionId === s.sessionId ? null : s))
      },
      onPrefetchPreview: handlePrefetchPreview,
      onOpenTerminal: (s) => handleOpenSessionInTerminal(s),
      onConvertToSplit: (s, targetProvider) =>
        void handleConvertAndOpenSplit(s, 'horizontal', undefined, targetProvider),
      onCopyResumeCommand: (s) => {
        void api
          .copyText(s.resumeCommand)
          .then(() => push('success', `已复制：${s.resumeCommand}`))
          .catch(() => push('error', '复制失败'))
      },
      onRename: (s) => setRenaming(s),
      onDelete: (s) => {
        setDeleteCheck(null)
        setDeleting(s)
      },
      onStartPointerDrag: startPointerDrag,
      onNewTerminalInDir: (dir) => {
        createPane({ cwd: dir, launchKind: 'shell', customTitle: null })
      },
      onPickDirectory: () => void handlePickDirectory('shell'),
      isPinned: (s) => pinnedKeys.has(sessionKey(s)),
      onTogglePin: togglePinned
    }),
    [
      createPane,
      handlePrefetchPreview,
      handleOpenSessionInTerminal,
      handleConvertAndOpenSplit,
      handlePickDirectory,
      startPointerDrag,
      pinnedKeys,
      push,
      togglePinned
    ]
  )

  const checkUpdates = useCallback(async () => {
    setCheckingUpdate(true)
    try {
      const r = await api.checkUpdates()
      if (r.error) {
        push('error', r.error)
      } else if (r.hasUpdate && r.latestVersion) {
        try {
          localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          localStorage.setItem(AUTO_UPDATE_CACHED_KEY, JSON.stringify(r))
        } catch {
          // ignore storage error
        }
        setAvailableUpdate(r)
        setUpdateResult(r)
      } else {
        try {
          localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        } catch {
          // ignore
        }
        setAvailableUpdate(null)
        push('success', `当前已是最新版本 v${r.currentVersion}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      push('error', msg || '检查更新失败')
    } finally {
      setCheckingUpdate(false)
    }
  }, [push])

  // 启动后延迟 3.5s 静默检查版本更新（12 小时冷却 + 跳过版本记忆 + 离线 0 报错打扰，不弹模态框抢焦点，仅点亮顶栏微胶囊）
  const currentAppVersion = appInfoQuery.data?.version
  useEffect(() => {
    if (!isTauriRuntime() || !currentAppVersion) return

    let cancelled = false
    const skippedVer = localStorage.getItem(AUTO_UPDATE_SKIPPED_VER_KEY)

    // 若 12 小时内已缓存过新版本记录，先做本地版本比对（升级完成后自动清理旧缓存，仍需升级且未跳过则立即点亮胶囊）
    try {
      const rawCached = localStorage.getItem(AUTO_UPDATE_CACHED_KEY)
      if (rawCached) {
        const cached = JSON.parse(rawCached) as UpdateCheckResult
        if (
          cached?.latestVersion &&
          isStrictlyNewerSemver(cached.latestVersion, currentAppVersion)
        ) {
          if (cached.latestVersion !== skippedVer) {
            setAvailableUpdate({ ...cached, currentVersion: currentAppVersion })
          }
        } else {
          localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        }
      }
    } catch {
      // ignore corrupt cache
    }

    if (!import.meta.env.PROD) return
    const lastCheck = Number(localStorage.getItem(AUTO_UPDATE_LAST_CHECK_KEY) || '0')
    if (Number.isFinite(lastCheck) && Date.now() - lastCheck < AUTO_UPDATE_COOLDOWN_MS) {
      return
    }

    const timer = setTimeout(() => {
      void api
        .checkUpdates()
        .then((r) => {
          if (cancelled || r.error) return
          try {
            localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          } catch {
            // ignore
          }
          if (r.hasUpdate && r.latestVersion) {
            try {
              localStorage.setItem(AUTO_UPDATE_CACHED_KEY, JSON.stringify(r))
            } catch {
              // ignore
            }
            const latestSkipped = localStorage.getItem(AUTO_UPDATE_SKIPPED_VER_KEY)
            if (r.latestVersion !== latestSkipped) {
              setAvailableUpdate(r)
            }
          } else {
            try {
              localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
            } catch {
              // ignore
            }
            setAvailableUpdate(null)
          }
        })
        .catch(() => {
          // 启动静默检查遇到断网/限流时完全静默，绝不打扰用户
        })
    }, 3500)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [currentAppVersion])

  const handleOpenAvailableUpdate = useCallback(() => {
    if (availableUpdate) {
      setUpdateResult(availableUpdate)
    }
  }, [availableUpdate])

  const handleSkipUpdateVersion = useCallback(
    (ver: string) => {
      try {
        localStorage.setItem(AUTO_UPDATE_SKIPPED_VER_KEY, ver)
      } catch {
        // ignore
      }
      setAvailableUpdate(null)
      setUpdateResult(null)
      push('info', `已跳过 v${ver} 的自动提醒，您仍可随时从菜单手动检查更新`)
    },
    [push]
  )

  const handleSetForceExitForUpdate = useCallback(
    async (allow: boolean) => {
      if (allow) await flushBeforeExit()
      allowForceExitRef.current = allow
    },
    [flushBeforeExit]
  )

  const handleToggleSidebar = useCallback(() => setSidebarCollapsed((v) => !v), [])
  const handleInsertDocPathToTerminal = useCallback(
    (text: string, rawText = false) => {
      const targetId = activePaneId
      if (!targetId) {
        push('info', '请先在右侧开启一个终端窗格')
        return
      }
      const payload = rawText ? text : `${formatPastedPath(text, isMac)} `
      focusPane(targetId)
      if (!pasteIntoPane(targetId, payload)) {
        void api.ptyWrite(targetId, payload).catch(() => {})
      }
    },
    [activePaneId, focusPane, isMac, push]
  )
  const handleOpenQuickPalette = useCallback(() => setQuickOpen(true), [])
  const handleRefreshSessions = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['sessions'] })
    void queryClient.invalidateQueries({ queryKey: ['appInfo'] })
  }, [queryClient])
  const handleCreateTerminalFromDrawer = useCallback(
    (kind: PtyLaunchKind) =>
      createPane({
        cwd: selectedDirRef.current,
        launchKind: kind,
        customTitle: null
      }),
    [createPane]
  )
  const handlePickDirAndLaunch = useCallback(
    () => void handlePickDirectory('shell'),
    [handlePickDirectory]
  )
  const handleSwitchDefaultDir = useCallback(
    () => void handlePickDirectory(),
    [handlePickDirectory]
  )
  const handleCheckUpdates = useCallback(() => void checkUpdates(), [checkUpdates])
  const handleVisibleListChange = useCallback((list: SessionMeta[]) => {
    visibleOrderedRef.current = list
  }, [])
  const handleLaunchFromEmpty = useCallback(
    (kind: PtyLaunchKind, wtName?: string) =>
      createPane({
        cwd: selectedDirRef.current,
        launchKind: kind,
        worktreeName: wtName,
        customTitle: null
      }),
    [createPane]
  )
  const handleFocusStagePane = useCallback((id: string) => focusPane(id), [focusPane])
  const handleJumpToOpenPane = useCallback((id: string) => focusPane(id, true), [focusPane])
  const handleCwdChanged = useCallback(
    (paneId: string, nextCwd: string) => updatePaneMeta(paneId, { cwd: nextCwd }),
    [updatePaneMeta]
  )
  const handleSplitPane = useCallback(
    (targetId: string, direction: SplitDirection, kind: PtyLaunchKind) => {
      const sourceCwd = workspacePanesRef.current[targetId]?.cwd ?? selectedDirRef.current
      createPane({
        cwd: sourceCwd,
        launchKind: kind,
        customTitle: null,
        split: { targetPaneId: targetId, direction }
      })
    },
    [createPane]
  )
  const handleConvertPaneCrossEngine = useCallback(
    (pane: TerminalPaneModel, dir: SplitDirection, targetProvider: ProviderId) => {
      if (!pane.boundProviderId || !pane.boundSessionId || !pane.boundSourcePath) return
      void handleConvertAndOpenSplit(
        {
          providerId: pane.boundProviderId,
          sessionId: pane.boundSessionId,
          sourcePath: pane.boundSourcePath,
          title: pane.customTitle,
          projectDir: pane.cwd
        },
        dir,
        pane.id,
        targetProvider
      )
    },
    [handleConvertAndOpenSplit]
  )
  const handleSessionAutoDetected = useCallback(
    (
      paneId: string,
      detected: {
        providerId: ProviderId
        sessionId: string
        sourcePath: string
        title: string | null
        incarnation: number
      }
    ) => {
      const existingTitle = workspacePanesRef.current[paneId]?.customTitle
      updatePaneMeta(
        paneId,
        {
          agentKind: detected.providerId,
          launchKind: providerToLaunchKind(detected.providerId),
          boundProviderId: detected.providerId,
          boundSessionId: detected.sessionId,
          boundSourcePath: detected.sourcePath,
          ...(existingTitle ? {} : detected.title ? { customTitle: detected.title } : {})
        },
        detected.incarnation
      )
      void queryClient.invalidateQueries({ queryKey: ['sessions', detected.providerId] })
    },
    [updatePaneMeta, queryClient]
  )
  const handleSpawnMeta = useCallback(
    (paneId: string, meta: { cwd: string; shellLabel: string; cwdFallback: boolean }) => {
      updatePaneMeta(paneId, {
        cwd: meta.cwd,
        shellLabel: meta.shellLabel
      })
      if (meta.cwdFallback) {
        push('info', '原会话目录不存在，已自动回退至用户主目录')
      }
    },
    [updatePaneMeta, push]
  )

  const toggleTheme = useCallback(() => {
    setTheme((curr) => {
      const next = curr === 'dark' ? 'light' : 'dark'
      applyTheme(next)
      saveTheme(next)
      return next
    })
  }, [])

  const navigatePreview = useCallback(
    (delta: -1 | 1) => {
      if (!previewing) return
      const list = visibleOrderedRef.current
      const idx = list.findIndex((s) => sessionKey(s) === sessionKey(previewing))
      if (idx === -1) return
      const next = list[idx + delta]
      if (next) setPreviewing(next)
    },
    [previewing]
  )

  const isFetchingAny = claudeQuery.isFetching || codexQuery.isFetching || geminiQuery.isFetching

  return (
    <div className="flex h-full overflow-hidden bg-[var(--sm-surface)] text-[var(--sm-fg)]">
      {/* 工作台全高架构：左侧灰阶磨砂检视栏（折叠时化为 40px 窄轨） + 可选无遮罩预览 + 右侧无框一体化终端舞台 */}
      <SessionDrawer
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
        allSessions={allSessions}
        counts={counts}
        availability={providerAvailability}
        loading={claudeQuery.isLoading && codexQuery.isLoading && geminiQuery.isLoading}
        refreshing={isFetchingAny}
        onRefresh={handleRefreshSessions}
        isDark={theme === 'dark'}
        onToggleTheme={toggleTheme}
        docDrawerOpen={docDrawerOpen && previewing === null}
        docDirtyCount={docDirtyCount}
        onToggleDocDrawer={handleToggleDocDrawer}
        onOpenQuickPalette={handleOpenQuickPalette}
        onCreateTerminal={handleCreateTerminalFromDrawer}
        onPickDirAndLaunch={handlePickDirAndLaunch}
        onSwitchDefaultDir={handleSwitchDefaultDir}
        onSelectRecentDir={workspace.rememberDir}
        selectedDir={workspace.selectedDir}
        recentDirs={workspace.recentDirs}
        version={appInfoQuery.data?.version ?? '0.8.0'}
        availableUpdateVersion={availableUpdate?.latestVersion ?? null}
        checkingUpdate={checkingUpdate}
        onCheckUpdates={handleCheckUpdates}
        desktopNotifyEnabled={desktopNotifyEnabled}
        onToggleDesktopNotify={handleToggleDesktopNotify}
        onOpenAvailableUpdate={handleOpenAvailableUpdate}
        providerFilter={providerFilter}
        onProviderFilterChange={setProviderFilter}
        keyword={keyword}
        onKeywordChange={setKeyword}
        contentMatches={
          debouncedKeyword === keyword.trim() ? contentSearchQuery.data?.hits : undefined
        }
        searchNote={
          contentSearchQuery.isError
            ? '正文检索失败，请重试'
            : contentSearchQuery.data?.limited
              ? '正文已匹配 120 条，请缩小范围'
              : contentSearchQuery.data?.incomplete
                ? `${contentSearchQuery.data.incomplete} 个文件未完整检索`
                : undefined
        }
        searchingContents={contentSearchQuery.isFetching}
        previewingId={previewing ? sessionKey(previewing) : null}
        boundSessionIds={workspace.boundSessionIds}
        boundSessionStates={workspace.boundSessionStates}
        isMac={isMac}
        actions={drawerActions}
        onVisibleListChange={handleVisibleListChange}
      />

      {docDrawerMounted && (
        <Suspense fallback={null}>
          <DocDrawer
            visible={docDrawerOpen && previewing === null}
            activeCwd={
              (workspace.activePaneId && workspace.panes[workspace.activePaneId]?.cwd) ||
              workspace.selectedDir
            }
            hasActiveTerminal={Boolean(workspace.activePaneId)}
            isMac={isMac}
            externalOpenRequest={docOpenRequest}
            flushRef={flushDocRef}
            onClose={handleCloseDocDrawer}
            onInsertPathToTerminal={handleInsertDocPathToTerminal}
            onDirtyCountChange={setDocDirtyCount}
            onToast={push}
          />
        </Suspense>
      )}

      {previewing !== null && (
        <Suspense fallback={null}>
          <PreviewDrawer
            session={previewing}
            availability={providerAvailability}
            isOpenInTerminal={workspace.boundSessionIds.has(sessionKey(previewing))}
            modalOpen={
              quickOpen ||
              renaming !== null ||
              deleting !== null ||
              exitPrompt !== null ||
              updateResult !== null
            }
            onClose={() => setPreviewing(null)}
            onNavigate={navigatePreview}
            onOpenTerminal={(s) => handleOpenSessionInTerminal(s)}
            onConvertToSplit={(s, targetProvider) =>
              void handleConvertAndOpenSplit(s, 'horizontal', undefined, targetProvider)
            }
          />
        </Suspense>
      )}

      <main className="min-h-0 min-w-0 flex-1 bg-[var(--sm-surface)]">
        <TerminalStage
          layout={workspace.layout}
          panes={workspace.panes}
          activePaneId={workspace.activePaneId}
          zoomedPaneId={workspace.zoomedPaneId}
          flashingPaneId={workspace.flashingPaneId}
          focusPulse={workspace.focusPulse}
          selectedDir={workspace.selectedDir}
          recentDirs={workspace.recentDirs}
          availability={providerAvailability}
          useDarkSurface={theme === 'dark'}
          isMac={isMac}
          sessionDrag={sessionDrag}
          hoveredDropTarget={hoveredDropTarget}
          attentionNeedsInputCount={
            workspace.attentionQueues.needsInputIds.filter((id) => id !== workspace.activePaneId)
              .length
          }
          attentionErrorCount={
            workspace.attentionQueues.errorIds.filter((id) => id !== workspace.activePaneId).length
          }
          attentionDoneCount={
            workspace.attentionQueues.doneIds.filter((id) => id !== workspace.activePaneId).length
          }
          onPickDirectory={handleSwitchDefaultDir}
          onSelectRecentDir={workspace.rememberDir}
          onLaunchFromEmpty={handleLaunchFromEmpty}
          onFocusPane={handleFocusStagePane}
          onFocusDirection={workspace.focusNeighborPane}
          onJumpAttention={workspace.jumpToNextAttentionPane}
          onAdjustFontSize={workspace.adjustPaneFontSize}
          onRestartPane={workspace.restartPane}
          onCwdChanged={handleCwdChanged}
          onSplitPane={handleSplitPane}
          onToggleZoom={workspace.toggleZoomPane}
          onEqualize={workspace.equalizeAllPanes}
          onGroupByProject={workspace.groupPanesByProject}
          hasScatteredProjects={workspace.hasScatteredProjects}
          onReportPaneRects={workspace.reportPaneRects}
          onSetSplitRatio={workspace.setSplitRatio}
          onMoveOrSwapPane={workspace.moveOrSwapPane}
          onClosePane={workspace.removePaneState}
          onRenamePane={handleRenamePane}
          onConvertCrossEngine={handleConvertPaneCrossEngine}
          onSessionAutoDetected={handleSessionAutoDetected}
          onSpawnMeta={handleSpawnMeta}
          onStatusChange={workspace.reportPaneStatus}
          onOpenQuickPalette={handleOpenQuickPalette}
          onToggleSidebar={handleToggleSidebar}
          onOpenDocPath={handleOpenDocFromTerminal}
          onToast={push}
        />
      </main>

      {/* Pointer 拖拽会话时的跟随幽灵胶囊（由 GPU translate3d 直驱位置，拖拽全程 0 React 重渲染） */}
      {sessionDrag && (
        <div
          ref={dragGhostRef}
          style={{
            left: 0,
            top: 0,
            transform: `translate3d(${sessionDrag.clientX + 12}px, ${sessionDrag.clientY + 12}px, 0)`,
            willChange: 'transform'
          }}
          className="pointer-events-none fixed z-50 flex max-w-64 items-center gap-2 rounded-lg border border-sky-400/50 bg-[#12161f]/95 px-3 py-1.5 text-xs text-zinc-100 shadow-2xl"
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${providerDotClass(
              sessionDrag.session.providerId
            )}`}
          />
          <span className="truncate font-medium">
            {sessionDrag.session.title ?? sessionDrag.session.sessionId.slice(0, 10)}
          </span>
        </div>
      )}

      {/* 全局快速面板与模态框（全部按需懒加载拆包，首屏零脚本负担） */}
      <Suspense fallback={null}>
        {quickOpen && (
          <QuickPalette
            open={quickOpen}
            sessions={allSessions}
            openPanes={openPaneList}
            activePaneId={workspace.activePaneId}
            boundSessionIds={workspace.boundSessionIds}
            availability={providerAvailability}
            isDark={theme === 'dark'}
            isMac={isMac}
            docDrawerOpen={docDrawerOpen && previewing === null}
            onClose={() => setQuickOpen(false)}
            onFocusPane={handleJumpToOpenPane}
            onLaunchTerminal={handleCreateTerminalFromDrawer}
            onPickDirectory={handlePickDirAndLaunch}
            onEqualize={workspace.equalizeAllPanes}
            onReopenClosedPane={handleReopenClosedPane}
            onGroupByProject={workspace.groupPanesByProject}
            onToggleDocDrawer={handleToggleDocDrawer}
            onToggleTheme={toggleTheme}
            onOpenSession={(s) => handleOpenSessionInTerminal(s)}
          />
        )}

        {renaming !== null && (
          <RenameDialog
            session={renaming}
            running={renaming.running || workspace.boundSessionIds.has(sessionKey(renaming))}
            onClose={() => setRenaming(null)}
            onSubmit={(title) =>
              renameMutation.mutate({
                providerId: renaming.providerId,
                sessionId: renaming.sessionId,
                sourcePath: renaming.sourcePath,
                title
              })
            }
          />
        )}

        {deleting !== null && (
          <DeleteConfirmDialog
            session={deleting}
            checkPaths={deleteCheck?.paths}
            busy={deleteMutation.isPending}
            onClose={() => setDeleting(null)}
            onConfirm={() => deleteMutation.mutate({ session: deleting })}
          />
        )}

        {exitPrompt && (
          <ConfirmDialog
            title={exitPrompt === 'busy' ? '确认退出工作区' : '工作区尚未保存，已取消退出'}
            confirmText={exitPrompt === 'busy' ? '终止并退出' : '放弃未保存内容并退出'}
            danger
            onClose={() => setExitPrompt(null)}
            onConfirm={async () => {
              setExitPrompt(null)
              if (exitPrompt === 'busy') {
                try {
                  await flushBeforeExit()
                } catch (err) {
                  setExitPrompt({ error: String(err) })
                  return
                }
              }
              allowForceExitRef.current = true
              void api
                .ptyKillAll()
                .catch(() => {})
                .finally(() => {
                  void getCurrentWindow().close()
                })
            }}
          >
            <p className="text-sm leading-relaxed text-[var(--sm-fg)]">
              {exitPrompt === 'busy'
                ? '仍有终端任务运行或无法确认运行状态。退出将中断当前任务。'
                : `${exitPrompt.error}。请取消并重试保存或另存副本。强制退出会结束终端任务，未保存的改动可能丢失。`}
            </p>
          </ConfirmDialog>
        )}

        {updateResult !== null && (
          <UpdateDialog
            result={updateResult}
            onClose={() => setUpdateResult(null)}
            onSkipVersion={handleSkipUpdateVersion}
            onSetForceExit={handleSetForceExitForUpdate}
            onOpenReleasePage={(url) => {
              void api.openExternal(url).catch((error) => push('error', String(error)))
            }}
          />
        )}
      </Suspense>

      <ToastStack toasts={toasts} dismiss={dismiss} />
    </div>
  )
}
