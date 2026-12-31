import { historyOwner, baseName, formatCompactTime, isImeComposing } from '../utils'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { paletteLabels } from './paletteLabels'
import { Loader2, Search, SquareTerminal } from 'lucide-react'
import type {
  BoundSessionLiveState,
  ProviderAvailability,
  PtyLaunchKind,
  SessionMeta,
  TerminalPaneModel
} from '@shared/types'
import { feishuNumber, useFeishuNumber } from '../feishu/paneInfo'
import { TaskBadge } from './TaskBadge'
import { SearchMatch } from './SearchMatch'
import { ProviderLogo } from './ProviderLogo'
import { type PaletteEntry, usePaletteEntries } from './usePaletteEntries'

function PaneNumber({ pane }: { pane: TerminalPaneModel }) {
  const number = useFeishuNumber(pane)
  return number ? <span className="sm-badge" title={'飞书 ' + number}>{number}</span> : null
}

export function QuickPalette({
  open,
  sessions,
  openPanes,
  activePaneId,
  boundSessionStates,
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
  onCheckUpdates,
  notifications,
  onToggleNotifications,
  onOpenSession
}: {
  open: boolean
  sessions: SessionMeta[]
  openPanes: TerminalPaneModel[]
  activePaneId: string | null
  boundSessionStates: ReadonlyMap<string, BoundSessionLiveState>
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
  onCheckUpdates: () => void
  notifications: boolean
  onToggleNotifications: () => void
  onOpenSession: (s: SessionMeta) => void
}) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  // Reserve an exact #number in the palette. A stale number must never open a
  // historical session whose title or transcript happens to contain it.
  const digits = query.trim().match(/^[#＃]([0-9]+)$/)?.[1]
  const paneNumber = digits ? '#' + digits : undefined
  const [selectedId, select] = useState<string | null>(null)
  const [limit, setLimit] = useState(32)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    if (!open) return
    const dialog = dialogRef.current!
    const previous = document.activeElement
    dialog.showModal()
    inputRef.current?.focus()
    return () => {
      dialog.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (paneNumber || trimmed.length < 2) {
      setDebouncedQuery('')
      return
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 200)
    return () => clearTimeout(timer)
  }, [open, query, paneNumber])

  const {
    contentSearchQuery,
    entries: results,
    nextId,
    remaining
  } = usePaletteEntries({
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
    debouncedQuery: paneNumber ? '' : debouncedQuery,
    paneNumber,
    limit
  })

  let entries: PaletteEntry[] = results
  const labels = useMemo(() => paletteLabels(results), [results])
  const more = 'cmd-load-more'
  if (remaining > 0) {
    entries = [
      ...entries,
      {
        kind: 'command',
        icon: <Search className="h-3.5 w-3.5" />,
        id: more,
        label: '显示更多历史',
        hint: '还有 ' + remaining + ' 条',
        run: () => {
          setLimit(limit + 32)
          select(nextId ?? null)
        }
      }
    ]
  }
  // Pin the result identity, including the initial highlight, across async refreshes.
  const activeIndex = selectedId === null ? 0 : entries.findIndex((e) => e.id === selectedId)
  const active = entries[activeIndex]
  useLayoutEffect(() => {
    if (selectedId === null && active) select(active.id)
    if (activeIndex >= 0)
      listRef.current
        ?.querySelector<HTMLElement>('[data-palette-idx="' + activeIndex + '"]')
        ?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, active?.id, selectedId])
  const move = (by: number) => {
    if (!entries.length) return
    const from = activeIndex < 0 ? (by > 0 ? -1 : 0) : activeIndex
    select(entries[(from + by + entries.length) % entries.length].id)
  }

  if (!open) return null

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return
    if (paneNumber && (entry.kind !== 'pane' || feishuNumber(entry.pane) !== paneNumber)) return
    if (entry.kind === 'command' && entry.id === more) {
      entry.run()
      return
    }
    onClose()
    if (entry.kind === 'pane') {
      onFocusPane(entry.pane.id)
    } else if (entry.kind === 'command') {
      entry.run()
    } else {
      onOpenSession(entry.session)
    }
  }

  const searching =
    !paneNumber &&
    query.trim().length >= 2 &&
    (query.trim() !== debouncedQuery || contentSearchQuery.isFetching)

  return (
    <dialog
      ref={dialogRef}
      aria-label="快速切换与命令"
      className="sm-sheet mx-auto mt-[12vh] max-w-[92vw] rounded-2xl bg-transparent text-[var(--sm-fg)]"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Tab') {
          // The list is one keyboard control. Keep input focus while navigating its options.
          e.preventDefault()
          inputRef.current?.focus()
          move(e.shiftKey ? -1 : 1)
        } else if ((isMac ? e.metaKey : e.ctrlKey) && e.code === 'KeyK') {
          e.preventDefault()
          onClose()
        }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[68vh] w-[36rem] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] shadow-2xl">
        <div className="sm-field flex items-center gap-2.5 border-b border-[var(--sm-border)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--sm-muted)]" />
          <input
            ref={inputRef}
            role="combobox"
            aria-label="搜索终端、命令或会话"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={entries[activeIndex] ? 'palette-' + activeIndex : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              select(null)
              setLimit(32)
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                onClose()
              } else if (e.key === 'ArrowDown') {
                e.preventDefault()
                move(1)
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                move(-1)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                executeEntry(entries[activeIndex])
              }
            }}
            placeholder="搜索终端、飞书 #编号、会话、正文或命令…"
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
          />
          {contentSearchQuery.isFetching && query.trim().length >= 2 && (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--sm-faint)]" />
          )}
        </div>

        {activeIndex < 0 && (
          <p role="status" className="px-4 py-1 text-xs text-[var(--sm-muted)]">
            原选项已变化，请重新选择
          </p>
        )}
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
        <div
          ref={listRef}
          role="listbox"
          id="palette-list"
          className="flex-1 overflow-y-auto p-1.5"
        >
          {entries.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--sm-muted)]">
              {paneNumber
                ? '当前连接没有这个飞书编号。搜索原文请使用左侧会话栏。'
                : searching
                ? '正在检索正文…'
                : contentSearchQuery.isError
                  ? '正文检索失败，请重试'
                  : '没有匹配的终端、命令或会话'}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const selected = idx === activeIndex
              if (entry.kind === 'pane') {
                const p = entry.pane
                const dirName = labels.get(entry.id) ?? (p.cwd ? baseName(p.cwd) : '~')
                const label = p.customTitle || (p.cwd ? baseName(p.cwd) : '~')
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    id={'palette-' + idx}
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    data-palette-idx={idx}
                    onMouseMove={() => select(entry.id)}
                    onClick={() => executeEntry(entry)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      selected ? 'bg-[var(--sm-selected)]' : 'hover:bg-[var(--sm-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {p.agentKind === 'shell' ? (
                        <SquareTerminal className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                      ) : (
                        <ProviderLogo provider={p.agentKind} />
                      )}
                      <PaneNumber pane={p} />
                      <span className="truncate font-medium text-[var(--sm-fg)]" title={label}>
                        <SearchMatch text={label} query={query} />
                      </span>
                      {p.attention || p.unreadDone || p.status === 'working' ? (
                        <TaskBadge state={p.attention ?? (p.unreadDone ? 'done' : 'working')} />
                      ) : (
                        <span className="sm-badge">
                          {p.collapsed ? '已折叠' : p.id === activePaneId ? '当前焦点' : '已开窗格'}
                        </span>
                      )}
                    </div>
                    <span
                      title={p.cwd}
                      className="max-w-[40%] shrink-0 truncate font-mono text-[11px] text-[var(--sm-muted)]"
                    >
                      切换至 · <SearchMatch text={dirName} query={query} />
                    </span>
                  </button>
                )
              }

              if (entry.kind === 'command') {
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    id={'palette-' + idx}
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    data-palette-idx={idx}
                    onMouseMove={() => select(entry.id)}
                    onClick={() => executeEntry(entry)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      selected ? 'bg-[var(--sm-selected)]' : 'hover:bg-[var(--sm-hover)]'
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
              const isOpen = !!historyOwner(boundSessionStates, s)
              return (
                <div
                  key={entry.id}
                  role="option"
                  aria-selected={selected}
                  id={'palette-' + idx}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  data-palette-idx={idx}
                  onMouseMove={() => select(entry.id)}
                  onClick={() => executeEntry(entry)}
                  className={`cursor-pointer rounded-lg px-3 py-2 text-xs transition-colors ${
                    selected ? 'bg-[var(--sm-selected)]' : 'hover:bg-[var(--sm-hover)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <ProviderLogo provider={s.providerId} />
                      <span className="truncate font-medium text-[var(--sm-fg)]">
                        <SearchMatch text={s.title ?? '(无标题)'} query={query} />
                      </span>
                      {isOpen && (
                        <span className="sm-badge">
                          终端中
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--sm-muted)]">
                      {(s.projectDir || labels.has(entry.id)) && (
                        <span
                          title={s.projectDir + ' · ' + s.sessionId}
                          className="max-w-56 truncate font-mono"
                        >
                          <SearchMatch text={labels.get(entry.id) ?? baseName(s.projectDir || '~')} query={query} />
                        </span>
                      )}
                      <span className="tabular-nums">
                        {formatCompactTime(s.lastActiveAt ?? s.createdAt)}
                      </span>
                    </div>
                  </div>
                  {entry.snippet && (
                    <div className="mt-0.5 truncate pl-6 text-[11px] text-[var(--sm-muted)]">
                      <SearchMatch text={entry.snippet} query={query} />
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </dialog>
  )
}
