import { cleanDirectory } from '../../utils'
import { api } from '../../api'
import {
  classifyOsc9,
  classifyTerminalTitle,
  detectNeedsInputPrompt,
  notificationNeedsInput,
  parseOsc777Notify,
  parseProgramStatus
} from '../agentStatus'
import type { TerminalEvents } from './terminalActivity'

export function registerTerminalSignals(
  { term, pane, latestRef, activity }: TerminalEvents,
  gitRefreshRef: React.RefObject<() => void>
) {
  const syncLiveCwd = (rawDir: string) => {
    const cleaned = cleanDirectory(rawDir)
    if (!cleaned || cleaned === latestRef.current.pane.cwd) return
    void api.ptySyncCwd(pane.id, cleaned).catch(() => {})
    latestRef.current.onCwdChanged(pane.id, cleaned)
  }

  /** CLI 原生通知信号（OSC 9 / OSC 777 / BEL）→ 注意力雷达；纯 Shell 窗格与 OSC 7501 接管时忽略 */
  const handleNativeNotification = (message: string) => {
    const curr = latestRef.current.pane
    if (activity.disposed || activity.programStatusOwned || activity.atShellPrompt) return
    if (curr.agentKind === 'shell' && !curr.boundSessionId) return
    if (activity.outputIdleTimer) {
      clearTimeout(activity.outputIdleTimer)
      activity.outputIdleTimer = null
    }
    const needsInput = notificationNeedsInput(message, activity.recentOutputTail)
    if (!needsInput && activity.turnSeq > 0 && activity.doneSettledAt === 0) {
      activity.doneSettledAt = Date.now()
    }
    latestRef.current.onStatusChange(
      pane.id,
      'idle',
      null,
      needsInput,
      needsInput ? undefined : 'done',
      activity.turnSeq
    )
  }

  const handleOuterShellPrompt = (dir: string) => {
    syncLiveCwd(dir)
    const epoch = ++activity.bindingEpoch
    const current = latestRef.current.pane
    if (current.agentKind === 'shell' && !current.boundSessionId) {
      resetShell()
      return
    }
    // A dedicated AI process exits instead of returning to an outer shell.
    if (current.shellLabel === 'AI') return
    // An agent may publish its own OSC 7 cwd. It is still bound while its process is alive.
    void api
      .ptyInspect(pane.id)
      .then((info) => {
        if (
          !activity.disposed &&
          epoch === activity.bindingEpoch &&
          info.alive &&
          !info.hasRunningChildren
        )
          resetShell()
      })
      .catch(() => {})
  }
  const resetShell = () => {
    activity.releaseProgramStatus()
    activity.oscOwnedStatus = false
    activity.atShellPrompt = true
    activity.fallbackTurnArmed = false
    if (activity.outputIdleTimer) {
      clearTimeout(activity.outputIdleTimer)
      activity.outputIdleTimer = null
    }
    if (activity.promptCheckTimer) {
      clearTimeout(activity.promptCheckTimer)
      activity.promptCheckTimer = null
    }
    if (activity.titleRestTimer) {
      clearTimeout(activity.titleRestTimer)
      activity.titleRestTimer = null
    }
    activity.bindingEpoch++
    const curr = latestRef.current.pane
    if (
      curr.status !== 'exited' &&
      (curr.agentKind !== 'shell' ||
        curr.boundSessionId ||
        curr.status === 'working' ||
        curr.attention)
    ) {
      latestRef.current.onStatusChange(pane.id, 'idle', null, false, 'shell', activity.turnSeq)
    }
    gitRefreshRef.current()
  }

  // Windows Terminal OSC 9;9;<cwd> 实时目录跟踪；其余 OSC 9;<文本> 是 CLI 发出的桌面通知
  const osc9Sub = term.parser.registerOscHandler(9, (data) => {
    const parsed = classifyOsc9(data)
    if (!parsed) return false
    if (parsed.kind === 'cwd') {
      // 外层 Shell 提示符出现 → 前台 CLI 已退出，释放所有协议接管并复位运行态
      handleOuterShellPrompt(parsed.dir)
    } else if (parsed.kind === 'notify') {
      handleNativeNotification(parsed.message)
    }
    return true
  })

  // OSC 777;notify;<title>;<body>（rxvt / Ghostty 系桌面通知）
  const osc777Sub = term.parser.registerOscHandler(777, (data) => {
    const message = parseOsc777Notify(data)
    if (message === null) return false
    handleNativeNotification(message)
    return true
  })

  // OSC 7501 Program Status Protocol：Codex 0.163+ 等 CLI 直接报告自身状态。
  // 只被动解析，不回应 `?` 探针：回应后 Claude 会停止在标题里输出状态符号。
  const osc7501Sub = term.parser.registerOscHandler(7501, (data) => {
    const report = parseProgramStatus(data)
    if (!report) return true
    if (report.state === 'clear') {
      activity.releaseProgramStatus()
      return true
    }
    activity.programStatusOwned = true
    activity.atShellPrompt = false
    if (report.agent) activity.programStatusAgent = report.agent
    activity.fallbackTurnArmed = false
    if (activity.outputIdleTimer) {
      clearTimeout(activity.outputIdleTimer)
      activity.outputIdleTimer = null
    }
    if (activity.promptCheckTimer) {
      clearTimeout(activity.promptCheckTimer)
      activity.promptCheckTimer = null
    }
    if (activity.titleRestTimer) {
      clearTimeout(activity.titleRestTimer)
      activity.titleRestTimer = null
    }
    const agent = report.agent ?? null
    if (report.state === 'working') {
      activity.maybeArmTurnOnProtocolWork()
      latestRef.current.onStatusChange(
        pane.id,
        'working',
        agent,
        false,
        undefined,
        activity.turnSeq
      )
    } else if (report.state === 'blocked') {
      latestRef.current.onStatusChange(pane.id, 'idle', agent, true, undefined, activity.turnSeq)
    } else if (report.state === 'done' || report.state === 'error') {
      if (activity.turnSeq > 0 && activity.doneSettledAt === 0) activity.doneSettledAt = Date.now()
      latestRef.current.onStatusChange(
        pane.id,
        'idle',
        agent,
        false,
        report.state,
        activity.turnSeq
      )
    } else {
      if (
        activity.turnSeq > 0 &&
        activity.doneSettledAt === 0 &&
        latestRef.current.pane.status === 'working'
      ) {
        activity.doneSettledAt = Date.now()
      }
      latestRef.current.onStatusChange(pane.id, 'idle', agent, false, undefined, activity.turnSeq)
    }
    return true
  })

  // BEL：CLI 等待审批或结束一轮时的响铃。启动 800ms 内、用户按键后 250ms 内的响铃
  // （退格到头、Tab 补全失败等本地 Shell 响铃）一律忽略。
  const bellSub = term.onBell(() => {
    const now = Date.now()
    if (!activity.spawned || now - activity.bootedAt < 800 || now - activity.lastUserInputAt < 250)
      return
    handleNativeNotification('')
  })

  // Unix / macOS OSC 7;file://host/path 实时目录跟踪
  const osc7Sub = term.parser.registerOscHandler(7, (data) => {
    try {
      const u = new URL(data.trim())
      if (u.protocol === 'file:') {
        let p = decodeURIComponent(u.pathname)
        if (!latestRef.current.isMac && /^\/[a-zA-Z]:/.test(p)) {
          p = p.slice(1).replace(/\//g, '\\')
        }
        if (p) {
          handleOuterShellPrompt(p)
        }
        return true
      }
    } catch {
      // ignore malformed OSC 7
    }
    return false
  })

  const titleSub = term.onTitleChange((oscTitle) => {
    if (activity.disposed) return
    const { status, detectedAgent, forceNeedsInput } = classifyTerminalTitle(oscTitle)
    if (
      activity.programStatusOwned &&
      status !== null &&
      detectedAgent &&
      activity.programStatusAgent &&
      detectedAgent !== activity.programStatusAgent
    ) {
      activity.releaseProgramStatus()
    }
    if (status !== null && !activity.programStatusOwned) {
      activity.oscOwnedStatus = true
      activity.atShellPrompt = false
      activity.fallbackTurnArmed = false
      if (activity.outputIdleTimer) {
        clearTimeout(activity.outputIdleTimer)
        activity.outputIdleTimer = null
      }
      if (activity.titleRestTimer) {
        clearTimeout(activity.titleRestTimer)
        activity.titleRestTimer = null
      }
      if (status === 'working') {
        activity.maybeArmTurnOnProtocolWork()
        latestRef.current.onStatusChange(
          pane.id,
          'working',
          detectedAgent,
          false,
          undefined,
          activity.turnSeq
        )
      } else {
        const needsInput =
          Boolean(forceNeedsInput) || detectNeedsInputPrompt(activity.recentOutputTail)
        if (
          !needsInput &&
          activity.turnSeq > 0 &&
          activity.doneSettledAt === 0 &&
          latestRef.current.pane.status === 'working'
        ) {
          activity.doneSettledAt = Date.now()
        }
        latestRef.current.onStatusChange(
          pane.id,
          'idle',
          detectedAgent,
          needsInput,
          undefined,
          activity.turnSeq
        )
      }
    } else {
      if (detectedAgent) {
        latestRef.current.onStatusChange(
          pane.id,
          latestRef.current.pane.status,
          detectedAgent,
          false,
          undefined,
          activity.turnSeq
        )
      }
      // Codex 等在转圈结束后会把标题恢复成纯目录名或 `Codex`（无 ✳/◇ 空闲符号）：
      // 若 1.5s 内未收到下一帧 80ms 转圈标题，则确认本轮已结束并结算为空闲。
      if (
        activity.oscOwnedStatus &&
        !activity.programStatusOwned &&
        !activity.atShellPrompt &&
        latestRef.current.pane.status === 'working'
      ) {
        if (activity.titleRestTimer) clearTimeout(activity.titleRestTimer)
        activity.titleRestTimer = setTimeout(() => {
          activity.titleRestTimer = null
          if (
            activity.disposed ||
            activity.programStatusOwned ||
            activity.atShellPrompt ||
            latestRef.current.pane.status !== 'working'
          ) {
            return
          }
          const needsInput = detectNeedsInputPrompt(activity.recentOutputTail)
          if (!needsInput && activity.turnSeq > 0 && activity.doneSettledAt === 0) {
            activity.doneSettledAt = Date.now()
          }
          latestRef.current.onStatusChange(
            pane.id,
            'idle',
            null,
            needsInput,
            undefined,
            activity.turnSeq
          )
        }, 1500)
      }
    }
  })
  return {
    syncLiveCwd,
    dispose() {
      osc9Sub.dispose()
      osc7Sub.dispose()
      osc777Sub.dispose()
      osc7501Sub.dispose()
      bellSub.dispose()

      titleSub.dispose()
    }
  }
}
