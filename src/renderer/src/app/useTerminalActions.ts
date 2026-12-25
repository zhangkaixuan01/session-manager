import { useCallback, useRef } from 'react'
import type {
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  TerminalPaneModel
} from '@shared/types'
import { api } from '../api'
import { baseName, providerLabel, providerToLaunchKind } from '../utils'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import type { PushToast } from '../components/Toast'
import type { QueryClient } from '@tanstack/react-query'

export function useTerminalActions({
  setPreviewing,
  push,
  queryClient,
  workspace
}: {
  setPreviewing: React.Dispatch<React.SetStateAction<SessionMeta | null>>
  push: PushToast
  queryClient: QueryClient
  workspace: TerminalWorkspace
}) {
  const { createPane, focusPane, openSessionInTerminal, rememberDir, updatePaneMeta } = workspace

  const workspacePanesRef = useRef(workspace.panes)
  workspacePanesRef.current = workspace.panes
  const selectedDirRef = useRef(workspace.selectedDir)
  selectedDirRef.current = workspace.selectedDir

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

  return {
    handleOpenSessionInTerminal,
    handleConvertAndOpenSplit,
    handlePickDirectory,
    handleCreateTerminalFromDrawer,
    handlePickDirAndLaunch,
    handleSwitchDefaultDir,
    handleLaunchFromEmpty,
    handleFocusStagePane,
    handleJumpToOpenPane,
    handleCwdChanged,
    handleSplitPane,
    handleConvertPaneCrossEngine,
    handleSessionAutoDetected,
    handleSpawnMeta
  }
}
