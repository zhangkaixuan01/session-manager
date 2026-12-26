import type { ProviderId, SessionMeta, TerminalPaneModel as Pane } from '@shared/types'
import { baseName, providerShortLabel } from '../utils'
import { ownerOf } from '../terminal/paneIdentity'
import { button, card, message, navigation, pages, short, type Card } from './cards'
import type { Request, WorkspaceData } from './bot'
import { samePane } from './replies'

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
  constructor(
    private projects: string[],
    private data: () => WorkspaceData,
    private back: (request?: Request) => Card,
    private started: (id: string, launch: Launch) => Card,
    private validate: (req: Request) => void,
    private confirmSend: (req: Request) => boolean
  ) {}

  private get engines() {
    const { installed } = this.data().providerAvailability
    return (['claude', 'codex', 'gemini'] as const).filter((id) => installed[id])
  }
  create(title = '', request?: Request, page = 0, engine?: ProviderId): Card {
    if (title.length > 50) throw Error('会话名请控制在 50 字以内。')
    if (!this.projects.length)
      throw Error('当前没有授权目录。请在电脑的「飞书联动」中选择项目后重新配对。')
    if (this.projects.length === 1) return this.choose(this.projects[0], title, request, engine)
    return card(
      '新建会话 · 选择项目',
      request ? '待发送 · ' + short(request.text, 100) : title || '仅显示你在电脑上授权的目录。',
      ...pages(
        this.projects,
        page,
        4,
        (dir) => [
          {
            title: baseName(dir),
            detail: short(dir, 160),
            control: navigation('选择', () => this.choose(dir, title, request, engine))
          }
        ],
        (n) => this.create(title, request, n, engine)
      ),
      [navigation('返回', () => this.back(request))]
    )
  }
  private choose(cwd: string, title: string, request?: Request, engine?: ProviderId): Card {
    const engines = this.engines
    if (!engines.length) return message('未检测到可用的 CLI，请检查本机安装和登录状态。')
    if (engine) return this.confirm({ cwd, provider: engine, title, request })
    if (engines.length === 1) return this.confirm({ cwd, provider: engines[0], title, request })
    return card(
      '新建会话 · 选择引擎',
      short(cwd, 200),
      request ? '待发送 · ' + short(request.text, 160) : title,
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
  history(request?: Request, page = 0): Card {
    const { workspace, allSessions } = this.data()
    const installed = this.engines
    const items = allSessions
      .filter(
        (s) =>
          s.projectDir &&
          this.projects.includes(s.projectDir) &&
          !s.archived &&
          !s.running &&
          installed.includes(s.providerId) &&
          !ownerOf(workspace.panes, s.providerId, s.sessionId)
      )
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
    if (!items.length && !request)
      return message('授权目录里没有可恢复的会话。发「新建」开启会话。')
    return card(
      '最近会话 · ' + items.length,
      request ? '待发送 · ' + short(request.text, 140) : '',
      items.length ? '' : '授权目录里没有可恢复的会话。',
      ...pages(
        items,
        page,
        4,
        (s) => [
          {
            title: short(s.title || baseName(s.projectDir!), 58),
            detail: [
              providerShortLabel(s.providerId),
              baseName(s.projectDir!),
              s.lastActiveAt ? new Date(s.lastActiveAt).toLocaleDateString('zh-CN') : ''
            ]
              .filter(Boolean)
              .join(' · '),
            control: navigation('恢复', () =>
              this.confirm({
                cwd: s.projectDir!,
                provider: s.providerId,
                title: s.title ?? '',
                session: s,
                request
              })
            )
          }
        ],
        (n) => this.history(request, n)
      ),
      request
        ? [
            navigation('新建会话', () => this.create('', request)),
            navigation('返回选择', () => this.back(request))
          ]
        : []
    )
  }
  confirm(launch: Launch): Card {
    const { cwd, provider, title, request, session, fork } = launch
    const direct = !!request && !this.confirmSend(request)
    const action = session ? '恢复' : fork ? '接续' : '新建'
    if (!this.engines.includes(provider))
      throw Error('电脑上未检测到 ' + providerShortLabel(provider) + '，请换一个引擎。')
    return card(
      action + (request?.todo ? '会话' : '并选中') + ' · ' + providerShortLabel(provider),
      { title: short(title || baseName(cwd), 80), detail: short(cwd, 180) },
      fork
        ? '将从原会话的历史创建独立 ' +
            providerShortLabel(provider) +
            ' 分支。原窗格保持运行，未提交的输入不会复制。'
        : '',
      request
        ? '待发送 · ' + request.text + (direct ? '\n会话就绪后直接执行。' : '\n就绪后再确认发送。')
        : provider === 'claude'
          ? '将在本机启动，首次登录或信任目录需要在电脑上确认。'
          : '在本机打开联动窗格，可从飞书和电脑收发文字、处理确认。请先在电脑上登录 CLI。',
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
      customTitle: title || null,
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
