import type { TerminalPaneModel as Pane } from '@shared/types'
import type { Request, Settings } from './bot'
import type { Targets } from './targets'
import type { Replies } from './replies'
import type { TaskCards } from './taskCards'
import type { Launcher } from './launch'
import {
  button,
  card,
  message,
  navigation,
  pages,
  refreshed,
  short,
  type Card,
  type Control
} from './cards'
import { needsAttention, unavailable, capabilities } from './terminal'

type Actions = {
  validate: (req: Request) => void
  needsPreview: (req: Request) => boolean
  state: (p: Pane) => string
  canFork: (p: Pane) => boolean
  route: (
    p: Pane,
    req: Request | undefined,
    options: { previewOnly: boolean; page: number }
  ) => Card | Promise<Card>
  cancel: (req: Request) => Control
  saveOption: (req: Request) => Control[]
}
export class SessionPicker {
  constructor(
    private config: Settings,
    private targets: Targets,
    private replies: Replies,
    private tasks: TaskCards,
    private launcher: Launcher,
    private actions: Actions
  ) {}
  list(request?: Request, page = 0, waiting = false, notice = ''): Card {
    if (request) this.actions.validate(request)
    const panes = this.targets.panes.filter(
      (p) =>
        !waiting || this.replies.awaiting(p) || needsAttention(p) || unavailable(p) === '待本机确认'
    )
    const ready = panes.filter((p) => this.actions.state(p) === '空闲')
    const selected = this.targets.current
    // Keep the selected row outside the page slice. Switching never renumbers
    // a session, and no other session is skipped when moving between pages.
    const pinned =
      !request && !waiting && selected && this.actions.state(selected) !== '仅查看'
        ? selected
        : undefined
    const others = pinned ? panes.filter((p) => p !== pinned) : panes
    const direct = request && !this.actions.needsPreview(request)
    if (!this.config.projects.length && !request)
      return message(
        (this.config.shareTodos ? '当前仅开放待办。' : '') +
          '请在电脑的「飞书联动」中授权项目目录。'
      )
    if (waiting && panes.length === 1 && this.replies.awaiting(panes[0]))
      return this.tasks.questions(panes[0])
    if (waiting && !panes.length) return message('没有需要本机确认的会话。')
    const hint = !this.config.projects.length
      ? (this.config.shareTodos ? '当前仅开放待办。' : '') +
        '请在电脑的「飞书联动」中授权项目目录。'
      : !panes.length
        ? '没有正在运行的 AI 会话。'
        : !selected && !request && !waiting
          ? '未选中会话，选择后即可聊天。'
          : ''
    return card(
      request
        ? direct
          ? '选择会话并发送'
          : '选择接收会话'
        : waiting
          ? '待我处理'
          : '我的会话 · ' + panes.length,
      request ? '待发送 · ' + short(request.label ?? request.text, 170) : '',
      hint,
      ...(pinned
        ? [
            {
              title: '🟢 当前会话 · ' + this.targets.label(pinned),
              detail: this.targets.detail(pinned, this.actions.state(pinned)),
              highlighted: true
            }
          ]
        : []),
      notice,
      ...pages(
        others,
        page,
        pinned ? 3 : 4,
        (p) => {
          const state = this.actions.state(p)
          const readonly = !capabilities(p).writable || !this.targets.canShare(p)
          const current = selected === p && !readonly
          const detail = [
            current ? '当前会话' : '',
            this.targets.detail(p, state),
            readonly && this.actions.canFork(p) ? '接续会新开分支' : ''
          ]
            .filter(Boolean)
            .join(' · ')
          const marker = current ? '🟢' : state === '运行中' || state === '等待结果' ? '🔵' : '⚪'
          const title = marker + ' ' + this.targets.label(p)
          if (waiting && this.replies.awaiting(p))
            return [
              {
                title,
                detail,
                control: button('回答', () => this.tasks.questions(this.targets.resolve(p)))
              }
            ]
          if (!this.targets.canShare(p) || (!request && (current || waiting)))
            return [{ title, detail }]
          const label = readonly
            ? this.actions.canFork(p)
              ? '接续'
              : '同项目新建'
            : !request
              ? pinned
                ? '切换'
                : '选择'
              : state !== '空闲'
                ? '检查状态'
                : direct
                  ? '发送到此'
                  : '预览发送'
          const control = request ? button : navigation
          return [
            {
              title,
              detail,
              control: control(
                label,
                () =>
                  this.actions.route(p, request, {
                    previewOnly: state !== '空闲' || !direct,
                    page
                  }),
                !pinned && (selected && ready.includes(selected) ? selected : ready[0]) === p
              )
            }
          ]
        },
        (n) => this.list(request, n, waiting)
      ),
      this.config.projects.length && !waiting
        ? [
            navigation(
              '新建会话',
              () => this.launcher.create('', request),
              !pinned && !ready.length
            ),
            ...(!panes.length || request
              ? [navigation('最近会话', () => this.launcher.history(request))]
              : []),
            navigation('刷新', () => this.list(request, page, waiting, refreshed()))
          ]
        : [],
      request ? [this.actions.cancel(request), ...this.actions.saveOption(request)] : []
    )
  }
}
