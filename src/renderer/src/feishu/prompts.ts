import { Channel, invoke } from '@tauri-apps/api/core'
import { button, card, type Card, type Row } from './cards'
import { DeliveryAttempt } from './deliveryAttempt'
import type { SessionIdentity } from './replies'

import type { AgentPrompt as Prompt } from '@shared/types'

type Result = { failed: boolean; body: string; truncated?: boolean; cancelled?: boolean }
type ClaudeTurn =
  | { phase: 'discarded' }
  | { phase: 'started' | 'finished' | 'failed'; sessionId: string; body?: string; truncated?: boolean }
type Event = { id: string; prompt?: Prompt } | { result: Result } | { claudeTurn: ClaudeTurn }
type Decision = { kind: 'allow' | 'deny' | 'cancel' } | { kind: 'answers'; values: string[] }
type Pending = {
  id: string
  prompt: Prompt
  until: number
  delivery?: { card: Card; attempt: DeliveryAttempt }
  answers: string[]
  marked: Set<number>
  version: number
  submitting?: boolean
}
type Address = { link: string; paneId: string; generation: string }
const expired = '问题已处理、取消或过期，请查看最新提示。'
function controlProblem(error: unknown, prefix: string) {
  const reason = error instanceof Error ? error.message : String(error)
  return reason.startsWith(prefix) ? reason.slice(prefix.length) : undefined
}
export function interruptProblem(error: unknown) {
  return controlProblem(error, '[interrupt-unconfirmed] ')
}

// Each Enter gets its own native channel. A delayed callback never types into
// a terminal. Only the still-open native request can receive the decision.
export class PromptInbox {
  private requests = new Map<string, Pending>()
  private turn?: string
  private closed = false
  private allowed: (prompt: Prompt) => boolean = () => true
  cancelRequested = false
  constructor(
    private address: Address,
    private current: () => boolean,
    private onPending: (pending: boolean) => void
  ) {}
  result?: Result
  claudeTurn?: ClaudeTurn
  readonly channel = new Channel<Event>((event) => {
    if (this.closed || this.result) return
    if ('claudeTurn' in event) {
      // Separate from protocol results. A Stop can precede the terminal's
      // final repaint and must never answer or clear an approval request.
      if (!this.cancelRequested && this.claudeTurn?.phase !== 'discarded')
        this.claudeTurn = event.claudeTurn
      return
    }
    if ('result' in event) {
      this.requests.clear()
      this.result = event.result
      return
    }
    if (this.cancelRequested) return
    const { id, prompt } = event
    if (!prompt) {
      this.remove(id)
      return
    }
    this.requests.set(id, {
      id,
      prompt,
      until: Date.now() + 300000,
      answers: [],
      marked: new Set(),
      version: 0
    })
    if (this.turn && this.requests.size === 1 && this.current()) this.onPending(true)
  })
  start(turn: string) {
    this.turn = turn
    if (this.pending.length) this.onPending(true)
  }
  restrict(allowed: (prompt: Prompt) => boolean) {
    this.allowed = allowed
  }
  private remove(id: string) {
    if (this.requests.delete(id) && !this.requests.size) this.onPending(false)
  }
  interrupt() {
    // Invalidate old decisions now. Keep the result channel until the CLI
    // confirms what happened to the interrupted turn.
    this.cancelRequested = true
    this.claudeTurn = undefined
    if (this.requests.size) this.onPending(false)
    this.requests.clear()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.allowed = () => false
    this.result = undefined
    this.claudeTurn = undefined
    if (this.requests.size) this.onPending(false)
    this.requests.clear()
    if (this.turn)
      void invoke('feishu_control', {
        ...this.address,
        action: { kind: 'finish', turn: this.turn }
      }).catch(() => {})
  }
  private active(r: Pending) {
    return (
      !!this.turn &&
      !this.closed &&
      !r.submitting &&
      this.allowed(r.prompt) &&
      this.current() &&
      this.requests.get(r.id) === r &&
      r.until > Date.now()
    )
  }
  get pending() {
    return Array.from(this.requests.values()).filter((r) => this.active(r))
  }
  get submitting() {
    return Array.from(this.requests.values()).some((r) => r.submitting && r.until > Date.now())
  }
  reconnect() {
    for (const req of this.pending) req.delivery?.attempt.reconnect()
  }
  // Retries keep both the UUID and the version of the original card.
  // A late success of an older version cannot mark the new question sent.
  next(identity: SessionIdentity) {
    const req = this.pending.find((r) => !r.delivery || r.delivery.attempt.ready)
    if (!req) return
    if (!req.delivery) this.render(req, identity)
    const delivery = req.delivery
    if (!delivery || !delivery.card.valid?.() || !delivery.attempt.start()) return
    // Selection may have changed while offline. Reuse the original action
    // version and UUID, but render its origin and current destination afresh.
    const { source, destination } = identity()
    const title = (req.prompt.kind === 'permission' ? '需要确认 · ' : '需要回答 · ') + source
    return {
      card: { ...delivery.card, title, rows: [destination, ...delivery.card.rows.slice(1)] },
      attempt: delivery.attempt
    }
  }
  reopen(identity: SessionIdentity, id?: string) {
    const req = this.pending.find((r) => !id || r.id === id)
    if (req) return this.render(req, identity, '', true)
  }
  private render(r: Pending, identity: SessionIdentity, notice = '', manual = false): Card {
    const { source, destination } = identity()
    const version = ++r.version
    const current = () => this.active(r) && r.version === version
    const prepare = (info: Card) => {
      const attempt = new DeliveryAttempt()
      if (manual) attempt.start()
      info.valid = current
      info.expiresAt = r.until
      info.deliveryUuid = attempt.uuid
      info.onDelivered = (ok) => attempt.finish(ok)
      r.delivery = { card: info, attempt }
      return info
    }
    const valid = () => {
      if (!current()) throw Error(expired)
    }
    const answer = async (decision: Decision, label: string) => {
      valid()
      r.version++
      r.submitting = true
      try {
        await invoke('feishu_control', {
          ...this.address,
          action: { kind: 'answer', turn: this.turn, id: r.id, decision }
        })
        if (decision.kind === 'cancel') this.interrupt()
      } catch (error) {
        const rejected = decision.kind === 'answers' && controlProblem(error, '[answer-rejected] ')
        const reason = rejected || interruptProblem(error)
        if (reason) {
          // The CLI still owns the same prompt. Never reopen one that the
          // terminal has resolved while we were awaiting the native reply.
          if (this.requests.get(r.id) === r) {
            r.submitting = false
            r.delivery = undefined
            r.answers = []
            r.marked.clear()
            if (rejected && this.active(r)) return this.render(r, identity, rejected, true)
          }
          throw Error(rejected ? expired : reason)
        }
        throw Error('未能提交，问题可能已在电脑处理或过期。请检查本机。')
      } finally {
        // The CLI may close the native request before the IPC result arrives.
        if (r.submitting && this.requests.get(r.id) === r) this.remove(r.id)
      }
      const latest = identity()
      return { ...card(label, latest.source, latest.destination), collapse: true }
    }
    const cancel = button('取消本轮', () => answer({ kind: 'cancel' }, '已请求取消'))
    const prompt = r.prompt
    if (prompt.kind === 'permission') {
      return prepare({
        ...card(
          '需要确认 · ' + source,
          destination,
          prompt.tool + ' · ' + prompt.cwd,
          prompt.details,
          [
            button('允许一次', () => answer({ kind: 'allow' }, '已允许一次')),
            button('拒绝', () => answer({ kind: 'deny' }, '已拒绝')),
            cancel
          ]
        ),
        sensitive: true,
        neutral: true
      })
    }
    const count = prompt.questions.length
    const index = r.answers.length
    const q = prompt.questions[index]
    const respond = (value: string) => {
      valid()
      if (!value.trim() || value.length > 1000 || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(value))
        return this.render(r, identity, '请填写 1 至 1000 字的普通文字。', true)
      r.answers.push(value)
      r.marked.clear()
      if (r.answers.length < count) return this.render(r, identity, '', true)
      return answer({ kind: 'answers', values: r.answers }, '已回答')
    }
    const options: Row[] = q.options.map((opt, i) => ({
      title: (q.multiSelect && r.marked.has(i) ? '✓ ' : '') + opt.label,
      detail: opt.description === opt.label ? '' : opt.description || '',
      control: button(q.multiSelect ? (r.marked.has(i) ? '取消选择' : '选中') : '选择', () => {
        valid()
        if (!q.multiSelect) return respond(opt.label)
        if (r.marked.has(i)) r.marked.delete(i)
        else r.marked.add(i)
        return this.render(r, identity, '', true)
      })
    }))
    const confirm = q.multiSelect
      ? [
          button(
            index + 1 === count ? '提交选择' : '下一题',
            () => {
              valid()
              if (!r.marked.size) return this.render(r, identity, '请至少选一项。', true)
              return respond(
                q.options
                  .filter((_, i) => r.marked.has(i))
                  .map((o) => o.label)
                  .join(', ')
              )
            },
            true
          )
        ]
      : []
    return prepare({
      ...card(
        '需要回答 · ' + source,
        destination,
        (count > 1 ? `${index + 1}/${count} · ` : '') +
          (q.multiSelect ? '多选 · 已选 ' + r.marked.size + ' 项\n' : '') +
          q.question,
        notice,
        ...options,
        [...confirm, cancel]
      ),
      neutral: true,
      compose:
        q.custom === false
          ? undefined
          : {
              placeholder: '自定义回答，回车' + (index + 1 === count ? '提交' : '进入下一题'),
              run: respond,
              after: true
            }
    })
  }
}
