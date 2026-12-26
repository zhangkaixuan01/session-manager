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

export class TodoCards {
  private edits = new Map<string, { todo: TodoItem; until: number }>()
  constructor(
    private port: () => TodoPort | null,
    private route: (todo: TodoItem) => Card
  ) {}
  private get store() {
    const port = this.port()
    if (!port) throw Error('待办尚未就绪，请稍后重试或检查本机待办读取状态。')
    return port
  }
  check(t: TodoItem) {
    if (!this.store.read().some((row) => sameTodo(row, t))) throw Error('待办已变更，请重新选择。')
  }
  async add(text: string, fromList = false) {
    if (!text || text.length > 2000) throw Error('请发送「待办 事项内容」，限 2000 字。')
    await this.store.change('add', text)
    return fromList
      ? this.list(false, 0, '已添加')
      : message('已保存到今日待办 · ' + short(text, 60))
  }
  async completeFromReply(todo: TodoItem) {
    await this.store.change('toggle', '', todo)
    return message('已完成 · ' + short(todo.text, 60))
  }
  private edit(todo: TodoItem) {
    this.check(todo)
    if (this.edits.size >= 24) this.edits.clear()
    const key = randomKey().slice(0, 6)
    this.edits.set(key, { todo, until: Date.now() + 600000 })
    return message(
      '修改「' + short(todo.text, 60) + '」时，请在 10 分钟内发送',
      `修改 ${key} 新的内容`
    )
  }
  async update(text: string) {
    const match = /^修改\s+(\w+)\s+([\s\S]+)$/.exec(text)
    const edit = match && this.edits.get(match[1])
    if (!match || !edit || edit.until < Date.now() || match[2].length > 2000)
      throw Error('请点待办的「修改」获取有效编号，新内容限 2000 字。')
    this.edits.delete(match[1])
    await this.store.change('edit', match[2], edit.todo)
    return message('已保存修改 · ' + short(match[2], 60))
  }
  async toggle(todo: TodoItem) {
    await this.store.change('toggle', '', todo)
    return this.list(false, 0, todo.completed ? '已恢复到今天' : '已完成，可在清单中恢复')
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
      compose: yesterday
        ? undefined
        : { placeholder: '输入今日待办，按回车保存', run: (text) => this.add(text, true) },
      ...card(
        `${yesterday ? '昨天' : '今天'} · 已完成 ${done.length} / ${items.length}`,
        notice,
        ...pages(
          [...pending, ...done],
          page,
          4,
          (t) => {
            const carried =
              t.createdDate < t.activeDate
                ? '  ·  ' + carryoverBadgeLabel(t.createdDate, t.activeDate)
                : ''
            return [
              `${t.completed ? '✓' : '○'}  ${short(t.text, 240)}${carried}`,
              [
                button(t.completed ? '恢复到今天' : '标记完成', () => this.toggle(t), !t.completed),
                button('修改', () => this.edit(t)),
                ...(!t.completed ? [button('发给会话', () => this.route(t))] : [])
              ]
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
