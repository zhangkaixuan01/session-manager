import { useCallback, useRef, useState } from 'react'
import type {
  ProviderId,
  ProviderAvailability,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  TerminalPaneModel
} from '@shared/types'
import { api } from '../api'
import { projectShared } from '../feishu/paneInfo'
import { baseName, providerToLaunchKind, sessionKey, providerShortLabel } from '../utils'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import type { PushToast } from '../components/Toast'
import type { QueryClient } from '@tanstack/react-query'

export function useTerminalActions({
  availability,
  setPreviewing,
  push,
  queryClient,
  workspace
}: {
  availability: ProviderAvailability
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

  const { boundSessionIds, zoomedPaneId, toggleZoomPane } = workspace
  const handleOpenSessionInTerminal = useCallback(
    (
      session: SessionMeta,
      split?: { targetPaneId?: string | null; direction: SplitDirection; placeFirst?: boolean },
      allowUndetected = false
    ) => {
      if (
        !allowUndetected &&
        !availability.detecting &&
        !availability.installed[session.providerId] &&
        !boundSessionIds.has(sessionKey(session))
      ) {
        if (zoomedPaneId) toggleZoomPane(zoomedPaneId)
        setPreviewing(session)
        push(
          'info',
          '未检测到 ' +
            providerShortLabel(session.providerId) +
            ' CLI，可重新检测或在预览中尝试启动'
        )
        return
      }
      setPreviewing(null)
      const { reused } = openSessionInTerminal(session, split)
      if (reused) {
        push('info', '该会话已在终端中开启，已为您跳转聚焦')
      }
    },
    [
      availability,
      boundSessionIds,
      zoomedPaneId,
      toggleZoomPane,
      openSessionInTerminal,
      push,
      setPreviewing
    ]
  )

  const pendingConversions = useRef(new Set<string>())
  const [conversions, setConversions] = useState<string[]>([])
  const isConverting = (session: SessionMeta, target: ProviderId) =>
    conversions.includes(JSON.stringify([session.providerId, session.sourcePath, target]))
  const handleConvertAndOpenSplit = useCallback(
    async (
      source: {
        providerId: ProviderId
        sessionId: string
        sourcePath: string
        contentRevision?: string
        editableTitle?: string | null
        title: string | null
        projectDir: string | null
      },
      direction: SplitDirection = 'horizontal',
      targetPaneId?: string | null,
      targetProvider?: ProviderId
    ) => {
      const key = JSON.stringify([source.providerId, source.sourcePath, targetProvider])
      if (pendingConversions.current.has(key)) {
        push('info', '正在创建这个副本，请稍候')
        return
      }
      pendingConversions.current.add(key)
      setConversions([...pendingConversions.current])
      // A later interaction supersedes the original request to open a split.
      const moved = new AbortController()
      const cancelFocus = () => moved.abort()
      for (const event of ['pointerdown', 'keydown', 'input', 'blur']) {
        window.addEventListener(event, cancelFocus, {
          capture: event !== 'blur',
          signal: moved.signal
        })
      }
      if (targetPaneId) push('info', '正在创建会话副本…')
      try {
        const res = await api.convertSession({
          providerId: source.providerId,
          targetProvider,
          sessionId: source.sessionId,
          sourcePath: source.sourcePath,
          contentRevision: source.contentRevision,
          title: source.editableTitle ?? source.title ?? undefined
        })
        if (!res.ok || !res.newSessionId || !res.targetProvider) {
          push('error', res.error ?? '转换失败')
          return
        }
        void queryClient.invalidateQueries({ queryKey: ['sessions'] })
        const provider = res.targetProvider
        const sessionId = res.newSessionId
        const openCopy = () =>
          createPane({
            cwd: res.projectDir ?? source.projectDir ?? selectedDirRef.current,
            launchKind: providerToLaunchKind(provider),
            customTitle: res.newTitle ?? null,
            conversion: {
              source: source.providerId,
              target: provider,
              sessionId,
              path: res.newSourcePath ?? null,
              cwd: res.projectDir ?? source.projectDir ?? selectedDirRef.current,
              warnings: res.warnings ?? []
            },
            boundSessionId: sessionId,
            boundProviderId: provider,
            boundSourcePath: res.newSourcePath ?? null,
            split:
              targetPaneId && workspacePanesRef.current[targetPaneId]
                ? { targetPaneId, direction }
                : undefined
          })
        if (moved.signal.aborted || (targetPaneId && !workspacePanesRef.current[targetPaneId])) {
          const warnings = res.warnings?.length ? '，有 ' + res.warnings.length + ' 条转换提示' : ''
          push('success', (res.newTitle || '会话') + ' 副本已创建' + warnings, {
            label: '前往副本',
            run: openCopy
          })
        } else {
          setPreviewing((prev) => (prev?.sourcePath === source.sourcePath ? null : prev))
          openCopy()
        }
      } catch (err) {
        push('error', '转换失败：' + String(err))
      } finally {
        moved.abort()
        pendingConversions.current.delete(key)
        setConversions([...pendingConversions.current])
      }
    },
    [createPane, queryClient, push, setPreviewing]
  )

  const handleConversionAction = useCallback(
    (pane: TerminalPaneModel, action: 'resume' | 'dismiss') => {
      const info = pane.conversion
      if (!info) return
      if (action === 'resume') {
        createPane({
          cwd: info.cwd,
          launchKind: providerToLaunchKind(info.target),
          boundSessionId: info.sessionId,
          boundSourcePath: info.path,
          boundProviderId: info.target,
          conversion: info
        })
      }
      updatePaneMeta(pane.id, { conversion: undefined })
    },
    [createPane, updatePaneMeta]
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
    (kind: PtyLaunchKind, linkedDir?: string) => {
      if (
        linkedDir !== undefined &&
        (selectedDirRef.current !== linkedDir ||
          !projectShared(linkedDir) ||
          (kind !== 'codex' && kind !== 'gemini') ||
          !availability.installed[kind])
      ) {
        push('error', '授权、项目或 CLI 已变化，请重新选择。')
        return
      }
      createPane({
        cwd: selectedDirRef.current,
        launchKind: kind,
        structured: linkedDir === undefined ? undefined : true,
        customTitle: null
      })
    },
    [availability, createPane, push]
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
    (kind: PtyLaunchKind, wtName?: string, linkedDir?: string) => {
      if (linkedDir !== undefined) return handleCreateTerminalFromDrawer(kind, linkedDir)
      createPane({
        cwd: selectedDirRef.current,
        launchKind: kind,
        worktreeName: wtName,
        customTitle: null
      })
    },
    [createPane, handleCreateTerminalFromDrawer]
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
        sourcePath: string | null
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
      if (detected.sourcePath)
        void queryClient.invalidateQueries({ queryKey: ['sessions', detected.providerId] })
    },
    [updatePaneMeta, queryClient]
  )
  const handleSpawnMeta = useCallback(
    (paneId: string, meta: { cwd: string; shellLabel: string; cwdFallback: boolean; structured: boolean }) => {
      updatePaneMeta(paneId, {
        structured: meta.structured,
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
    handleConvertPaneCrossEngine,
    handleSessionAutoDetected,
    handleSpawnMeta
  }
}
