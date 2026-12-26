import { layout, type Outbound } from './layout'

// WebKit may not expose randomUUID on custom-protocol origins.
export function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0')
  ).join('')
}

type Action = () => Card | Promise<Card>
export type Control = { label: string; action: Action; primary?: boolean; reusable?: boolean }
export type Row =
  string | Control[] | { title: string; detail: string; control?: Control; highlighted?: boolean }
export interface Card {
  title: string
  rows: Row[]
  color: string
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
    : /^(操作提示|需要|等待|请|确认|暂时|未收到|跟踪已结束)/.test(title)
      ? 'orange'
      : /^(已|本轮已|会话已)/.test(title)
        ? 'green'
        : /待办|已完成/.test(title)
          ? 'turquoise'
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
  shortcut?: string
  preserve?: boolean
}
// Paths, terminal IDs and tasks never come from a callback. Both button and
// text shortcuts resolve to the very same local, single-use operation.
export class Controls {
  private actions = new Map<string, Binding>()
  private last?: Card
  choices() {
    return this.last ?? card('文字操作', '先发送「会话」「待办」或「更多」打开功能。')
  }
  preserve(key: string) {
    return this.actions.get(key)?.preserve
  }
  render(input: Card): Outbound {
    const now = Date.now()
    for (const [key, entry] of this.actions) if (entry.until <= now) this.actions.delete(key)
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
        until: now + (reusable ? 3600000 : 600000),
        group: reusable ? [] : group
      })
      return key
    }
    const field = input.compose && register(input.compose.run)
    const result = layout(
      input,
      code,
      (b, item) => {
        const index = choices.length + 1
        choices.push(index + '. ' + b.label + (item ? ' · ' + short(item, 34) : ''))
        return register(b.action, b.reusable, code + ' ' + index)
      },
      field
    )
    if (choices.length)
      this.last = card(
        '文字操作 · ' + input.title,
        choices.join('\n'),
        '回复「操作 ' + code + ' 1」执行第 1 项，末位换成所选序号。'
      )
    return result
  }
  async click(key: string, input?: string, receipt?: string) {
    const entry = this.actions.get(key)
    if (!entry || Date.now() >= entry.until)
      throw Error('卡片已操作或过期。发「会话」或「待办」获取最新列表。')
    if (entry.shortcut ? input !== undefined : !input?.trim())
      throw Error('请填写内容后按回车，或在聊天框中发送文字。')
    for (const item of entry.group) this.actions.delete(item)
    return entry.run(input?.trim() ?? '', receipt)
  }
  shortcut(text: string) {
    const value = text
      .replace(/^操作\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
    const match = [...this.actions.entries()].find(([, b]) => b.shortcut === value)
    return this.click(match?.[0] ?? '')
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
