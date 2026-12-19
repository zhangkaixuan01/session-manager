import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type {
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  TerminalPaneModel,
  UpdateCheckResult
} from '@shared/types'
import { api, isTauriRuntime } from './api'
import { applyTheme, loadTheme, saveTheme, type Theme } from './theme'
import { baseName, isMacPlatform } from './utils'
import { dropZoneToSplit, resolveDropZone } from './terminal/splitTree'
import { useTerminalWorkspace } from './terminal/useTerminalWorkspace'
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
import { PreviewDrawer } from './components/PreviewDrawer'
import { QuickPalette } from './components/QuickPalette'
import { RenameDialog } from './components/RenameDialog'
import { ConfirmDialog, DeleteConfirmDialog } from './components/ConfirmDialog'
import { UpdateDialog } from './components/UpdateDialog'
import { ToastStack, useToasts } from './components/Toast'

export default function App() {
  const [theme, setTheme] = useState<Theme>(() => loadTheme())
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [quickOpen, setQuickOpen] = useState(false)

  const [previewing, setPreviewing] = useState<SessionMeta | null>(null)
  const [renaming, setRenaming] = useState<SessionMeta | null>(null)
  const [deleting, setDeleting] = useState<SessionMeta | null>(null)
  const [confirmExitApp, setConfirmExitApp] = useState(false)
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
    updatePaneMeta
  } = workspace
  const flushSnapshotRef = useRef(flushSnapshot)
  flushSnapshotRef.current = flushSnapshot
  const workspacePanesRef = useRef(workspace.panes)
  workspacePanesRef.current = workspace.panes
  const selectedDirRef = useRef(workspace.selectedDir)
  selectedDirRef.current = workspace.selectedDir

  // 并行轮询 Claude 与 Codex 双端会话列表（窗口在后台挂机时暂停高频扫描以实现 0 CPU 占用）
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
    queryKey: ['session-content-search', debouncedKeyword],
    queryFn: () => api.searchSessionContents(debouncedKeyword),
    enabled: debouncedKeyword.length >= 2,
    staleTime: 20_000,
    gcTime: 30_000
  })

  const claudeSessions = useMemo(() => claudeQuery.data ?? [], [claudeQuery.data])
  const codexSessions = useMemo(() => codexQuery.data ?? [], [codexQuery.data])

  const allSessions = useMemo(() => {
    const merged = [...claudeSessions, ...codexSessions]
    const bound = workspace.boundSessionIds
    return merged.sort((a, b) => {
      const aLive = a.running || bound.has(a.sessionId.toLowerCase())
      const bLive = b.running || bound.has(b.sessionId.toLowerCase())
      if (aLive !== bLive) return bLive ? 1 : -1
      const ta = a.lastActiveAt ?? a.createdAt ?? 0
      const tb = b.lastActiveAt ?? b.createdAt ?? 0
      return tb - ta
    })
  }, [claudeSessions, codexSessions, workspace.boundSessionIds])

  const counts = useMemo(
    () => ({
      all: claudeSessions.length + codexSessions.length,
      claude: claudeSessions.length,
      codex: codexSessions.length
    }),
    [claudeSessions.length, codexSessions.length]
  )

  // 全局窗口快捷键（当焦点不在 xterm 内部时也能使用 Ctrl+K / Ctrl+B / Alt+U / Alt+方向键）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      const cmdOrCtrl = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault()
        setQuickOpen((v) => !v)
      } else if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyB') {
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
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
  }, [isMac, jumpToNextAttentionPane, focusNeighborPane])

  // 注意力雷达窗口级同步：应用处于后台时若有 Agent 待确认或已完成，同步任务栏计数标题与轻量图标高亮；回到前台自动消警
  const needsInputCount = workspace.attentionQueues.needsInputIds.length
  const doneCount = workspace.attentionQueues.doneIds.length

  useEffect(() => {
    const total = needsInputCount + doneCount
    const prefix =
      needsInputCount > 0
        ? `(${needsInputCount} 待确认) `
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
  }, [needsInputCount, doneCount])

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

  // 主窗口关闭前检查是否有活跃运行的子进程（仅首次挂载注册一次，空闲终端直接落盘退出不打扰）
  useEffect(() => {
    if (!isTauriRuntime()) return
    allowForceExitRef.current = false
    let unlisten: (() => void) | null = null
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        flushSnapshotRef.current()
        if (allowForceExitRef.current) return
        try {
          const busy = await api.ptyHasAnyBusy()
          if (busy) {
            event.preventDefault()
            setConfirmExitApp(true)
          }
        } catch {
          // allow close if probe fails
        }
      })
      .then((fn) => {
        unlisten = fn
      })
      .catch(() => {})

    return () => {
      unlisten?.()
    }
  }, [])

  const renameMutation = useMutation({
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
        const paneId = workspace.boundSessionIds.get(vars.sessionId.toLowerCase())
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
      if (workspace.boundSessionIds.has(args.session.sessionId.toLowerCase())) {
        return Promise.reject(new Error('该会话当前已在右侧终端打开，请先关闭对应终端窗格后再删除'))
      }
      return api.deleteSession({
        providerId: args.session.providerId,
        sourcePath: args.session.sourcePath
      })
    },
    onError: (error) => {
      push('error', error instanceof Error ? error.message : String(error))
      setDeleting(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions'] })
    },
    onSuccess: (result, { session }) => {
      if (result.ok) {
        push('success', `已移入回收站：${session.title ?? session.sessionId.slice(0, 10)}`)
        if (previewing?.sessionId === session.sessionId) setPreviewing(null)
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
      targetPaneId?: string | null
    ) => {
      try {
        const res = await api.convertSession({
          providerId: source.providerId,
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
          launchKind: res.targetProvider === 'claude' ? 'claude' : 'codex',
          customTitle: res.newTitle ?? null,
          boundSessionId: res.newSessionId,
          boundProviderId: res.targetProvider,
          boundSourcePath: res.newSourcePath ?? null,
          split: targetPaneId ? { targetPaneId, direction } : undefined
        })
        push(
          'success',
          `已转换为 ${res.targetProvider === 'codex' ? 'Codex' : 'Claude Code'} 会话并在分屏启动`
        )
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
      updatePaneMeta(pane.id, { customTitle: nextTitle })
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
      }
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

      const onUp = () => {
        if (dragRafId !== null) {
          cancelAnimationFrame(dragRafId)
          dragRafId = null
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (dragging) {
          suppressClickUntilRef.current = Date.now() + 180
          if (currentTarget) {
            if (currentTarget.paneId === null) {
              handleOpenSessionInTerminal(session)
            } else {
              const { direction, placeFirst } = dropZoneToSplit(currentTarget.zone)
              handleOpenSessionInTerminal(session, {
                targetPaneId: currentTarget.paneId,
                direction,
                placeFirst
              })
            }
          }
        }
        setSessionDrag(null)
        setHoveredDropTarget(null)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [handleOpenSessionInTerminal]
  )

  const drawerActions = useMemo<DrawerSessionActions>(
    () => ({
      onPreview: (s) => {
        if (Date.now() < suppressClickUntilRef.current) return
        setPreviewing((curr) => (curr?.sessionId === s.sessionId ? null : s))
      },
      onOpenTerminal: (s) => handleOpenSessionInTerminal(s),
      onConvertToSplit: (s) => void handleConvertAndOpenSplit(s, 'horizontal'),
      onRename: (s) => setRenaming(s),
      onDelete: (s) => setDeleting(s),
      onStartPointerDrag: startPointerDrag,
      onNewTerminalInDir: (dir) => {
        createPane({ cwd: dir, launchKind: 'shell', customTitle: null })
      },
      onPickDirectory: () => void handlePickDirectory('shell')
    }),
    [
      createPane,
      handleOpenSessionInTerminal,
      handleConvertAndOpenSplit,
      handlePickDirectory,
      startPointerDrag
    ]
  )

  const checkUpdates = useCallback(async () => {
    setCheckingUpdate(true)
    try {
      const r = await api.checkUpdates()
      if (r.error) {
        push('error', r.error)
      } else if (r.hasUpdate) {
        setUpdateResult(r)
      } else {
        push('success', `当前已是最新版本 v${r.currentVersion}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      push('error', msg || '检查更新失败')
    } finally {
      setCheckingUpdate(false)
    }
  }, [push])

  const handleToggleSidebar = useCallback(() => setSidebarCollapsed((v) => !v), [])
  const handleOpenQuickPalette = useCallback(() => setQuickOpen(true), [])
  const handleRefreshSessions = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: ['sessions'] }),
    [queryClient]
  )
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
    (pane: TerminalPaneModel, dir: SplitDirection) => {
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
        pane.id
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
      }
    ) => {
      const existingTitle = workspacePanesRef.current[paneId]?.customTitle
      updatePaneMeta(paneId, {
        agentKind: detected.providerId,
        launchKind: detected.providerId === 'claude' ? 'claude' : 'codex',
        boundProviderId: detected.providerId,
        boundSessionId: detected.sessionId,
        boundSourcePath: detected.sourcePath,
        ...(existingTitle ? {} : detected.title ? { customTitle: detected.title } : {})
      })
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
      const idx = list.findIndex((s) => s.sessionId === previewing.sessionId)
      if (idx === -1) return
      const next = list[idx + delta]
      if (next) setPreviewing(next)
    },
    [previewing]
  )

  const isFetchingAny = claudeQuery.isFetching || codexQuery.isFetching

  return (
    <div className="flex h-full overflow-hidden bg-[var(--sm-surface)] text-[var(--sm-fg)]">
      {/* 工作台全高架构：左侧灰阶磨砂检视栏（折叠时化为 40px 窄轨） + 可选无遮罩预览 + 右侧无框一体化终端舞台 */}
      <SessionDrawer
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
        allSessions={allSessions}
        counts={counts}
        loading={claudeQuery.isLoading && codexQuery.isLoading}
        refreshing={isFetchingAny}
        onRefresh={handleRefreshSessions}
        isDark={theme === 'dark'}
        onToggleTheme={toggleTheme}
        onOpenQuickPalette={handleOpenQuickPalette}
        onCreateTerminal={handleCreateTerminalFromDrawer}
        onPickDirAndLaunch={handlePickDirAndLaunch}
        onSwitchDefaultDir={handleSwitchDefaultDir}
        onSelectRecentDir={workspace.rememberDir}
        selectedDir={workspace.selectedDir}
        recentDirs={workspace.recentDirs}
        version={appInfoQuery.data?.version ?? '0.3.1'}
        checkingUpdate={checkingUpdate}
        onCheckUpdates={handleCheckUpdates}
        providerFilter={providerFilter}
        onProviderFilterChange={setProviderFilter}
        keyword={keyword}
        onKeywordChange={setKeyword}
        contentMatches={contentSearchQuery.data}
        searchingContents={contentSearchQuery.isFetching}
        previewingId={previewing?.sessionId ?? null}
        boundSessionIds={workspace.boundSessionIds}
        boundSessionStates={workspace.boundSessionStates}
        isMac={isMac}
        actions={drawerActions}
        onVisibleListChange={handleVisibleListChange}
      />

      <PreviewDrawer
        session={previewing}
        isOpenInTerminal={
          previewing ? workspace.boundSessionIds.has(previewing.sessionId.toLowerCase()) : false
        }
        modalOpen={
          quickOpen ||
          renaming !== null ||
          deleting !== null ||
          confirmExitApp ||
          updateResult !== null
        }
        onClose={() => setPreviewing(null)}
        onNavigate={navigatePreview}
        onOpenTerminal={(s) => handleOpenSessionInTerminal(s)}
        onConvertToSplit={(s) => void handleConvertAndOpenSplit(s, 'horizontal')}
      />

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
          useDarkSurface={theme === 'dark'}
          isMac={isMac}
          sessionDrag={sessionDrag}
          hoveredDropTarget={hoveredDropTarget}
          attentionNeedsInputCount={
            workspace.attentionQueues.needsInputIds.filter((id) => id !== workspace.activePaneId)
              .length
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
          onClosePane={workspace.removePaneState}
          onRenamePane={handleRenamePane}
          onConvertCrossEngine={handleConvertPaneCrossEngine}
          onSessionAutoDetected={handleSessionAutoDetected}
          onSpawnMeta={handleSpawnMeta}
          onStatusChange={workspace.reportPaneStatus}
          onOpenQuickPalette={handleOpenQuickPalette}
          onToggleSidebar={handleToggleSidebar}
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
            className={`h-2 w-2 shrink-0 rounded-full ${
              sessionDrag.session.providerId === 'claude' ? 'bg-[#d97757]' : 'bg-[#10a37f]'
            }`}
          />
          <span className="truncate font-medium">
            {sessionDrag.session.title ?? sessionDrag.session.sessionId.slice(0, 10)}
          </span>
        </div>
      )}

      {/* 全局快速面板与模态框 */}
      <QuickPalette
        open={quickOpen}
        sessions={allSessions}
        boundSessionIds={workspace.boundSessionIds}
        isDark={theme === 'dark'}
        isMac={isMac}
        onClose={() => setQuickOpen(false)}
        onLaunchTerminal={(kind) =>
          workspace.createPane({
            cwd: workspace.selectedDir,
            launchKind: kind,
            customTitle: null
          })
        }
        onPickDirectory={() => void handlePickDirectory('shell')}
        onEqualize={workspace.equalizeAllPanes}
        onGroupByProject={workspace.groupPanesByProject}
        onToggleTheme={toggleTheme}
        onOpenSession={(s) => handleOpenSessionInTerminal(s)}
      />

      {renaming !== null && (
        <RenameDialog
          session={renaming}
          running={
            renaming.running || workspace.boundSessionIds.has(renaming.sessionId.toLowerCase())
          }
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
          busy={deleteMutation.isPending}
          onClose={() => setDeleting(null)}
          onConfirm={() => deleteMutation.mutate({ session: deleting })}
        />
      )}

      {confirmExitApp && (
        <ConfirmDialog
          title="终端任务正在运行"
          confirmText="终止并退出"
          danger
          onClose={() => setConfirmExitApp(false)}
          onConfirm={() => {
            setConfirmExitApp(false)
            workspace.flushSnapshot()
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
            当前仍有正在运行中的 AI 会话或终端子进程，直接退出应用将中断这些任务。
          </p>
        </ConfirmDialog>
      )}

      {updateResult !== null && (
        <UpdateDialog
          result={updateResult}
          onClose={() => setUpdateResult(null)}
          onDownload={(url) => {
            void api.openExternal(url).catch((error) => push('error', String(error)))
            setUpdateResult(null)
          }}
        />
      )}

      <ToastStack toasts={toasts} dismiss={dismiss} />
    </div>
  )
}
