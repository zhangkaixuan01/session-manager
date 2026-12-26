import { api } from '../../api'
import {
  isAutomaticTerminalReply,
  isPassiveMouseReport,
  isRightButtonMouseReport,
  isUserTurnSubmit
} from '../agentStatus'
import type { TerminalEvents } from './terminalActivity'

export function registerTerminalInput(
  { term, pane, latestRef, activity }: TerminalEvents,
  {
    syncLiveCwd,
    handleCopySelection,
    handleSmartPaste,
    setSearchOpen
  }: {
    syncLiveCwd: (dir: string) => void
    handleCopySelection: () => Promise<boolean>
    handleSmartPaste: () => Promise<void>
    setSearchOpen: (v: boolean) => void
  }
) {
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true
    const mac = latestRef.current.isMac
    const cmdOrCtrl = mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey

    // 已退出的终端按 Enter 原地复活重启，无需关窗格重建
    if (
      latestRef.current.pane.status === 'exited' &&
      ev.key === 'Enter' &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      !ev.shiftKey
    ) {
      ev.preventDefault()
      latestRef.current.onRestartPane(pane.id)
      return false
    }

    if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyK') {
      ev.preventDefault()
      latestRef.current.onOpenQuickPalette()
      return false
    }
    if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyB') {
      ev.preventDefault()
      latestRef.current.onToggleSidebar()
      return false
    }
    if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyF') {
      ev.preventDefault()
      setSearchOpen(true)
      return false
    }
    // 恢复刚关闭的窗格 / 开关左侧离线文档栏：交给窗口级快捷键处理，不写入 PTY
    if (cmdOrCtrl && ev.shiftKey && !ev.altKey && (ev.code === 'KeyT' || ev.code === 'KeyB')) {
      return false
    }
    // 关闭当前窗格：Windows Ctrl+Shift+W / macOS Cmd+W
    if (
      (mac && ev.metaKey && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyW') ||
      (!mac && ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyW')
    ) {
      ev.preventDefault()
      void latestRef.current.requestClosePane()
      return false
    }
    // 纯键盘方向切换相邻分屏焦点：Alt + 方向键（macOS 同时兼容 Cmd+Option+方向键）
    if (
      ev.altKey &&
      !ev.ctrlKey &&
      !ev.shiftKey &&
      (!ev.metaKey || mac) &&
      (ev.key === 'ArrowLeft' ||
        ev.key === 'ArrowRight' ||
        ev.key === 'ArrowUp' ||
        ev.key === 'ArrowDown')
    ) {
      ev.preventDefault()
      const dirMap = {
        ArrowLeft: 'left',
        ArrowRight: 'right',
        ArrowUp: 'up',
        ArrowDown: 'down'
      } as const
      latestRef.current.onFocusDirection(dirMap[ev.key])
      return false
    }
    // 一键跳转到待确认 / 已完成的后台窗格：Alt+U（macOS Cmd+Shift+U 或 Option+U）
    if (
      (!mac && ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyU') ||
      (mac && ((ev.metaKey && ev.shiftKey) || (ev.altKey && !ev.metaKey)) && ev.code === 'KeyU')
    ) {
      ev.preventDefault()
      latestRef.current.onJumpAttention()
      return false
    }
    if (ev.key === 'F2' || (mac && ev.metaKey && ev.shiftKey && ev.code === 'KeyR')) {
      ev.preventDefault()
      latestRef.current.startInlineRename()
      return false
    }
    // Split Right: Cmd+D on Mac, Alt+Shift+D or Ctrl+Shift+D on Windows
    if (
      (mac && ev.metaKey && !ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
      (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyD')
    ) {
      ev.preventDefault()
      latestRef.current.onSplit(latestRef.current.pane.id, 'horizontal', 'shell')
      return false
    }
    // Split Down: Cmd+Shift+D on Mac, Alt+Shift+E or Ctrl+Shift+E on Windows
    if (
      (mac && ev.metaKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
      (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyE')
    ) {
      ev.preventDefault()
      latestRef.current.onSplit(latestRef.current.pane.id, 'vertical', 'shell')
      return false
    }
    // Maximize / Restore
    if (
      (mac && ev.metaKey && ev.shiftKey && ev.key === 'Enter') ||
      (!mac && ev.altKey && ev.shiftKey && ev.code === 'KeyZ')
    ) {
      ev.preventDefault()
      latestRef.current.onToggleZoom(latestRef.current.pane.id)
      return false
    }
    // Copy handling
    if (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyC') {
      if (term.hasSelection()) {
        ev.preventDefault()
        void handleCopySelection()
        return false
      }
      return true
    }
    if (!mac && ev.ctrlKey && !ev.altKey && ev.code === 'KeyC') {
      if (ev.shiftKey || term.hasSelection()) {
        ev.preventDefault()
        void handleCopySelection()
        return false
      }
      return true // Send \x03 SIGINT when nothing is selected
    }
    // Smart Paste (Text + Screenshot Image)
    if (
      (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyV') ||
      (!mac && ev.ctrlKey && !ev.altKey && ev.code === 'KeyV')
    ) {
      ev.preventDefault()
      void handleSmartPaste()
      return false
    }
    return true
  })

  const dataSub = term.onData((input) => {
    if (activity.phase !== 'running' || activity.disposed) return
    // 兜底：丢弃仍可能漏过来的右键鼠标上报（右键只用于菜单，不写入 PTY）
    if (isRightButtonMouseReport(input)) return
    const activeUserAction = !isAutomaticTerminalReply(input) && !isPassiveMouseReport(input)
    if (activity.agent) {
      if (activeUserAction) activity.agent.input(input)
      return
    }
    if (activeUserAction) {
      const now = Date.now()
      activity.lastActivityAt = now
      activity.lastUserInputAt = now
      activity.lastUserKeyAt = now
      const curr = latestRef.current.pane
      const wasNeedsInput =
        curr.attention === 'needs-input' ||
        (activity.turnSeq > 0 && (curr.settledNeedsInputTurnSeq ?? 0) >= activity.turnSeq)
      // Claude 的 Shift+Tab 切换权限模式。保留本机操作时间和已有草稿，不凭空创建草稿。
      const switchingMode =
        input === '\x1b[Z' && curr.agentKind === 'claude' && curr.status === 'idle' && !wasNeedsInput
      if (!switchingMode) activity.hasLocalDraft = true
      let submitted = false
      if (isUserTurnSubmit(input, wasNeedsInput)) {
        if (activity.atShellPrompt) {
          // 外层 Shell 提示符下的首条回车（无论是普通 Shell 命令还是启动 claude/codex 交互界面）不记作一轮 Agent 任务
          activity.atShellPrompt = false
        } else {
          activity.advanceTurn(now, true)
          submitted = true
        }
      }
      if (curr.attention || curr.unreadDone || submitted) {
        latestRef.current.onStatusChange(
          pane.id,
          curr.status,
          null,
          false,
          curr.attention || curr.unreadDone ? 'ack' : undefined,
          activity.turnSeq
        )
      }
    }
    void api.ptyWrite(pane.id, input).catch((err) => {
      if (!activity.disposed) latestRef.current.onToast('error', String(err))
    })
    if (
      latestRef.current.isMac &&
      latestRef.current.pane.agentKind === 'shell' &&
      (input.includes('\r') || input.includes('\n'))
    ) {
      if (activity.macCwdTimer) clearTimeout(activity.macCwdTimer)
      activity.macCwdTimer = setTimeout(() => {
        activity.macCwdTimer = null
        if (activity.disposed) return
        void api
          .ptyPollCwd(pane.id)
          .then((liveDir) => {
            if (!activity.disposed && liveDir) syncLiveCwd(liveDir)
          })
          .catch(() => {})
      }, 120)
    }
  })

  return dataSub
}
