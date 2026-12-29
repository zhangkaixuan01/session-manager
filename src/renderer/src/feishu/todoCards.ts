import type { TodoItem } from '@shared/types'
import {
  getLocalDateKey,
  shiftDateKey,
  todosOnDay,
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
  type Card,
  type Row
} from './cards'
import { SHORT_REPLY } from './richReply'
import { requireToday, sameTodo, type TodoPort } from './todos'

type View = { section: 'today' | 'done' | 'yesterday'; page: number; returnPage?: number }
type Edit = { todo: TodoItem; until: number; view: View }
type Assignment = {
  id: string
  todo: TodoItem
  target: string
  canShare: () => boolean
  outcome?: { status: string; text: string; complete: boolean; until: number }
}

const preview = (text: string, size = 36) => short(text.replace(/\s+/g, ' ').trim(), size)
const carryover = (todo: TodoItem) =>
  todo.createdDate < todo.activeDate ? carryoverBadgeLabel(todo.createdDate, todo.activeDate) : ''

function itemAction(todo: TodoItem, job?: Assignment) {
  if (!job) return todo.completed ? '查看' : '处理'
  if (!job.outcome) return '进度'
  return job.outcome.complete ? '验收' : '查看'
}

export class TodoCards {
  private edits = new Map<string, Edit>()
  // Only the current pairing holds these links. Never store AI output in todos.json.
  private assignments = new Map<string, Assignment>()
  // A picker can outlive its assignment, e.g. after result expiry or eviction.
  // Never derive its validity solely from the absence of a current job.
  private versions = new Map<string, symbol>()
  constructor(
    private port: () => TodoPort | null,
    private route: (todo: TodoItem, version: symbol) => Card
  ) {}
  get ready() {
    return !!this.port()
  }
  private get store() {
    const port = this.port()
    if (!port) throw Error('待办尚未就绪，请稍后重试或检查本机待办读取状态。')
    return port
  }
  private checkRow(t: TodoItem, yesterday = false) {
    if (yesterday) {
      if (t.activeDate !== shiftDateKey(getLocalDateKey(), -1))
        throw Error('日期已变化，请重新查看昨日待办。')
    } else requireToday(t.activeDate)
    if (!this.store.read().some((row) => sameTodo(row, t))) throw Error('待办已变更，请重新选择。')
  }
  check(t: TodoItem, version: symbol | undefined) {
    this.checkRow(t)
    if (this.store.isEditing(t.id)) throw Error('该待办正在电脑上编辑，请结束编辑后重新分派。')
    const job = this.assignment(t)
    if (!version || this.versions.get(t.id) !== version || t.completed || (job && !job.outcome))
      throw Error('待办已分派或状态已变更，请从最新清单重新分派。')
  }
  canDispatch(t: TodoItem, version: symbol | undefined) {
    try {
      this.check(t, version)
      return true
    } catch {
      return false
    }
  }
  private current(todo: TodoItem) {
    return (
      todo.activeDate === getLocalDateKey() &&
      !!this.port()
        ?.read()
        .some((row) => sameTodo(row, todo))
    )
  }
  private forget(todo: TodoItem) {
    for (const [key, edit] of this.edits) if (edit.todo.id === todo.id) this.edits.delete(key)
    this.assignments.delete(todo.id)
    this.versions.delete(todo.id)
  }
  private assignment(todo: TodoItem) {
    const job = this.assignments.get(todo.id)
    if (!job) return
    if ((job.outcome && job.outcome.until <= Date.now()) || !job.canShare()) {
      this.forget(todo)
      return
    }
    // A rollover moves an unfinished item to today without changing its identity.
    if (!todo.completed && job.todo.createdAt === todo.createdAt && job.todo.text === todo.text)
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
    if (text && !job.outcome.text) job.outcome.text = short(text, SHORT_REPLY)
    // Bound retained excerpts, keeping in-flight tasks visible.
    if (this.assignments.size > 50) {
      for (const item of this.assignments.values()) {
        if (!item.outcome || item === job) continue
        this.forget(item.todo)
        if (this.assignments.size <= 50) break
      }
    }
  }
  private status(job: Assignment) {
    const outcome = job.outcome
    return !outcome ? '处理中' : outcome.complete ? '待验收' : outcome.status
  }
  canComplete(todo: TodoItem, id: string | undefined) {
    const job = this.assignment(todo)
    return !!job?.outcome?.complete && job.id === id && this.current(todo)
  }
  completion(todo: TodoItem, id: string | undefined) {
    return button(
      '标记完成',
      async () => {
        if (!this.canComplete(todo, id)) throw Error('待办已变更或重新分派，请查看最新清单。')
        await this.store.change('toggle', '', todo)
        this.forget(todo)
        return message('已完成 · ' + preview(todo.text))
      },
      true
    )
  }
  async add(text: string, fromList = false, page = 0, day = getLocalDateKey()) {
    requireToday(day)
    if (!text || text.length > 2000) throw Error('请发送「待办 事项内容」，限 2000 字。')
    await this.store.change('add', text, undefined, day)
    return fromList
      ? this.list(false, page, '已添加 · ' + preview(text, 18))
      : message('已保存到今日待办 · ' + preview(text))
  }
  yesterdayExtra(text: string): Card {
    const day = getLocalDateKey()
    if (text.length > 2000)
      return message('昨日待办仅供查看。要添加到今天，请发「待办 事项内容」，限 2000 字。')
    return {
      ...card('昨日待办只读', text, [
        button('添加到今天', () => this.add(text, false, 0, day)),
        button('查看昨天', () => this.list(true)),
        button('取消', () => message('已取消，未添加待办。'))
      ]),
      neutral: true
    }
  }
  private edit(todo: TodoItem, view: View): Card {
    this.checkRow(todo)
    const now = Date.now()
    for (const [key, entry] of this.edits) {
      if (entry.until <= now || entry.todo.id === todo.id) this.edits.delete(key)
    }
    if (this.edits.size >= 24) this.edits.delete(this.edits.keys().next().value!)
    let key = randomKey().slice(0, 6)
    while (this.edits.has(key)) key = randomKey().slice(0, 6)
    const edit = { todo, until: now + 600000, view }
    this.edits.set(key, edit)
    return {
      ...card('修改待办', todo.text, '也可发「修改 ' + key + ' 新的内容」', [
        button('取消修改', () => {
          this.edits.delete(key)
          return this.show(view, '已取消修改')
        })
      ]),
      neutral: true,
      expiresAt: edit.until,
      valid: () => this.edits.get(key) === edit && this.current(todo),
      compose: {
        placeholder: '输入新内容，回车保存',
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
    this.checkRow(edit.todo)
    await this.store.change('edit', text, edit.todo)
    this.forget(edit.todo)
    return this.show(edit.view, '已保存修改 · ' + preview(text, 18))
  }
  private async toggle(todo: TodoItem, view: View): Promise<Card> {
    this.checkRow(todo)
    const saved = await this.store.change('toggle', '', todo)
    this.forget(todo)
    // Never re-bind undo to a later completion, even in the same millisecond.
    if (!saved || !this.store.read().includes(saved) || saved.activeDate !== getLocalDateKey())
      return this.show(view, '待办已变化，已刷新清单')
    if (todo.completed) return this.list(false, view.returnPage ?? view.page, '已恢复到今天')
    return this.show(view, {
      title: '已完成 · ' + preview(todo.text, 18),
      detail: '',
      control: button('撤销', () => {
        if (!this.store.read().includes(saved)) throw Error('待办已变更，请刷新清单。')
        return this.toggle(saved, view)
      })
    })
  }
  private detail(todo: TodoItem, view: View, expanded = false): Card {
    this.checkRow(todo)
    const job = this.assignment(todo)
    const version = this.versions.get(todo.id) ?? Symbol()
    this.versions.set(todo.id, version)
    const busy = job && !job.outcome
    const result = job?.outcome?.text ?? ''
    const lines = result.split('\n', 4)
    const compact = short(lines.slice(0, 3).join('\n') + (lines.length > 3 ? '…' : ''), 120)
    const actions = []
    const more = []
    if (busy) {
      actions.push(button('刷新进度', () => this.detail(todo, view)))
    } else {
      if (!job || job.outcome?.complete)
        actions.push(
          button(todo.completed ? '恢复到今天' : '标记完成', () => this.toggle(todo, view))
        )
      if (!todo.completed)
        actions.push(
          button(job ? '重新分派' : '发给会话', () => {
            this.check(todo, version)
            return this.route(todo, version)
          })
        )
      more.push(button('修改', () => this.edit(todo, view)))
    }
    const back = button('返回清单', () => this.show(view))
    if (busy) actions.push(back)
    else more.push(back)
    const title = job ? '待办 · ' + this.status(job) : todo.completed ? '已完成的待办' : '今日待办'
    const detail = job ? job.target + ' · ' + job.id : carryover(todo)
    return {
      ...card(
        title,
        { title: todo.text, detail, highlighted: !!result },
        expanded ? result : compact,
        compact !== result
          ? [button(expanded ? '收起结果' : '展开结果', () => this.detail(todo, view, !expanded))]
          : [],
        actions,
        more
      ),
      neutral: true,
      valid: () =>
        this.current(todo) &&
        this.assignment(todo) === job &&
        this.versions.get(todo.id) === version
    }
  }
  private item(todo: TodoItem, view: View): Row {
    const title = preview(todo.text)
    if (view.section === 'yesterday') {
      const control =
        title !== todo.text
          ? navigation('查看', () => {
              this.checkRow(todo, true)
              return card('昨日待办 · 只读', todo.text, [
                navigation('返回清单', () => this.show(view))
              ])
            })
          : undefined
      return { title: (todo.completed ? '✓ ' : '○ ') + title, detail: carryover(todo), control }
    }
    const job = this.assignment(todo)
    const status = job ? job.target.split(' ')[0] + ' · ' + this.status(job) : ''
    return {
      title,
      detail: [status, carryover(todo)].filter(Boolean).join(' · '),
      control: navigation(itemAction(todo, job), () => this.detail(todo, view))
    }
  }
  list(yesterday = false, page = 0, notice = ''): Card {
    return this.show({ section: yesterday ? 'yesterday' : 'today', page }, notice)
  }
  private show(view: View, notice: Row = ''): Card {
    const { section, page } = view
    const yesterday = section === 'yesterday'
    const today = getLocalDateKey()
    const date = yesterday ? shiftDateKey(today, -1) : today
    const items = todosOnDay(this.store.read(), date)
    const done = items.filter((t) => t.completed)
    const pending = items.filter((t) => !t.completed)
    const visible = yesterday ? [...pending, ...done] : section === 'done' ? done : pending
    const title = yesterday ? '昨日待办 · 只读' : section === 'done' ? '今日已完成' : '今日待办'
    const subtitle = yesterday
      ? '共 ' + items.length + ' 项'
      : '未完成 ' + pending.length + ' · 已完成 ' + done.length
    const empty = yesterday
      ? '昨天没有待办。'
      : section === 'done'
        ? '暂无已完成项。'
        : done.length
          ? '今天的待办已全部完成。'
          : '还没有待办。发「待办 内容」添加。'
    const footer = []
    if (section === 'today') {
      const open = (section: 'done' | 'yesterday') =>
        this.show({ section, page: 0, returnPage: page })
      if (done.length) footer.push(navigation('已完成', () => open('done')))
      footer.push(navigation('昨天', () => open('yesterday')))
    } else {
      footer.push(navigation('今天', () => this.list(false, view.returnPage)))
    }
    footer.push(navigation('刷新', () => this.show(view, refreshed())))
    return {
      ...card(
        title,
        notice,
        !visible.length ? empty : '',
        ...pages(
          visible,
          page,
          4,
          (t) => [this.item(t, view)],
          (n) => this.show({ ...view, page: n })
        ),
        footer
      ),
      ...(items.length ? { subtitle } : {}),
      neutral: true,
      compose:
        section === 'today'
          ? {
              after: true,
              placeholder: '添加待办，回车保存',
              run: (text) => this.add(text, true, page, today)
            }
          : undefined
    }
  }
}
