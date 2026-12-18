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
  const [quickOpen, setQuickOpen] = useState(false)

  const [previewing, setPreviewing] = useState<SessionMeta | null>(null)
  const [renaming, setRenaming] = useState<SessionMeta | null>(null)
  const [deleting, setDeleting] = useState<SessionMeta | null>(null)
  const [confirmExitApp, setConfirmExitApp] = useState(false)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  const [sessionDrag, setSessionDrag] = useState<SessionDragState | null>(null)
  const [hoveredDropTarget, setHoveredDropTarget] = useState<HoveredPaneDropTarget | null>(null)
  const visibleOrderedRef = useRef<SessionMeta[]>([])
  const suppressClickUntilRef = useRef<number>(0)

  const { toasts, push, dismiss } = useToasts()
  const queryClient = useQueryClient()

  const appInfoQuery = useQuery({
    queryKey: ['appInfo'],
    queryFn: () => api.appInfo(),
    staleTime: Infinity
  })
  const isMac = useMemo(() => isMacPlatform(appInfoQuery.data?.os), [appInfoQuery.data?.os])

  const workspace = useTerminalWorkspace(appInfoQuery.data?.homeDir)

  // 并行轮询 Claude 与 Codex 双端会话列表
  const claudeQuery = useQuery({
    queryKey: ['sessions', 'claude'],
    queryFn: () => api.listSessions('claude'),
    refetchInterval: 10_000
  })
  const codexQuery = useQuery({
    queryKey: ['sessions', 'codex'],
    queryFn: () => api.listSessions('codex'),
    refetchInterval: 15_000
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

  // 全局窗口快捷键（当焦点不在 xterm 内部时也能使用 Ctrl+K / Ctrl+B）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const cmdOrCtrl = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault()
        setQuickOpen((v) => !v)
      } else if (cmdOrCtrl && !e.shiftKey && !e.altKey && e.code === 'KeyB') {
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMac])

  // 主窗口关闭前检查是否有活跃运行的子进程（空闲终端直接退出不打扰）
  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let allowForceExit = false
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (allowForceExit) return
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
      allowForceExit = true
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
      const { reused } = workspace.openSessionInTerminal(session, split)
      if (reused) {
        push('info', '该会话已在终端中开启，已为您跳转聚焦')
      }
    },
    [workspace, push]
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
        workspace.createPane({
          cwd: res.projectDir ?? source.projectDir ?? workspace.selectedDir,
          launchKind: res.targetProvider === 'claude' ? 'claude' : 'codex',
          customTitle: res.newTitle ?? null,
          boundSessionId: res.newSessionId,
          boundProviderId: res.targetProvider,
          boundSourcePath: res.newSourcePath ?? null,
          split: { targetPaneId: targetPaneId ?? workspace.activePaneId, direction }
        })
        push(
          'success',
          `已转换为 ${res.targetProvider === 'codex' ? 'Codex' : 'Claude Code'} 会话并在分屏启动`
        )
      } catch (err) {
        push('error', `转换失败：${String(err)}`)
      }
    },
    [workspace, queryClient, push]
  )

  const handlePickDirectory = useCallback(
    async (launchAfterPick?: PtyLaunchKind) => {
      try {
        const picked = await api.pickDirectory(workspace.selectedDir)
        if (!picked) return
        workspace.rememberDir(picked)
        if (launchAfterPick) {
          workspace.createPane({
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
    [workspace, push]
  )

  const handleRenamePane = useCallback(
    (pane: TerminalPaneModel, nextTitle: string | null) => {
      if (pane.customTitle === nextTitle) return
      workspace.updatePaneMeta(pane.id, { customTitle: nextTitle })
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
    [workspace, renameMutation]
  )

  // Pointer Events 内部拖拽历史会话至右侧分屏
  const startPointerDrag = useCallback(
    (session: SessionMeta, startEvent: React.PointerEvent) => {
      const startX = startEvent.clientX
      const startY = startEvent.clientY
      let dragging = false
      let currentTarget: HoveredPaneDropTarget | null = null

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
        const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY)
        if (!dragging && dist > 6) {
          dragging = true
          setPreviewing(null)
        }
        if (dragging) {
          setSessionDrag({ session, clientX: ev.clientX, clientY: ev.clientY })
          currentTarget = computeTarget(ev.clientX, ev.clientY)
          setHoveredDropTarget(currentTarget)
        }
      }

      const onUp = () => {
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
        workspace.createPane({ cwd: dir, launchKind: 'shell', customTitle: null })
      },
      onPickDirectory: () => void handlePickDirectory('shell')
    }),
    [
      workspace,
      handleOpenSessionInTerminal,
      handleConvertAndOpenSplit,
      handlePickDirectory,
      startPointerDrag,
      push
    ]
  )

  const checkUpdates = async () => {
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
  }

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
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        allSessions={allSessions}
        counts={counts}
        loading={claudeQuery.isLoading && codexQuery.isLoading}
        refreshing={isFetchingAny}
        onRefresh={() => void queryClient.invalidateQueries({ queryKey: ['sessions'] })}
        isDark={theme === 'dark'}
        onToggleTheme={toggleTheme}
        onOpenQuickPalette={() => setQuickOpen(true)}
        onCreateTerminal={(kind) =>
          workspace.createPane({
            cwd: workspace.selectedDir,
            launchKind: kind,
            customTitle: null
          })
        }
        onPickDirAndLaunch={() => void handlePickDirectory('shell')}
        onSwitchDefaultDir={() => void handlePickDirectory()}
        onSelectRecentDir={workspace.rememberDir}
        selectedDir={workspace.selectedDir}
        recentDirs={workspace.recentDirs}
        version={appInfoQuery.data?.version ?? '0.3.0'}
        checkingUpdate={checkingUpdate}
        onCheckUpdates={() => void checkUpdates()}
        providerFilter={providerFilter}
        onProviderFilterChange={setProviderFilter}
        keyword={keyword}
        onKeywordChange={setKeyword}
        previewingId={previewing?.sessionId ?? null}
        boundSessionIds={workspace.boundSessionIds}
        isMac={isMac}
        actions={drawerActions}
        onVisibleListChange={(list) => {
          visibleOrderedRef.current = list
        }}
      />

      <PreviewDrawer
        session={previewing}
        isOpenInTerminal={
          previewing ? workspace.boundSessionIds.has(previewing.sessionId.toLowerCase()) : false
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
          onPickDirectory={() => void handlePickDirectory()}
          onSelectRecentDir={workspace.rememberDir}
          onLaunchFromEmpty={(kind, wtName) =>
            workspace.createPane({
              cwd: workspace.selectedDir,
              launchKind: kind,
              worktreeName: wtName,
              customTitle: null
            })
          }
          onFocusPane={(id) => workspace.focusPane(id)}
          onSplitPane={(targetId, direction, kind) => {
            const sourceCwd = workspace.panes[targetId]?.cwd ?? workspace.selectedDir
            workspace.createPane({
              cwd: sourceCwd,
              launchKind: kind,
              customTitle: null,
              split: { targetPaneId: targetId, direction }
            })
          }}
          onToggleZoom={workspace.toggleZoomPane}
          onEqualize={workspace.equalizeAllPanes}
          onSetSplitRatio={workspace.setSplitRatio}
          onClosePane={workspace.removePaneState}
          onRenamePane={handleRenamePane}
          onConvertCrossEngine={(pane, dir) => {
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
          }}
          onSessionAutoDetected={(paneId, detected) => {
            workspace.updatePaneMeta(paneId, {
              agentKind: detected.providerId,
              boundProviderId: detected.providerId,
              boundSessionId: detected.sessionId,
              boundSourcePath: detected.sourcePath
            })
            void queryClient.invalidateQueries({ queryKey: ['sessions', detected.providerId] })
          }}
          onSpawnMeta={(paneId, meta) => {
            workspace.updatePaneMeta(paneId, {
              cwd: meta.cwd,
              shellLabel: meta.shellLabel
            })
            if (meta.cwdFallback) {
              push('info', '原会话目录不存在，已自动回退至用户主目录')
            }
          }}
          onStatusChange={workspace.reportPaneStatus}
          onOpenQuickPalette={() => setQuickOpen(true)}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onToast={push}
        />
      </main>

      {/* Pointer 拖拽会话时的跟随幽灵胶囊 */}
      {sessionDrag && (
        <div
          style={{
            left: `${sessionDrag.clientX + 12}px`,
            top: `${sessionDrag.clientY + 12}px`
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
            void getCurrentWindow().destroy()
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
