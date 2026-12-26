import type { TerminalPaneModel as Pane, TodoItem } from '@shared/types'
import { api } from '../api'
import { type Card, short } from './cards'
import type { PromptInbox } from './prompts'
import { needsAttention } from './terminal'
import type { TurnDelivery } from './noticeDelivery'

export type Reaction = 'working' | 'done' | 'attention' | 'failed'
export type ReactTo = (receipt: string, status: Reaction) => Promise<void>
// Resolve at display time. The user may have switched sessions while a task
// was running, or between steps of a multiple-choice question.
export type SessionIdentity = () => { source: string; destination: string }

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
  inbox: PromptInbox
  delivery: TurnDelivery
  receipt?: string
  pane: Pane
  text: string
  seq: number
  identity: SessionIdentity
  sent: number
  todo?: TodoItem
  prompted?: boolean
  warned?: boolean
  blockedAt?: number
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

// Do not echo terminal output, command results or the last response from a
// previous turn. Only return a fresh assistant reply to this exact user input.
export async function matchedReply(turn: Turn, pane: Pane) {
  if (
    !pane.boundSourcePath ||
    !pane.boundProviderId ||
    pane.boundProviderId !== turn.pane.agentKind
  )
    return null
  try {
    const { messages } = await api.previewSession({
      providerId: pane.boundProviderId,
      sourcePath: pane.boundSourcePath
    })
    const user = messages.findLastIndex((m) => m.role === 'user')
    const last = messages.at(-1)
    if (user < 0 || !last || last.role !== 'assistant') return null
    const input = messages[user]
    if (input.text.trim() !== turn.text.trim() || !input.ts || input.ts < turn.sent - 1000)
      return null
    return short(last.text.trim(), 1800)
  } catch {
    return null
  }
}

export class Replies {
  private turns = new Map<string, Turn>()
  private checking = false
  constructor(
    private getPane: (id: string) => Pane | undefined,
    private preview: boolean,
    private feedback: Feedback,
    private notify: (turn: Turn, status: string, body: string, complete: boolean) => Card,
    private post: (card: Card) => Promise<boolean>
  ) {}
  track(turn: Turn) {
    this.end(turn.pane.id)?.delivery.close()
    this.turns.set(turn.pane.id, turn)
  }
  private end(id: string) {
    const t = this.turns.get(id)
    this.turns.delete(id)
    t?.inbox.close()
    return t
  }
  dispose() {
    for (const id of this.turns.keys()) this.end(id)?.delivery.close()
  }
  private forPane(p: Pane) {
    const turn = this.turns.get(p.id)
    return turn && samePane(turn.pane, p) && turn.seq === p.turnSeq ? turn : undefined
  }
  awaiting(p: Pane) {
    return !!this.forPane(p)?.inbox.pending.length
  }
  canInterrupt(p: Pane) {
    const t = this.forPane(p)
    return !!t && (this.awaiting(p) || p.settledDoneTurnSeq !== t.seq)
  }
  interrupt(p: Pane) {
    const t = this.forPane(p)
    if (!t) return
    this.end(p.id)
    t.delivery.close()
    this.feedback.set(t.receipt, 'attention')
  }
  reopen(p: Pane) {
    const t = this.forPane(p)
    const result = t?.inbox.next(t.identity, true)
    if (!result) throw Error('问题已处理或过期，请查看本机。')
    return result
  }
  has(id: string) {
    return this.turns.has(id)
  }
  hasTodo(id: string) {
    return [...this.turns.values()].some((turn) => turn.todo?.id === id)
  }
  async check() {
    if (this.checking) return
    this.checking = true
    try {
      for (const [id, t] of this.turns) {
        const pane = this.getPane(id)
        if (!samePane(t.pane, pane) || pane.status === 'exited' || (pane.turnSeq ?? 0) > t.seq) {
          this.end(id)
          t.delivery.close()
          this.feedback.set(t.receipt, 'attention')
          await this.post(
            this.notify(t, '跟踪已结束', '窗格已关闭、换绑或进入了新一轮，请在电脑上核对。', false)
          )
          continue
        }
        if (Date.now() - t.sent > 30 * 60_000 && pane.settledDoneTurnSeq !== t.seq) {
          this.end(id)
          t.delivery.close()
          this.feedback.set(t.receipt, 'attention')
          await this.post(
            this.notify(t, '未收到结束信号', '请查看本机状态，任务可能仍在运行。', false)
          )
          continue
        }
        if (t.inbox.pending.length) {
          t.settled = undefined
          const prompt = t.inbox.next(t.identity)
          if (prompt) {
            t.warned = true
            t.prompted = true
            this.feedback.set(t.receipt, 'attention')
            let delivered = false
            try {
              delivered = await this.post(prompt)
            } finally {
              t.delivery.inputSent(delivered)
            }
          }
          continue
        }
        if (
          pane.turnSeq === t.seq &&
          needsAttention(pane) &&
          !(t.prompted && pane.status === 'working')
        ) {
          // The pane status and the matching request use separate channels.
          // Give the actionable card priority over a generic desktop prompt.
          t.blockedAt ??= Date.now()
          if (pane.structured && this.preview && Date.now() - t.blockedAt < 500) continue
          if (!t.warned) {
            this.feedback.set(t.receipt, 'attention')
            t.warned = true
            let delivered = false
            try {
              delivered = await this.post(
                this.notify(
                  t,
                  '需要本机确认',
                  '请在电脑上处理这个提示。处理后可查看是否还有待确认事项。',
                  false
                )
              )
            } finally {
              t.delivery.inputSent(delivered)
            }
          }
          continue
        }
        t.blockedAt = undefined
        if (pane.status === 'working' || pane.settledDoneTurnSeq !== t.seq) {
          t.settled = undefined
          if (t.warned && pane.status === 'working') {
            this.feedback.set(t.receipt, 'working')
            t.warned = false
          }
          continue
        }
        t.settled ??= Date.now()
        if (Date.now() - t.settled < 1400) continue
        // Protocol panes never fall back to the last message on disk.
        const result = t.inbox.result
        if (pane.structured && !result && Date.now() - t.settled < 8000) continue
        const error = result?.failed ?? (pane.attention === 'error' || !!pane.structured)
        const reply = !this.preview
          ? null
          : pane.structured
            ? short(result?.body.trim() ?? '', 1800)
            : !error
              ? await matchedReply(t, pane)
              : null
        const live = this.getPane(id)
        if (this.turns.get(id) !== t || t.inbox.pending.length) continue
        if (!samePane(pane, live) || live.turnSeq !== t.seq || live.status !== 'idle') continue
        if (!pane.structured && !error && this.preview && !reply && Date.now() - t.settled < 8000)
          continue
        this.end(id)
        this.feedback.set(t.receipt, error ? 'failed' : 'done')
        let delivered = false
        try {
          delivered = await this.post(
            this.notify(
              t,
              error ? '终端报错' : reply ? '已回复' : '本轮已结束',
              reply || '请在电脑上查看本轮结果。',
              !error
            )
          )
        } finally {
          t.delivery.close(delivered)
        }
      }
    } finally {
      this.checking = false
    }
  }
}
