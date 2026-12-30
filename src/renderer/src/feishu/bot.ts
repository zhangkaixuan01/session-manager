import type {
  ProviderAvailability,
  SessionMeta,
  TerminalPaneModel as Pane,
  TodoItem
} from '@shared/types'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import { exitInProgress } from '../app/exitState'
import { baseName, providerShortLabel } from '../utils'
import {
  button,
  card,
  Controls,
  imageExpired,
  message,
  navigation,
  short,
  type Card
} from './cards'
import { samePane, Replies, Feedback, type ReactTo } from './replies'
import { escapePane, submit, unavailable, validPrompt, waitForRedraw } from './terminal'
import type { TodoPort } from './todos'
import { Launcher, type Launch } from './launch'
import { Receipts, type Send } from './delivery'
import { menuCommand, parseCommand } from './commands'
import { Targets } from './targets'
import { Recovery } from './recovery'
import { sharedSessionTitle } from './history'
import { PendingCards } from './pendingCards'
import { SessionPicker } from './sessionPicker'
import { TaskCards } from './taskCards'
import { Attachments } from './attachments'
import { publishPaneInfo } from './paneInfo'
import { capabilities, NotEnqueuedError } from './terminal'
import { TodoCards } from './todoCards'
import { NoticeDelivery } from './noticeDelivery'
import { DispatchQueue } from './dispatchQueue'
import { readableReply, renderReply } from './richReply'
import { interruptProblem } from './prompts'
import type { PendingNotice } from '../terminal/desktopNotice'

export type BotEvent = {
  kind: 'online' | 'paired' | 'retry' | 'text' | 'menu' | 'button' | 'unsupported' | 'image'
  text?: string
  update?: string
  input?: string
  parentId?: string
  imageId?: string
  expiresAt?: number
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
  allowPrompts?: boolean
}
export interface Request {
  once?: boolean
  createdAt?: number
  imageId?: string
  imageExpiresAt?: number
  label?: string
  receipt?: string
  confirm?: boolean
  used?: boolean
  text: string
  todo?: TodoItem
  todoVersion?: symbol
}

function retryHint(state: string) {
  switch (state) {
    case '正在启动':
      return '已为首条任务预留此会话。请等首条完成后再重试，或重选会话。'
    case '待你回答':
      return '点「待处理」回答后重试。'
    case '待本机确认':
      return '请先在电脑上处理确认。'
    case '等待终端刷新':
      return '终端还在刷新。稍后发「#」查看状态，空闲后再重试。'
    case '等待粘贴模式':
      return '终端尚未开启安全粘贴。请在电脑上检查 CLI 是否已就绪。'
    case '等待输入提示':
      return '暂未识别到对话输入框。稍后重试，或点「保留到空闲」。若一直未就绪，请检查电脑端是否在等待登录或确认。'
    default:
      return '可改发其他会话，或等空闲后重试。'
  }
}

export class Bot {
  private controls = new Controls()
  private recovery = new Recovery()
  recover(key: string) {
    this.recovery.attach(key)
    this.saveProgress()
  }
  private saveProgress() {
    if (this.live()) this.recovery.save(this.replies.list())
  }
  private targets: Targets
  private picker: SessionPicker
  private tasks: TaskCards
  private images: Attachments
  private receipts: Receipts
  private reminders = new PendingCards(async (info, uuid) => {
    if (!this.live() || !this.online) return false
    const result = await this.post(info, undefined, uuid)
    return result?.status !== 'skipped'
  })
  private checking = false
  private disconnectedAt = 0
  private queue = new DispatchQueue()
  private eventTime?: number
  private switching = 0
  private selectionIntent = 0
  private notices = new NoticeDelivery()
  private online = false
  dispose() {
    this.replies.dispose()
  }
  connectionChanged(online: boolean) {
    this.online = online
    this.replies.connectionChanged(online)
    if (!online) {
      this.notices.releaseWaiting()
      this.disconnectedAt = Date.now()
      this.queue.disconnected()
    } else {
      this.reminders.reconnect()
      void this.check().catch(() => {})
    }
  }
  remoteDelivery(notice: PendingNotice) {
    if (this.online) return this.notices.wait(notice)
  }
  private todos: TodoCards
  private feedback: Feedback
  private replies: Replies
  private launcher: Launcher
  private get panes() {
    return this.targets.panes
  }
  private get current() {
    return this.targets.current
  }
  constructor(
    private link: string,
    private config: Settings,
    data: () => WorkspaceData,
    port: () => TodoPort | null,
    private live: () => boolean,
    private send: Send,
    private confirmSend: () => boolean,
    react: ReactTo
  ) {
    this.targets = new Targets(config, data)
    this.images = new Attachments(link)
    this.receipts = new Receipts(async (text) => {
      if (this.live() && this.online) await this.post(message(text))
    })
    this.feedback = new Feedback(this.receipts.wrap(react))
    this.launcher = new Launcher(
      config.projects,
      data,
      (req) => this.picker.list(req),
      (id, launch) => this.started(id, launch),
      (req) => this.validate(req),
      (req) => this.needsPreview(req),
      (p, req, refresh) => this.route(p, req, { refresh }),
      (p) => ({ number: this.targets.number(p), state: this.state(p), canFork: this.canFork(p) }),
      (req) => this.queue.owns(req)
    )
    this.todos = new TodoCards(
      () => (config.shareTodos ? port() : null),
      (t, todoVersion) =>
        this.picker.list({ text: t.text, todo: t, todoVersion, confirm: this.confirmSend() })
    )
    this.replies = new Replies(
      (id) => this.panes.find((p) => p.id === id),
      config.preview,
      this.feedback,
      (turn, status, text, succeeded, wholeAnswer) => {
        const { source, destination } = turn.identity()
        const todo = turn.todo
        if (status === '需要本机确认') {
          return card(status + ' · ' + source, text, destination, [
            navigation('待我处理', () => this.picker.list(undefined, 0, true))
          ])
        }
        const format = wholeAnswer && config.preview
        if (todo && succeeded && this.todos.canComplete(todo, turn.id)) {
          return {
            ...card(status + ' · ' + source, format ? readableReply(text) : text, destination, [
              this.todos.completion(todo, turn.id)
            ]),
            preserve: true,
            valid: () => this.todos.canComplete(todo, turn.id)
          }
        }
        const heading = status === '已回复' ? source : status + ' · ' + source
        if (!format) return message(heading, text, destination)
        const { post, fallback } = renderReply(heading, text, destination)
        return { ...message(heading, fallback, destination), post }
      },
      async (info, uuid, pane, valid, taskId) => {
        if (!this.live() || !this.online || !valid()) return false
        const result = await this.post(info, undefined, uuid, valid)
        if (result?.messageId && this.live()) this.targets.remember(result.messageId, pane, taskId)
        return this.live() && result?.status !== 'skipped'
      },
      (p) => this.targets.canShare(p),
      config.allowPrompts ?? config.preview,
      (body) => this.images.clean(body),
      (info, status, complete, text = '') => {
        if (info.todo) this.todos.settled(info.todo, status, text, complete, info.id)
      },
      (pane, evidence) => data().workspace.confirmMatchedReply(pane, evidence)
    )
    this.tasks = new TaskCards(
      this.replies,
      this.targets,
      this.todos,
      config.shareTodos,
      () => this.recovery.summary(),
      () => this.picker.list(undefined, 0, true)
    )
    this.picker = new SessionPicker(config, this.targets, this.replies, this.tasks, this.launcher, {
      validate: (req) => this.validate(req),
      needsPreview: (req) => this.needsPreview(req),
      state: (p) => this.state(p),
      canFork: (p) => this.canFork(p),
      route: (p, req, options) => this.route(p, req, options),
      cancel: (req) => this.cancel(req),
      unlink: () => this.unlink(),
      saveOption: (req) => this.saveOption(req)
    })
  }
  isBusy() {
    return this.queue.busy || this.reminders.active || this.replies.isBusy()
  }
  async check() {
    if (!this.online || !this.live()) return
    if (this.checking) return this.replies.check()
    this.checking = true
    try {
      await Promise.all([this.checkQueue(), this.reminders.check(), this.replies.check()])
    } finally {
      this.checking = false
      this.saveProgress()
    }
  }
  private async post(info: Card, update?: string, uuid?: string, valid = info.valid) {
    let delivered = false
    try {
      if ((info.updateOnly && !update) || (valid && !valid()))
        return { status: 'skipped' as const, messageId: undefined }
      const result = await this.send(
        this.controls.render(info),
        update,
        uuid ?? info.deliveryUuid,
        valid
      )
      delivered = result?.status !== 'skipped'
      return result
    } finally {
      info.onDelivered?.(delivered)
      this.receipts.edited(info, !delivered)
    }
  }
  async handle(event: BotEvent) {
    if (exitInProgress()) {
      await this.post(message('电脑正在退出或更新，本次操作未执行。请稍后重试。'))
      return
    }
    let result: Card
    let update =
      event.kind === 'button' && this.controls.preserve(event.text ?? '') ? undefined : event.update
    try {
      this.eventTime = event.createdAt
      const action = this.command(event)
      this.eventTime = undefined
      result = await action
    } catch (e) {
      update = undefined
      result = message(e instanceof Error ? e.message : '操作未能确认，请先检查本机状态。')
    }
    if (!this.live()) return
    this.saveProgress()
    if (update && result.collapse) result.updateOnly = true
    if (update && result.refreshSource) {
      await this.post(result)
      // Move the current-session marker in place, never duplicate the list.
      if (this.live()) await this.post({ ...result.refreshSource(), updateOnly: true }, update)
    } else {
      const delivery = await this.post(result, update)
      // Only a definitive failure to edit a consumed question warrants a
      // separate result. Never retry the actual decision or echo the prompt.
      if (update && result.collapse && delivery?.status === 'skipped' && this.live())
        await this.post({ ...result, updateOnly: false, collapse: false })
    }
  }
  private help() {
    return message(
      '🟢 会话 · 选中后直接发文字或单张图片',
      '# 查当前，## 看全部，#2 或「切换 2」切换',
      '#2 内容 · 切换并' + (this.confirmSend() ? '预览' : '直发'),
      '仅发 #2 内容 · 只发一次，也可引用回答追问',
      '新建 Codex · 也支持 Claude 和 Gemini',
      '最近会话 关键词 · 搜索历史',
      '\n待处理 · 回答问题、看进度和结果',
      'esc 中断当前任务，#2 esc 指定会话',
      '结果 T1 查看，补发 T1 仅重发结果',
      this.config.shareTodos ? '\n待办 内容 · 添加到今天' : '',
      '正文 内容 · 原样发送含指令的文字',
      '按钮无响应时发「操作」查看文字选项'
    )
  }
  // Some installations have a single "More" button instead of a submenu.
  private more() {
    return card(
      '更多',
      [
        navigation('新建会话', () => this.launcher.create()),
        navigation('最近会话', () => this.launcher.history()),
        navigation('待我处理', () => this.picker.list(undefined, 0, true))
      ],
      this.current ? this.picker.unlink(this.current) : []
    )
  }
  private unlink() {
    if (this.targets.late(this.eventTime)) return message('选中会话已变化，未解除。发「#」核对。')
    this.targets.select(undefined, this.eventTime)
    return message('已解除选中，下次发送时再选择会话。')
  }
  private async interrupt(p: Pane | undefined, createdAt?: number) {
    if (!p) return message('未选中会话。发「会话」查看编号，或发「#2 esc」指定会话。')
    if (!this.targets.canShare(p)) throw Error('会话关联已变化，请先在本机核对。')
    try {
      await escapePane(this.link, p, this.replies.canInterrupt(p), createdAt)
    } catch (error) {
      const reason = interruptProblem(error)
      if (reason) return message(reason, this.targets.label(p))
      throw error
    }
    this.replies.interrupt(p)
    const { source, destination } = this.targets.identity(p)
    return message((p.structured ? '已请求中断 · ' : '已发送 Esc · ') + source, destination)
  }
  private async command({
    kind,
    text = '',
    input,
    receipt,
    createdAt,
    parentId,
    expiresAt,
    imageId
  }: BotEvent): Promise<Card> {
    const late =
      this.targets.late(createdAt) || (createdAt !== undefined && createdAt < this.disconnectedAt)
    if (late && (kind === 'button' || (kind === 'text' && /^操作\s/.test(text))))
      return message('操作早于最近切换或断线，未执行。请重新点击，或发「待我处理」核对。')
    if (kind === 'button') return this.controls.click(text, input, receipt)
    if (kind === 'paired')
      return message(
        '已配对，仅限本人私聊。',
        this.config.projects.length
          ? '点「会话」选择或新建，直接发消息。\n「待处理」看进度和确认。发「帮助」看快捷指令。'
          : '发「待办」查看清单，发「待办 内容」添加事项。'
      )
    if (kind === 'unsupported')
      return message(text || '支持文字或单张 PNG、JPEG 图片。附件和合并转发不会投递到终端。')
    if (kind === 'menu') text = menuCommand(text)
    const request = (text: string, once = false): Request => ({
      text,
      once,
      receipt,
      createdAt,
      confirm: this.confirmSend()
    })
    const quote = parentId ? this.targets.quoted(parentId) : undefined
    if (kind === 'image' && imageId) {
      const imageExpiresAt = expiresAt ?? Date.now() + 15 * 60_000
      if (imageExpiresAt <= Date.now()) return message(imageExpired)
      const req = { ...request(text, true), imageId, imageExpiresAt }
      const target = parentId ? quote?.pane : late || this.switching ? undefined : this.current
      const select = () => this.picker.list(req)
      return this.images.compose(
        req,
        target && this.targets.label(target),
        () => (target ? this.retry(target, req) : select()),
        select
      )
    }
    if (parentId) {
      const req = request(text, true)
      if (text === '转待办' || text === '交接')
        return quote
          ? this.tasks.action(quote.task, text)
          : message('无法核对引用来源，请从「进度」选择任务。')
      if (parseCommand(text).kind !== 'task' || /^配对/.test(text))
        return message('引用只用于追问原会话。操作指令请单独发送。')
      if (!quote || late) return this.verify(req, '引用来源或发送时间需要核对，请重新选择会话。')
      return this.route(quote.pane, req)
    }
    const cmd = parseCommand(text)
    switch (cmd.kind) {
      case 'choices':
        return this.controls.choices()
      case 'shortcut':
        return this.controls.shortcut(cmd.text)
      case 'current': {
        const current = this.current
        return current
          ? message('当前选中 🟢 ' + this.targets.label(current) + ' · ' + this.state(current))
          : message('未选中会话，发「##」查看并选择。')
      }
      case 'list':
        return this.picker.list()
      case 'retired':
        return message('任务默认回复，定时简报已停用。发「待我处理」查看待确认事项。')
      case 'help':
        return this.help()
      case 'more':
        return this.more()
      case 'waiting':
        return this.picker.list(undefined, 0, true)
      case 'progress':
        return this.tasks.list()
      case 'result':
        return this.tasks.action(cmd.id, cmd.action)
      case 'unlink':
        return late ? message('选中会话已变化，未解除。发「#」核对。') : this.unlink()
      case 'history':
        return this.launcher.history(undefined, 0, cmd.text)
      case 'create':
        return this.launcher.create(cmd.name, undefined, 0, cmd.provider)
      case 'todo': {
        if (!this.config.shareTodos) throw Error('本次连接未授权每日待办。')
        // The paired event starts a lazy drawer import and its first disk read.
        // Only this command may wait for that writer. Never replay after a gap.
        if (!this.todos.ready) {
          const generation = this.disconnectedAt
          const deadline = Date.now() + 2500
          for (let i = 0; i < 50 && !this.todos.ready; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50))
            if (!this.live() || !this.online || generation !== this.disconnectedAt)
              throw Error('连接已变化，未处理待办。请重新发送。')
            if (Date.now() > deadline) throw Error('待办加载超时，未处理。请稍后重试。')
          }
        }
        const value = cmd.text
        if (['待办', '每日待办', '昨日待办'].includes(value))
          return this.todos.list(value === '昨日待办')
        if (value.startsWith('昨日待办')) return this.todos.yesterdayExtra(value.slice(4).trim())
        if (value.startsWith('修改')) return this.todos.update(value)
        return this.todos.add(value.replace(/^(?:每日)?待办\s+/, '').trim())
      }
      case 'paired':
        return message('已配对。发「帮助」查看用法。')
      case 'malformed':
        this.feedback.set(receipt, 'failed')
        throw Error('会话编号后请加空格，例如「#2 检查代码」。任务未发送。')
      case 'stop':
      case 'direct': {
        if (cmd.kind === 'stop' && cmd.number === undefined) {
          if (late || this.switching)
            return message('会话或轮次已变化，停止指令已过期，请核对后重发。')
          return this.interrupt(this.current, createdAt)
        }
        const p = this.targets.numbered(cmd.number!)
        if (!p) {
          this.feedback.set(receipt, 'failed')
          throw Error('没有这个编号，请先发「会话」查看本次连接里的编号。')
        }
        if (cmd.kind === 'stop') return this.interrupt(p, createdAt)
        if (late)
          return cmd.text
            ? this.verify(request(cmd.text, true), '消息迟到，目标可能已经切换，请确认。')
            : message('切换请求已过期，未改变选中会话。发「#」核对。')
        const changed = !samePane(p, this.current)
        const result = await this.route(p, cmd.text ? request(cmd.text, cmd.once) : undefined)
        if (cmd.text && changed && !cmd.once && result.updateOnly && samePane(p, this.current)) {
          this.receipts.edited(result, false)
          return message('已切换会话', '🟢 ' + this.targets.label(p), '本条已发送')
        }
        return result
      }
      case 'ambiguous': {
        const req = request(text, true)
        const target = this.current
        if (late || this.switching || !target)
          return this.verify(req, '这句话可能是操作指令，已保留原文，请核对目标。')
        return card('请确认任务原文', text, [
          button('作为任务发给 ' + this.targets.number(target), () => this.retry(target, req)),
          button('重选会话', () => this.picker.list(req)),
          this.cancel(req)
        ])
      }
      case 'task': {
        const req = request(cmd.text)
        if (this.switching) return this.verify(req, '会话切换尚未完成，未发送。请核对目标。')
        if (late) return this.verify(req, '消息早于最近切换或断线，未发送。请核对目标。')
        return this.current ? this.route(this.current, req) : this.picker.list(req)
      }
    }
  }
  private verify(req: Request, notice: string) {
    req.once = true
    req.confirm = true
    this.feedback.set(req.receipt, 'attention')
    return this.picker.list(req, 0, false, notice)
  }
  private state(p: Pane) {
    return this.queue.reserved(p) ?? this.terminalState(p)
  }
  private terminalState(p: Pane) {
    if (!this.targets.canShare(p)) return '待本机核对关联'
    if (this.replies.awaiting(p)) return '待你回答'
    const reason = unavailable(p)
    if (reason === '仅查看' && this.queue.starting(p)) return '正在启动'
    return reason || (this.replies.has(p.id) ? '等待结果' : '空闲')
  }
  private selectedMessage(p: Pane, heading: string) {
    const state = this.state(p)
    return message(
      heading,
      '🟢 ' + this.targets.label(p),
      state === '空闲'
        ? ''
        : state === '待你回答'
          ? '点「待处理」回答后继续。'
          : state + '，请等空闲后再发送。'
    )
  }
  private needsPreview(req: Request) {
    return !!req.confirm || this.confirmSend()
  }
  private validate(req: Request) {
    if (req.used) throw Error('这条任务已处理或取消，请重新发送。')
    if (req.imageExpiresAt !== undefined && Date.now() >= req.imageExpiresAt) {
      this.feedback.set(req.receipt, 'failed')
      throw Error(imageExpired)
    }
    if (req.todo) this.todos.check(req.todo, req.todoVersion)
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
      (!p.structured || !!p.boundSourcePath) &&
      !!p.boundSessionId
    )
  }
  private async route(
    snapshot: Pane,
    request?: Request,
    options: { previewOnly?: boolean; page?: number; refresh?: () => Card } = {}
  ): Promise<Card> {
    let p = this.targets.resolve(snapshot)
    let state = this.state(p)
    if (request && state === '等待终端刷新') {
      const selection = this.targets.epoch
      const disconnected = this.disconnectedAt
      const deadline = Date.now() + 1000
      await waitForRedraw(p)
      if (
        !this.live() ||
        !this.online ||
        exitInProgress() ||
        Date.now() > deadline ||
        disconnected !== this.disconnectedAt ||
        selection !== this.targets.epoch
      ) {
        this.feedback.set(request.receipt, 'failed')
        throw Error('等待刷新超时或会话已变化，未发送。请重新核对。')
      }
      p = this.targets.resolve(snapshot)
      state = this.state(p)
    }
    if (request) {
      this.validate(request)
      if (snapshot.turnSeq !== p.turnSeq || snapshot.boundSessionId !== p.boundSessionId)
        return this.verify(request, '会话已进入另一轮或关联已改变，未发送。请重新核对。')
    }
    if (!this.targets.canShare(p)) throw Error('会话关联已改变，需在本机重新核对。任务未发送。')
    if (state === '仅查看' || (!capabilities(p).writable && !this.queue.starting(p))) {
      if (p.agentKind === 'shell') throw Error('普通终端不能接收飞书任务。')
      const fork = this.canFork(p)
      return this.launcher.confirm({
        cwd: p.cwd,
        provider: p.agentKind,
        title: fork
          ? short(sharedSessionTitle(p.customTitle || baseName(p.cwd)), 40) + ' · 接续'
          : '',
        fork: fork ? p : undefined,
        request
      })
    }
    if (!request) {
      if (this.targets.late(this.eventTime)) throw Error('选择请求早于上次切换，未更改目标。')
      this.targets.select(p, this.eventTime)
      const result = this.selectedMessage(p, '已切换会话')
      result.refreshSource =
        options.refresh ??
        (options.page !== undefined ? () => this.picker.list(undefined, options.page) : undefined)
      return result
    }
    if (state === '空闲')
      return options.previewOnly || this.needsPreview(request)
        ? this.preview(p, request)
        : this.dispatch(p, request)
    request.once = true
    this.feedback.set(request.receipt, 'attention')
    const offered = this.queue.offer(p, request)
    const { source, destination } = this.targets.identity(p)
    return card(
      '未发送 · ' + state,
      source,
      destination,
      short(request.label ?? request.text, 120),
      offered ? '启动后会发来预览。' : retryHint(state),
      [button('仅重试到 ' + this.targets.number(p), () => this.retry(p, request))],
      [
        ...(!this.queue.starting(p) ? [button('保留到空闲', () => this.hold(p, request))] : []),
        button('重选会话', () => this.picker.list(request))
      ],
      [...this.saveOption(request), this.cancel(request)]
    )
  }
  private retry(snapshot: Pane, req: Request) {
    const p = this.targets.resolve(snapshot)
    this.validate(req)
    if (p.turnSeq !== snapshot.turnSeq || snapshot.boundSessionId !== p.boundSessionId)
      return this.verify(req, '目标已进入另一轮或关联发生变化。未发送，请重新核对。')
    req.once = true
    return this.route(p, req)
  }
  private hold(p: Pane, req: Request) {
    this.validate(req)
    this.targets.resolve(p)
    if (!this.queue.hold(p, req)) return message('已保留相同任务，不会重复提醒。')
    return card(
      '已保留 · ' + this.targets.label(p),
      short(req.label ?? req.text, 180),
      req.imageId
        ? '图片有效期内最多保留 10 分钟，空闲后只提醒，不自动执行。'
        : '10 分钟内空闲后只提醒一次，不会自动执行。',
      [this.cancel(req)]
    )
  }
  private cancel(request: Request) {
    return button('取消', () => {
      this.queue.consume(request)
      return message('已取消，任务未发送。')
    })
  }
  private saveOption(req?: Request) {
    return this.config.shareTodos && req && !req.todo && !req.imageId && req.text.length <= 2000
      ? [
          button('转为待办', async () => {
            this.validate(req)
            this.queue.consume(req)
            try {
              return await this.todos.add(req.text)
            } catch (error) {
              req.used = false
              throw error
            }
          })
        ]
      : []
  }
  private preview(snapshot: Pane, req: Request): Card {
    const pane = this.targets.resolve(snapshot)
    this.validate(req)
    if (this.state(pane) !== '空闲') throw Error('终端状态有变化，请重选目标。')
    const selection = this.targets.epoch
    const { source, destination } = this.targets.identity(pane)
    return card(
      '确认发给 ' + source,
      destination,
      short(baseName(pane.cwd), 100),
      req.label ?? req.text,
      req.todo ? '完成后请手动勾选待办。' : '将提交给本机 AI，可能产生模型费用。',
      [
        button(
          '确认发送',
          () => {
            if (!req.todo && !req.once && selection !== this.targets.epoch)
              throw Error('已切换目标，请重新发送。')
            return this.dispatch(pane, req)
          },
          true
        ),
        button('重选会话', () => this.picker.list(req)),
        this.cancel(req),
        ...this.saveOption(req)
      ]
    )
  }
  private async dispatch(snapshot: Pane, req: Request) {
    const p = this.targets.resolve(snapshot)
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
    const release = this.queue.reserve(p, req)
    const at = this.eventTime ?? req.createdAt
    const intent =
      !req.once && !req.todo && !this.targets.late(at) ? ++this.selectionIntent : undefined
    // Reject delayed switches while IPC is in flight, without selecting a
    // destination until it has actually accepted the task.
    if (intent !== undefined) this.targets.noteSelection(at)
    const selection = this.targets.epoch
    const switching = !req.once && !req.todo && !samePane(p, this.current)
    if (switching) this.switching++
    let accepted = false
    const live = () =>
      this.live() &&
      this.online &&
      this.targets.canShare(p) &&
      (accepted ||
        (!exitInProgress() && (!req.todo || this.todos.canDispatch(req.todo, req.todoVersion))))
    try {
      const structured = capabilities(p).structured
      const text = structured ? req.text : await this.images.input(req)
      const now = this.targets.resolve(p)
      if (!live() || now.turnSeq !== p.turnSeq || p.boundSessionId !== now.boundSessionId)
        throw Error('目标已变化，未发送。')
      const sent = Date.now()
      const { seq, delivery, inbox } = await submit(
        this.link,
        p,
        text,
        live,
        this.notices,
        structured ? req.imageId : undefined
      )
      accepted = true
      if (!this.live()) {
        inbox.close()
        delivery.close()
        return message('连接已改变，请在本机核对执行情况。')
      }
      if (
        intent === this.selectionIntent &&
        selection === this.targets.epoch &&
        !this.targets.late(at)
      )
        this.targets.select(p, at)
      const identity = (origin = p) => this.targets.identity(origin)
      const id = this.replies.track({
        id: this.recovery.nextId(),
        text: req.label ?? req.text,
        inputText: text,
        receipt: req.receipt,
        todo: req.todo,
        sent,
        seq,
        delivery,
        inbox,
        pane: p,
        identity
      })
      if (req.todo)
        this.todos.dispatched(req.todo, this.targets.label(p), () => this.targets.canShare(p), id)
      this.saveProgress()
      publishPaneInfo(p, { state: id + ' · 执行中' })
      const { source, destination } = identity()
      const ack = {
        ...card(source, short(req.label ?? req.text, 240), destination),
        updateOnly: true
      }
      this.receipts.attach(ack, req.receipt, this.targets.number(p))
      this.feedback.set(req.receipt, 'working')
      return ack
    } catch (error) {
      this.feedback.set(req.receipt, 'failed')
      const reason = error instanceof Error ? error.message : String(error)
      if (reason.startsWith('[image]'))
        return message('图片未发送 · ' + this.targets.label(p), reason.slice(7).trim())
      if (error instanceof NotEnqueuedError || reason.startsWith('[image-retry]')) {
        if (req.imageExpiresAt !== undefined && Date.now() >= req.imageExpiresAt)
          return message(imageExpired)
        req.used = false
        req.once = true
        const retry = card(
          '未发送 · ' + this.targets.label(p),
          reason.replace(/^\[image-retry\]\s*/, ''),
          [
            button('仅重试到 ' + this.targets.number(p), () => this.retry(p, req)),
            button('重选会话', () => this.picker.list(req)),
            this.cancel(req)
          ]
        )
        retry.imageExpiresAt = req.imageExpiresAt
        return retry
      }
      throw error
    } finally {
      release()
      if (switching) this.switching--
    }
  }

  private started(id: string, launch: Launch) {
    const { provider, cwd, session, request } = launch
    if (!request?.todo && !request?.once)
      this.targets.select(
        {
          id,
          incarnation: 1,
          cwd,
          agentKind: provider,
          boundSessionId: session?.sessionId ?? null
        },
        this.eventTime
      )
    this.queue.start(id, launch, this.targets.epoch)
    if (!request)
      return message('正在启动 ' + providerShortLabel(provider) + ' · ' + short(baseName(cwd), 60))
    return card(
      '正在启动 · ' + providerShortLabel(provider),
      short(baseName(cwd), 60),
      launch.sendWhenReady ? '就绪后直接执行。' : '就绪后会发来确认卡片。',
      [this.cancel(request)]
    )
  }
  private async checkQueue() {
    for (const event of this.queue.takeReady(
      this.targets,
      (p) => this.terminalState(p),
      () => this.live() && this.online && !exitInProgress()
    )) {
      const { request } = event
      if (event.kind === 'expired') {
        this.feedback.set(event.request.receipt, 'failed')
        await this.post(message(imageExpired))
        continue
      }
      if (event.kind === 'failed') {
        this.feedback.set(request?.receipt, 'failed')
        const failure = card(
          event.timeout ? '启动超时 · 未发送' : '启动失败或已退出',
          '请检查本机的目录、CLI 安装和登录状态。任务未发送。',
          [button('重新选择', () => this.picker.list(request))]
        )
        failure.imageExpiresAt = request?.imageExpiresAt
        await this.post(failure)
        continue
      }
      const { pane } = event
      if (event.kind === 'remind') {
        const req = event.request
        const ready = card(
          '会话已空闲 · ' + this.targets.label(pane),
          short(req.label ?? req.text, 180),
          [
            button('发送到 ' + this.targets.number(pane), () => this.retry(pane, req)),
            button('重选会话', () => this.picker.list(req)),
            this.cancel(req)
          ]
        )
        ready.imageExpiresAt = req.imageExpiresAt
        ready.expiresAt = event.until
        await this.reminders.add(
          ready,
          () =>
            !req.used &&
            this.targets.canShare(pane) &&
            this.panes.some((current) => samePane(pane, current))
        )
        continue
      }
      if (event.kind === 'waiting') {
        this.feedback.set(request?.receipt, 'attention')
        const { source, destination } = this.targets.identity(pane)
        const waiting = card(
          '等待本机就绪',
          source + ' · ' + event.state,
          destination,
          '请检查登录、信任目录或输入提示。任务未发送。',
          request ? [navigation('检查状态', () => this.picker.list(request))] : []
        )
        waiting.imageExpiresAt = request?.imageExpiresAt
        await this.post(waiting)
        continue
      }
      if (request) {
        try {
          if (event.direct && !this.needsPreview(request)) {
            await this.post(await this.dispatch(pane, request))
          } else {
            request.once = true
            const preview = this.preview(pane, request)
            preview.imageExpiresAt = request.imageExpiresAt
            preview.rows.unshift('尚未执行。确认后仅发送本次任务。')
            await this.reminders.add(preview, () => !request.used && this.targets.canShare(pane))
          }
        } catch (err) {
          this.feedback.set(request.receipt, 'failed')
          await this.post(
            message(err instanceof Error ? err.message : '无法确认任务，请重新选择。')
          )
        }
      } else {
        const selected = samePane(pane, this.current)
        const { source, destination } = this.targets.identity(pane)
        await this.post(
          selected
            ? this.selectedMessage(pane, '会话已就绪 · 已选中')
            : message('会话已就绪 · ' + source, destination)
        )
      }
    }
  }
}
