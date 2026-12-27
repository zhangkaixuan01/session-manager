import type { TerminalPaneModel as Pane } from '@shared/types'
import { button, card, message, navigation, pages, short, type Card, type Row } from './cards'
import type { Replies, TaskInfo } from './replies'
import type { Targets } from './targets'
import type { TodoCards } from './todoCards'
import { needsAttention, unavailable } from './terminal'

const PAGE_SIZE = 4
const clock = (at: number) =>
  new Date(at).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
const title = (t: TaskInfo) => t.title.replace(/\s+/g, ' ').trim() || '飞书任务'

// In-flight sends require no action. Failed deliveries and uncertain outcomes
// stay ahead of regular work, but never displace a live confirmation.
function priority(t: TaskInfo) {
  if (t.phase === 'prompt') return 0
  if (t.phase === 'local') return 1
  if (t.canRetry) return 2
  if (['unknown', 'failed', 'lost'].includes(t.phase)) return 3
  if (t.phase === 'working' || t.phase === 'pending') return 4
  return 5
}

export class TaskCards {
  constructor(
    private replies: Replies,
    private targets: Targets,
    private todos: TodoCards,
    private shareTodos: boolean,
    private previous: () => string,
    private waiting?: () => Card
  ) {}
  private visible() {
    return this.replies.list().filter((t) => this.targets.canShare(t.pane))
  }
  private find(id: string) {
    const task = this.visible().find((t) => t.id === id)
    if (!task) throw Error('找不到此任务，可能已过期或分享范围已改变。')
    return task
  }
  private local(tasks: TaskInfo[]) {
    const covered = new Set(tasks.filter((t) => priority(t) < 2).map((t) => t.pane.id))
    return this.targets.panes.filter(
      (p) =>
        !covered.has(p.id) &&
        this.targets.canShare(p) &&
        (needsAttention(p) || unavailable(p) === '待本机确认')
    )
  }
  list(page = 0): Card {
    const tasks = this.visible().sort(
      (a, b) => priority(a) - priority(b) || (b.ended ?? b.sent) - (a.ended ?? a.sent)
    )
    const local = this.local(tasks)
    const previous = this.previous()
    const attention = tasks.filter((t) => priority(t) < 4).length + local.length
    const running = tasks.filter((t) => priority(t) === 4).length
    const recent = tasks.filter((t) => priority(t) === 5).length
    const items: (TaskInfo | Pane[])[] = [...tasks]
    if (local.length) items.splice(tasks.filter((t) => priority(t) < 2).length, 0, local)
    const index = Math.max(0, Math.min(page, Math.ceil(items.length / PAGE_SIZE) - 1))
    const shown = items.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE)
    const content = pages(
      items,
      index,
      PAGE_SIZE,
      (entry): Row[] => {
        if (!Array.isArray(entry)) return [this.row(entry, index)]
        const waiting = this.waiting
        const numbers = entry
          .slice(0, 4)
          .map((p) => this.targets.number(p))
          .join('、')
        return [
          {
            title: '🟠 本机待确认 · ' + entry.length + ' 个会话',
            detail: numbers + (entry.length > 4 ? ' 等' : '') + ' · 请在电脑上处理',
            control: waiting ? navigation('查看', waiting) : undefined
          }
        ]
      },
      (n) => this.list(n)
    )
    const home = {
      ...card(
        attention
          ? '待处理 · ' + attention
          : tasks.length
            ? '任务进度'
            : previous
              ? '上次连接待核对'
              : '暂无待处理事项',
        ...content,
        !items.length ? '本次连接还没有飞书任务。点「会话」选好目标后，直接发消息。' : '',
        index === 0 ? previous : '',
        [navigation('刷新进度', () => this.list(index))]
      ),
      subtitle:
        [running ? '进行中 ' + running : '', recent ? '最近结果 ' + recent : '']
          .filter(Boolean)
          .join(' · ') || undefined,
      neutral: true,
      valid: () => {
        const visible = new Set(this.visible().map((t) => t.id))
        return shown.every((entry) =>
          Array.isArray(entry)
            ? entry.every((p) => this.targets.canShare(p))
            : visible.has(entry.id)
        )
      }
    }
    return home
  }
  private row(t: TaskInfo, page: number) {
    const answered = t.phase === 'done' && t.canRead
    const status = t.canRetry
      ? '结果待补发'
      : t.phase === 'pending'
        ? '正在发送结果'
        : t.phase === 'unknown'
          ? t.canStop
            ? '状态待核对'
            : '结果未知'
          : t.status
    const label = t.phase === 'prompt' ? '回答' : answered ? '结果' : '查看'
    const marker = priority(t) < 4 ? '🟠' : priority(t) === 4 ? '🔵' : '⚪'
    return {
      title: marker + ' ' + t.id + ' · ' + this.targets.number(t.pane) + ' · ' + status,
      detail: clock(t.ended ?? t.sent) + ' · ' + short(title(t), 36),
      control: navigation(label, () =>
        answered ? this.read(t.id, 0, page) : this.detail(t.id, page)
      )
    }
  }
  private back(page: number) {
    return navigation('返回列表', () => this.list(page))
  }
  questions(pane: Pane, origin = 0, page = 0): Card {
    const live = this.targets.resolve(pane)
    if (!this.targets.canShare(live)) throw Error('会话关联已变化，请在电脑上核对。')
    const questions = this.replies.questions(live)
    // Preserve the original single-use callbacks, deadlines and full context
    // of an authorization card. A progress view must never itself grant access.
    if (questions.length <= 1) return this.replies.reopen(live, questions[0]?.id)
    return {
      ...card(
        '待你回答 · ' + this.targets.label(live),
        ...pages(
          questions,
          page,
          PAGE_SIZE,
          (q) => [
            {
              title: short(q.title, 64),
              detail: '',
              control: navigation('回答', () =>
                this.replies.reopen(this.targets.resolve(live), q.id)
              )
            }
          ],
          (n) => this.questions(live, origin, n)
        ),
        [this.back(origin)]
      ),
      neutral: true,
      valid: () => {
        if (!this.targets.canShare(live)) return false
        const current = this.replies.questions(live)
        return questions.every((q) => current.some((c) => c.id === q.id && c.title === q.title))
      }
    }
  }
  private detail(id: string, page: number): Card {
    const t = this.find(id)
    if (t.phase === 'prompt') return this.questions(t.pane, page)
    const note =
      t.phase === 'local'
        ? '请在电脑上处理，确认后继续跟踪。'
        : t.canRetry
          ? '仅补发已有结果，不会重新执行任务。'
          : t.phase === 'unknown' || t.phase === 'lost'
            ? '请在电脑上核对本轮状态。'
            : ''
    const view = {
      ...card(
        id + ' · ' + t.status,
        short(title(t), 180),
        note,
        [
          t.canRead
            ? navigation('查看结果', () => this.read(id, 0, page))
            : navigation('刷新状态', () => this.detail(id, page)),
          this.back(page)
        ],
        t.canRetry ? [button('补发结果', () => this.retry(id, page))] : [],
        t.canStop ? [navigation('停止跟踪', () => this.stop(id, page))] : []
      ),
      subtitle: this.targets.label(t.pane) + ' · ' + clock(t.sent) + ' 发起',
      neutral: true,
      valid: () => this.visible().some((item) => item.id === id)
    }
    return view
  }
  private stop(id: string, page: number): Card {
    const t = this.find(id)
    if (!t.canStop) throw Error('任务不在跟踪中，已有结果不会删除。')
    return {
      ...card(
        '确认停止跟踪 · ' + id,
        this.targets.label(t.pane),
        short(title(t), 90),
        '终端任务可能继续运行。停止跟踪后，机器人不再转发本轮提问和结果。',
        [
          button('继续跟踪', () => this.detail(id, page)),
          button('确认停止跟踪', () => {
            const current = this.find(id)
            if (!current.canStop || current.phase !== t.phase)
              throw Error('任务状态已变化，请重新查看进度。')
            this.replies.stopTracking(id)
            return card('已停止跟踪 · ' + id, '未停止终端任务，请在电脑上查看。', [this.back(page)])
          })
        ]
      ),
      neutral: true,
      valid: () =>
        this.visible().some((item) => item.id === id && item.canStop && item.phase === t.phase)
    }
  }
  private async retry(id: string, page: number) {
    this.find(id)
    const retry = await this.replies.retry(id)
    if (retry.title) retry.rows.push([this.back(page)])
    return retry
  }
  private read(id: string, part: number, page: number): Card {
    const t = this.find(id)
    if (!t.canRead) return this.detail(id, page)
    const count = t.pageCount ?? 0
    // Typing “继续读” on a short reply simply opens the whole answer.
    if (!count) part = 0
    const result = this.replies.result(id, part)
    const jump = (label: string, next: number) => navigation(label, () => this.read(id, next, page))
    const nav = []
    if (part > 1) nav.push(jump('上一页', part - 1))
    if (part < count) nav.push(jump(part ? '下一页' : '继续读', part + 1))
    if (part === 0 && count > 2) nav.push(jump('末页', count))
    if (part && (part === count || part === 1)) nav.push(jump('回到节选', 0))
    if (!part) {
      nav.push(
        ...(t.canRetry ? [button('补发结果', () => this.retry(id, page))] : []),
        ...(t.canExport && this.shareTodos
          ? [navigation('转待办', () => this.draft(id, true, page))]
          : []),
        ...(t.canExport ? [navigation('交接草稿', () => this.draft(id, false, page))] : [])
      )
    }
    nav.push(this.back(page))
    for (let i = 0; i < nav.length; i += 2) result.rows.push(nav.slice(i, i + 2))
    return {
      ...result,
      neutral: true,
      valid: () => this.targets.canShare(t.pane) && (result.valid?.() ?? true)
    }
  }
  action(id: string, action: string): Card | Promise<Card> {
    if (action === '补发') return this.retry(id, 0)
    if (action === '停止跟踪') return this.stop(id, 0)
    if (action === '转待办' || action === '交接') return this.draft(id, action === '转待办', 0)
    return this.read(id, action === '继续读' ? 1 : 0, 0)
  }
  private draft(id: string, todo: boolean, page: number): Card {
    const task = this.find(id)
    if (!task.canExport) throw Error('本轮没有可分享的回答正文。')
    if (todo && !this.shareTodos) throw Error('本次连接未授权每日待办。')
    const content = short(
      [this.targets.label(task.pane) + ' · ' + id, task.title, this.replies.excerpt(id)]
        .filter(Boolean)
        .join('\n'),
      950
    )
    const valid = () => this.visible().some((item) => item.id === id && item.canExport)
    const make = (value: string): Card => {
      if (!valid()) throw Error('结果已过期或分享范围已改变。')
      return {
        ...card(
          (todo ? '转为今日待办' : '交接草稿') + ' · ' + id,
          value,
          todo ? '保存前可以重写内容。' : '仅在本人私聊生成，核对后自行转发。',
          [
            button(todo ? '保存到今天' : '生成文字', () => {
              if (!valid()) throw Error('结果已过期或分享范围已改变。')
              return todo ? this.todos.add(value) : { ...message(value), valid }
            }),
            button('取消', () => this.read(id, 0, page))
          ]
        ),
        valid,
        neutral: true,
        compose: { after: true, placeholder: '输入替换内容，回车预览', run: (text) => make(text) }
      }
    }
    return make(content)
  }
}
