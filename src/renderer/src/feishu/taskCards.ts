import type { TerminalPaneModel as Pane } from '@shared/types'
import { button, card, message, navigation, pages, short, type Card } from './cards'
import type { Replies, TaskInfo } from './replies'
import type { Targets } from './targets'
import type { TodoCards } from './todoCards'

export class TaskCards {
  constructor(
    private replies: Replies,
    private targets: Targets,
    private todos: TodoCards,
    private shareTodos: boolean,
    private previous: () => string
  ) {}
  private find(id: string) {
    const task = this.replies.list().find((t) => t.id === id)
    if (!task || !this.targets.canShare(task.pane))
      throw Error('找不到此任务，可能已过期或分享范围已改变。')
    return task
  }
  list(page = 0): Card {
    const order = [
      'prompt',
      'local',
      'pending',
      'unknown',
      'working',
      'lost',
      'failed',
      'cancelled',
      'done'
    ]
    const tasks = this.replies
      .list()
      .filter((t) => this.targets.canShare(t.pane))
      .sort((a, b) => order.indexOf(a.phase) - order.indexOf(b.phase) || b.sent - a.sent)
    const previous = this.previous()
    if (!tasks.length) return message('本次连接还没有飞书任务。发「##」选择会话。', previous)
    return card(
      '任务进度 · ' + tasks.length,
      page === 0 ? previous : '',
      ...pages(
        tasks,
        page,
        4,
        (t) => [
          {
            title: t.id + ' · ' + this.targets.number(t.pane) + ' · ' + t.status,
            detail:
              new Date(t.sent).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) +
              ' · ' +
              short(t.title, 64),
            control: navigation(t.phase === 'prompt' ? '回答' : '查看', () => this.detail(t.id))
          }
        ],
        (n) => this.list(n)
      ),
      [navigation('刷新进度', () => this.list(page))]
    )
  }
  questions(pane: Pane): Card {
    const questions = this.replies.questions(pane)
    if (questions.length <= 1) return this.replies.reopen(pane, questions[0]?.id)
    const page = (n: number): Card =>
      card(
        '待你回答 · ' + this.targets.label(pane),
        ...pages(
          questions,
          n,
          4,
          (q) => [
            {
              title: short(q.title, 80),
              detail: '',
              control: navigation('回答', () =>
                this.replies.reopen(this.targets.resolve(pane), q.id)
              )
            }
          ],
          page
        )
      )
    return page(0)
  }
  private detail(id: string): Card {
    const t = this.find(id)
    if (t.phase === 'prompt') return this.questions(this.targets.resolve(t.pane))
    return card(
      id + ' · ' + t.status,
      this.targets.label(t.pane),
      short(t.title, 250),
      [
        ...(t.canRead ? [navigation('查看结果', () => this.action(id, '结果'))] : []),
        ...(t.canRetry ? [button('补发结果', () => this.action(id, '补发'))] : []),
        ...(t.canStop ? [button('停止跟踪', () => this.action(id, '停止跟踪'))] : [])
      ],
      [...this.extras(t), navigation('全部进度', () => this.list())],
      t.canStop ? '停止跟踪不会停止终端任务。' : ''
    )
  }
  private extras(t: TaskInfo) {
    return t.canRead
      ? [
          ...(this.shareTodos ? [navigation('转待办', () => this.draft(t.id, true))] : []),
          navigation('交接草稿', () => this.draft(t.id, false))
        ]
      : []
  }
  action(id: string, action: string): Card | Promise<Card> {
    const task = this.find(id)
    if (action === '补发') return this.replies.retry(id)
    if (action === '停止跟踪') return this.replies.stopTracking(id)
    if (action === '转待办' || action === '交接') return this.draft(id, action === '转待办')
    const result = this.replies.result(id, action === '继续读' ? 1 : 0)
    if (task.canRead && action === '结果') result.rows.push(this.extras(task))
    return result
  }
  private draft(id: string, todo: boolean): Card {
    const task = this.find(id)
    if (!task.canRead) throw Error('当前没有可以分享的结果。')
    if (todo && !this.shareTodos) throw Error('本次连接未授权每日待办。')
    // Keep routing hints about other sessions out of transferable text.
    const reply = this.replies.excerpt(id)
    const content = short(
      [this.targets.label(task.pane) + ' · ' + id, task.title, reply].filter(Boolean).join('\n'),
      950
    )
    const make = (value: string): Card => ({
      ...card(
        (todo ? '转为今日待办' : '交接草稿') + ' · ' + id,
        value,
        todo ? '保存前可以重写内容。' : '仅在本人私聊生成，核对后自行转发。',
        [
          button(todo ? '保存到今天' : '生成文字', () => {
            this.find(id)
            return todo ? this.todos.add(value) : message(value)
          }),
          button('取消', () => message('已取消。'))
        ]
      ),
      valid: () =>
        this.replies.list().some((t) => t.id === id && t.canRead && this.targets.canShare(t.pane)),
      compose: { after: true, placeholder: '输入替换内容，回车预览', run: (text) => make(text) }
    })
    return make(content)
  }
}
