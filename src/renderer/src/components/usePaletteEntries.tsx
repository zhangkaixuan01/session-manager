import { historyKey, sessionKey, baseName, filterSessions } from '../utils'
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Bell,
  RefreshCw,
  FileText,
  FolderOpen,
  FolderTree,
  GitBranch,
  LayoutGrid,
  Moon,
  RotateCcw,
  SquareTerminal,
  Sun
} from 'lucide-react'
import type {
  ProviderAvailability,
  PtyLaunchKind,
  SessionMeta,
  TerminalPaneModel
} from '@shared/types'
import { api } from '../api'
import { useNumberedPane } from '../feishu/paneInfo'
import { ProviderLogo } from './ProviderLogo'

export type PaletteEntry =
  | {
      kind: 'pane'
      id: string
      pane: TerminalPaneModel
    }
  | {
      kind: 'command'
      id: string
      label: string
      hint?: string
      icon: React.ReactNode
      run: () => void
    }
  | {
      kind: 'session'
      id: string
      session: SessionMeta
      snippet?: string
    }

function matchOpenPane(pane: TerminalPaneModel, q: string): boolean {
  if (!q) return true
  const dirBase = pane.cwd ? baseName(pane.cwd).toLowerCase() : ''
  const title = (pane.customTitle ?? '').toLowerCase()
  const cwd = (pane.cwd ?? '').toLowerCase()
  const kindText =
    pane.agentKind === 'claude'
      ? 'claude code'
      : pane.agentKind === 'codex'
        ? 'codex'
        : pane.agentKind === 'gemini'
          ? 'gemini cli google'
          : 'powershell shell zsh 终端'
  const statusText =
    pane.attention === 'needs-input'
      ? '待确认'
      : pane.attention === 'error'
        ? '失败'
        : pane.attention === 'unverified'
          ? '已空闲 待核对'
          : pane.attention === 'done' || pane.unreadDone
            ? '已完成'
            : pane.status === 'working'
              ? '运行中'
              : ''
  return (
    (pane.collapsed && '已折叠'.includes(q)) ||
    pane.boundSessionId?.toLowerCase().includes(q) ||
    title.includes(q) ||
    dirBase.includes(q) ||
    cwd.includes(q) ||
    kindText.includes(q) ||
    statusText.includes(q)
  )
}

export function usePaletteEntries({
  open,
  sessions,
  openPanes,
  activePaneId,
  availability,
  isDark,
  isMac,
  docDrawerOpen,
  onLaunchTerminal,
  onPickDirectory,
  onEqualize,
  onReopenClosedPane,
  onGroupByProject,
  onToggleDocDrawer,
  onToggleTheme,
  onCheckUpdates,
  notifications,
  onToggleNotifications,
  query,
  debouncedQuery,
  paneNumber,
  limit
}: {
  open: boolean
  sessions: SessionMeta[]
  openPanes: TerminalPaneModel[]
  activePaneId: string | null
  availability: ProviderAvailability
  isDark: boolean
  isMac: boolean
  docDrawerOpen: boolean
  onLaunchTerminal: (kind: PtyLaunchKind) => void
  onPickDirectory: () => void
  onEqualize: () => void
  onReopenClosedPane: () => void
  onGroupByProject: () => void
  onToggleDocDrawer: () => void
  onToggleTheme: () => void
  onCheckUpdates: () => void
  notifications: boolean
  onToggleNotifications: () => void
  query: string
  debouncedQuery: string
  paneNumber?: string
  limit: number
}) {
  const numberedPane = useNumberedPane(openPanes, paneNumber)
  const contentSearchQuery = useQuery({
    queryKey: ['session-content-search', 'palette', open ? debouncedQuery : ''],
    queryFn: ({ signal }) => api.searchSessionContents(debouncedQuery, 'palette', 'all', signal),
    retry: false,
    enabled: open && debouncedQuery.length >= 2,
    staleTime: 0,
    gcTime: 30_000
  })

  const result = useMemo(() => {
    if (paneNumber) {
      const entries: PaletteEntry[] = []
      if (numberedPane) {
        entries.push({
          kind: 'pane',
          id: `number:${paneNumber}:${numberedPane.id}:${numberedPane.incarnation}`,
          pane: numberedPane
        })
      }
      return { entries, remaining: 0 }
    }

    const commands: PaletteEntry[] = [
      ...(availability.installed.claude
        ? ([
            {
              kind: 'command',
              id: 'cmd-new-claude',
              label: '新建 Claude Code 会话',
              hint: '在当前目标目录启动',
              icon: <ProviderLogo provider="claude" decorative />,
              run: () => onLaunchTerminal('claude')
            },
            {
              kind: 'command',
              id: 'cmd-new-claude-wt',
              label: '新建 Claude Code (-w Worktree 隔离)',
              hint: '使用原生 Worktree 分支隔离',
              icon: <GitBranch className="h-3.5 w-3.5 text-[#d97757]" />,
              run: () => onLaunchTerminal('claude-worktree')
            }
          ] as PaletteEntry[])
        : []),
      ...(availability.installed.codex
        ? ([
            {
              kind: 'command',
              id: 'cmd-new-codex',
              label: '新建 Codex 会话',
              hint: '在当前目标目录启动',
              icon: <ProviderLogo provider="codex" decorative />,
              run: () => onLaunchTerminal('codex')
            }
          ] as PaletteEntry[])
        : []),
      ...(availability.installed.gemini
        ? ([
            {
              kind: 'command',
              id: 'cmd-new-gemini',
              label: '新建 Gemini CLI 会话',
              hint: '在当前目标目录启动',
              icon: <ProviderLogo provider="gemini" decorative />,
              run: () => onLaunchTerminal('gemini')
            }
          ] as PaletteEntry[])
        : []),
      {
        kind: 'command',
        id: 'cmd-new-shell',
        label: isMac ? '打开原生终端 (zsh)' : '打开 PowerShell 终端',
        hint: '纯净交互式命令行',
        icon: <SquareTerminal className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: () => onLaunchTerminal('shell')
      },
      {
        kind: 'command',
        id: 'cmd-pick-dir',
        label: '选择项目文件夹并设为启动目录…',
        icon: <FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: onPickDirectory
      },
      {
        kind: 'command',
        id: 'cmd-group-project',
        label: '按项目归拢所有终端窗格',
        hint: '同项目终端自动聚合并框选展示',
        icon: <FolderTree className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: onGroupByProject
      },
      {
        kind: 'command',
        id: 'cmd-equalize',
        label: '均分所有终端窗格比例',
        icon: <LayoutGrid className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: onEqualize
      },
      {
        kind: 'command',
        id: 'cmd-toggle-docs',
        label: docDrawerOpen ? '收起左侧文档与待办栏' : '打开左侧文档与待办栏',
        hint: `${isMac ? '⌘⇧B' : 'Ctrl+Shift+B'} · 文件 / Todo`,
        icon: <FileText className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: onToggleDocDrawer
      },
      {
        kind: 'command',
        id: 'cmd-reopen-closed',
        label: '恢复刚关闭的终端窗格',
        hint: isMac ? '⌘⇧T' : 'Ctrl+Shift+T',
        icon: <RotateCcw className="h-3.5 w-3.5 text-[var(--sm-muted)]" />,
        run: onReopenClosedPane
      },
      {
        kind: 'command',
        id: 'cmd-notifications',
        label: notifications ? '关闭系统通知' : '开启系统通知',
        icon: <Bell size={14} />,
        run: onToggleNotifications
      },
      {
        kind: 'command',
        id: 'cmd-updates',
        label: '检查版本更新',
        icon: <RefreshCw size={14} />,
        run: onCheckUpdates
      },
      {
        kind: 'command',
        id: 'cmd-theme',
        label: isDark ? '切换到亮色主题' : '切换到暗色主题',
        icon: isDark ? (
          <Sun className="h-3.5 w-3.5 text-[var(--sm-muted)]" />
        ) : (
          <Moon className="h-3.5 w-3.5 text-[var(--sm-muted)]" />
        ),
        run: onToggleTheme
      }
    ]

    const q = query.trim().toLowerCase()
    const sortedOpenPanes = [...openPanes]
      .filter((p) => matchOpenPane(p, q))
      .sort((a, b) => {
        const score = (p: TerminalPaneModel) => {
          if (p.attention === 'needs-input') return 5
          if (p.attention === 'error') return 4
          if (p.attention === 'unverified') return 3
          if (p.attention === 'done' || p.unreadDone) return 2
          return p.id !== activePaneId ? 1 : 0
        }
        return score(b) - score(a)
      })
      .map<PaletteEntry>((pane) => ({
        kind: 'pane',
        id: `open-pane:${pane.id}`,
        pane
      }))

    const matchedCommands =
      q === ''
        ? commands
        : commands.filter(
            (c) =>
              c.kind === 'command' &&
              (c.label.toLowerCase().includes(q) || (c.hint?.toLowerCase().includes(q) ?? false))
          )

    const contentHits = query.trim() === debouncedQuery ? contentSearchQuery.data : undefined
    const metaSessions = filterSessions(sessions, query)
    const seenSessionKeys = new Set(
      metaSessions.map((s) => `${s.providerId}:${s.sessionId}:${s.sourcePath}`)
    )
    const bodySessions =
      contentHits && q.length >= 2
        ? sessions.filter((s) => {
            const key = `${s.providerId}:${s.sessionId}:${s.sourcePath}`
            const hit = contentHits.bySource
              ? contentHits.bySource[historyKey(s)]
              : contentHits.hits[sessionKey(s)]
            return !seenSessionKeys.has(key) && Boolean(hit)
          })
        : []

    // Keep a body-only hit if its pane did not match the query.
    const shownPanes = new Set(
      sortedOpenPanes.flatMap((entry) => {
        if (entry.kind !== 'pane') return []
        const { boundProviderId, boundSessionId, boundSourcePath, status } = entry.pane
        return status !== 'exited' && boundProviderId && boundSessionId && boundSourcePath
          ? [
              historyKey({
                providerId: boundProviderId,
                sessionId: boundSessionId,
                sourcePath: boundSourcePath
              })
            ]
          : []
      })
    )
    const candidates = [...metaSessions, ...bodySessions].filter(
      (s) => !shownPanes.has(historyKey(s))
    )
    const matchedSessions: PaletteEntry[] = candidates.slice(0, q ? limit : 12).map((s) => ({
      kind: 'session',
      id: `${s.providerId}:${s.sessionId}:${s.sourcePath}`,
      session: s,
      snippet:
        q.length >= 2
          ? contentHits?.bySource
            ? contentHits.bySource[historyKey(s)]
            : contentHits?.hits[sessionKey(s)]
          : undefined
    }))

    if (q === '') {
      const topCmdCount = Math.min(matchedCommands.length, 5)
      return {
        remaining: 0,
        entries: [
          ...sortedOpenPanes,
          ...matchedCommands.slice(0, topCmdCount),
          ...matchedSessions,
          ...matchedCommands.slice(topCmdCount)
        ]
      }
    }
    const next = candidates[limit]
    return {
      nextId: next && [next.providerId, next.sessionId, next.sourcePath].join(':'),
      remaining: candidates.length - matchedSessions.length,
      entries: [...sortedOpenPanes, ...matchedCommands, ...matchedSessions]
    }
  }, [
    paneNumber,
    numberedPane,
    limit,
    query,
    sessions,
    openPanes,
    activePaneId,
    availability.installed,
    contentSearchQuery.data,
    debouncedQuery,
    isMac,
    isDark,
    docDrawerOpen,
    onLaunchTerminal,
    onPickDirectory,
    onEqualize,
    onReopenClosedPane,
    onGroupByProject,
    onToggleDocDrawer,
    onToggleTheme,
    notifications,
    onToggleNotifications,
    onCheckUpdates
  ])
  return { contentSearchQuery, ...result }
}
