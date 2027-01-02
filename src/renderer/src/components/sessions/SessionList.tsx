import { useMemo, useLayoutEffect, useRef, useState, useImperativeHandle } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronRight, Folder, Plus } from 'lucide-react'
import type { SessionMeta } from '@shared/types'
import { historyKey, projectRootFromCwd, historyOwner, type groupByProject } from '../../utils'
import { SearchMatch } from '../SearchMatch'
import { SessionCardRow } from './SessionCardRow'
import { directoryLabels } from '../paletteLabels'
import type { SessionDrawerProps } from './drawerTypes'
import type { useSessionMenus } from './useSessionMenus'

type Group = ReturnType<typeof groupByProject>[number]
type Row = { key: string; top: number; height: number } & (
  { group: Group; folded: boolean } | { session: SessionMeta }
)

function rowAt(rows: Row[], top: number) {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid].top + rows[mid].height <= top) lo = mid + 1
    else hi = mid
  }
  return lo
}

export type ListAnchor = { scope: string; key: string; offset: number; index: number }

export function SessionList({
  anchor,
  focusResults,
  searchField,
  grouped,
  groups,
  filtered,
  expandedKeys,
  toggleGroup,
  menus,
  options
}: {
  anchor: React.RefObject<ListAnchor | null>
  focusResults: React.RefObject<(() => void) | null>
  searchField: React.RefObject<HTMLInputElement | null>
  grouped: boolean
  groups: Group[]
  filtered: SessionMeta[]
  expandedKeys: ReadonlySet<string>
  toggleGroup: (key: string) => void
  menus: ReturnType<typeof useSessionMenus>
  options: SessionDrawerProps
}) {
  const {
    actions,
    previewingId,
    keyword,
    contentMatches,
    boundSessionStates,
    providerFilter
  } = options
  const { rowMenu, setRowMenu, toggleRowMenu } = menus
  // Use all projects so narrowing a search doesn't change a project's name.
  const projectLabels = useMemo(
    () => directoryLabels(options.allSessions.map((s) => projectRootFromCwd(s.projectDir))),
    [options.allSessions]
  )
  const { rows, height } = useMemo(() => {
    const rows: Row[] = []
    let height = 0
    const add = (session: SessionMeta) => {
      rows.push({
        session,
        key: historyKey(session),
        top: height,
        height: 51
      })
      height += 51
    }
    if (grouped) {
      for (const group of groups) {
        const folded = !expandedKeys.has(group.key)
        rows.push({ group, folded, key: 'group:' + group.key, top: height, height: 29 })
        height += 29
        if (!folded) group.sessions.forEach(add)
      }
    } else filtered.forEach(add)
    return { rows, height }
  }, [filtered, grouped, groups, expandedKeys])

  const viewport = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState(0)
  const [size, setSize] = useState(640)
  const [focused, setFocused] = useState('')
  useLayoutEffect(() => {
    const el = viewport.current!
    const observer = new ResizeObserver(() => setSize(el.clientHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const scope = JSON.stringify([keyword, providerFilter, grouped])
  // The drawer outlives its virtual list, including temporary compact mode.
  useLayoutEffect(() => {
    const el = viewport.current!
    const saved = anchor.current
    let top = 0
    if (saved && saved.scope === scope) {
      const index = rows.findIndex((row) => row.key === saved.key)
      const row = rows[index >= 0 ? index : Math.min(saved.index, rows.length - 1)]
      if (row) top = row.top + saved.offset
    }
    el.scrollTop = top
    setScroll(el.scrollTop)
    return () => {
      const index = rowAt(rows, el.scrollTop)
      const row = rows[index]
      anchor.current =
        row && el.scrollTop > 0
          ? { scope, index, key: row.key, offset: el.scrollTop - row.top }
          : null
    }
  }, [rows, scope, anchor])

  const reveal = (row: Row) => {
    const el = viewport.current!
    if (row.top < el.scrollTop) el.scrollTop = row.top
    else if (row.top + row.height + 12 > el.scrollTop + el.clientHeight)
      el.scrollTop = row.top + row.height + 12 - el.clientHeight
    setScroll(el.scrollTop)
  }
  const lastPreview = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (previewingId && lastPreview.current !== previewingId) {
      const row = rows.find((r) => 'session' in r && historyKey(r.session) === previewingId)
      if (row) reveal(row)
    }
    lastPreview.current = previewingId
  }, [previewingId, rows])
  const top = Math.min(scroll, Math.max(0, height - size + 12))
  const start = Math.max(0, rowAt(rows, top) - 6)
  const rendered = rows.slice(start, rowAt(rows, top + size) + 7)
  const current = rendered.find((r) => r.key === focused) ?? rows[rowAt(rows, top)] ?? rendered[0]

  const focusRow = (index: number) => {
    const row = rows[index]
    if (!row) return
    flushSync(() => {
      reveal(row)
      setFocused(row.key)
    })
    viewport.current
      ?.querySelector<HTMLElement>('[data-index="' + index + '"] [data-item]')
      ?.focus({ preventScroll: true })
  }
  useImperativeHandle(focusResults, () => () => {
    const firstSession = rows.findIndex((r) => 'session' in r)
    focusRow(firstSession < 0 ? 0 : firstSession)
  })

  const navigate = (e: React.KeyboardEvent, index: number) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return
    let next =
      e.key === 'ArrowUp'
        ? index - 1
        : e.key === 'ArrowDown'
          ? index + 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? rows.length - 1
              : undefined
    if (next === undefined) return
    e.preventDefault()
    e.stopPropagation()
    if (
      previewingId &&
      'session' in rows[index] &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown')
    ) {
      const delta = e.key === 'ArrowUp' ? -1 : 1
      while (rows[next] && 'group' in rows[next]) next += delta
    }
    const row = rows[next]
    if (!row) {
      if (e.key === 'ArrowUp') searchField.current?.focus()
      return
    }
    focusRow(next)
    if (previewingId && 'session' in row && historyKey(row.session) !== previewingId)
      actions.onPreview(row.session)
  }

  return (
    <div
      ref={viewport}
      className="sm-session-list [overflow-anchor:none] min-h-0 flex-1 overflow-y-auto px-[9px] py-1.5"
      onScroll={(e) => {
        setScroll(e.currentTarget.scrollTop)
        if (rowMenu) setRowMenu(null)
      }}
    >
      <div className="relative" style={{ height }}>
        {rendered.map((row, i) => {
          const index = start + i
          const tabIndex = current === row ? 0 : -1
          const g = 'group' in row ? row.group : undefined
          const folded = 'folded' in row && row.folded
          const s = 'session' in row ? row.session : undefined
          const live = s ? historyOwner(boundSessionStates, s) : undefined
          return (
            <div
              key={row.key}
              data-index={index}
              style={{ top: row.top, height: row.height }}
              className="absolute inset-x-0"
              onKeyDown={(e) => navigate(e, index)}
              onFocus={() => setFocused(row.key)}
            >
              {g && (
                <div className="group/grp flex h-[28px] items-center gap-1 rounded-lg px-1.5 text-xs hover:bg-[var(--sm-hover)]">
                  <button
                    type="button"
                    aria-expanded={!folded}
                    data-item=""
                    tabIndex={tabIndex}
                    onClick={() => toggleGroup(g.key)}
                    title={g.dir || '未记录目录'}
                    className="flex min-w-0 flex-1 items-center gap-1 text-left"
                  >
                    {folded ? (
                      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--sm-faint)]" />
                    ) : (
                      <ChevronDown className="h-3 w-3 shrink-0 text-[var(--sm-faint)]" />
                    )}
                    <Folder aria-hidden="true" size={15} className="shrink-0 fill-current text-[#398add] dark:text-[#65b4ff]" strokeWidth={1.3} />
                    <span className="truncate font-medium text-[var(--sm-fg-subtle)]">
                      <SearchMatch text={projectLabels.get(g.dir) ?? g.label} query={keyword} />
                    </span>
                    {g.needsInputCount > 0 ? (
                      <span
                        title={`组内有 ${g.needsInputCount} 个终端正在等待你的确认`}
                        className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                      />
                    ) : g.runningCount > 0 ? (
                      <span
                        title="组内有运行中或已打开的终端"
                        className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                      />
                    ) : null}
                  </button>
                  {g.dir && (
                    <button
                      type="button"
                      tabIndex={tabIndex}
                      title={`在 ${g.dir} 目录新建终端`}
                      onClick={() => actions.onNewTerminalInDir(g.dir)}
                      className=" pointer-events-none inline-flex rounded p-0.5 text-[var(--sm-muted)] opacity-0 transition-opacity hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)] group-focus-within/grp:opacity-100 group-focus-within/grp:pointer-events-auto group-hover/grp:pointer-events-auto group-hover/grp:opacity-100"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  )}
                  <span className="min-w-5 shrink-0 text-right text-[11px] tabular-nums text-[var(--sm-faint)]">
                    {g.count}
                  </span>
                </div>
              )}
              {s && (
                <SessionCardRow
                  tabIndex={tabIndex}
                  rowKey={row.key}
                  keyword={keyword}
                  session={s}
                  showProjectName={!grouped}
                  projectLabel={projectLabels.get(projectRootFromCwd(s.projectDir))}
                  selected={(previewingId ?? options.activeHistoryId) === row.key}
                  isOpenInTerminal={!!live}
                  boundLiveState={live}
                  matchedSnippet={
                    keyword.trim().length >= 2 ? contentMatches?.[historyKey(s)] : undefined
                  }
                  menuOpen={rowMenu?.key === row.key}
                  onToggleMenu={toggleRowMenu}
                  actions={actions}
                />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
