import { useFeishu } from './feishu/useFeishu'
import { FeishuDialog } from './feishu/FeishuDialog'
import { ProviderLogo } from './components/ProviderLogo'
import { historyOwner, historyKey, sessionKey, isMacPlatform } from './utils'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionMeta } from '@shared/types'
import { api } from './api'
import { applyTheme, loadTheme, saveTheme, type Theme } from './theme'
import { useTerminalWorkspace } from './terminal/useTerminalWorkspace'
import { setWindowsPlatform } from './terminal/terminalRuntime'
import { BindingDialog } from './terminal/BindingDialog'
import { TerminalStage } from './terminal/TerminalStage'
import { CollapsedPaneBar } from './terminal/stage/CollapsedPaneBar'
import { QuickPalette } from './components/QuickPalette'
import { LayoutButton } from './components/sessions/LayoutButton'
import { SessionDrawer } from './components/SessionDrawer'
import { ToastStack, useToasts } from './components/Toast'
import { loadPreviewDrawer, useSessionActions } from './app/useSessionActions'
import { useDocumentDrawer } from './app/useDocumentDrawer'
import { useSessionList } from './app/useSessionList'
import { usePanelLayout } from './app/usePanelLayout'
import { useGlobalShortcuts } from './app/useGlobalShortcuts'
import { useWindowLifecycle } from './app/useWindowLifecycle'
import { useTerminalActions } from './app/useTerminalActions'
import { useSessionDrag } from './app/useSessionDrag'
import { useUpdateCheck } from './app/useUpdateCheck'

const PreviewDrawer = lazy(() => loadPreviewDrawer().then((m) => ({ default: m.PreviewDrawer })))
const DocDrawer = lazy(() =>
  import('./components/DocDrawer').then((m) => ({ default: m.DocDrawer }))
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

export default function App() {
  const [theme, setTheme] = useState<Theme>(() => loadTheme())
  const [bindingId, setBindingId] = useState<string | null>(null)
  const [quickOpen, setQuickOpen] = useState(false)

  const [previewing, setPreviewing] = useState<SessionMeta | null>(null)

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

  const workspace = useTerminalWorkspace(appInfoQuery.data?.homeDir, isMac, push)
  const { activePaneId, focusPane, focusNeighborPane, jumpToNextAttentionPane, reopenClosedPane } =
    workspace

  const previewOwner = previewing && historyOwner(workspace.boundSessionStates, previewing)
  const conflict = previewing && !previewOwner && workspace.boundSessionStates.get(sessionKey(previewing))
  const activePane = activePaneId ? workspace.panes[activePaneId] : undefined
  const activeHistoryId =
    activePane?.boundProviderId && activePane.boundSessionId && activePane.boundSourcePath &&
    activePane.status !== 'exited'
      ? historyKey({
          providerId: activePane.boundProviderId,
          sessionId: activePane.boundSessionId,
          sourcePath: activePane.boundSourcePath
        })
      : null

  const handleReopenClosedPane = useCallback(() => {
    if (!reopenClosedPane()) push('info', '没有可恢复的已关闭窗格')
  }, [reopenClosedPane, push])

  const {
    docDrawerOpen,
    docDrawerMounted,
    mountForTodos,
    docDirtyCount,
    setDocDirtyCount,
    docOpenRequest,
    flushDocRef,
    handleToggleDocDrawer: toggleDocs,
    handleCloseDocDrawer,
    handleOpenDocFromTerminal: openFile,
    handleInsertDocPathToTerminal
  } = useDocumentDrawer({ previewing, setPreviewing, push, isMac, activePaneId, focusPane })

  const {
    providerFilter,
    setProviderFilter,
    keyword,
    setKeyword,
    pinnedKeys,
    loadingSessions,
    scanNotes,
    retrySource,
    contentMatches,
    searchNote,
    searchingContents,
    allSessions,
    togglePinned,
    counts,
    openPaneList,
    providerAvailability,
    handleRefreshSessions,
    handleVisibleListChange,
    navigatePreview,
    previewOutside,
    isFetchingAny
  } = useSessionList({ previewing, setPreviewing, push, queryClient, appInfoQuery, workspace })

  const {
    collapsed,
    toggleSidebar,
    handleToggleDocDrawer,
    handleOpenDocFromTerminal,
    showDocs,
    showPreview,
    stageStyle
  } = usePanelLayout({ workspace, docDrawerOpen, previewing, toggleDocs, openFile })
  useGlobalShortcuts({
    toggleSidebar,
    setQuickOpen,
    handleToggleDocDrawer,
    isMac,
    focusNeighborPane,
    jumpToNextAttentionPane,
    handleReopenClosedPane
  })

  const feishu = useFeishu({ workspace, allSessions, providerAvailability, mountForTodos })
  const {
    exitPrompt,
    setExitPrompt,
    closeWorkspace,
    desktopNotifyEnabled,
    handleToggleDesktopNotify,
    prepare
  } = useWindowLifecycle({
    remoteDelivery: feishu.remoteDelivery,
    flushDocRef,
    push,
    workspace
  })

  const {
    handleOpenSessionInTerminal,
    handleConvertAndOpenSplit,
    isConverting,
    handleConversionAction,
    handlePickDirectory,
    handleCreateTerminalFromDrawer,
    handlePickDirAndLaunch,
    handleSwitchDefaultDir,
    handleLaunchFromEmpty,
    handleFocusStagePane,
    handleJumpToOpenPane,
    handleCwdChanged,
    handleSplitPane,
    handleCreatePaneCopy,
    handleSessionAutoDetected,
    handleSpawnMeta
  } = useTerminalActions({
    availability: providerAvailability,
    setPreviewing,
    push,
    queryClient,
    workspace
  })

  const { sessionDrag, hoveredDropTarget, dragGhostRef, suppressClickUntilRef, startPointerDrag } =
    useSessionDrag({ setPreviewing, handleOpenSessionInTerminal })

  const {
    renaming,
    setRenaming,
    deleteCheck,
    deleting,
    setDeleting,
    renameMutation,
    deleteMutation,
    handleRenamePane,
    drawerActions
  } = useSessionActions({
    pinnedKeys,
    previewing,
    setPreviewing,
    suppressClickUntilRef,
    push,
    queryClient,
    workspace,
    togglePinned,
    handleOpenSessionInTerminal,
    handleConvertAndOpenSplit,
    handlePickDirectory,
    startPointerDrag
  })

  const {
    availableUpdate,
    updateResult,
    setUpdateResult,
    checkingUpdate,
    handleOpenAvailableUpdate,
    handleSkipUpdateVersion,
    handleCheckUpdates
  } = useUpdateCheck({ push, appInfoQuery })

  const handleOpenQuickPalette = useCallback(() => setQuickOpen(true), [])

  const toggleTheme = useCallback(() => {
    setTheme((curr) => {
      const next = curr === 'dark' ? 'light' : 'dark'
      applyTheme(next)
      saveTheme(next)
      return next
    })
  }, [])

  return (
    <div className="sm-workspace" data-panel-open={showDocs || showPreview}>
      <SessionDrawer
        activeHistoryId={activeHistoryId}
        collapsedTabs={
          !feishu.restoring && openPaneList.some((pane) => pane.collapsed) && (
            <CollapsedPaneBar
              panes={openPaneList}
              onExpand={handleFocusStagePane}
              onExpandAll={workspace.expandAllPanes}
            />
          )
        }
        layoutButton={
          <LayoutButton
            workspace={workspace}
            onSplit={handleSplitPane}
            onReopen={handleReopenClosedPane}
          />
        }
        onOpenFeishu={() => feishu.setOpen(true)}
        feishuStatus={feishu.label}
        collapsed={collapsed}
        onToggleCollapse={toggleSidebar}
        allSessions={allSessions}
        counts={counts}
        availability={providerAvailability}
        loading={loadingSessions}
        scanNotes={scanNotes}
        retrySource={retrySource}
        refreshing={isFetchingAny}
        onRefresh={handleRefreshSessions}
        isDark={theme === 'dark'}
        onToggleTheme={toggleTheme}
        docDrawerOpen={showDocs}
        docDirtyCount={docDirtyCount}
        onToggleDocDrawer={handleToggleDocDrawer}
        onOpenQuickPalette={handleOpenQuickPalette}
        onCreateTerminal={handleCreateTerminalFromDrawer}
        onPickDirAndLaunch={handlePickDirAndLaunch}
        onSwitchDefaultDir={handleSwitchDefaultDir}
        onSelectRecentDir={workspace.rememberDir}
        selectedDir={workspace.selectedDir}
        recentDirs={workspace.recentDirs}
        version={appInfoQuery.data?.version ?? '1.3.8'}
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
        contentMatches={contentMatches}
        searchNote={searchNote}
        searchingContents={searchingContents}
        previewingId={previewing ? historyKey(previewing) : null}
        boundSessionStates={workspace.boundSessionStates}
        isMac={isMac}
        actions={drawerActions}
        onVisibleListChange={handleVisibleListChange}
      />

      {feishu.open && (
        <FeishuDialog
          state={feishu}
          canSave={appInfoQuery.data?.os === 'macos' || appInfoQuery.data?.os === 'windows'}
          dirs={[workspace.selectedDir, ...Object.values(workspace.panes).map(p => p.cwd), ...workspace.recentDirs]}
        />
      )}

      <div className="sm-desk">
        {docDrawerMounted && (
          <Suspense fallback={null}>
            <DocDrawer
              visible={showDocs}
              activeCwd={
                (workspace.activePaneId && workspace.panes[workspace.activePaneId]?.cwd) ||
                workspace.selectedDir
              }
              activePane={activePane}
              isMac={isMac}
              externalOpenRequest={docOpenRequest}
              remoteTodos={feishu.port}
              flushRef={flushDocRef}
              onClose={handleCloseDocDrawer}
              onInsertPathToTerminal={handleInsertDocPathToTerminal}
              onDirtyCountChange={setDocDirtyCount}
              onToast={push}
            />
          </Suspense>
        )}

        {showPreview && previewing !== null && (
          <Suspense fallback={null}>
            <PreviewDrawer
              key={historyKey(previewing)}
              session={previewing}
              outside={previewOutside}
              isConverting={isConverting}
              onRefresh={handleRefreshSessions}
              refreshing={appInfoQuery.isFetching}
              matchedKeyword={contentMatches?.[historyKey(previewing)] ? keyword.trim() : undefined}
              availability={providerAvailability}
              isOpenInTerminal={!!previewOwner}
              conflict={conflict ? {
                path: conflict.boundSourcePath || conflict.cwd || '其他目录',
                locate: () => {
                  setPreviewing(null)
                  focusPane(conflict.paneId, true)
                }
              } : undefined}
              modalOpen={
                quickOpen ||
                !!bindingId ||
                renaming !== null ||
                deleting !== null ||
                exitPrompt !== null ||
                updateResult !== null
              }
              onClose={() => setPreviewing(null)}
              onNavigate={navigatePreview}
              onOpenTerminal={(s) => handleOpenSessionInTerminal(s, undefined, true)}
              onConvertToSplit={(s, targetProvider) =>
                void handleConvertAndOpenSplit(s, 'horizontal', undefined, targetProvider)
              }
            />
          </Suspense>
        )}

        <main style={stageStyle} className="min-h-0 flex-1">
          {feishu.restoring ? (
            <div className="flex h-full items-center justify-center gap-3 text-xs text-[var(--sm-muted)]">
              正在读取飞书授权目录…
              <button className="text-blue-500" onClick={feishu.skipWait}>
                先启动终端（仅本机操作）
              </button>
            </div>
          ) : (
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
              attentionUnverifiedCount={
                workspace.attentionQueues.unverifiedIds.filter((id) => id !== workspace.activePaneId)
                  .length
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
              onCollapsePane={workspace.collapsePane}
              onEqualize={workspace.equalizeAllPanes}
              onGroupByProject={workspace.groupPanesByProject}
              hasScatteredProjects={workspace.hasScatteredProjects}
              onReportPaneRects={workspace.reportPaneRects}
              onSetSplitRatio={workspace.setSplitRatio}
              onMoveOrSwapPane={workspace.moveOrSwapPane}
              onClosePane={workspace.removePaneState}
              onRenamePane={handleRenamePane}
              onCreatePaneCopy={handleCreatePaneCopy}
              onConversionAction={handleConversionAction}
              onEditBinding={setBindingId}
              onSessionAutoDetected={handleSessionAutoDetected}
              onSpawnMeta={handleSpawnMeta}
              onStatusChange={workspace.reportPaneStatus}
              onOpenQuickPalette={handleOpenQuickPalette}
              onToggleSidebar={toggleSidebar}
              onOpenDocPath={handleOpenDocFromTerminal}
              onToast={push}
            />
          )}
        </main>
      </div>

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
          <span className="dark">
            <ProviderLogo provider={sessionDrag.session.providerId} />
          </span>
          <span className="truncate font-medium">
            {sessionDrag.session.title ?? sessionDrag.session.sessionId.slice(0, 10)}
          </span>
        </div>
      )}

      {quickOpen && (
        <QuickPalette
          open={quickOpen}
          sessions={allSessions}
          openPanes={openPaneList}
          activePaneId={workspace.activePaneId}
          boundSessionStates={workspace.boundSessionStates}
          availability={providerAvailability}
          isDark={theme === 'dark'}
          isMac={isMac}
          docDrawerOpen={showDocs}
          onClose={() => setQuickOpen(false)}
          onFocusPane={handleJumpToOpenPane}
          onLaunchTerminal={handleCreateTerminalFromDrawer}
          onPickDirectory={handleSwitchDefaultDir}
          onEqualize={workspace.equalizeAllPanes}
          onReopenClosedPane={handleReopenClosedPane}
          onGroupByProject={workspace.groupPanesByProject}
          onToggleDocDrawer={handleToggleDocDrawer}
          onToggleTheme={toggleTheme}
          onToggleNotifications={handleToggleDesktopNotify}
          notifications={desktopNotifyEnabled}
          onCheckUpdates={handleCheckUpdates}
          onOpenSession={(s) => handleOpenSessionInTerminal(s)}
        />
      )}

      <Suspense fallback={null}>
        {renaming !== null && (
          <RenameDialog
            session={renaming}
            running={renaming.running || !!historyOwner(workspace.boundSessionStates, renaming)}
            onClose={() => setRenaming(null)}
            onSubmit={async (title) => {
              const result = await renameMutation.mutateAsync({
                providerId: renaming.providerId,
                sessionId: renaming.sessionId,
                sourcePath: renaming.sourcePath,
                title
              })
              if (result.ok) setRenaming((current) => (current === renaming ? null : current))
              return result.ok
            }}
          />
        )}

        {deleting !== null && (
          <DeleteConfirmDialog
            session={deleting}
            checkPaths={deleteCheck?.paths}
            checkReason={deleteCheck?.reason}
            busy={deleteMutation.isPending}
            onClose={() => setDeleting(null)}
            onConfirm={() => deleteMutation.mutate({ session: deleting })}
          />
        )}

        {exitPrompt && (
          <ConfirmDialog
            title={!exitPrompt.error ? '确认退出工作区' : '工作区尚未保存，已取消退出'}
            confirmText={!exitPrompt.error ? '终止并退出' : '放弃未保存内容并退出'}
            danger
            onClose={() => setExitPrompt(null)}
            onConfirm={() => void closeWorkspace(exitPrompt)}
          >
            <p className="break-words text-sm leading-relaxed text-[var(--sm-fg)]">
              {exitPrompt.error
                ? `${exitPrompt.error}。请取消并重试保存或另存副本。强制退出会结束终端任务，未保存的改动可能丢失。`
                : `${exitPrompt.ticket.changed ? '确认期间终端有新活动，请重新核对。' : ''}${exitPrompt.ticket.reason}退出将结束所有终端进程。`}
            </p>
          </ConfirmDialog>
        )}

        {updateResult !== null && (
          <UpdateDialog
            result={updateResult}
            onClose={() => setUpdateResult(null)}
            onSkipVersion={handleSkipUpdateVersion}
            prepareExit={prepare}
            onOpenReleasePage={(url) => {
              void api.openExternal(url).catch((error) => push('error', String(error)))
            }}
          />
        )}
      </Suspense>

      {bindingId && workspace.panes[bindingId] && (
        <BindingDialog
          pane={workspace.panes[bindingId]}
          workspace={workspace}
          sessions={allSessions}
          onClose={() => {
            setBindingId(null)
            focusPane(bindingId, true)
          }}
        />
      )}
      <ToastStack toasts={toasts} dismiss={dismiss} />
    </div>
  )
}
