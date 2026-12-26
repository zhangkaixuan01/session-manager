import type {
  ProviderAvailability,
  ProviderId,
  SessionMeta,
  TerminalPaneModel as Pane,
  TodoItem
} from '@shared/types'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import { baseName, providerShortLabel } from '../utils'
import {
  button,
  card,
  Controls,
  message,
  navigation,
  pages,
  refreshed,
  short,
  type Card
} from './cards'
import { samePane, Replies, Feedback, type ReactTo, type Address } from './replies'
import { escapePane, submit, unavailable, validPrompt, needsAttention } from './terminal'
import type { TodoPort } from './todos'
import { Launcher, type Launch } from './launch'
import type { Outbound } from './layout'
import { TodoCards } from './todoCards'
import { NoticeDelivery } from './noticeDelivery'
import type { PendingNotice } from '../terminal/desktopNotice'

export type BotEvent = {
  kind: 'online' | 'paired' | 'retry' | 'text' | 'menu' | 'button' | 'unsupported'
  text?: string
  update?: string
  input?: string
  createdAt?: number
  receipt?: string
}
export interface WorkspaceData {
  workspace: TerminalWorkspace
  providerAvailability: ProviderAvailability
  allSessions: SessionMeta[]
  mountForTodos: () => void
}
export interface Settings {
  projects: string[]
  shareTodos: boolean
  preview: boolean
}
export interface Request {
  receipt?: string
  confirm?: boolean
  used?: boolean
  text: string
  todo?: TodoItem
}

export class Bot {
  private controls = new Controls()
  private numbers = new Map<string, number>()
  private selected?: Address
  private notices = new NoticeDelivery()
  private online = false
  dispose() {
    this.replies.dispose()
  }
  connectionChanged(online: boolean) {
    this.online = online
    if (!online) this.notices.releaseWaiting()
  }
  remoteDelivery(notice: PendingNotice) {
    if (this.online) return this.notices.wait(notice)
  }
  private todos: TodoCards
  private feedback: Feedback
  private replies: Replies
  private launcher: Launcher
  private opening = new Map<string, { launch: Launch; at: number; warned?: boolean }>()
  private get panes() {
    return Object.values(this.data().workspace.panes).filter(
      (p) =>
        p.agentKind !== 'shell' && p.status !== 'exited' && this.config.projects.includes(p.cwd)
    )
  }
  private get current() {
    const selected = this.selected
    return selected && this.panes.find((p) => samePane(selected, p))
  }
  constructor(
    private link: string,
    private config: Settings,
    private data: () => WorkspaceData,
    port: () => TodoPort | null,
    private live: () => boolean,
    private send: (payload: Outbound, update?: string) => Promise<void>,
    private confirmSend: () => boolean,
    react: ReactTo
  ) {
    this.feedback = new Feedback(react)
    this.launcher = new Launcher(
      config.projects,
      data,
      (req) => this.list(req),
      (id, launch) => this.started(id, launch),
      (req) => this.validate(req),
      (req) => this.needsPreview(req)
    )
    this.todos = new TodoCards(
      () => (config.shareTodos ? port() : null),
      (t) => this.list({ text: t.text, todo: t, confirm: this.confirmSend() })
    )
    this.replies = new Replies(
      (id) => this.panes.find((p) => p.id === id),
      config.preview,
      this.feedback,
      (turn, status, text, complete) => {
        const { source, destination } = turn.identity()
        const todo = turn.todo
        if (status === '需要本机确认') {
          return card(status + ' · ' + source, text, destination, [
            navigation('待我处理', () => this.list(undefined, 0, true))
          ])
        }
        if (todo && complete) {
          return {
            ...card(status + ' · ' + source, text, destination, [
              button('标记完成', () => this.todos.completeFromReply(todo), true)
            ]),
            preserve: true
          }
        }
        return message(status === '已回复' ? source : status + ' · ' + source, text, destination)
      },
      async (message) => {
        if (!this.live()) return false
        await this.post(message)
        return this.live()
      }
    )
  }
  async check() {
    // A pane update can arrive while the socket reconnects. Do not consume
    // results or mark prompts posted until the paired connection resumes.
    if (!this.online || !this.live()) return
    await this.checkOpening()
    await this.replies.check()
  }
  private post(info: Card, update?: string) {
    if (info.updateOnly && !update) return Promise.resolve()
    return this.send(this.controls.render(info), update)
  }
  async handle(event: BotEvent) {
    let result: Card
    let update =
      event.kind === 'button' && this.controls.preserve(event.text ?? '') ? undefined : event.update
    try {
      result = await this.command(event)
    } catch (e) {
      update = undefined
      result = message(e instanceof Error ? e.message : '操作未能确认，请先检查本机状态。')
    }
    if (!this.live()) return
    if (update && result.collapse) result.updateOnly = true
    if (update && result.refreshSource) {
      await this.post(result)
      // Move the current-session marker in place, never duplicate the list.
      if (this.live()) await this.post({ ...result.refreshSource(), updateOnly: true }, update)
    } else await this.post(result, update)
  }
  private help() {
    return message(
      '发「#」查看当前会话，「##」列出全部会话。🟢 表示当前选中。',
      '发「#2」或「切换 2」切换会话，发「#2 任务内容」' +
        (this.confirmSend() ? '预览。' : '直接执行。'),
      '发「esc」或「停止」中断当前任务，发「#2 esc」指定会话。',
      '发「新建 Claude」「新建 Codex」「新建 Gemini」指定引擎，可在后面加会话名。',
      '还可以发「最近会话」「待我处理」「解除选中」。',
      this.config.shareTodos ? '发「待办」看清单，「待办 内容」添加事项。' : '',
      '按钮无响应时发「操作」查看文字选项。'
    )
  }
  // Some installations have a single "More" button instead of a submenu.
  private more() {
    return card(
      '更多',
      [
        navigation('新建会话', () => this.launcher.create()),
        navigation('最近会话', () => this.launcher.history()),
        navigation('待我处理', () => this.list(undefined, 0, true))
      ],
      this.current ? [button('解除选中', () => this.unlink())] : []
    )
  }
  private unlink() {
    this.selected = undefined
    return message('已解除选中，下次发送时再选择会话。')
  }
  private async interrupt(p: Pane | undefined, createdAt?: number) {
    if (!p) return message('未选中会话。发「会话」查看编号，或发「#2 esc」指定会话。')
    await escapePane(this.link, p, this.replies.canInterrupt(p), createdAt)
    this.replies.interrupt(p)
    const { source, destination } = this.identity(p)
    return message((p.structured ? '已请求中断 · ' : '已发送 Esc · ') + source, destination)
  }
  private async command({ kind, text = '', input, receipt, createdAt }: BotEvent): Promise<Card> {
    if (kind === 'button') return this.controls.click(text, input, receipt)
    if (kind === 'paired')
      return message(
        '已配对，仅限本人私聊。',
        this.config.projects.length
          ? '发「##」选择会话，「#」查看当前会话，或直接发任务。发「帮助」查看用法。'
          : '发「待办」查看清单，发「待办 内容」添加事项。'
      )
    if (kind === 'unsupported')
      return message('暂时只接收文字，图片、附件和合并转发不会投递到终端。')
    if (kind === 'menu') {
      const menu: Record<string, string> = {
        sm_sessions: '会话',
        sm_todos: '待办',
        sm_more: '更多',
        sm_new: '新建',
        sm_recent: '最近会话',
        sm_wait: '待我处理',
        sm_unlink: '解除选中',
        sm_settings: '提醒设置'
      }
      text = Object.hasOwn(menu, text) ? menu[text] : '更多'
    }
    text = text.replace(/^((?:每日|昨日)?)代办(?=\s|$)/, '$1待办')
    if (text === '操作') return this.controls.choices()
    if (/^操作\s+/.test(text)) {
      if (/^操作\s+[a-f0-9]{6}\s+\d+$/i.test(text)) return this.controls.shortcut(text)
      return this.controls.choices()
    }
    if (text === '#') {
      const current = this.current
      return current
        ? message('当前选中 🟢 ' + this.label(current) + ' · ' + this.state(current))
        : message('未选中会话，发「##」查看并选择。')
    }
    if (text === '##') return this.list()
    const stop = /^(?:esc|停止)$/i
    if (stop.test(text)) return this.interrupt(this.current, createdAt)
    const direct = /^(?:切换\s*#?|选择\s*#?|#)(\d+)(?:\s+([\s\S]+))?$/.exec(text)
    if (direct) {
      const pane = this.panes.find(
        (p) => this.numbers.get(p.id + ':' + p.incarnation) === Number(direct[1])
      )
      if (!pane) {
        this.feedback.set(receipt, 'failed')
        throw Error('没有这个编号，请先发「会话」查看本次连接里的编号。')
      }
      if (direct[2] && stop.test(direct[2].trim())) return this.interrupt(pane, createdAt)
      const changed = !samePane(pane, this.current)
      const result = await this.route(
        pane,
        direct[2] ? { text: direct[2], receipt, confirm: this.confirmSend() } : undefined
      )
      // A numbered direct send can change where the next plain message goes.
      // Announce only a successful switch, never a busy or preview-only route.
      if (direct[2] && changed && result.updateOnly && samePane(pane, this.current))
        return message('🔄 已切换会话', '🟢 ' + this.label(pane), '本条已发送，后续消息也会发到这里。')
      return result
    }
    if (/^(?:#\s*\d|(?:切换|选择)\s*#?\d)/.test(text)) {
      this.feedback.set(receipt, 'failed')
      throw Error('会话编号后请加空格，例如「#2 检查代码」。任务未发送。')
    }
    if (['会话', '我的会话', '状态', '切换会话', '选择会话', '会话列表'].includes(text))
      return this.list()
    // Retired bot commands must never fall through to the selected terminal.
    if (['提醒设置', '开启任务提醒', '关闭任务提醒'].includes(text))
      return message('飞书发起的任务会自动回复。发「待我处理」查看待确认事项。')
    if (text === '帮助') return this.help()
    if (text === '更多' || text === '菜单') return this.more()
    if (text === '待我处理') return this.list(undefined, 0, true)
    if (text === '解除选中') return this.unlink()
    if (['最近会话', '历史', '历史会话', '恢复会话'].includes(text)) return this.launcher.history()
    if (/^新建(?:会话)?(?:\s|$)/.test(text)) {
      const name = text.replace(/^新建(?:会话)?/, '').trim()
      const parts = /^(claude|codex|gemini)(?:\s+(.+))?$/i.exec(name)
      return this.launcher.create(
        parts ? (parts[2] ?? '') : name,
        undefined,
        0,
        parts?.[1].toLowerCase() as ProviderId | undefined
      )
    }
    if (/^(?:每日待办|待办|修改|昨日待办)(?:\s|$)/.test(text)) {
      if (!this.config.shareTodos) throw Error('本次连接未授权每日待办。')
      if (text === '待办' || text === '每日待办' || text === '昨日待办')
        return this.todos.list(text === '昨日待办')
      if (text.startsWith('修改')) return this.todos.update(text)
      return this.todos.add(text.replace(/^(?:每日)?待办\s+/, '').trim())
    }
    if (/^配对(?:\s|$)/.test(text)) return message('已配对。发「帮助」查看用法。')
    const target = this.current
    const req = { text, receipt, confirm: this.confirmSend() }
    return target ? this.route(target, req) : this.list(req)
  }
  private number(p: Pane) {
    const key = p.id + ':' + p.incarnation
    if (!this.numbers.has(key)) this.numbers.set(key, this.numbers.size + 1)
    return '#' + this.numbers.get(key)
  }
  private label(p: Pane) {
    const session =
      p.boundSessionId &&
      this.data().allSessions.find(
        (s) =>
          s.providerId === p.boundProviderId &&
          s.sessionId === p.boundSessionId &&
          s.projectDir === p.cwd
      )
    const name = p.customTitle || (session && session.title) || baseName(p.cwd)
    return (
      this.number(p) +
      ' ' +
      short(name.replace(/\s+/g, ' '), 38) +
      ' · ' +
      (p.agentKind === 'shell' ? 'Shell' : providerShortLabel(p.agentKind))
    )
  }
  private identity(origin: Pane) {
    const current = this.current
    const active = samePane(origin, current)
    const source = this.panes.find((p) => samePane(origin, p)) ?? origin
    return {
      source: (active ? '🟢 ' : '⚪ ') + this.label(source),
      destination: active
        ? ''
        : current
          ? '当前选中 🟢 ' + this.label(current)
          : '未选中会话，发「##」查看并选择。'
    }
  }
  private state(p: Pane) {
    if (this.replies.awaiting(p)) return '待你回答'
    const reason = unavailable(p)
    if (reason === '仅查看' && this.opening.has(p.id)) return '正在启动'
    return reason || (this.replies.has(p.id) ? '等待结果' : '空闲')
  }
  private resolve(snapshot: Pane) {
    const pane = this.panes.find((p) => samePane(snapshot, p))
    if (!pane) throw Error('窗格已退出、重启或换绑，请刷新会话。')
    return pane
  }
  private selectedMessage(p: Pane, heading: string) {
    const state = this.state(p)
    return message(
      heading,
      '🟢 ' + this.label(p),
      state === '空闲' ? '后续消息将发送至此会话。' : state + '，请等空闲后再发送。'
    )
  }
  private needsPreview(req: Request) {
    return !!req.confirm || this.confirmSend()
  }
  private validate(req: Request) {
    if (req.used) throw Error('这条任务已处理或取消，请重新发送。')
    if (req.todo) this.todos.check(req.todo)
    if (!validPrompt(req.text)) {
      this.feedback.set(req.receipt, 'failed')
      throw Error('只支持 8 KB 以内的普通任务文字，不能包含终端命令前缀或控制字符。')
    }
  }
  private canFork(p: Pane) {
    return (
      (p.agentKind === 'claude' || p.agentKind === 'codex') &&
      p.launchKind === p.agentKind &&
      p.boundProviderId === p.agentKind &&
      !!p.boundSessionId
    )
  }
  private route(
    snapshot: Pane,
    request?: Request,
    options: { previewOnly?: boolean; page?: number } = {}
  ): Card | Promise<Card> {
    const p = this.resolve(snapshot)
    if (request) this.validate(request)
    const state = this.state(p)
    if (state === '仅查看') {
      if (p.agentKind === 'shell') throw Error('普通终端不能接收飞书任务。')
      const fork = this.canFork(p)
      return this.launcher.confirm({
        cwd: p.cwd,
        provider: p.agentKind,
        title: fork ? short(p.customTitle || baseName(p.cwd), 40) + ' · 接续' : '',
        fork: fork ? p : undefined,
        request
      })
    }
    if (!request) {
      this.selected = p
      const result = this.selectedMessage(p, '🔄 已切换会话')
      if (options.page !== undefined)
        result.refreshSource = () => this.list(undefined, options.page)
      return result
    }
    if (state === '空闲')
      return options.previewOnly || this.needsPreview(request)
        ? this.preview(p, request)
        : this.dispatch(p, request)
    this.feedback.set(request.receipt, 'attention')
    const opening = this.opening.get(p.id)
    if (opening && (!opening.launch.request || opening.launch.request.used)) {
      opening.launch.request = request
      opening.launch.sendWhenReady = false
    }
    const { source, destination } = this.identity(p)
    return card(
      '等待会话就绪',
      source + ' · ' + state,
      destination,
      short(request.text, 220),
      opening?.launch.request === request
        ? '已保留任务，启动后会发来预览。'
        : '未发送。就绪后重试，或改发其他会话。',
      [
        button(
          this.needsPreview(request) ? '再检查' : '重试发送',
          () => this.route(p, request),
          true
        ),
        button('重选会话', () => this.list(request)),
        this.cancel(request)
      ]
    )
  }
  private cancel(request: Request) {
    return button('取消', () => {
      this.validate(request)
      request.used = true
      return message('已取消，任务未发送。')
    })
  }
  private saveOption(req?: Request) {
    return this.config.shareTodos && req && !req.todo && req.text.length <= 2000
      ? [
          button('转为待办', async () => {
            this.validate(req)
            const result = await this.todos.add(req.text)
            req.used = true
            return result
          })
        ]
      : []
  }
  private list(request?: Request, page = 0, waiting = false, notice = ''): Card {
    if (request) this.validate(request)
    const panes = this.panes.filter(
      (p) =>
        !waiting || this.replies.awaiting(p) || needsAttention(p) || unavailable(p) === '待本机确认'
    )
    const ready = panes.filter((p) => this.state(p) === '空闲')
    const selected = this.current
    // Keep the selected row outside the page slice. Switching never renumbers
    // a session, and no other session is skipped when moving between pages.
    const pinned =
      !request && !waiting && selected && this.state(selected) !== '仅查看' ? selected : undefined
    const others = pinned ? panes.filter((p) => p !== pinned) : panes
    const direct = request && !this.needsPreview(request)
    if (!this.config.projects.length && !request)
      return message('当前仅开放待办。请在电脑的「飞书联动」中授权项目目录。')
    if (waiting && panes.length === 1 && this.replies.awaiting(panes[0]))
      return this.replies.reopen(panes[0])
    if (waiting && !panes.length) return message('没有需要本机确认的会话。')
    const hint = !this.config.projects.length
      ? '当前仅开放待办。请在电脑的「飞书联动」中授权项目目录。'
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
      request ? '待发送 · ' + short(request.text, 170) : '',
      hint,
      ...(pinned
        ? [
            {
              title: '🟢 当前会话 · ' + this.label(pinned),
              detail: short(baseName(pinned.cwd), 36) + ' · ' + this.state(pinned),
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
          const state = this.state(p)
          const readonly = state === '仅查看'
          const current = selected === p && !readonly
          const detail = [
            current ? '当前会话' : '',
            short(baseName(p.cwd), 36),
            state,
            readonly && this.canFork(p) ? '接续会新开分支' : ''
          ]
            .filter(Boolean)
            .join(' · ')
          const marker = current ? '🟢' : state === '运行中' || state === '等待结果' ? '🔵' : '⚪'
          const title = marker + ' ' + this.label(p)
          if (waiting && this.replies.awaiting(p))
            return [
              { title, detail, control: button('回答', () => this.replies.reopen(this.resolve(p))) }
            ]
          if (!request && (current || waiting)) return [{ title, detail }]
          const label = readonly
            ? this.canFork(p)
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
                () => this.route(p, request, { previewOnly: state !== '空闲' || !direct, page }),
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
      request ? [this.cancel(request), ...this.saveOption(request)] : []
    )
  }
  private preview(snapshot: Pane, req: Request): Card {
    const pane = this.resolve(snapshot)
    this.validate(req)
    if (this.state(pane) !== '空闲') throw Error('终端状态有变化，请重选目标。')
    const selection = this.selected
    const { source, destination } = this.identity(pane)
    return card(
      '确认发给 ' + source,
      destination,
      short(baseName(pane.cwd), 100),
      req.text,
      req.todo ? '完成后请手动勾选待办。' : '将提交给本机 AI，可能产生模型费用。',
      [
        button(
          '确认发送',
          () => {
            if (!req.todo && selection !== this.selected) throw Error('已切换目标，请重新发送。')
            return this.dispatch(pane, req)
          },
          true
        ),
        button('重选会话', () => this.list(req)),
        this.cancel(req),
        ...this.saveOption(req)
      ]
    )
  }
  private async dispatch(snapshot: Pane, req: Request) {
    const p = this.resolve(snapshot)
    this.validate(req)
    if (req.todo) {
      if (this.replies.hasTodo(req.todo.id)) throw Error('这条待办已经发给会话，请等待处理结果。')
    }
    if (
      this.state(p) !== '空闲' ||
      snapshot.turnSeq !== p.turnSeq ||
      snapshot.boundSessionId !== p.boundSessionId
    )
      throw Error('终端状态已变化，未发送。请重新选择空闲会话。')
    req.used = true
    this.opening.delete(p.id)
    const sent = Date.now()
    const selection = this.selected
    const { seq, delivery, inbox } = await submit(
      this.link,
      p,
      req.text,
      this.live,
      this.notices
    ).catch((error) => {
      this.feedback.set(req.receipt, 'failed')
      throw error
    })
    this.feedback.set(req.receipt, 'working')
    if (!req.todo && selection === this.selected) this.selected = p
    const identity = () => this.identity(p)
    this.replies.track({ ...req, sent, seq, delivery, inbox, pane: p, identity })
    // Text goes straight to the CLI. Collapse consumed card controls only
    // when the callback supplies an edit token, never post a separate receipt.
    const { source, destination } = identity()
    return { ...card(source, short(req.text, 240), destination), updateOnly: true }
  }

  private started(id: string, launch: Launch) {
    const { provider, cwd, session, request } = launch
    if (!request?.todo)
      this.selected = {
        id,
        incarnation: 1,
        cwd,
        agentKind: provider,
        boundSessionId: session?.sessionId ?? null
      }
    this.opening.set(id, { launch, at: Date.now() })
    if (!request)
      return message('正在启动 ' + providerShortLabel(provider) + ' · ' + short(baseName(cwd), 60))
    return card(
      '正在启动 · ' + providerShortLabel(provider),
      short(cwd, 180),
      launch.sendWhenReady ? '就绪后直接执行。' : '就绪后会发来确认卡片。',
      [this.cancel(request)]
    )
  }
  private async checkOpening() {
    for (const [id, pending] of this.opening) {
      const { launch, at } = pending
      const elapsed = Date.now() - at
      if (elapsed < 750) continue
      const pane = this.panes.find(
        (p) =>
          p.id === id &&
          p.incarnation === 1 &&
          p.cwd === launch.cwd &&
          p.agentKind === launch.provider
      )
      const request = launch.request?.used ? undefined : launch.request
      if (!pane) {
        this.opening.delete(id)
        this.feedback.set(request?.receipt, 'failed')
        await this.post(
          card('启动失败或已退出', '请检查本机的目录、CLI 安装和登录状态。任务未发送。', [
            button('重新选择', () => this.list(request))
          ])
        )
        continue
      }
      const state = this.state(pane)
      if (state !== '空闲') {
        if (elapsed >= 120000) this.opening.delete(id)
        if (!pending.warned && (state === '待本机确认' || elapsed > 15000)) {
          pending.warned = true
          this.feedback.set(request?.receipt, 'attention')
          const { source, destination } = this.identity(pane)
          await this.post(
            card(
              '等待本机就绪',
              source + ' · ' + state,
              destination,
              '请检查登录、信任目录或输入提示。任务未发送。',
              request ? [navigation('检查状态', () => this.list(request))] : []
            )
          )
        }
        continue
      }
      this.opening.delete(id)
      if (request) {
        try {
          const direct =
            launch.sendWhenReady &&
            !pending.warned &&
            !this.needsPreview(request) &&
            (request.todo || (this.selected && samePane(this.selected, pane)))
          if (direct) await this.dispatch(pane, request)
          else await this.post(this.preview(pane, request))
        } catch (err) {
          await this.post(
            message(err instanceof Error ? err.message : '无法确认任务，请重新选择。')
          )
        }
      } else {
        const selected = this.selected && samePane(this.selected, pane)
        const { source, destination } = this.identity(pane)
        await this.post(
          selected
            ? this.selectedMessage(pane, '会话已就绪 · 已选中')
            : message('会话已就绪 · ' + source, destination)
        )
      }
    }
  }
}
