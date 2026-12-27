import { handlePaneShortcut } from './paneShortcuts'
import { api } from '../../api'
import {
  isAutomaticTerminalReply,
  isCursorNavigation,
  isEnterKey,
  isMouseReport,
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
    if (handlePaneShortcut(ev, latestRef.current)) return false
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

  const parsed = term.onWriteParsed(() => activity.draft.parsed())
  const data = term.onData((input) => {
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
      const curr = latestRef.current.pane
      const wasNeedsInput =
        curr.attention === 'needs-input' ||
        ((curr.settledDoneTurnSeq ?? 0) < activity.turnSeq &&
          (curr.settledNeedsInputTurnSeq ?? 0) >= activity.turnSeq)
      const inAgent = curr.agentKind !== 'shell' && !activity.atShellPrompt
      const navigating = isCursorNavigation(input)
      // Moving a selection doesn't answer the question. Preserve the pending
      // card, but invalidate it as soon as a local decision might have been made.
      if (!navigating) activity.decisionEpoch++
      // Escape and mode switches preserve any existing draft.
      const controlKey = inAgent && (input === '\x1b' || input === '\x1b[Z')
      let submitted = false
      if (wasNeedsInput) {
        // Keep both the approval and its result on the original turn. A
        // working/resume signal, not keyboard navigation, clears the badge.
        if (isEnterKey(input) || input === '\x1b' || input === '\x03' || /^[yn\d]$/i.test(input)) {
          activity.recentOutputTail = ''
          activity.fallbackTurnArmed = true
        }
      } else if (isUserTurnSubmit(input)) {
        activity.lastUserKeyAt = now
        // Forward an empty Enter without waiting for a non-existent completion.
        // A real working signal can still arm a turn for an interactive action.
        const reportsWork = activity.programStatusOwned || activity.oscOwnedStatus
        const deferEnter =
          inAgent &&
          isEnterKey(input) &&
          (reportsWork || term.modes.bracketedPasteMode || curr.shellLabel === 'AI') &&
          !activity.draft.shouldArmOnEnter(term, curr.agentKind, reportsWork)
        if (activity.atShellPrompt) {
          // 外层 Shell 提示符下的首条回车（无论是普通 Shell 命令还是启动 claude/codex 交互界面）不记作一轮 Agent 任务
          activity.atShellPrompt = false
        } else if (!deferEnter) {
          activity.advanceTurn(now, true)
          submitted = true
        }
      } else if (!controlKey && !isMouseReport(input)) {
        activity.draft.record(input, term, curr.agentKind)
      }
      if (!wasNeedsInput && (curr.attention || curr.unreadDone || submitted)) {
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
  return {
    dispose() {
      data.dispose()
      parsed.dispose()
    }
  }
}
