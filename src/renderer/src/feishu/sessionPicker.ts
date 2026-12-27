import type { TerminalPaneModel as Pane } from '@shared/types'
import type { Request, Settings } from './bot'
import type { Targets } from './targets'
import { samePane, type Replies } from './replies'
import type { TaskCards } from './taskCards'
import { projectText, type Launcher } from './launch'
import { projectLabel } from './history'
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
import { needsAttention, capabilities } from './terminal'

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
  unlink?: () => Card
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
  unlink(pane: Pane): Control[] {
    const { unlink } = this.actions
    if (!unlink) return []
    const snapshot = { ...pane }
    const epoch = this.targets.epoch
    return [
      button('解除选中', () => {
        const current = this.targets.current
        if (
          epoch !== this.targets.epoch ||
          !samePane(snapshot, current) ||
          snapshot.boundSessionId !== current.boundSessionId ||
          snapshot.boundProviderId !== current.boundProviderId ||
          snapshot.turnSeq !== current.turnSeq
        )
          return message('选中会话已变化，未解除。发「会话」重新核对。')
        return unlink()
      })
    ]
  }
  list(request?: Request, page = 0, waiting = false, notice = ''): Card {
    if (request) this.actions.validate(request)
    const authorized = this.config.projects.length > 0
    const grant =
      (this.config.shareTodos ? '当前仅开放待办。' : '') +
      '请在电脑的「飞书联动 → 管理 → 修改授权」中选择项目。'
    if (!authorized && !request) return message(grant)
    const current = this.targets.current
    const items = this.targets.panes
      .map((pane) => {
        const state = this.actions.state(pane)
        const share = this.targets.canShare(pane)
        const access = capabilities(pane)
        const answering = share && this.replies.awaiting(pane)
        const attention = answering || needsAttention(pane) || state === '待本机确认'
        return { pane, state, share, access, answering, attention }
      })
      .filter((item) => !waiting || item.attention)
    if (waiting && items.length === 1 && items[0].answering)
      return this.tasks.questions(items[0].pane)
    if (waiting && !items.length) return message('没有需要本机确认的会话。')

    // Keep one current destination above every page, including the task picker.
    // Only number rows as they appear so switching and paging keep stable IDs.
    const focus =
      !waiting &&
      items.find(({ pane, state, share }) => pane === current && share && state !== '仅查看')
    const others = focus ? items.filter((item) => item !== focus) : items
    const ready = items.filter(
      ({ state, access, share }) => state === '空闲' && access.writable && share
    )
    const direct = !!request && !this.actions.needsPreview(request)
    const primary = focus || ready[0]
    const render = (item: (typeof items)[number]) => {
      const { pane, state, access, share, answering, attention } = item
      const selected = item === focus || (waiting && pane === current && share)
      const readonly = !access.writable && state !== '正在启动'
      const fork = readonly && share && this.actions.canFork(pane)
      const waitForFork = fork && (pane.status !== 'idle' || attention)
      const running = state === '运行中' || state === '等待结果' || state === '正在提交'
      const marker = selected ? '🟢 当前会话 ·' : attention ? '🟠' : running ? '🔵' : '⚪'
      const label = this.targets.label(pane)
      const suffix = label.lastIndexOf(' · ')
      const heading = suffix > 0 ? short(label.slice(0, suffix), selected ? 23 : 18) : label
      const name = suffix > 0 ? heading + label.slice(suffix) : heading
      const project = projectLabel(pane.cwd, this.config.projects)
      const mode =
        !share || readonly
          ? state === '仅查看'
            ? ''
            : '仅查看'
          : attention || state === '正在启动'
            ? ''
            : access.remotePrompts
              ? '飞书可确认'
              : '本机确认'
      const row = {
        title: marker + ' ' + name,
        detail: [
          state,
          heading.replace(/^#\d+\s/, '') === project ? '' : projectText(project),
          mode,
          waitForFork ? '空闲后可接续' : fork ? '接续会新开分支' : ''
        ]
          .filter(Boolean)
          .join(' · '),
        highlighted: item === focus
      }
      if (!share || waitForFork) return row
      const snapshot = { ...pane }
      if (!request && answering && (waiting || selected))
        return {
          ...row,
          control: button('回答', () => this.tasks.questions(this.targets.resolve(snapshot)))
        }
      if (!request && (selected || waiting)) return row
      const action = readonly
        ? fork
          ? '接续'
          : '同项目新建'
        : !request
          ? focus
            ? '切换'
            : '选择'
          : state !== '空闲'
            ? '检查状态'
            : direct
              ? '发送到此'
              : '预览发送'
      const control = request ? button : navigation
      return {
        ...row,
        control: control(
          action,
          () =>
            this.actions.route(snapshot, request, {
              previewOnly: state !== '空闲' || !direct,
              page
            }),
          item === primary && ready.includes(item)
        )
      }
    }
    const count = items.length
    const pending = items.filter((item) => item.attention).length
    let subtitle: string | undefined
    if (!authorized) subtitle = grant
    else if (!count) subtitle = '没有正在运行的会话，可新建或恢复。'
    else if (request?.once || request?.todo) subtitle = '仅本次发送，当前会话保持不变。'
    else if (!waiting && !request) {
      if (!focus && ready.length) subtitle = '选中会话后即可在聊天框发送任务。'
      else if (!focus && items.every((i) => i.state === '仅查看'))
        subtitle = '当前窗格仅供查看，可新建会话。'
      else if (count > 1 && (pending || ready.length !== count))
        subtitle =
          [ready.length ? ready.length + ' 个空闲' : '', pending ? pending + ' 个待处理' : '']
            .filter(Boolean)
            .join(' · ') || undefined
    }
    const refreshedNotice = notice.startsWith('已刷新') && !!count
    const view = {
      ...card(
        request
          ? direct
            ? '选择会话并发送'
            : '选择接收会话'
          : waiting
            ? '待我处理'
            : count
              ? '我的会话 · ' + count
              : '我的会话',
        refreshedNotice ? '' : notice,
        request
          ? '待发送 · ' + short((request.label ?? request.text).replace(/\s+/g, ' '), 90)
          : '',
        ...(focus ? [render(focus)] : []),
        ...pages(
          others,
          page,
          focus ? 3 : 4,
          (item) => [render(item)],
          (n) => this.list(request, n, waiting)
        ),
        authorized && !waiting
          ? [
              navigation(
                '新建会话',
                () => this.launcher.create('', request),
                !focus && !ready.length
              ),
              navigation('最近会话', () => this.launcher.history(request)),
              navigation('刷新', () => this.list(request, page, waiting, refreshed())),
              ...(focus && !request ? this.unlink(focus.pane) : [])
            ]
          : [],
        request ? [this.actions.cancel(request), ...this.actions.saveOption(request)] : []
      ),
      subtitle: refreshedNotice ? notice : subtitle
    }
    return view
  }
}
