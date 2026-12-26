import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api, isTauriRuntime } from '../api'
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

  const [exitPrompt, setExitPrompt] = useState<'busy' | { error: string } | null>(null)

  const allowForceExitRef = useRef<boolean>(false)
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

  const handleSetForceExitForUpdate = useCallback(
    async (allow: boolean) => {
      if (allow) await flushBeforeExit()
      allowForceExitRef.current = allow
    },
    [flushBeforeExit]
  )

  return {
    exitPrompt,
    setExitPrompt,
    allowForceExitRef,
    desktopNotifyEnabled,
    handleToggleDesktopNotify,
    flushBeforeExit,
    handleSetForceExitForUpdate
  }
}
