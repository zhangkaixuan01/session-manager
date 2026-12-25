import { sessionKey } from '../utils'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  FileText,
  FolderOpen,
  FolderTree,
  GitBranch,
  LayoutGrid,
  Loader2,
  Moon,
  RotateCcw,
  Search,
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
import { baseName, filterSessions, formatCompactTime, isImeComposing } from '../utils'
import { ProviderLogo } from './ProviderLogo'

type PaletteEntry =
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
        : pane.attention === 'done' || pane.unreadDone
          ? '已完成'
          : pane.status === 'working'
            ? '运行中'
            : ''
  return (
    title.includes(q) ||
    dirBase.includes(q) ||
    cwd.includes(q) ||
    kindText.includes(q) ||
    statusText.includes(q)
  )
}

export function QuickPalette({
  open,
  sessions,
  openPanes,
  activePaneId,
  boundSessionIds,
  availability,
  isDark,
  isMac,
  docDrawerOpen,
  onClose,
  onFocusPane,
  onLaunchTerminal,
  onPickDirectory,
  onEqualize,
  onReopenClosedPane,
  onGroupByProject,
  onToggleDocDrawer,
  onToggleTheme,
  onOpenSession
}: {
  open: boolean
  sessions: SessionMeta[]
  openPanes: TerminalPaneModel[]
  activePaneId: string | null
  boundSessionIds: ReadonlyMap<string, string>
  availability: ProviderAvailability
  isDark: boolean
  isMac: boolean
  docDrawerOpen: boolean
  onClose: () => void
  onFocusPane: (paneId: string) => void
  onLaunchTerminal: (kind: PtyLaunchKind) => void
  onPickDirectory: () => void
  onEqualize: () => void
  onReopenClosedPane: () => void
  onGroupByProject: () => void
  onToggleDocDrawer: () => void
  onToggleTheme: () => void
  onOpenSession: (s: SessionMeta) => void
}) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const keyboardNavRef = useRef(false)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setDebouncedQuery('')
    setActiveIndex(0)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [open])

  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (trimmed.length < 2) {
      setDebouncedQuery('')
      return
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 200)
    return () => clearTimeout(timer)
  }, [open, query])

  const contentSearchQuery = useQuery({
    queryKey: ['session-content-search', 'palette', debouncedQuery],
    queryFn: () => api.searchSessionContents(debouncedQuery, 'palette'),
    retry: false,
    enabled: open && debouncedQuery.length >= 2,
    staleTime: 20_000,
    gcTime: 30_000
  })

  const entries = useMemo<PaletteEntry[]>(() => {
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
        const score = (p: TerminalPaneModel) =>
          p.attention === 'needs-input'
            ? 3
            : p.attention === 'done' || p.unreadDone
              ? 2
              : p.id !== activePaneId
                ? 1
                : 0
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

    const contentHits = query.trim() === debouncedQuery ? contentSearchQuery.data?.hits : undefined
    const metaSessions = filterSessions(sessions, query)
    const seenSessionKeys = new Set(
      metaSessions.map((s) => `${s.providerId}:${s.sessionId}:${s.sourcePath}`)
    )
    const bodySessions =
      contentHits && q.length >= 2
        ? sessions.filter((s) => {
            const key = `${s.providerId}:${s.sessionId}:${s.sourcePath}`
            const hit = contentHits[sessionKey(s)]
            return !seenSessionKeys.has(key) && Boolean(hit)
          })
        : []

    const matchedSessions: PaletteEntry[] = [...metaSessions, ...bodySessions]
      .slice(0, 32)
      .map((s) => ({
        kind: 'session',
        id: `${s.providerId}:${s.sessionId}:${s.sourcePath}`,
        session: s,
        snippet: q.length >= 2 ? contentHits?.[sessionKey(s)] : undefined
      }))

    if (q === '') {
      const topCmdCount = Math.min(matchedCommands.length, 5)
      return [
        ...(openPanes.length > 1 ? sortedOpenPanes : []),
        ...matchedCommands.slice(0, topCmdCount),
        ...matchedSessions.slice(0, 12),
        ...matchedCommands.slice(topCmdCount)
      ]
    }
    return [...sortedOpenPanes, ...matchedCommands, ...matchedSessions]
  }, [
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
    onToggleTheme
  ])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  // 键盘 ↑/↓ 导航时自动将当前高亮项平滑保持在可视窗口内
  useEffect(() => {
    if (!keyboardNavRef.current) return
    keyboardNavRef.current = false
    const targetEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-idx="${activeIndex}"]`
    )
    targetEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  if (!open) return null

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return
    onClose()
    if (entry.kind === 'pane') {
      onFocusPane(entry.pane.id)
    } else if (entry.kind === 'command') {
      entry.run()
    } else {
      onOpenSession(entry.session)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[68vh] w-[36rem] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-[var(--sm-border)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--sm-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Escape') {
                e.stopPropagation()
                onClose()
              } else if (e.key === 'ArrowDown') {
                e.preventDefault()
                keyboardNavRef.current = true
                setActiveIndex((i) => (entries.length === 0 ? 0 : (i + 1) % entries.length))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                keyboardNavRef.current = true
                setActiveIndex((i) =>
                  entries.length === 0 ? 0 : (i - 1 + entries.length) % entries.length
                )
              } else if (e.key === 'Enter') {
                e.preventDefault()
                executeEntry(entries[activeIndex])
              }
            }}
            placeholder="搜索已打开终端名、历史会话、对话正文或输入命令…"
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
          />
          {contentSearchQuery.isFetching && query.trim().length >= 2 && (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--sm-faint)]" />
          )}
        </div>

        {(contentSearchQuery.isError ||
          contentSearchQuery.data?.limited ||
          !!contentSearchQuery.data?.incomplete) && (
          <p className="px-4 text-xs text-[var(--sm-muted)]">
            {contentSearchQuery.isError
              ? '正文搜索失败'
              : contentSearchQuery.data?.limited
                ? '正文已匹配 120 条，请缩小范围'
                : '部分文件未完整检索'}
          </p>
        )}
        <div ref={listRef} className="flex-1 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--sm-muted)]">
              没有匹配的终端、命令或会话
            </div>
          ) : (
            entries.map((entry, idx) => {
              const selected = idx === activeIndex
              if (entry.kind === 'pane') {
                const p = entry.pane
                const dirName = p.cwd ? baseName(p.cwd) : '~'
                const label = p.customTitle ? p.customTitle : dirName
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-palette-idx={idx}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      selected ? 'bg-[var(--sm-hover-strong)]' : 'hover:bg-[var(--sm-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {p.agentKind === 'shell' ? (
                        <SquareTerminal className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                      ) : (
                        <ProviderLogo provider={p.agentKind} />
                      )}
                      <span className="truncate font-medium text-[var(--sm-fg)]">{label}</span>
                      {p.attention === 'needs-input' ? (
                        <span className="shrink-0 animate-pulse rounded bg-amber-500/20 px-1.5 py-px text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                          待确认
                        </span>
                      ) : p.attention === 'error' ? (
                        <span className="text-xs text-red-500">失败</span>
                      ) : p.attention === 'done' || p.unreadDone ? (
                        <span className="shrink-0 rounded bg-emerald-500/16 px-1.5 py-px text-[10px] font-medium text-emerald-600 dark:text-emerald-300">
                          已完成
                        </span>
                      ) : p.status === 'working' ? (
                        <span className="shrink-0 rounded bg-sky-500/14 px-1.5 py-px text-[10px] font-medium text-sky-600 dark:text-sky-300">
                          运行中
                        </span>
                      ) : p.id === activePaneId ? (
                        <span className="shrink-0 rounded bg-[var(--sm-inset)] px-1.5 py-px text-[10px] text-[var(--sm-muted)]">
                          当前焦点
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-[var(--sm-inset)] px-1.5 py-px text-[10px] text-[var(--sm-muted)]">
                          已开窗格
                        </span>
                      )}
                    </div>
                    <span className="max-w-36 shrink-0 truncate font-mono text-[11px] text-[var(--sm-muted)]">
                      切换至 · {dirName}
                    </span>
                  </button>
                )
              }

              if (entry.kind === 'command') {
                return (
                  <button
                    key={entry.id}
                    type="button"
                    data-palette-idx={idx}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      selected ? 'bg-[var(--sm-hover-strong)]' : 'hover:bg-[var(--sm-hover)]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      {entry.icon}
                      <span className="font-medium text-[var(--sm-fg)]">{entry.label}</span>
                    </span>
                    {entry.hint && (
                      <span className="shrink-0 text-[11px] text-[var(--sm-muted)]">
                        {entry.hint}
                      </span>
                    )}
                  </button>
                )
              }

              const s = entry.session
              const isOpen = boundSessionIds.has(sessionKey(s))
              return (
                <div
                  key={entry.id}
                  data-palette-idx={idx}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeEntry(entry)}
                  className={`cursor-pointer rounded-lg px-3 py-2 text-xs transition-colors ${
                    selected ? 'bg-[var(--sm-hover-strong)]' : 'hover:bg-[var(--sm-hover)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <ProviderLogo provider={s.providerId} />
                      <span className="truncate font-medium text-[var(--sm-fg)]">
                        {s.title ?? '(无标题)'}
                      </span>
                      {isOpen && (
                        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-px text-[10px] text-emerald-500 dark:text-emerald-400">
                          终端中
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--sm-muted)]">
                      {s.projectDir && (
                        <span className="max-w-28 truncate font-mono">
                          {baseName(s.projectDir)}
                        </span>
                      )}
                      <span className="tabular-nums">
                        {formatCompactTime(s.lastActiveAt ?? s.createdAt)}
                      </span>
                    </div>
                  </div>
                  {entry.snippet && (
                    <div className="mt-0.5 truncate pl-6 text-[11px] text-[var(--sm-muted)]">
                      {entry.snippet}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
