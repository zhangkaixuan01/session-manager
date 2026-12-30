import type {
  PaneAgentKind,
  PaneAttentionKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  TerminalPaneModel
} from '@shared/types'

export type NotifyKind = 'error' | 'needs-input' | 'done'
export interface PendingNotice {
  paneId: string
  incarnation: number
  seq: number
  kind: NotifyKind
  blockSeq?: number
}
export interface DesktopNotice {
  paneId: string
  title: string
  body: string
}

const ENGINE_LABEL: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  shell: '终端'
}

export function attentionOf(p: TerminalPaneModel): NotifyKind | null {
  if (p.attention === 'error') return 'error'
  if (p.attention === 'needs-input') return 'needs-input'
  // Unknown and confirmed results share one delivery slot. A late confirmation
  // may update the label but must never send a second completion alert.
  if (p.attention === 'done' || p.attention === 'unverified' || p.unreadDone) return 'done'
  return null
}

function baseName(dir: string): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? dir
}

function paneLabel(p: TerminalPaneModel): string {
  return p.customTitle?.trim() || baseName(p.cwd) || '终端'
}

/**
 * 纯函数状态机：按用户交互轮次（`turnSeq`）收敛窗格状态与注意力提醒。
 * - `turnSeq === 0`（冷启动恢复或尚未提交过任何指令）绝不误报「已完成」；
 * - 同一轮可以多次等待审批，每个独立阻塞及最终结果只通知一次；
 * - 当前轮次已处于「待确认」且尚未恢复 `working` 时，后续空闲响铃不会将其降级覆盖为「已完成」。
 */
export function reducePaneStatus(
  target: TerminalPaneModel,
  args: {
    nextStatus: PaneRuntimeStatus
    detectedAgent?: PaneAgentKind | null
    needsInputHint?: boolean
    signal?: PaneStatusSignal
    turnSeq?: number
    isPaneBackground: boolean
  }
): TerminalPaneModel {
  const {
    nextStatus,
    detectedAgent,
    needsInputHint = false,
    signal,
    turnSeq,
    isPaneBackground
  } = args
  const becameIdleAfterWork = target.status === 'working' && nextStatus === 'idle'

  const seq = turnSeq ?? target.turnSeq ?? 0
  // Restart creates a new incarnation. No late callback may revive an exited one.
  if (target.status === 'exited' || seq < (target.turnSeq ?? 0)) return target
  let outcome = seq === target.turnSeq ? target.turnOutcome : undefined
  let settledDone = target.settledDoneTurnSeq ?? 0
  let settledNeedsInput = target.settledNeedsInputTurnSeq ?? 0
  let nextAttention: PaneAttentionKind = target.attention ?? null
  let blockSeq = seq === target.turnSeq ? (target.blockSeq ?? 0) : 0
  let quietBlock = !!target.quietBlock

  // A live Claude request can arrive on either side of the terminal's idle
  // signal. Keep the same turn and ignore redraws until its last request closes.
  const promptPending = signal === 'prompt'
  if (promptPending || signal === 'resume') {
    if (!seq || target.turnSeq !== seq) return target
    if (!promptPending && !target.promptPending) return target
    settledDone = Math.min(settledDone, seq - 1)
    outcome = undefined
    settledNeedsInput = promptPending ? seq : seq - 1
    nextAttention = promptPending ? 'needs-input' : null
  } else if (signal === 'ack') {
    // 用户已在该终端输入：视为已处理当前提醒
    nextAttention = null
  } else if (signal === 'shell' || signal === 'recovered' || signal === 'cancelled') {
    nextAttention = null
    settledDone = seq
    outcome = signal === 'cancelled' ? 'cancelled' : 'unknown'
  } else if (signal === 'error') {
    if (seq > 0 && outcome !== 'failed' && outcome !== 'cancelled') {
      settledDone = seq
      outcome = 'failed'
      nextAttention = isPaneBackground ? 'error' : null
    }
  } else if (nextStatus === 'exited') {
    nextAttention = null
    outcome ??= 'unknown'
  } else if (target.promptPending && seq === target.turnSeq) {
    return target
  } else if (needsInputHint) {
    if (seq > 0 && settledNeedsInput < seq && outcome !== 'failed' && outcome !== 'cancelled') {
      // A prompt can be recognized immediately after a provisional idle.
      settledDone = Math.min(settledDone, seq - 1)
      outcome = undefined
      settledNeedsInput = seq
      nextAttention = 'needs-input'
    }
  } else if (nextStatus === 'working') {
    if (seq > settledDone) nextAttention = null
  } else if (signal === 'done' || signal === 'quiet' || becameIdleAfterWork) {
    const blockedWithoutResume = signal !== 'done' && nextAttention === 'needs-input'
    if (!blockedWithoutResume && seq > 0 && settledDone < seq) {
      settledDone = seq
      // A return to idle is enough to refresh the UI. It does not prove
      // success until the CLI confirms completion or a reply is matched.
      outcome = signal === 'done' ? 'done' : 'unknown'
      nextAttention = isPaneBackground ? (outcome === 'done' ? 'done' : 'unverified') : null
    } else if (signal === 'done' && outcome === 'unknown' && !blockedWithoutResume) {
      outcome = 'done'
      if (nextAttention === 'unverified') nextAttention = 'done'
    }
  }

  if (nextAttention === 'needs-input') {
    if (target.attention !== 'needs-input' || target.turnSeq !== seq) {
      blockSeq++
      quietBlock = !isPaneBackground
    }
  } else {
    quietBlock = false
    if (seq && settledNeedsInput === seq) settledNeedsInput = seq - 1
  }

  const nextUnread = nextAttention !== null
  const nextAgent =
    signal === 'shell'
      ? 'shell'
      : detectedAgent && target.agentKind === 'shell'
        ? detectedAgent
        : target.agentKind

  if (
    signal !== 'shell' &&
    target.status === nextStatus &&
    !!target.promptPending === promptPending &&
    target.unreadDone === nextUnread &&
    (target.attention ?? null) === nextAttention &&
    target.agentKind === nextAgent &&
    target.turnOutcome === outcome &&
    (target.turnSeq ?? 0) === seq &&
    (target.settledDoneTurnSeq ?? 0) === settledDone &&
    (target.settledNeedsInputTurnSeq ?? 0) === settledNeedsInput
  ) {
    return target
  }

  return {
    ...target,
    ...(signal === 'shell'
      ? {
          launchKind: 'shell' as const,
          detectionPaused: false,
          boundSessionId: null,
          boundProviderId: null,
          boundSourcePath: null,
          customTitle: target.boundSessionId ? null : target.customTitle
        }
      : {}),
    status: nextStatus,
    promptPending,
    attention: nextAttention,
    unreadDone: nextUnread,
    agentKind: nextAgent,
    turnSeq: seq,
    turnOutcome: outcome,
    blockSeq,
    quietBlock,
    settledDoneTurnSeq: settledDone,
    settledNeedsInputTurnSeq: settledNeedsInput
  }
}

// A React state update may run after an acknowledgement, rebind or restart.
// Direct Claude events can prove a result even before a history file binds.
export type TurnEvidence = 'history' | 'claudeStop' | 'claudeFailure'
export function confirmMatchedTurn(
  target: TerminalPaneModel,
  match: TerminalPaneModel,
  evidence: TurnEvidence = 'history'
) {
  if (
    !match.turnSeq ||
    (evidence === 'history'
      ? !match.boundSessionId || !match.boundSourcePath
      : match.agentKind !== 'claude') ||
    target.id !== match.id ||
    target.incarnation !== match.incarnation ||
    target.cwd !== match.cwd ||
    target.agentKind !== match.agentKind ||
    target.boundSessionId !== match.boundSessionId ||
    target.boundProviderId !== match.boundProviderId ||
    target.boundSourcePath !== match.boundSourcePath ||
    target.turnSeq !== match.turnSeq ||
    target.settledDoneTurnSeq !== match.turnSeq ||
    target.blockSeq !== match.blockSeq ||
    target.structured ||
    target.promptPending ||
    target.status !== 'idle' ||
    target.turnOutcome !== 'unknown' ||
    (target.attention && target.attention !== 'unverified')
  ) return target
  return reducePaneStatus(target, {
    nextStatus: 'idle',
    signal: evidence === 'claudeFailure' ? 'error' : 'done',
    turnSeq: match.turnSeq,
    isPaneBackground: target.attention === 'unverified'
  })
}

function noticeDedupeKey(pane: TerminalPaneModel, kind: NotifyKind): string {
  return `${pane.id}:${pane.incarnation}:${pane.turnSeq ?? 0}:${kind}:${kind === 'needs-input' ? (pane.blockSeq ?? 0) : 0}`
}

/**
 * 一次阻塞或最终结果只发一次通知。重新打开同一轮的新问题时，旧通知失效。
 */
export function collectTurnNotices(
  panes: Record<string, TerminalPaneModel>,
  notifiedKeys: Set<string>,
  initialized: boolean
): PendingNotice[] {
  for (const key of notifiedKeys) {
    const [id, incarnation, seq, kind, block] = key.split(':')
    const live = panes[id]
    if (
      !live ||
      live.incarnation !== Number(incarnation) ||
      live.turnSeq !== Number(seq) ||
      (kind === 'needs-input' && Number(block) !== (live.blockSeq ?? 0))
    ) {
      notifiedKeys.delete(key)
    }
  }

  if (!initialized) {
    for (const pane of Object.values(panes)) {
      const kind = attentionOf(pane)
      if (kind && (pane.turnSeq ?? 0) > 0) {
        notifiedKeys.add(noticeDedupeKey(pane, kind))
      }
    }
    return []
  }

  const out: PendingNotice[] = []
  for (const [id, pane] of Object.entries(panes)) {
    const kind = attentionOf(pane)
    const seq = pane.turnSeq ?? 0
    if (!kind || seq <= 0 || (kind === 'needs-input' && pane.quietBlock)) continue
    const key = noticeDedupeKey(pane, kind)
    if (notifiedKeys.has(key)) continue
    notifiedKeys.add(key)
    out.push({
      paneId: id,
      incarnation: pane.incarnation,
      seq,
      kind,
      ...(kind === 'needs-input' ? { blockSeq: pane.blockSeq } : {})
    })
  }
  return out
}

/** 纯函数：把合并窗口内的一批提醒整理成一条系统通知 */
export function buildDesktopNotice(
  notices: PendingNotice[],
  panes: Record<string, TerminalPaneModel>
): DesktopNotice | null {
  const byPane = new Map<string, NotifyKind>()
  for (const n of notices) {
    const pane = panes[n.paneId]
    // 合并窗口内用户已处理（或窗格已关闭）的提醒直接丢弃
    if (
      !pane ||
      pane.incarnation !== n.incarnation ||
      pane.turnSeq !== n.seq ||
      (n.kind === 'needs-input' && (pane.blockSeq !== n.blockSeq || pane.quietBlock)) ||
      attentionOf(pane) !== n.kind
    )
      continue
    if (byPane.get(n.paneId) === 'needs-input') continue
    byPane.set(n.paneId, n.kind)
  }
  if (byPane.size === 0) return null
  const entries = [...byPane.entries()]
  const needsInput = entries.filter(([, k]) => k === 'needs-input').map(([id]) => id)
  const results = entries.filter(([, k]) => k === 'done').map(([id]) => id)
  const unverified = results.filter((id) => panes[id].turnOutcome === 'unknown')
  const done = results.filter((id) => panes[id].turnOutcome !== 'unknown')
  const errors = entries.filter(([, k]) => k === 'error').map(([id]) => id)
  const target = needsInput[0] ?? errors[0] ?? unverified[0] ?? done[0]
  if (entries.length === 1) {
    const pane = panes[target]
    const engine = ENGINE_LABEL[pane.agentKind] ?? '终端'
    return {
      paneId: target,
      title:
        byPane.get(target) === 'needs-input'
          ? `⏳ ${paneLabel(pane)} 等你确认`
          : byPane.get(target) === 'error'
            ? `❌ ${paneLabel(pane)} 执行失败`
            : unverified.length
              ? `${paneLabel(pane)} 已空闲，结果待核对`
              : `✅ ${paneLabel(pane)} 已完成`,
      body: `${engine} · ${baseName(pane.cwd)}`
    }
  }
  const names = (ids: string[]) => ids.map((id) => paneLabel(panes[id])).join('、')
  const parts: string[] = []
  if (needsInput.length > 0) parts.push(`待确认：${names(needsInput)}`)
  if (errors.length) parts.push(`失败：${names(errors)}`)
  if (unverified.length) parts.push(`结果待核对：${names(unverified)}`)
  if (done.length > 0) parts.push(`已完成：${names(done)}`)
  return {
    paneId: target,
    title: `🔔 ${entries.length} 个终端需要处理`,
    body: parts.join('　')
  }
}
