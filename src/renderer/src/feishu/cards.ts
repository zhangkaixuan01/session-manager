import { layout, type Outbound } from './layout'
import type { RichPost } from './richReply'

// WebKit may not expose randomUUID on custom-protocol origins.
export function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0')
  ).join('')
}

type Action = () => Card | Promise<Card>
export type Control = { label: string; action: Action; primary?: boolean; reusable?: boolean }
export type Row =
  | string
  | Control[]
  | { title: string; detail: string; control?: Control; highlighted?: boolean }
export interface Card {
  title: string
  subtitle?: string
  post?: RichPost
  rows: Row[]
  color: string
  neutral?: boolean
  sensitive?: boolean
  expiresAt?: number
  imageExpiresAt?: number
  valid?: () => boolean
  onDelivered?: (ok: boolean) => void
  deliveryUuid?: string
  preserve?: boolean
  updateOnly?: boolean
  collapse?: boolean
  refreshSource?: () => Card
  compose?: {
    after?: boolean
    placeholder: string
    run: (value: string, receipt?: string) => Card | Promise<Card>
  }
}
export const button = (label: string, action: Action, primary = false): Control => ({
  label,
  action,
  primary
})
// Navigation can be reused. Keep submissions and confirmations single-use.
export const navigation = (label: string, action: Action, primary = false): Control => ({
  label,
  action,
  primary,
  reusable: true
})
export const card = (title: string, ...rows: Row[]): Card => {
  const color = /失败|未发送|已退出|报错/.test(title.slice(0, 6))
    ? 'red'
    : /^(操作提示|需要|等待|请|确认|暂时|未收到|跟踪已结束|待你回答|待我处理|待处理 · [1-9])/.test(
          title
        )
      ? 'orange'
      : /^(今日|昨日|待办|转为今日)/.test(title)
        ? 'turquoise'
        : /^(已|本轮已|会话已)/.test(title)
          ? 'green'
          : 'blue'
  return { title, rows, color }
}
export const message = (...lines: string[]): Card => card('', ...lines)
export function short(text: string, max = 120) {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text
}

export function refreshed() {
  return '已刷新 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

type Binding = {
  run: (value: string, receipt?: string) => Card | Promise<Card>
  group: string[]
  until: number
  imageExpiresAt?: number
  shortcut?: string
  preserve?: boolean
  valid?: () => boolean
}
const expired = '卡片已操作或过期。点「会话」「待处理」或「待办」获取最新列表。'
export const imageExpired = '图片已过期，本次操作未发送任务。如需继续，请重新发送图片。'

function active(entry?: Binding): entry is Binding {
  return !!entry && Date.now() < entry.until && (!entry.valid || entry.valid())
}

// Paths, terminal IDs and tasks never come from a callback. Both button and
// text shortcuts resolve to the very same local, single-use operation.
export class Controls {
  private actions = new Map<string, Binding>()
  // Remember opaque keys only, never the task or callback. A later render
  // should not replace the re-upload instruction with a generic card error.
  private expiredImages = new Map<string, string | undefined>()
  private last?: () => Card
  choices() {
    return this.last?.() ?? card('文字操作', '先打开「会话」「待处理」或「待办」。')
  }
  preserve(key: string) {
    return this.actions.get(key)?.preserve
  }
  render(input: Card): Outbound {
    const now = Date.now()
    if (input.imageExpiresAt !== undefined)
      input.expiresAt = Math.min(input.expiresAt ?? Infinity, input.imageExpiresAt)
    for (const [key, entry] of this.actions) {
      if (entry.until > now) continue
      if (entry.imageExpiresAt !== undefined && now >= entry.imageExpiresAt)
        this.expiredImages.set(key, entry.shortcut)
      this.actions.delete(key)
    }
    while (this.expiredImages.size > 480)
      this.expiredImages.delete(this.expiredImages.keys().next().value!)
    while (this.actions.size > 480) this.actions.delete(this.actions.keys().next().value!)
    const group: string[] = []
    let code = randomKey().slice(0, 6)
    while ([...this.actions.values()].some((b) => b.shortcut?.startsWith(code + ' ')))
      code = randomKey().slice(0, 6)
    const choices: string[] = []
    const register = (run: Binding['run'], reusable = false, shortcut?: string) => {
      const key = randomKey()
      if (!reusable) group.push(key)
      this.actions.set(key, {
        run,
        shortcut,
        preserve: input.preserve,
        imageExpiresAt: input.imageExpiresAt,
        until: Math.min(
          input.expiresAt ?? Infinity,
          now + (reusable ? 3600000 : input.imageExpiresAt ? 900000 : 600000)
        ),
        valid: input.valid,
        group: reusable ? [] : group
      })
      return key
    }
    const field = input.compose && register(input.compose.run)
    const result = layout(
      input,
      code,
      (b) => {
        const key = register(b.action, b.reusable, code + ' ' + (choices.length + 1))
        choices.push(key)
        return key
      },
      field
    )
    // The transport limits plain text to 5000 code points. An incomplete
    // permission request must never be actionable via either delivery path.
    if (
      input.sensitive &&
      (!input.expiresAt ||
        input.expiresAt <= now ||
        !input.valid?.() ||
        Array.from(result.fallback).length > 4950)
    ) {
      for (const key of choices) this.actions.delete(key)
      if (field) this.actions.delete(field)
      this.last = undefined
      return { card: null, fallback: '无法完整核对授权，请在电脑上处理。', updateOnly: false }
    }
    if (choices.length) {
      const valid = () => choices.every((key) => active(this.actions.get(key)))
      this.last = () => {
        if (input.imageExpiresAt !== undefined && Date.now() >= input.imageExpiresAt)
          return message(imageExpired)
        if (!valid()) return message(expired)
        // Reuse the actual fallback, including the command, directory and
        // item titles. Refresh deadlines without creating new permissions.
        const text = input.expiresAt
          ? layout(input, code, () => '', field).fallback
          : result.fallback
        return { ...message('文字操作 · ' + text), valid }
      }
    }
    return result
  }
  async click(key: string, input?: string, receipt?: string) {
    const entry = this.actions.get(key)
    if (
      this.expiredImages.has(key) ||
      (entry?.imageExpiresAt !== undefined && Date.now() >= entry.imageExpiresAt)
    )
      throw Error(imageExpired)
    if (!active(entry)) throw Error(expired)
    if (entry.shortcut ? input !== undefined : !input?.trim())
      throw Error('请填写内容后按回车，或在聊天框中发送文字。')
    for (const item of entry.group) this.actions.delete(item)
    const result = await entry.run(input?.trim() ?? '', receipt)
    // Every page, engine picker and confirmation inherits the original
    // attachment deadline. A navigation click must never renew a handle.
    if (entry.imageExpiresAt !== undefined && !result.updateOnly)
      result.imageExpiresAt = entry.imageExpiresAt
    return result
  }
  shortcut(text: string) {
    const value = text
      .replace(/^操作\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
    const match = [...this.actions.entries()].find(([, b]) => b.shortcut === value)
    if (match) return this.click(match[0])
    const old = [...this.expiredImages].find(([, shortcut]) => shortcut === value)
    return this.click(old?.[0] ?? '')
  }
}
export function pages<T>(
  list: T[],
  page: number,
  size: number,
  render: (item: T) => Row[],
  next: (page: number) => Card
): Row[] {
  const total = Math.ceil(list.length / size)
  const current = Math.max(0, Math.min(page, total - 1))
  const rows = list.slice(current * size, (current + 1) * size).flatMap(render)
  if (total <= 1) return rows
  const footer = []
  if (current > 0) footer.push(navigation('上一页', () => next(current - 1)))
  if (total > current + 1) footer.push(navigation('下一页', () => next(current + 1)))
  return [...rows, `第 ${current + 1} / ${total} 页`, footer]
}
