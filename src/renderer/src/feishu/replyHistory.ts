import type { TerminalPaneModel as Pane, TodoItem } from '@shared/types'
import { button, card, message, type Card } from './cards'
import { DeliveryAttempt } from './deliveryAttempt'
import { readableReply } from './richReply'
import type { Feedback, Turn } from './replies'

const SHORT_REPLY = 1800
const PAGE = 900
const KEEP_MS = 60 * 60_000
const MAX_RESULTS = 50
const MAX_BYTES = 64 * 1024

export type Outcome = 'done' | 'failed' | 'cancelled' | 'unknown' | 'lost'

export type TaskInfo = {
  id: string
  pane: Pane
  title: string
  status: string
  sent: number
  ended?: number
  pageCount?: number
  canExport?: boolean
  todo?: TodoItem
  phase: Outcome | 'working' | 'prompt' | 'local' | 'pending'
  canRead: boolean
  canRetry: boolean
  canStop: boolean
}

export type Post = (
  card: Card,
  uuid: string,
  pane: Pane,
  valid: () => boolean,
  taskId: string
) => Promise<boolean>

export type Notice = Pick<
  Turn,
  'identity' | 'id' | 'todo' | 'pane' | 'receipt' | 'text' | 'seq' | 'sent'
>
export type Notify = (
  turn: Notice,
  status: string,
  body: string,
  succeeded: boolean,
  wholeAnswer?: boolean
) => Card

type Record = {
  info: Notice & { id: string }
  ended: number
  outcome: Outcome
  status: string
  excerpt: string
  pages: string[]
  truncated: boolean
  attempt: DeliveryAttempt
}

function deliveryStatus(status: string, attempt: DeliveryAttempt) {
  if (attempt.delivered) return status
  return (attempt.sending ? '正在发送结果' : '结果待补发') + ' · ' + status
}

// A partial answer may start inside a code fence. Keep it literal on every
// delivery path, including retries and on-demand result cards.
export function wholeAnswer(r: Pick<Record, 'outcome' | 'status' | 'pages' | 'truncated'>) {
  return r.outcome === 'done' && r.status === '已回复' && !r.pages.length && !r.truncated
}

// Keep the first and last parts, on UTF-8 boundaries. The native protocol
// also applies this limit before passing a structured result to the renderer.
function bounded(text: string) {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= MAX_BYTES) return text
  let start = MAX_BYTES / 2 - 32
  let end = bytes.length - start
  while ((bytes[start] & 0xc0) === 0x80) start--
  while ((bytes[end] & 0xc0) === 0x80) end++
  const decoder = new TextDecoder()
  return (
    decoder.decode(bytes.subarray(0, start)) +
    '\n[中间部分超出分享上限]\n' +
    decoder.decode(bytes.subarray(end))
  )
}

export function splitReply(body: string, id: string, truncated = false) {
  const text = bounded(body)
  const chars = Array.from(text)
  const pages: string[] = []
  if (chars.length <= SHORT_REPLY) return { excerpt: chars.join(''), pages, truncated }
  // Prefer a paragraph or line boundary, but also split a single long line.
  const boundary = (from: number, limit: number) => {
    for (let i = limit; i > (from + limit) / 2; i--) if (chars[i - 1] === '\n') return i
    return limit
  }
  for (let i = 0; i < chars.length; ) {
    const end = i + PAGE >= chars.length ? chars.length : boundary(i, i + PAGE)
    pages.push(chars.slice(i, end).join(''))
    i = end
  }
  const first = chars.slice(0, boundary(0, 850)).join('').trimEnd()
  const last = chars.slice(-850)
  const split = last.indexOf('\n')
  const tail = last
    .slice(split < 420 ? split + 1 : 0)
    .join('')
    .trimStart()
  const limit = truncated || text !== body ? '正文超出分享上限，仅保留首尾。' : ''
  const excerpt =
    first + '\n…（中间省略）…\n' + tail + '\n\n' + limit + '发「继续读 ' + id + '」分页查看。'
  return { excerpt, pages, truncated: truncated || text !== body }
}

// The automatic reply can include reading instructions. A phone preview or
// transferable draft should contain only the answer and explicit omissions.
function excerpt(r: Record, length: number) {
  // The last page can be a single character. Slice across page boundaries.
  const text = r.pages.length ? r.pages.join('') : r.excerpt
  const chars = Array.from(text)
  if (chars.length <= length * 2) return text
  const first = chars.slice(0, length).join('').trimEnd()
  const last = chars.slice(-length).join('').trimStart()
  const label = r.truncated ? '超出分享上限，仅保留首尾' : '中间省略'
  return first + '\n…（' + label + '）…\n' + last
}

// Session-only, bounded, never written to WebView storage. This layer has no
// access to submit(), terminal input or approval callbacks.
export class ReplyHistory {
  private records = new Map<string, Record>()
  constructor(
    private feedback: Feedback,
    private notify: Notify,
    private post: Post,
    private allowed: (pane: Pane) => boolean,
    private online: () => boolean,
    private publish: (info: Notice, status: string) => void
  ) {}

  clear() {
    this.records.clear()
  }
  private prune() {
    for (const [id, record] of this.records) {
      if (Date.now() - record.ended >= KEEP_MS || !this.allowed(record.info.pane))
        this.records.delete(id)
    }
    while (this.records.size > MAX_RESULTS) {
      const rows = [...this.records.values()]
      this.records.delete((rows.find((r) => r.attempt.delivered) ?? rows[0]).info.id)
    }
  }
  reconnect() {
    for (const r of this.records.values()) r.attempt.reconnect()
  }
  busy() {
    this.prune()
    return [...this.records.values()].some((r) => r.attempt.automatic)
  }
  list(): TaskInfo[] {
    this.prune()
    return [...this.records.values()].map(({ info, status, outcome, attempt, pages, ended }) => {
      const { id, pane, text, sent, todo } = info
      return {
        id,
        pane,
        title: text,
        sent,
        ended,
        pageCount: pages.length,
        canExport: outcome === 'done' && status === '已回复',
        todo,
        status: deliveryStatus(status, attempt),
        phase: attempt.delivered ? outcome : 'pending',
        canRead: true,
        canRetry: !attempt.delivered && !attempt.sending,
        canStop: false
      }
    })
  }
  async save(
    info: Notice & { id: string },
    outcome: Outcome,
    status: string,
    body: ReturnType<typeof splitReply>
  ) {
    const record = {
      info,
      outcome,
      status,
      ended: Date.now(),
      ...body,
      attempt: new DeliveryAttempt()
    }
    this.records.set(info.id, record)
    this.prune()
    return this.deliver(record)
  }
  private current(r: Record) {
    return (
      this.records.get(r.info.id) === r &&
      this.allowed(r.info.pane) &&
      Date.now() - r.ended < KEEP_MS
    )
  }
  private async deliver(r: Record, manual = false) {
    const { attempt, info } = r
    const retry = manual || attempt.attempted
    const valid = () => this.online() && this.current(r) && !attempt.expired
    if (!valid() || !attempt.start(manual)) return false
    let sent = false
    try {
      const status = retry ? '补发 ' + info.id + ' · ' + r.status : r.status
      const reply = this.notify(info, status, r.excerpt, r.outcome === 'done', wholeAnswer(r))
      sent = await this.post(reply, attempt.uuid, info.pane, valid, info.id)
      return sent
    } finally {
      attempt.finish(sent)
      if (this.current(r)) {
        const reaction = !sent
          ? 'attention'
          : r.outcome === 'done'
            ? 'done'
            : r.outcome === 'failed'
              ? 'failed'
              : 'attention'
        this.feedback.set(info.receipt, reaction)
        this.publish(info, sent ? r.status : '结果待补发')
      }
    }
  }
  async check() {
    this.prune()
    await Promise.all(
      [...this.records.values()].filter((r) => r.attempt.ready).map((r) => this.deliver(r))
    )
  }
  private lookup(id: string) {
    this.prune()
    const r = this.records.get(id.toUpperCase())
    if (!r) throw Error('任务不在本次连接的近期记录中，或已过期。请在电脑上查看。')
    return r
  }
  excerpt(id: string) {
    return excerpt(this.lookup(id), 300)
  }
  result(id: string, page = 0): Card {
    const r = this.lookup(id)
    const { source, destination } = r.info.identity()
    if (!Number.isInteger(page) || page < 0 || page > r.pages.length)
      throw Error('没有这一页，请重新查看任务结果。')
    const title = r.info.id + ' · ' + source
    const stage = deliveryStatus(r.status, r.attempt)
    const section = page ? '正文 ' + page + '/' + r.pages.length : r.pages.length ? '节选' : ''
    const body = page
      ? r.pages[page - 1]
      : r.pages.length
        ? excerpt(r, 160)
        : wholeAnswer(r)
          ? readableReply(r.excerpt)
          : r.excerpt
    const view = {
      ...card(title, body, destination),
      subtitle: [stage, section].filter(Boolean).join(' · '),
      valid: () => this.current(r)
    }
    return view
  }
  async retry(id: string, confirmed?: DeliveryAttempt): Promise<Card> {
    const r = this.lookup(id)
    if (r.attempt.delivered) return message(r.info.id + ' 结果已送达，未重复发送。')
    if (r.attempt.sending) return message(r.info.id + ' 结果正在发送，请稍候。')
    if (r.attempt.expired) {
      const prior = r.attempt
      if (confirmed !== prior)
        return {
          ...card(
            '确认仅补发结果 · ' + r.info.id,
            r.info.identity().source,
            '距离首次投递较久，可能会收到重复回复。不会重新执行任务。',
            [
              button('确认补发', () => this.retry(id, prior)),
              button('取消', () => message('已取消补发。'))
            ]
          ),
          neutral: true,
          valid: () => this.current(r) && r.attempt === prior && !prior.delivered
        }
      r.attempt = new DeliveryAttempt()
    }
    try {
      if (await this.deliver(r, true))
        return { ...card(r.info.id + ' 结果已补发'), updateOnly: true }
    } catch {
      // The message may have arrived even when the HTTP response did not.
    }
    return message(r.info.id + ' 未确认送达，结果已保留，不会重新执行任务。')
  }
}
