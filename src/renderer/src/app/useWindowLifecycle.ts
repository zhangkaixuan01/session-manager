import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { exitInProgress } from './exitState'
import { prepareExit, releaseExit, SaveFailure, type Confirmation } from './prepareExit'
import { api, isTauriRuntime, type ExitStatus } from '../api'
import type { PendingNotice } from '../terminal/desktopNotice'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import {
  loadDesktopNotifyEnabled,
  saveDesktopNotifyEnabled,
  useDesktopNotifications
} from '../terminal/useDesktopNotifications'
import type { PushToast } from '../components/Toast'

export function useWindowLifecycle({
  flushDocRef,
  push,
  remoteDelivery,
  workspace
}: {
  flushDocRef: React.RefObject<(() => Promise<void>) | null>
  push: PushToast
  remoteDelivery: (notice: PendingNotice) => Promise<boolean> | undefined
  workspace: TerminalWorkspace
}) {
  const { activePaneId, clearPaneAttention, flushSnapshot, focusPane } = workspace

  const [exitPrompt, setExitPrompt] = useState<{ ticket: Confirmation; error?: string } | null>(
    null
  )

  const panes = useRef(workspace.panes)
  panes.current = workspace.panes
  const prevAttentionTotalRef = useRef<number>(0)

  const flushSnapshotRef = useRef(flushSnapshot)
  flushSnapshotRef.current = flushSnapshot
  const [desktopNotifyEnabled, setDesktopNotifyEnabled] = useState(loadDesktopNotifyEnabled)
  useDesktopNotifications(workspace.panes, desktopNotifyEnabled, focusPane, remoteDelivery)
  const handleToggleDesktopNotify = useCallback(() => {
    const next = !desktopNotifyEnabled
    setDesktopNotifyEnabled(next)
    saveDesktopNotifyEnabled(next)
    push('info', next ? '已开启系统通知' : '已关闭系统通知（任务栏与窗格提醒仍保留）')
  }, [desktopNotifyEnabled, push])

  // 注意力雷达窗口级同步：应用处于后台时若有 Agent 待确认或已完成，同步任务栏计数标题与轻量图标高亮；回到前台自动消警
  const needsInputCount = workspace.attentionQueues.needsInputIds.length
  const unverifiedCount = workspace.attentionQueues.unverifiedIds.length
  const doneCount = workspace.attentionQueues.doneIds.length
  const errorCount = workspace.attentionQueues.errorIds.length
  useEffect(() => {
    if (workspace.snapshotError) push('error', workspace.snapshotError)
  }, [workspace.snapshotError, push])

  useEffect(() => {
    const total = needsInputCount + doneCount + errorCount + unverifiedCount
    const prefix =
      needsInputCount > 0
        ? `(${needsInputCount} 待确认) `
        : errorCount > 0
          ? `(${errorCount} 失败) `
          : unverifiedCount > 0
            ? `(${unverifiedCount} 待核对) `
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
  }, [needsInputCount, doneCount, errorCount, unverifiedCount])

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
    // A full layout cache must not prevent independent native saves.
    const saves = await Promise.allSettled([
      Promise.resolve().then(() => flushSnapshotRef.current()),
      Promise.resolve().then(() => flushDocRef.current?.())
    ])
    const failures = saves.flatMap((s) => (s.status === 'rejected' ? [String(s.reason)] : []))
    if (failures.length) throw new Error(failures.join('。'))
  }, [])

  const prepare = useCallback(
    (confirmed?: Confirmation, discard = false) => {
      const describe = (status: ExitStatus) => {
        const open = Object.values(panes.current).filter((p) => p.status !== 'exited')
        const tasks = open.filter(
          (p) => p.status === 'working' || p.attention === 'needs-input' || p.promptPending
        )
        const linked = open.filter((p) => p.structured)
        const affected = tasks.length ? tasks : linked
        const names = affected
          .slice(0, 3)
          .map((p) => p.customTitle || p.cwd || p.agentKind)
          .join('、')
        if (status.uncertain) return '仍有终端正在启动，或无法确认进程状态。'
        if (tasks.length) return `有 ${tasks.length} 个窗格运行中或等待确认（${names}）。`
        if (linked.length) return `仍有 ${linked.length} 个联动进程保持连接（${names}）。`
        return status.busy ? '仍有终端子进程运行。' : ''
      }
      return prepareExit(flushBeforeExit, describe, confirmed, discard)
    },
    [flushBeforeExit]
  )

  const closeWorkspace = useCallback(
    async (prompt?: { ticket: Confirmation; error?: string }) => {
      if (exitInProgress()) return
      setExitPrompt(null)
      try {
        const ticket = await prepare(prompt?.ticket, !!prompt?.error)
        if (ticket) {
          setExitPrompt({ ticket })
          return
        }
        try {
          // Native RunEvent::Exit owns process cleanup, after the close succeeds.
          await getCurrentWindow().destroy()
        } catch (error) {
          await releaseExit()
          throw error
        }
      } catch (error) {
        if (error instanceof SaveFailure)
          setExitPrompt({ ticket: error.ticket, error: error.message })
        else push('error', '退出已取消，' + String(error))
      }
    },
    [prepare, push]
  )

  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let disposed = false
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        event.preventDefault()
        if (!disposed) await closeWorkspace()
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => push('error', '未能启用退出保护，请先保存文档与待办'))
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeWorkspace, push])

  return {
    exitPrompt,
    setExitPrompt,
    closeWorkspace,
    desktopNotifyEnabled,
    handleToggleDesktopNotify,
    prepare
  }
}
