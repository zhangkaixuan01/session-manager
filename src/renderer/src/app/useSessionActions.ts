import { sessionKey } from '../utils'
import { useCallback, useMemo, useState } from 'react'
import { useMutation, type QueryClient } from '@tanstack/react-query'
import type { ProviderId, PtyLaunchKind, SessionMeta, TerminalPaneModel } from '@shared/types'
import { api, historyFile, previewKey } from '../api'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import type { DrawerSessionActions } from '../components/SessionDrawer'
import type { PushToast } from '../components/Toast'
import type { useTerminalActions } from './useTerminalActions'

export const loadPreviewDrawer = () => import('../components/PreviewDrawer')

export function useSessionActions({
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
}: {
  pinnedKeys: Set<string>
  previewing: SessionMeta | null
  setPreviewing: React.Dispatch<React.SetStateAction<SessionMeta | null>>
  suppressClickUntilRef: React.RefObject<number>
  push: PushToast
  queryClient: QueryClient
  workspace: TerminalWorkspace
  togglePinned: (s: SessionMeta) => void
  handleOpenSessionInTerminal: ReturnType<typeof useTerminalActions>['handleOpenSessionInTerminal']
  handleConvertAndOpenSplit: ReturnType<typeof useTerminalActions>['handleConvertAndOpenSplit']
  handlePickDirectory: (launchAfterPick?: PtyLaunchKind) => Promise<void>
  startPointerDrag: (session: SessionMeta, startEvent: React.PointerEvent) => void
}) {
  const { createPane, updatePaneMeta } = workspace

  const [renaming, setRenaming] = useState<SessionMeta | null>(null)
  const [deleteCheck, setDeleteCheck] = useState<{
    confirmation: string
    paths: string[]
    reason?: string
  } | null>(null)
  const [deleting, setDeleting] = useState<SessionMeta | null>(null)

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
      void queryClient.invalidateQueries({ queryKey: ['sessions', vars.providerId] })
    }
  })

  const deleteMutation = useMutation({
    mutationFn: (args: { session: SessionMeta }) => {
      if (workspace.boundSessionIds.has(sessionKey(args.session))) {
        return Promise.reject(new Error('该会话当前已在右侧终端打开，请先关闭对应终端窗格后再删除'))
      }
      return api.deleteSession(historyFile(args.session), deleteCheck?.confirmation)
    },
    onError: (error) => {
      push('error', error instanceof Error ? error.message : String(error))
      setDeleting(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions'] })
    },
    onSuccess: (result, { session }) => {
      if (result.confirmation && result.paths) {
        setDeleteCheck({
          confirmation: result.confirmation,
          paths: result.paths,
          reason: result.reason
        })
        return
      }
      if (result.ok) {
        push('success', `已移入回收站：${session.title ?? session.sessionId.slice(0, 10)}`)
        workspace.forgetDeletedSession(session)
        if (
          previewing?.sourcePath === session.sourcePath &&
          sessionKey(previewing) === sessionKey(session)
        )
          setPreviewing(null)
      } else {
        push('error', result.error ?? '删除失败')
      }
      setDeleting(null)
      void queryClient.invalidateQueries({ queryKey: ['sessions', session.providerId] })
    }
  })

  const handleRenamePane = useCallback(
    (pane: TerminalPaneModel, nextTitle: string | null, localOnly = false) => {
      if (pane.customTitle === nextTitle) return
      if (
        !localOnly &&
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

  const handlePrefetchPreview = useCallback(
    (s: SessionMeta) => {
      void loadPreviewDrawer()
      void queryClient.prefetchQuery({
        queryKey: previewKey(s),
        queryFn: () => api.previewSession(historyFile(s)),
        staleTime: 30_000
      })
    },
    [queryClient]
  )

  const drawerActions = useMemo<DrawerSessionActions>(
    () => ({
      onPreview: (s) => {
        if (Date.now() < suppressClickUntilRef.current) return
        setPreviewing((curr) =>
          curr && sessionKey(curr) === sessionKey(s) && curr.sourcePath === s.sourcePath ? null : s
        )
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
      onRename: (s) => setRenaming({ ...s }),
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

  return {
    renaming,
    setRenaming,
    deleteCheck,
    deleting,
    setDeleting,
    renameMutation,
    deleteMutation,
    handleRenamePane,
    drawerActions
  }
}
