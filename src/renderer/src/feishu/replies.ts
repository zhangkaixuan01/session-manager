import type { TerminalPaneModel as Pane, TodoItem } from '@shared/types'
import { api } from '../api'
import { type Card, message, short } from './cards'
import { DeliveryAttempt } from './deliveryAttempt'
import { publishPaneInfo } from './paneInfo'
import { readableReply } from './richReply'
import {
  ReplyHistory,
  splitReply,
  wholeAnswer,
  type Notice,
  type Notify,
  type Outcome,
  type Post,
  type TaskInfo
} from './replyHistory'
export type { TaskInfo } from './replyHistory'
import type { PromptInbox } from './prompts'
import { needsAttention } from './terminal'
import { REPLY_GRACE_MS, type TurnDelivery } from './noticeDelivery'
import type { TurnEvidence } from '../terminal/desktopNotice'

export type Reaction = 'working' | 'done' | 'attention' | 'failed'
export type ReactTo = (receipt: string, status: Reaction) => Promise<void>
// Resolve at display time. The user may have switched sessions while a task
// was running, or between steps of a multiple-choice question.
export type SessionIdentity = (origin?: Pane) => { source: string; destination: string }

// Serialize status updates for each original message, independently of sending
// input or returning results. A slow reaction must never retry a terminal task.
export class Feedback {
  private pending = new Map<string, Promise<void>>()
  constructor(private send: ReactTo) {}
  set(receipt: string | undefined, state: Reaction) {
    if (!receipt) return
    const task = (this.pending.get(receipt) ?? Promise.resolve())
      .then(() => this.send(receipt, state))
      .catch(() => {})
      .finally(() => {
        if (this.pending.get(receipt) === task) this.pending.delete(receipt)
      })
    this.pending.set(receipt, task)
  }
}
export type Turn = {
  id?: string
  inbox: PromptInbox
  delivery: TurnDelivery
  receipt?: string
  pane: Pane
  text: string
  inputText?: string
  seq: number
  identity: SessionIdentity
  sent: number
  todo?: TodoItem
  prompted?: boolean
  warned?: boolean
  blockedAt?: number
  blockSeq?: number
  settled?: number
}

export type Address = Pick<Pane, 'id' | 'incarnation' | 'cwd' | 'agentKind' | 'boundSessionId'>
export function samePane(a: Address, b: Pane | undefined): b is Pane {
  return (
    !!b &&
    a.id === b.id &&
    a.incarnation === b.incarnation &&
    a.cwd === b.cwd &&
    a.agentKind === b.agentKind &&
    (!a.boundSessionId || a.boundSessionId === b.boundSessionId)
  )
}

const normalizeInput = (text: string) => text.replace(/\r\n?/g, '\n').trim()

// Do not echo terminal output, command results or the last response from a
// previous turn. Only return a fresh assistant reply to this exact user input.
export async function matchedReply(turn: Turn, pane: Pane) {
  if (
    !pane.boundSourcePath ||
    !pane.boundSessionId ||
    !pane.boundProviderId ||
    pane.boundProviderId !== turn.pane.agentKind
  )
    return null
  try {
    const { messages, warning, truncated } = await api.latestTurn({
      providerId: pane.boundProviderId,
      sessionId: pane.boundSessionId,
      sourcePath: pane.boundSourcePath
    })
    if (warning) return null
    const user = messages.findLastIndex((m) => m.role === 'user')
    const last = messages.at(-1)
    if (user < 0 || !last || last.role !== 'assistant') return null
    const input = messages[user]
    if (
      normalizeInput(input.text) !== normalizeInput(turn.inputText ?? turn.text) ||
      !input.ts ||
      input.ts < turn.sent - 1000 ||
      (last.ts && last.ts < input.ts)
    )
      return null
    return { body: last.text.trim(), truncated }
  } catch {
    return null
  }
}

type Tracked = Turn & { id: string; checking?: boolean; warning?: DeliveryAttempt; readAfter?: number }
const CHECKPOINT = 30 * 60_000

export class Replies {
  private turns = new Map<string, Tracked>()
  private nextId = 0
  private online = true
  private history: ReplyHistory
  constructor(
    private getPane: (id: string) => Pane | undefined,
    private preview: boolean,
    private feedback: Feedback,
    private notify: Notify,
    private post: Post,
    private canShare: (pane: Pane) => boolean = () => true,
    private allowPrompts = preview,
    private cleanBody: (body: string) => string = (body) => body,
    private settled?: (info: Notice, status: string, complete: boolean, excerpt?: string) => void,
    private matched?: (pane: Pane, evidence: TurnEvidence) => void
  ) {
    this.history = new ReplyHistory(
      feedback,
      notify,
      post,
      canShare,
      () => this.online,
      (info, status) => this.publish(info, status)
    )
  }
  private publish(info: Notice, state: string) {
    const p = this.getPane(info.pane.id)
    if (samePane(info.pane, p) && p.turnSeq === info.seq)
      publishPaneInfo(p, { state: info.id + ' · ' + state })
  }
  track(turn: Turn) {
    this.end(turn.pane.id)?.delivery.close()
    const id = turn.id ?? 'T' + ++this.nextId
    const task = { ...turn, id }
    this.turns.set(turn.pane.id, task)
    turn.inbox.restrict((prompt) => {
      if (!this.allowPrompts || !this.current(task)) return false
      // Never ask for consent to a redacted command. If the details contain
      // an attachment's private local path, require verification on desktop.
      const raw =
        prompt.kind === 'permission'
          ? [prompt.tool, prompt.cwd, prompt.details].join('\n')
          : prompt.questions
              .flatMap((q) => [q.question, ...q.options.flatMap((o) => [o.label, o.description])])
              .join('\n')
      return this.cleanBody(raw) === raw
    })
    this.publish(task, '运行中')
    return id
  }
  private end(id: string, status = '已停止跟踪', complete = false, excerpt?: string) {
    const t = this.turns.get(id)
    this.turns.delete(id)
    t?.inbox.close()
    if (t) this.settled?.(t, status, complete, excerpt)
    return t
  }
  dispose() {
    this.online = false
    for (const id of this.turns.keys()) this.end(id)?.delivery.close()
    this.history.clear()
  }
  connectionChanged(online: boolean) {
    if (online && !this.online) {
      this.history.reconnect()
      for (const t of this.turns.values()) {
        t.inbox.reconnect()
        t.warning?.reconnect()
      }
    }
    this.online = online
  }
  isBusy() {
    return this.turns.size > 0 || this.history.busy()
  }
  private current(t: Tracked) {
    const p = this.getPane(t.pane.id)
    return (
      this.turns.get(t.pane.id) === t &&
      samePane(t.pane, p) &&
      p.status !== 'exited' &&
      p.turnSeq === t.seq &&
      this.canShare(p)
    )
  }
  private forPane(p: Pane) {
    const t = this.turns.get(p.id)
    return t && samePane(t.pane, p) && t.seq === p.turnSeq && this.current(t) ? t : undefined
  }
  awaiting(p: Pane) {
    return !!this.forPane(p)?.inbox.pending.length
  }
  canInterrupt(p: Pane) {
    const t = this.forPane(p)
    return !!t && !t.inbox.cancelRequested && (this.awaiting(p) || p.settledDoneTurnSeq !== t.seq)
  }
  interrupt(p: Pane) {
    const t = this.forPane(p)
    if (!t) return
    t.inbox.interrupt()
    this.publish(t, '已请求中断')
    this.feedback.set(t.receipt, 'attention')
  }
  questions(p: Pane) {
    const t = this.forPane(p)
    return (t?.inbox.pending ?? []).map(({ id, prompt, answers }) => ({
      id,
      title: short(
        this.cleanBody(
          prompt.kind === 'permission'
            ? prompt.tool + ' · ' + prompt.details
            : (prompt.questions[answers.length]?.question ?? '问题')
        ),
        80
      )
    }))
  }
  reopen(p: Pane, id?: string) {
    const t = this.forPane(p)
    const result = t?.inbox.reopen(t.identity, id)
    if (!result && t?.inbox.submitting) throw Error('回答正在提交，请稍候。')
    if (!result) throw Error('问题已处理或过期，请查看本机。')
    return result
  }
  has(id: string) {
    return this.turns.has(id)
  }
  hasTodo(id: string) {
    return [...this.turns.values()].some((turn) => turn.todo?.id === id)
  }
  private progress(t: Tracked): TaskInfo {
    const { id, pane, sent, todo } = t
    const p = this.getPane(pane.id)
    let phase: TaskInfo['phase'] = 'working'
    let status = '运行中'
    if (t.inbox.pending.length) {
      phase = 'prompt'
      status = '待你回答'
    } else if (t.inbox.submitting) {
      status = '回答正在提交'
    } else if (t.inbox.cancelRequested) {
      status = '已请求中断，等待终端确认'
    } else if (p && needsAttention(p)) {
      phase = 'local'
      status = '需要本机确认'
    } else if (t.settled !== undefined) {
      status = '正在核对结果'
    } else if (Date.now() - sent >= CHECKPOINT) {
      if (p?.status === 'working' && p.turnSeq === t.seq) {
        status = '已运行 ' + Math.floor((Date.now() - sent) / 60_000) + ' 分钟'
      } else {
        phase = 'unknown'
        status = '状态未知，仍在跟踪'
      }
    }
    return {
      id,
      pane,
      title: short(t.text, 250),
      status,
      sent,
      todo,
      phase,
      canRead: false,
      canRetry: false,
      canStop: true
    }
  }
  list(): TaskInfo[] {
    const active = [...this.turns.values()].filter((t) => this.canShare(t.pane))
    return [...active.map((t) => this.progress(t)), ...this.history.list()].sort(
      (a, b) => b.sent - a.sent
    )
  }
  result(id: string, page = 0) {
    const t = [...this.turns.values()].find(
      (t) => t.id === id.toUpperCase() && this.canShare(t.pane)
    )
    return t
      ? message(t.id + ' · ' + this.progress(t).status, t.identity().source)
      : this.history.result(id, page)
  }
  excerpt(id: string) {
    return this.history.excerpt(id)
  }
  retry(id: string) {
    return this.history.retry(id)
  }
  stopTracking(id: string) {
    const t = [...this.turns.values()].find((t) => t.id === id.toUpperCase())
    if (!t || !this.canShare(t.pane)) throw Error('任务不在跟踪中，已有结果不会删除。')
    this.end(t.pane.id)
    t.delivery.close()
    this.feedback.set(t.receipt, 'attention')
    this.publish(t, '已停止跟踪')
    return message(t.id + ' 已停止跟踪，未停止终端任务。后续请在电脑上查看。')
  }
  async check() {
    if (!this.online) return
    // Never hold a global lock across IPC. A slow send on A must not delay a
    // question on B, even if the question arrives in a later polling cycle.
    await Promise.all([
      this.history.check(),
      ...[...this.turns.values()].map(async (t) => {
        if (t.checking) return
        t.checking = true
        try {
          await this.checkTurn(t)
        } finally {
          t.checking = false
        }
      })
    ])
  }
  private async finish(
    t: Tracked,
    outcome: Outcome,
    status: string,
    body: string,
    truncated = false
  ) {
    if (this.turns.get(t.pane.id) !== t) return
    const result = splitReply(this.cleanBody(body), t.id, truncated)
    // A long reply's excerpt can itself be short. Keep code markers intact
    // when the todo receives only part of the original answer.
    const excerpt =
      t.todo && wholeAnswer({ outcome, status, ...result })
        ? readableReply(result.excerpt)
        : result.excerpt
    this.end(t.pane.id, status, outcome === 'done', excerpt)
    const { identity, id, todo, pane, receipt, seq, sent } = t
    let delivered = false
    try {
      // The inbox, raw image path and unshared result must never enter history.
      const info = {
        identity: () => identity(pane),
        id,
        todo,
        pane,
        receipt,
        seq,
        sent,
        text: short(this.cleanBody(t.text), 250)
      }
      delivered = await this.history.save(info, outcome, status, result)
    } finally {
      t.delivery.close(delivered)
    }
  }
  private async sendPrompt(t: Tracked, card: Card, attempt: DeliveryAttempt) {
    let delivered = false
    const blockSeq = this.getPane(t.pane.id)?.blockSeq || 1
    const valid = () =>
      this.online && !attempt.expired && this.current(t) && (card.valid?.() ?? true)
    try {
      if (valid()) delivered = await this.post(card, attempt.uuid, t.pane, valid, t.id)
    } finally {
      attempt.finish(delivered)
      t.delivery.inputSent(delivered, blockSeq)
    }
  }
  private async checkTurn(t: Tracked) {
    const id = t.pane.id
    const pane = this.getPane(id)
    if (!this.canShare(t.pane) || (samePane(t.pane, pane) && !this.canShare(pane))) {
      this.end(id)
      t.delivery.close()
      this.feedback.set(t.receipt, 'attention')
      this.publish(t, '分享已停止')
      return
    }
    if (!samePane(t.pane, pane) || pane.status === 'exited' || (pane.turnSeq ?? 0) > t.seq) {
      return this.finish(
        t,
        'lost',
        '跟踪已结束',
        '窗格已关闭、换绑或进入了新一轮，请在电脑上核对。'
      )
    }
    // A new CLI may bind its own history file only after the first message.
    // Once that happens do not follow a subsequent rebind.
    if (!t.pane.boundSessionId && pane.boundSessionId) t.pane = pane
    if (pane.blockSeq && pane.blockSeq !== t.blockSeq) {
      t.blockSeq = pane.blockSeq
      t.warning = undefined
      t.blockedAt = undefined
    }
    if (t.inbox.pending.length) {
      t.settled = undefined
      t.readAfter = undefined
      if (!t.warned) this.feedback.set(t.receipt, 'attention')
      t.warned = true
      t.prompted = true
      this.publish(t, '待你回答')
      const next = t.inbox.next(t.identity)
      if (next) await this.sendPrompt(t, next.card, next.attempt)
      return
    }
    if (t.inbox.submitting) {
      this.publish(t, '回答正在提交')
      return
    }
    if (
      !t.inbox.cancelRequested &&
      pane.turnSeq === t.seq &&
      needsAttention(pane) &&
      !(t.prompted && pane.status === 'working')
    ) {
      // The pane status and native request can arrive on separate channels.
      t.settled = undefined
      t.readAfter = undefined
      t.blockedAt ??= Date.now()
      if (pane.structured && this.allowPrompts && Date.now() - t.blockedAt < 500) return
      if (!t.warned) this.feedback.set(t.receipt, 'attention')
      t.warned = true
      this.publish(t, '需要本机确认')
      const attempt = (t.warning ??= new DeliveryAttempt())
      if (attempt.start()) {
        const warning = this.notify(
          t,
          '需要本机确认',
          '请在电脑上处理这个提示。处理后可查看是否还有待确认事项。',
          false
        )
        warning.valid = () => {
          const live = this.getPane(id)
          return (
            this.current(t) &&
            !t.inbox.pending.length &&
            !t.inbox.cancelRequested &&
            !!live &&
            live.blockSeq === pane.blockSeq &&
            needsAttention(live)
          )
        }
        await this.sendPrompt(t, warning, attempt)
      }
      return
    }
    t.blockedAt = undefined
    t.warning = undefined
    if (!needsAttention(pane)) t.prompted = false
    if (pane.status === 'working' || pane.settledDoneTurnSeq !== t.seq) {
      t.settled = undefined
      t.readAfter = undefined
      if (t.warned && pane.status === 'working' && !t.inbox.cancelRequested) {
        this.feedback.set(t.receipt, 'working')
        t.warned = false
      }
      this.publish(t, this.progress(t).status)
      return
    }
    t.settled ??= Date.now()
    const elapsed = Date.now() - t.settled
    if (elapsed < 1400) return
    // The result channel may lag the terminal. Protocol panes never fall back
    // to another conversation's last message on disk.
    const result = pane.structured ? t.inbox.result : undefined
    const hook = !pane.structured && pane.agentKind === 'claude' ? t.inbox.claudeTurn : undefined
    const conflict =
      hook &&
      (hook.phase === 'discarded' || (!!pane.boundSessionId && pane.boundSessionId !== hook.sessionId))
    const stopped = !conflict && hook?.phase === 'finished'
    const failed =
      !!result?.failed ||
      (!conflict && hook?.phase === 'failed') ||
      pane.turnOutcome === 'failed' ||
      pane.attention === 'error'
    const cancelled = !!result?.cancelled || pane.turnOutcome === 'cancelled'
    if (pane.structured && !result && !failed && !cancelled && elapsed < REPLY_GRACE_MS) return
    let reply = this.preview ? result?.body.trim() : undefined
    let truncated = result?.truncated
    if (!pane.structured && !failed && !cancelled && !conflict) {
      reply = this.preview && stopped ? hook.body?.trim() : undefined
      if (stopped) truncated = hook.truncated
      // A running Claude may pause between tools. Do not forward an interim
      // answer while waiting for its Stop callback. Older CLIs use history.
      if (hook?.phase === 'started' && elapsed < REPLY_GRACE_MS) return
      if (this.preview && !reply) {
        if (t.readAfter && Date.now() < t.readAfter && elapsed < REPLY_GRACE_MS) return
        const match = await matchedReply(t, pane)
        if (hook !== t.inbox.claudeTurn) return
        reply = match?.body
        truncated = match?.truncated
        if (!reply && elapsed < REPLY_GRACE_MS) {
          t.readAfter = Date.now() + (elapsed < 8000 ? 1000 : 4500)
          return
        }
      }
    }
    const live = this.getPane(id)
    if (
      !this.current(t) ||
      t.inbox.pending.length ||
      !samePane(pane, live) ||
      live.status !== 'idle' ||
      live.promptPending ||
      live.blockSeq !== pane.blockSeq ||
      live.settledDoneTurnSeq !== t.seq ||
      live.boundSourcePath !== pane.boundSourcePath ||
      live.boundProviderId !== pane.boundProviderId
    )
      return
    const fallback = '请在电脑上查看本轮结果。'
    if (cancelled || live.turnOutcome === 'cancelled')
      return this.finish(t, 'cancelled', '已中断', '终端已确认中断本轮。')
    if (failed || live.turnOutcome === 'failed') {
      if (!conflict && hook?.phase === 'failed' && live.turnOutcome === 'unknown')
        this.matched?.(live, 'claudeFailure')
      return this.finish(t, 'failed', '终端报错', reply || fallback)
    }
    const success = pane.structured
      ? !!result
      : !conflict &&
        (!!reply || ((stopped || live.turnOutcome === 'done') && !t.inbox.cancelRequested))
    if (!success)
      return this.finish(
        t,
        'unknown',
        '本轮已结束 · 结果未知',
        '未能核对本轮回复。任务可能已执行，请先在电脑上查看，避免重复发送。'
      )
    // A matching history entry can confirm a PTY turn even when the CLI only
    // signalled quiet. Delivery to Feishu is tracked independently.
    if (!live.structured && (reply || stopped) && live.turnOutcome === 'unknown')
      this.matched?.(live, stopped ? 'claudeStop' : 'history')
    return this.finish(
      t,
      'done',
      reply ? '已回复' : '本轮已结束',
      reply || fallback,
      truncated
    )
  }
}
