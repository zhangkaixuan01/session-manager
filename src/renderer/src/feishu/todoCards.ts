import type { TodoItem } from '@shared/types'
import {
  getLocalDateKey,
  shiftDateKey,
  pendingOrderKey,
  completedOrderKey,
  carryoverBadgeLabel
} from '../components/todos/todoModel'
import {
  navigation,
  button,
  randomKey,
  card,
  message,
  pages,
  refreshed,
  short,
  type Card
} from './cards'
import { sameTodo, type TodoPort } from './todos'

type Edit = { todo: TodoItem; until: number; page: number }
type Assignment = {
  id: string
  todo: TodoItem
  target: string
  canShare: () => boolean
  outcome?: { status: string; text: string; complete: boolean; until: number }
}

export class TodoCards {
  private edits = new Map<string, Edit>()
  // Only the current pairing holds these links. Never store AI output in todos.json.
  private assignments = new Map<string, Assignment>()
  constructor(
    private port: () => TodoPort | null,
    private route: (todo: TodoItem) => Card
  ) {}
  get ready() {
    return !!this.port()
  }
  private get store() {
    const port = this.port()
    if (!port) throw Error('待办尚未就绪，请稍后重试或检查本机待办读取状态。')
    return port
  }
  check(t: TodoItem) {
    if (!this.store.read().some((row) => sameTodo(row, t))) throw Error('待办已变更，请重新选择。')
  }
  private current(todo: TodoItem) {
    return !!this.port()?.read().some((row) => sameTodo(row, todo))
  }
  private forget(todo: TodoItem) {
    for (const [key, edit] of this.edits) if (edit.todo.id === todo.id) this.edits.delete(key)
    this.assignments.delete(todo.id)
  }
  private assignment(todo: TodoItem) {
    const job = this.assignments.get(todo.id)
    if (!job) return
    if ((job.outcome && job.outcome.until <= Date.now()) || !job.canShare()) {
      this.assignments.delete(todo.id)
      return
    }
    // A rollover moves an unfinished item to today without changing its identity.
    if (
      !todo.completed &&
      job.todo.createdAt === todo.createdAt &&
      job.todo.text === todo.text
    )
      return job
  }
  dispatched(todo: TodoItem, target: string, canShare: () => boolean, id: string) {
    this.forget(todo)
    this.assignments.set(todo.id, { todo, target, canShare, id })
  }
  settled(todo: TodoItem, status: string, text: string, complete: boolean, id: string | undefined) {
    const job = this.assignment(todo)
    if (!job || job.id !== id) return
    // Tracking ends before the shareable excerpt is available. Retries never
    // extend the lifetime or attach an older task's result to a new dispatch.
    job.outcome ??= { status, text: '', complete, until: Date.now() + 3600000 }
    if (text && !job.outcome.text) job.outcome.text = short(text, 1800)
    // Bound retained excerpts, keeping in-flight tasks visible.
    if (this.assignments.size > 50) {
      for (const [id, item] of this.assignments) {
        if (!item.outcome || item === job) continue
        this.assignments.delete(id)
        if (this.assignments.size <= 50) break
      }
    }
  }
  private status(job: Assignment) {
    const outcome = job.outcome
    return !outcome ? '处理中' : outcome.complete ? '有结果，待验收' : outcome.status
  }
  canComplete(todo: TodoItem, id: string | undefined) {
    const job = this.assignment(todo)
    return !!job?.outcome?.complete && job.id === id && this.current(todo)
  }
  completion(todo: TodoItem, id: string | undefined) {
    return button(
      '标记完成',
      async () => {
        if (!this.canComplete(todo, id))
          throw Error('待办已变更或重新分派，请查看最新清单。')
        await this.store.change('toggle', '', todo)
        this.forget(todo)
        return message('已完成 · ' + short(todo.text, 60))
      },
      true
    )
  }
  async add(text: string, fromList = false, page = 0) {
    if (!text || text.length > 2000) throw Error('请发送「待办 事项内容」，限 2000 字。')
    await this.store.change('add', text)
    return fromList
      ? this.list(false, page, '已添加 · ' + short(text, 42))
      : message('已保存到今日待办 · ' + short(text, 60))
  }
  yesterdayExtra(text: string): Card {
    if (text.length > 2000)
      return message('昨日待办仅供查看。要添加到今天，请发「待办 事项内容」，限 2000 字。')
    return {
      ...card(
        '昨日待办仅供查看',
        '尚未添加。要把这条内容放入今天的清单吗？',
        text,
        [
          button('添加到今天', () => this.add(text)),
          button('查看昨天', () => this.list(true)),
          button('取消', () => message('已取消，未添加待办。'))
        ]
      ),
      neutral: true
    }
  }
  private edit(todo: TodoItem, page: number): Card {
    this.check(todo)
    const now = Date.now()
    for (const [key, entry] of this.edits) {
      if (entry.until <= now || entry.todo.id === todo.id) this.edits.delete(key)
    }
    if (this.edits.size >= 24) this.edits.delete(this.edits.keys().next().value!)
    let key = randomKey().slice(0, 6)
    while (this.edits.has(key)) key = randomKey().slice(0, 6)
    const edit = { todo, until: now + 600000, page }
    this.edits.set(key, edit)
    return {
      ...card(
        '修改待办',
        todo.text,
        '也可在聊天框发送「修改 ' + key + ' 新的内容」。',
        [
          button('取消修改', () => {
            this.edits.delete(key)
            return this.list(false, page, '已取消修改')
          })
        ]
      ),
      neutral: true,
      expiresAt: edit.until,
      valid: () => this.edits.get(key) === edit && this.current(todo),
      compose: {
        placeholder: '输入完整新内容，按回车保存',
        after: true,
        run: (value) => this.save(key, value)
      }
    }
  }
  async update(text: string) {
    const match = /^修改\s+([a-f0-9]{6})\s+([\s\S]+)$/i.exec(text)
    return this.save(match?.[1].toLowerCase() ?? '', match?.[2].trim() ?? '')
  }
  private async save(key: string, text: string) {
    const edit = this.edits.get(key)
    if (!edit || edit.until <= Date.now() || !text || text.length > 2000)
      throw Error('请点待办的「修改」获取有效编号，新内容限 2000 字。')
    this.edits.delete(key)
    await this.store.change('edit', text, edit.todo)
    this.forget(edit.todo)
    return this.list(false, edit.page, '已保存修改 · ' + short(text, 42))
  }
  private async toggle(todo: TodoItem, page: number) {
    await this.store.change('toggle', '', todo)
    this.forget(todo)
    return this.list(false, page, todo.completed ? '已恢复到今天' : '已完成，可在清单中恢复')
  }
  private detail(todo: TodoItem, page: number): Card {
    this.check(todo)
    const job = this.assignment(todo)
    const busy = job && !job.outcome
    const actions = []
    if (!job || job.outcome?.complete)
      actions.push(button(todo.completed ? '恢复到今天' : '标记完成', () => this.toggle(todo, page)))
    if (!busy) {
      actions.push(button('修改', () => this.edit(todo, page)))
      if (!todo.completed) actions.push(button('发给会话', () => this.route(todo)))
    }
    return {
      ...card(
        '处理待办',
        todo.text,
        job ? job.target + ' · ' + job.id + ' · ' + this.status(job) : '',
        job?.outcome?.text ?? '',
        actions,
        [button('返回清单', () => this.list(false, page))]
      ),
      neutral: true,
      valid: () => this.current(todo) && this.assignment(todo) === job
    }
  }
  private yesterdayItem(todo: TodoItem, page: number): Card {
    this.check(todo)
    return card('昨日待办 · 只读', todo.text, [
      navigation('返回清单', () => this.list(true, page))
    ])
  }
  list(yesterday = false, page = 0, notice = ''): Card {
    const today = getLocalDateKey()
    const date = yesterday ? shiftDateKey(today, -1) : today
    const items = this.store.read().filter((t) => t.activeDate === date)
    if (!items.length)
      return message(
        notice,
        yesterday
          ? '昨天没有待办。发「待办」查看今天。'
          : '今天还没有待办。发「待办 内容」添加，发「昨日待办」查看昨天。'
      )
    const done = items
      .filter((t) => t.completed)
      .sort((a, b) => completedOrderKey(a) - completedOrderKey(b))
    const pending = items
      .filter((t) => !t.completed)
      .sort((a, b) => pendingOrderKey(a) - pendingOrderKey(b))
    return {
      neutral: true,
      compose: yesterday
        ? undefined
        : { placeholder: '输入今日待办，按回车保存', run: (text) => this.add(text, true, page) },
      ...card(
        `${yesterday ? '昨天 · 只读' : '今天'} · 已完成 ${done.length} / ${items.length}`,
        notice,
        ...pages(
          [...pending, ...done],
          page,
          4,
          (t) => {
            const job = this.assignment(t)
            const preview = short(t.text.replace(/\s+/g, ' '), yesterday ? 240 : 84)
            const detail = [
              t.createdDate < t.activeDate ? carryoverBadgeLabel(t.createdDate, t.activeDate) : '',
              job ? job.target.split(' ')[0] + ' · ' + this.status(job) : ''
            ]
              .filter(Boolean)
              .join(' · ')
            return [
              {
                title: (t.completed ? '✓ ' : '○ ') + preview,
                detail,
                control: !yesterday
                  ? navigation('处理', () => this.detail(t, page))
                  : preview !== t.text
                    ? navigation('查看', () => this.yesterdayItem(t, page))
                    : undefined
              }
            ]
          },
          (p) => this.list(yesterday, p)
        ),
        [
          navigation(yesterday ? '今天' : '昨天', () => this.list(!yesterday)),
          navigation('刷新', () => this.list(yesterday, page, refreshed()))
        ]
      )
    }
  }
}
