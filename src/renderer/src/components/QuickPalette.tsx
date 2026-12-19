import { useEffect, useMemo, useRef, useState } from 'react'
import {
  FolderOpen,
  FolderTree,
  GitBranch,
  LayoutGrid,
  Moon,
  Search,
  Sparkles,
  SquareTerminal,
  Sun,
  Terminal
} from 'lucide-react'
import type { PtyLaunchKind, SessionMeta } from '@shared/types'
import { baseName, filterSessions, formatCompactTime, isImeComposing } from '../utils'

type PaletteEntry =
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
    }

export function QuickPalette({
  open,
  sessions,
  boundSessionIds,
  isDark,
  isMac,
  onClose,
  onLaunchTerminal,
  onPickDirectory,
  onEqualize,
  onGroupByProject,
  onToggleTheme,
  onOpenSession
}: {
  open: boolean
  sessions: SessionMeta[]
  boundSessionIds: ReadonlyMap<string, string>
  isDark: boolean
  isMac: boolean
  onClose: () => void
  onLaunchTerminal: (kind: PtyLaunchKind) => void
  onPickDirectory: () => void
  onEqualize: () => void
  onGroupByProject: () => void
  onToggleTheme: () => void
  onOpenSession: (s: SessionMeta) => void
}) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [open])

  const entries = useMemo<PaletteEntry[]>(() => {
    const commands: PaletteEntry[] = [
      {
        kind: 'command',
        id: 'cmd-new-claude',
        label: '新建 Claude Code 会话',
        hint: '在当前目标目录启动',
        icon: <Sparkles className="h-3.5 w-3.5 text-[#d97757]" />,
        run: () => onLaunchTerminal('claude')
      },
      {
        kind: 'command',
        id: 'cmd-new-claude-wt',
        label: '新建 Claude Code (-w Worktree 隔离)',
        hint: '使用原生 Worktree 分支隔离',
        icon: <GitBranch className="h-3.5 w-3.5 text-[#d97757]" />,
        run: () => onLaunchTerminal('claude-worktree')
      },
      {
        kind: 'command',
        id: 'cmd-new-codex',
        label: '新建 Codex 会话',
        hint: '在当前目标目录启动',
        icon: <Terminal className="h-3.5 w-3.5 text-[#10a37f]" />,
        run: () => onLaunchTerminal('codex')
      },
      {
        kind: 'command',
        id: 'cmd-new-shell',
        label: isMac ? '打开原生终端 (zsh)' : '打开 PowerShell 终端',
        hint: '纯净交互式命令行',
        icon: <SquareTerminal className="h-3.5 w-3.5 text-[#3b82f6]" />,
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
    const matchedCommands =
      q === ''
        ? commands
        : commands.filter(
            (c) =>
              c.kind === 'command' &&
              (c.label.toLowerCase().includes(q) || (c.hint?.toLowerCase().includes(q) ?? false))
          )
    const matchedSessions: PaletteEntry[] = filterSessions(sessions, query)
      .slice(0, 30)
      .map((s) => ({
        kind: 'session',
        id: `${s.providerId}:${s.sessionId}:${s.sourcePath}`,
        session: s
      }))

    return q === '' ? [...matchedCommands.slice(0, 4), ...matchedSessions.slice(0, 12), ...matchedCommands.slice(4)] : [...matchedCommands, ...matchedSessions]
  }, [
    query,
    sessions,
    isMac,
    isDark,
    onLaunchTerminal,
    onPickDirectory,
    onEqualize,
    onGroupByProject,
    onToggleTheme
  ])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  if (!open) return null

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return
    onClose()
    if (entry.kind === 'command') {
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
                setActiveIndex((i) => (entries.length === 0 ? 0 : (i + 1) % entries.length))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((i) =>
                  entries.length === 0 ? 0 : (i - 1 + entries.length) % entries.length
                )
              } else if (e.key === 'Enter') {
                e.preventDefault()
                executeEntry(entries[activeIndex])
              }
            }}
            placeholder="搜索历史会话或输入命令…"
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
          />
        </div>

        <div className="flex-1 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--sm-muted)]">没有匹配的命令或会话</div>
          ) : (
            entries.map((entry, idx) => {
              const selected = idx === activeIndex
              if (entry.kind === 'command') {
                return (
                  <button
                    key={entry.id}
                    type="button"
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
                      <span className="shrink-0 text-[11px] text-[var(--sm-muted)]">{entry.hint}</span>
                    )}
                  </button>
                )
              }
              const s = entry.session
              const isOpen = boundSessionIds.has(s.sessionId.toLowerCase())
              return (
                <div
                  key={entry.id}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeEntry(entry)}
                  className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs transition-colors ${
                    selected ? 'bg-[var(--sm-hover-strong)]' : 'hover:bg-[var(--sm-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {s.providerId === 'claude' ? (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#d97757]" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-[#10a37f]" />
                    )}
                    <span className="truncate font-medium text-[var(--sm-fg)]">
                      {s.title ?? '(无标题)'}
                    </span>
                    {isOpen && (
                      <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-px text-[10px] text-emerald-400">
                        终端中
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--sm-muted)]">
                    {s.projectDir && (
                      <span className="max-w-28 truncate font-mono">{baseName(s.projectDir)}</span>
                    )}
                    <span className="tabular-nums">
                      {formatCompactTime(s.lastActiveAt ?? s.createdAt)}
                    </span>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
