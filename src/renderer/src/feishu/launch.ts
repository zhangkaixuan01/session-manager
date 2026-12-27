import type { ProviderId, SessionMeta, TerminalPaneModel as Pane } from '@shared/types'
import { formatCompactTime, providerShortLabel } from '../utils'
import { ownerOf } from '../terminal/paneIdentity'
import {
  button,
  card,
  message,
  navigation,
  pages,
  refreshed,
  short,
  type Card,
  type Row
} from './cards'
import type { Request, WorkspaceData } from './bot'
import { samePane } from './replies'
import { projectLabel, recentSessions, sharedSessionTitle, type HistoryItem } from './history'
import { paneInfo, promptsShared } from './paneInfo'
import { canSharePane } from './targets'

function step(title: string, subtitle: string, ...rows: Row[]) {
  return { ...card(title, ...rows), subtitle: subtitle || undefined }
}

function pending(request: Request) {
  return '待发送 · ' + short((request.label ?? request.text).replace(/\s+/g, ' '), 90)
}

// Keep both the distinguishing parent and the project name visible on a phone.
export function projectText(label: string) {
  const chars = Array.from(label)
  return chars.length <= 26 ? label : chars.slice(0, 11).join('') + '…' + chars.slice(-13).join('')
}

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
    private opened?: (
      p: Pane,
      req: Request | undefined,
      refresh: () => Card
    ) => Card | Promise<Card>,
    private describe?: (p: Pane) => { number: string; state: string; canFork: boolean },
    private isOpening?: (request: Request) => boolean
  ) {}

  private get engines() {
    const { installed } = this.data().providerAvailability
    return (['claude', 'codex', 'gemini'] as const).filter((id) => installed[id])
  }
  private projectName(dir: string) {
    return (this.pinned.has(dir) ? '★ ' : '') + projectText(projectLabel(dir, this.projects))
  }
  private favorites(back: () => Card, page = 0): Card {
    return step(
      this.pinned.size ? '常用项目 · 已置顶 ' + this.pinned.size : '常用项目',
      '本次连接内，置顶项目排在前面。',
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
    const context = [engine && providerShortLabel(engine), title].filter(Boolean).join(' · ')
    return step(
      '新建会话 · 选择项目',
      short(context, 36),
      request ? pending(request) : '',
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
            control: navigation('选择', () => this.choose(dir, title, request, engine, page))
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
  private choose(
    cwd: string,
    title: string,
    request?: Request,
    engine?: ProviderId,
    page = 0
  ): Card {
    if (request) this.validate(request)
    const engines = this.engines
    if (!engines.length) return message('未检测到可用的 CLI，请检查本机安装和登录状态。')
    if (engine) return this.confirm({ cwd, provider: engine, title, request })
    if (engines.length === 1) return this.confirm({ cwd, provider: engines[0], title, request })
    return step(
      '新建会话 · 选择引擎',
      [this.projectName(cwd), title && short(title, 20)].filter(Boolean).join(' · '),
      request ? pending(request) : '',
      engines.map((provider) =>
        navigation(providerShortLabel(provider), () =>
          this.confirm({ cwd, provider, title, request })
        )
      ),
      [
        navigation('返回', () =>
          this.projects.length > 1 ? this.create(title, request, page) : this.back(request)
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
    const browse = step(
      '最近会话 · ' + items.length,
      query ? '筛选 · ' + short(query, 32) : '',
      request ? pending(request) : '',
      items.length
        ? ''
        : query
          ? '没有匹配的会话，换个关键词试试。'
          : '授权项目里没有可恢复的会话。',
      ...pages(items, page, 4, (item) => [this.historyRow(item, request, refresh)], refresh),
      [
        ...(query ? [navigation('清除筛选', () => this.history(request))] : []),
        ...(this.projects.length > 1
          ? [navigation('常用项目', () => this.favorites(() => refresh(0)))]
          : []),
        navigation('新建会话', () => this.create('', request)),
        navigation(request ? '返回选择' : '返回会话', () => this.back(request))
      ]
    )
    browse.compose = {
      placeholder: '搜项目、引擎或标题，用空格组合',
      run: (value) => this.history(request, 0, value)
    }
    return browse
  }
  private historyRow(item: HistoryItem, request: Request | undefined, refresh: () => Card) {
    const { cwd, project, pane } = item
    const session = { ...item.session }
    const provider = session.providerId
    const info = pane && this.describe?.(pane)
    const selected = !!pane && info?.state !== '仅查看' && !!paneInfo(pane)?.selected
    const name = short(item.title, 22)
    const title = (selected ? '🟢 ' : '') + (info ? info.number + ' ' : '') + name
    const pinned = this.pinned.has(cwd)
    const detail = [
      selected ? '当前会话' : '',
      info?.state,
      pinned || project !== name ? (pinned ? '★ ' : '') + projectText(project) : '',
      providerShortLabel(provider) + (pane ? (pane.structured ? ' 联动' : ' 原生') : ''),
      pane && (!promptsShared() || (!pane.structured && provider !== 'claude')) ? '本机确认' : '',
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
    if (selected && !request) return { title, detail, highlighted: true }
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
      highlighted: selected,
      control: control(label, () => {
        const { workspace, allSessions } = this.data()
        const now = workspace.panes[snapshot.id]
        if (
          !samePane(snapshot, now) ||
          !canSharePane(now, this.projects, allSessions) ||
          now.status === 'exited' ||
          now.boundProviderId !== provider ||
          now.boundSessionId !== snapshot.boundSessionId ||
          (now.boundSourcePath && now.boundSourcePath !== session.sourcePath) ||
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
        return this.opened!(snapshot, request, refresh)
      })
    }
  }
  confirm(launch: Launch): Card {
    const { cwd, provider, title, request, session } = launch
    // A later turn must not update the identity used by this confirmation.
    const fork = launch.fork && { ...launch.fork }
    if (request) this.validate(request)
    const direct = !!request && !this.confirmSend(request)
    const action = session ? '恢复' : fork ? '接续' : '新建'
    const version = this.data().providerAvailability.versions?.[provider]
    const mode = provider === 'claude' ? '原生终端' : '飞书联动窗格'
    if (!this.engines.includes(provider))
      throw Error('电脑上未检测到 ' + providerShortLabel(provider) + '，请换一个引擎。')
    // Final confirmation must identify the project even when the picker
    // shortened a long directory name in the middle.
    const project = projectLabel(cwd, this.projects)
    const name = sharedSessionTitle(title)
    return step(
      action +
        (request?.todo || request?.once ? '会话' : '并选中') +
        ' · ' +
        providerShortLabel(provider),
      promptsShared()
        ? '首次登录、信任目录等请在电脑上确认。'
        : '提问卡已关闭，确认请在电脑上处理。',
      {
        title: name ? short(name, 48) : project,
        detail: [name && short(name, 48) !== project ? project : '', mode, version || '版本未核验']
          .filter(Boolean)
          .join(' · ')
      },
      fork
        ? '新开独立 ' + providerShortLabel(provider) + ' 分支。原窗格和草稿保留，草稿不复制。'
        : '',
      request
        ? '待发送 · ' +
            (request.label || request.text) +
            (direct ? '\n就绪后直接执行。' : '\n就绪后再确认发送。')
        : '',
      [
        button(
          '确认' + action + (direct ? '并发送' : ''),
          () => this.open({ ...launch, fork, sendWhenReady: direct }),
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
    if (request) {
      this.validate(request)
      if (this.isOpening?.(request)) throw Error('这条任务已有会话正在启动，请稍候。')
    }
    if (!this.projects.includes(cwd) || !this.engines.includes(provider))
      throw Error('项目或引擎不可用。')
    const currentSession =
      session &&
      allSessions.find(
        (s) =>
          s.providerId === provider &&
          s.sourcePath === session.sourcePath &&
          s.sessionId === session.sessionId &&
          s.projectDir === cwd &&
          !s.running &&
          !s.possiblyRunning &&
          !s.archived
      )
    if (session && (!currentSession || ownerOf(workspace.panes, provider, session.sessionId)))
      throw Error('会话状态已变化，请刷新。')
    if (fork) {
      const now = workspace.panes[fork.id]
      if (now?.structured && !now.boundSourcePath)
        throw Error('会话历史尚未就绪，请稍后刷新再接续。')
      if (
        !samePane(fork, now) ||
        !canSharePane(now, this.projects, allSessions) ||
        now.status !== 'idle' ||
        now.cwd !== cwd ||
        now.boundProviderId !== provider ||
        now.boundSourcePath !== fork.boundSourcePath ||
        !['codex', 'claude'].includes(provider) ||
        !now.boundSessionId ||
        now.turnSeq !== fork.turnSeq
      )
        throw Error('原会话状态已变化，请刷新后重新接续。')
    }
    const id = workspace.createPane({
      cwd,
      launchKind: provider,
      customTitle: currentSession?.editableTitle ?? (sharedSessionTitle(title) || null),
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
