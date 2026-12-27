import type { ProviderId, SessionMeta, TerminalPaneModel as Pane } from '@shared/types'
import { baseName, formatCompactTime, providerShortLabel } from '../utils'
import { ownerOf } from '../terminal/paneIdentity'
import { button, card, message, navigation, pages, refreshed, short, type Card } from './cards'
import type { Request, WorkspaceData } from './bot'
import { samePane } from './replies'
import { projectLabel, recentSessions, sharedSessionTitle, type HistoryItem } from './history'
import { promptsShared, requiresBindingReview } from './paneInfo'

export type Launch = {
  cwd: string
  provider: ProviderId
  title: string
  session?: SessionMeta
  fork?: Pane
  request?: Request
  sendWhenReady?: boolean
}
export class Launcher {
  // A new pairing constructs a new Launcher. Project paths are never persisted here.
  private pinned = new Set<string>()

  constructor(
    private projects: string[],
    private data: () => WorkspaceData,
    private back: (request?: Request) => Card,
    private started: (id: string, launch: Launch) => Card,
    private validate: (req: Request) => void,
    private confirmSend: (req: Request) => boolean,
    private opened?: (p: Pane, req?: Request) => Card | Promise<Card>,
    private describe?: (p: Pane) => { number: string; state: string; canFork: boolean }
  ) {}

  private get engines() {
    const { installed } = this.data().providerAvailability
    return (['claude', 'codex', 'gemini'] as const).filter((id) => installed[id])
  }
  private projectName(dir: string) {
    return (this.pinned.has(dir) ? '★ ' : '') + short(projectLabel(dir, this.projects), 80)
  }
  private favorites(back: () => Card, page = 0): Card {
    return card(
      '常用项目',
      '本次连接内，置顶项目在「新建会话」和「最近会话」中优先显示。',
      ...pages(
        this.projects,
        page,
        4,
        (dir) => {
          const pinned = this.pinned.has(dir)
          return [
            {
              title: this.projectName(dir),
              detail: '',
              control: button(pinned ? '取消置顶' : '置顶', () => {
                if (pinned) this.pinned.delete(dir)
                else this.pinned.add(dir)
                return this.favorites(back, page)
              })
            }
          ]
        },
        (n) => this.favorites(back, n)
      ),
      [navigation('返回', back)]
    )
  }
  create(title = '', request?: Request, page = 0, engine?: ProviderId): Card {
    if (request) this.validate(request)
    if (title.length > 50) throw Error('会话名请控制在 50 字以内。')
    if (!this.projects.length)
      throw Error('当前没有授权目录。请在电脑的「飞书联动 → 管理 → 修改授权」中选择项目。')
    if (this.projects.length === 1) return this.choose(this.projects[0], title, request, engine)
    return card(
      '新建会话 · 选择项目',
      request
        ? '待发送 · ' + short(request.label || request.text, 100)
        : title || '仅显示你在电脑上授权的目录。',
      ...pages(
        this.projects
          .slice()
          .sort((a, b) => Number(this.pinned.has(b)) - Number(this.pinned.has(a))),
        page,
        4,
        (dir) => [
          {
            title: this.projectName(dir),
            detail: '',
            control: navigation('选择', () => this.choose(dir, title, request, engine))
          }
        ],
        (n) => this.create(title, request, n, engine)
      ),
      [
        navigation('常用项目', () => this.favorites(() => this.create(title, request, 0, engine))),
        navigation('返回', () => this.back(request))
      ]
    )
  }
  private choose(cwd: string, title: string, request?: Request, engine?: ProviderId): Card {
    const engines = this.engines
    if (!engines.length) return message('未检测到可用的 CLI，请检查本机安装和登录状态。')
    if (engine) return this.confirm({ cwd, provider: engine, title, request })
    if (engines.length === 1) return this.confirm({ cwd, provider: engines[0], title, request })
    return card(
      '新建会话 · 选择引擎',
      this.projectName(cwd),
      request ? '待发送 · ' + short(request.label || request.text, 160) : title,
      engines.map((provider) =>
        navigation(providerShortLabel(provider), () =>
          this.confirm({ cwd, provider, title, request })
        )
      ),
      [
        navigation('返回', () =>
          this.projects.length > 1 ? this.create(title, request) : this.back(request)
        )
      ]
    )
  }
  history(request?: Request, page = 0, query = ''): Card {
    if (request) this.validate(request)
    if (!this.projects.length)
      return message('请在电脑的「飞书联动 → 管理 → 修改授权」中选择项目目录。')
    query = query.trim().replace(/\s+/g, ' ')
    if (query.length > 120) throw Error('搜索词请控制在 120 字以内。')
    const { workspace, allSessions } = this.data()
    const items = recentSessions(
      allSessions,
      workspace.panes,
      this.projects,
      this.engines,
      this.pinned,
      query,
      !!this.opened
    )
    if (!items.length && !request && !query)
      return message('授权目录里没有可恢复的会话。发「新建」开启会话。')
    const refresh = (n = page) => this.history(request, n, query)
    const browse = card(
      '最近会话 · ' + items.length,
      request ? '待发送 · ' + short(request.label || request.text, 140) : '',
      query ? '筛选 · ' + short(query, 60) : '',
      items.length ? '' : query ? '没有匹配的会话，请换个关键词。' : '授权目录里没有可恢复的会话。',
      ...pages(items, page, 4, (item) => [this.historyRow(item, request, refresh)], refresh),
      [
        ...(query ? [navigation('清除筛选', () => this.history(request))] : []),
        ...(this.projects.length > 1
          ? [navigation('常用项目', () => this.favorites(() => refresh(0)))]
          : []),
        navigation('新建会话', () => this.create('', request)),
        ...(request ? [navigation('返回选择', () => this.back(request))] : [])
      ]
    )
    browse.compose = {
      placeholder: '搜项目、引擎或标题，多个词用空格分隔',
      run: (value) => this.history(request, 0, value)
    }
    return browse
  }
  private historyRow(item: HistoryItem, request: Request | undefined, refresh: () => Card) {
    const { session, cwd, project, pane } = item
    const provider = session.providerId
    const info = pane && this.describe?.(pane)
    const title = (info ? info.number + ' ' : '') + short(item.title, 58)
    const detail = [
      (this.pinned.has(cwd) ? '★ ' : '') + short(project, 60),
      providerShortLabel(provider),
      pane ? (pane.structured ? '已打开 · 联动' : '已打开 · 原生') : '',
      pane && (!promptsShared() || (!pane.structured && provider !== 'claude')) ? '确认需本机' : '',
      info?.state,
      formatCompactTime(session.lastActiveAt ?? session.createdAt)
    ]
      .filter(Boolean)
      .join(' · ')
    if (!pane) {
      return {
        title,
        detail,
        control: navigation('恢复', () =>
          this.confirm({ cwd, provider, title: session.title ? item.title : '', session, request })
        )
      }
    }
    const snapshot = { ...pane }
    const readonly = info?.state === '仅查看'
    const check = request && info && !readonly && info.state !== '空闲'
    const direct = request && !this.confirmSend(request)
    const label = readonly
      ? info.canFork
        ? '接续'
        : '同项目新建'
      : !request
        ? '切换'
        : check
          ? '刷新状态'
          : direct
            ? '发送到此'
            : '预览发送'
    const control = request ? button : navigation
    return {
      title,
      detail,
      control: control(label, () => {
        const now = this.data().workspace.panes[snapshot.id]
        if (
          !samePane(snapshot, now) ||
          requiresBindingReview(now) ||
          now.status === 'exited' ||
          now.boundProviderId !== provider ||
          now.boundSessionId !== snapshot.boundSessionId ||
          now.boundSessionId?.toLowerCase() !== session.sessionId.toLowerCase() ||
          !this.projects.includes(cwd)
        )
          throw Error('会话状态已变化，请刷新最近会话。')
        if (request) this.validate(request)
        // The pane can return to idle after a different turn between render and click.
        const changedTurn = request && now.turnSeq !== snapshot.turnSeq
        if (
          check ||
          changedTurn ||
          this.describe?.(now).state !== info?.state ||
          (request && !direct && !this.confirmSend(request))
        ) {
          const next = refresh()
          next.rows.unshift(
            changedTurn ? '会话已进入新一轮，未发送。请重新核对目标。' : refreshed()
          )
          return next
        }
        return this.opened!(snapshot, request)
      })
    }
  }
  confirm(launch: Launch): Card {
    const { cwd, provider, title, request, session, fork } = launch
    if (request) this.validate(request)
    const direct = !!request && !this.confirmSend(request)
    const action = session ? '恢复' : fork ? '接续' : '新建'
    const version = this.data().providerAvailability.versions?.[provider]
    const mode = provider === 'claude' ? '原生终端' : '飞书联动窗格'
    if (!this.engines.includes(provider))
      throw Error('电脑上未检测到 ' + providerShortLabel(provider) + '，请换一个引擎。')
    return card(
      action +
        (request?.todo || request?.once ? '会话' : '并选中') +
        ' · ' +
        providerShortLabel(provider),
      {
        title: short(sharedSessionTitle(title) || baseName(cwd), 80),
        detail: [this.projectName(cwd), mode, version || '版本未核验'].join(' · ')
      },
      fork
        ? '将从原会话的历史创建独立 ' +
            providerShortLabel(provider) +
            ' 分支。原窗格保持运行，未提交的输入不会复制。'
        : '',
      promptsShared()
        ? '支持的确认可在飞书处理。首次登录、信任目录和其他确认请在电脑上完成。'
        : '飞书提问卡已关闭，登录、信任目录和确认请在电脑上完成。',
      request
        ? '待发送 · ' +
            (request.label || request.text) +
            (direct ? '\n会话就绪后直接执行。' : '\n就绪后再确认发送。')
        : '',
      [
        button(
          '确认' + action + (direct ? '并发送' : ''),
          () => this.open({ ...launch, sendWhenReady: direct }),
          true
        ),
        button(request ? '返回选择' : '取消', () =>
          request ? this.back(request) : message('已取消' + action + '。')
        )
      ]
    )
  }
  private open(launch: Launch): Card {
    const { cwd, provider, title, session, fork, request } = launch
    const { workspace, allSessions } = this.data()
    if (request) this.validate(request)
    if (!this.projects.includes(cwd) || !this.engines.includes(provider))
      throw Error('项目或引擎不可用。')
    if (
      session &&
      (!allSessions.some(
        (s) =>
          s.providerId === provider &&
          s.sourcePath === session.sourcePath &&
          s.sessionId === session.sessionId &&
          s.projectDir === cwd &&
          !s.running &&
          !s.archived
      ) ||
        ownerOf(workspace.panes, provider, session.sessionId))
    )
      throw Error('会话状态已变化，请刷新。')
    if (fork) {
      const now = workspace.panes[fork.id]
      if (
        !samePane(fork, now) ||
        requiresBindingReview(now) ||
        now.status !== 'idle' ||
        now.cwd !== cwd ||
        now.boundProviderId !== provider ||
        !['codex', 'claude'].includes(provider) ||
        !now.boundSessionId ||
        now.turnSeq !== fork.turnSeq
      )
        throw Error('原会话状态已变化，请刷新后重新接续。')
    }
    const id = workspace.createPane({
      cwd,
      launchKind: provider,
      customTitle: sharedSessionTitle(title) || null,
      background: true,
      structured: provider === 'codex' || provider === 'gemini',
      boundSessionId: session?.sessionId,
      boundSourcePath: session?.sourcePath,
      boundProviderId: session?.providerId,
      forkSessionId: fork?.boundSessionId ?? undefined
    })
    return this.started(id, launch)
  }
}
