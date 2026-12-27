import type { AgentSession } from '../../feishu/agentSession'
import { TerminalDraft } from './terminalDraft'
import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind, TerminalPaneModel } from '@shared/types'
import type { LivePaneRef } from './paneTypes'

// Per PTY incarnation. All terminal event sources share the same turn counters and timers.
export class TerminalActivity {
  agent?: AgentSession
  disposed = false
  spawned = false
  phase: 'starting' | 'running' | 'exited' | 'failed' = 'starting'

  bindingEpoch = 0

  oscOwnedStatus = false
  outputIdleTimer: ReturnType<typeof setTimeout> | null = null
  promptCheckTimer: ReturnType<typeof setTimeout> | null = null
  titleRestTimer: ReturnType<typeof setTimeout> | null = null
  macCwdTimer: ReturnType<typeof setTimeout> | null = null

  lastActivityAt = Date.now()
  lastUserInputAt = 0
  readonly draft = new TerminalDraft()
  lastUserKeyAt = 0
  lastTurnArmedAt = 0
  doneSettledAt = 0
  turnSeq = 0
  fallbackTurnArmed = false
  atShellPrompt: boolean

  bootedAt = 0
  /**
   * CLI 通过 OSC 7501 直接报告状态时，标题动画与输出静默推断全部让位（不再设 90s 过期，
   * 防止 Codex 空闲 90s 后退回输出推断导致失焦/缩放重绘误报重复完成通知）。
   * 仅在 `clear`、外层 Shell 提示符（OSC 9;9 / OSC 7）、进程退出或其他引擎 OSC 标题接管时释放。
   */
  programStatusOwned = false
  programStatusAgent: PaneAgentKind | null = null

  recentOutputTail = ''

  constructor(private readonly latestRef: LivePaneRef) {
    this.atShellPrompt =
      latestRef.current.pane.agentKind === 'shell' && !latestRef.current.pane.boundSessionId
  }

  releaseProgramStatus() {
    this.programStatusOwned = false
    this.programStatusAgent = null
  }

  advanceTurn(now = Date.now(), armFallback = false) {
    this.turnSeq += 1
    this.lastTurnArmedAt = now
    this.draft.reset()
    this.doneSettledAt = 0
    this.recentOutputTail = ''
    if (this.promptCheckTimer) {
      clearTimeout(this.promptCheckTimer)
      this.promptCheckTimer = null
    }
    if (this.titleRestTimer) {
      clearTimeout(this.titleRestTimer)
      this.titleRestTimer = null
    }
    if (armFallback) this.fallbackTurnArmed = true
  }

  maybeArmTurnOnProtocolWork() {
    const curr = this.latestRef.current.pane
    const settledAll =
      this.turnSeq === 0 ||
      (curr.settledDoneTurnSeq ?? 0) >= this.turnSeq ||
      (curr.settledNeedsInputTurnSeq ?? 0) >= this.turnSeq
    const now = Date.now()
    if (
      settledAll &&
      this.lastUserKeyAt > this.lastTurnArmedAt &&
      now - this.lastUserKeyAt < 4_000
    ) {
      this.advanceTurn(now, false)
    }
  }

  dispose() {
    this.disposed = true
    if (this.macCwdTimer) clearTimeout(this.macCwdTimer)

    if (this.outputIdleTimer) clearTimeout(this.outputIdleTimer)
    if (this.promptCheckTimer) clearTimeout(this.promptCheckTimer)
    if (this.titleRestTimer) clearTimeout(this.titleRestTimer)
  }
}

export interface TerminalEvents {
  term: Terminal
  pane: TerminalPaneModel
  latestRef: LivePaneRef
  activity: TerminalActivity
}
