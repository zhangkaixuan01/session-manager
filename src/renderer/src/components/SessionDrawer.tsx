import { readPreference, savePreference } from '../preferences'
import { historyKey, filterSessions, groupByProject } from '../utils'
import { memo, useCallback, useEffect, useMemo, useState, useRef } from 'react'
import { Loader2 } from 'lucide-react'
import { useResizeGesture } from './useResizeGesture'
import type { SessionMeta } from '@shared/types'
import type { SessionDrawerProps, DrawerViewMode } from './sessions/drawerTypes'
import { SessionList, type ListAnchor } from './sessions/SessionList'
import { useSessionMenus } from './sessions/useSessionMenus'
import { CollapsedRail, FeishuButton, SessionToolbar } from './sessions/SessionToolbar'
import { SourceHelp } from './sessions/SourceHelp'
import { SessionFilters } from './sessions/SessionFilters'
export type { ProviderFilter, DrawerViewMode, DrawerSessionActions } from './sessions/drawerTypes'

const DRAWER_WIDTH_KEY = 'sm-drawer-width-v1'
const DRAWER_VIEW_KEY = 'sm-drawer-view-v1'

export const SessionDrawer = memo(function SessionDrawer(options: SessionDrawerProps) {
  const {
    collapsed,
    allSessions,
    availability,
    loading,
    providerFilter,
    keyword,
    contentMatches,
    boundSessionStates,
    isMac,
    onVisibleListChange
  } = options

  const [width, setWidth] = useState<number>(() => {
    const saved = Number(readPreference(DRAWER_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= 256 && saved <= 460 ? saved : 270
  })
  const [savedView, setViewMode] = useState<DrawerViewMode>(() => {
    return readPreference(DRAWER_VIEW_KEY) === 'timeline' ? 'timeline' : 'grouped'
  })
  const [searchView, setSearchView] = useState<DrawerViewMode>('timeline')
  const searching = !!keyword.trim()
  const viewMode = searching ? searchView : savedView
  const anchor = useRef<ListAnchor | null>(null)
  const focusResults = useRef<(() => void) | null>(null)
  const searchField = useRef<HTMLInputElement>(null)
  // Keep only explicit expansions so projects discovered later also start closed.
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const [searchExpanded, setSearchExpanded] = useState(() => new Set<string>())
  const expandedKeys = searching ? searchExpanded : expanded
  const setExpandedKeys = searching ? setSearchExpanded : setExpanded
  useEffect(() => {
    if (!searching) setSearchExpanded((prev) => (prev.size ? new Set<string>() : prev))
  }, [searching])

  const mod = isMac ? '⌘' : 'Ctrl+'

  const allThreeProvidersVisible =
    availability.visible.claude && availability.visible.codex && availability.visible.gemini

  const menus = useSessionMenus(options)
  const { renderRowDropdown } = menus

  const filtered = useMemo(() => {
    const byProvider =
      providerFilter === 'all'
        ? allSessions
        : allSessions.filter((s) => s.providerId === providerFilter)
    const metaMatched = filterSessions(byProvider, keyword)
    if (!contentMatches || keyword.trim().length < 2) {
      return metaMatched
    }
    const seen = new Set(metaMatched.map((s) => `${s.providerId}:${s.sessionId}:${s.sourcePath}`))
    const bodyMatched = byProvider.filter((s) => {
      const key = `${s.providerId}:${s.sessionId}:${s.sourcePath}`
      const hit = contentMatches[historyKey(s)]
      return !seen.has(key) && Boolean(hit)
    })
    return [...metaMatched, ...bodyMatched]
  }, [allSessions, providerFilter, keyword, contentMatches])

  const groups = useMemo(
    () => groupByProject(filtered, isMac, boundSessionStates),
    [filtered, isMac, boundSessionStates]
  )

  // 向父级同步当前可见顺序，供预览面板 ↑/↓ 键盘连览使用
  const flatVisibleOrder = useMemo(() => {
    if (viewMode === 'timeline') return filtered
    const list: SessionMeta[] = []
    for (const g of groups) {
      if (expandedKeys.has(g.key)) {
        list.push(...g.sessions)
      }
    }
    return list
  }, [viewMode, filtered, groups, expandedKeys])

  useEffect(() => {
    onVisibleListChange(flatVisibleOrder)
  }, [flatVisibleOrder, onVisibleListChange])

  const resize = useResizeGesture(collapsed)
  const handleResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const startX = e.clientX
      // An inspector can temporarily constrain the saved width. Drag from the
      // visible divider and keep the preference on a click or an outward drag.
      const sidebar = e.currentTarget.parentElement!
      const startWidth = sidebar.offsetWidth
      const limit = Math.min(460, parseFloat(getComputedStyle(sidebar).maxWidth) || 460)
      const nextWidth = (ev: PointerEvent) => {
        const next = Math.min(limit, Math.max(256, startWidth + ev.clientX - startX))
        return next === startWidth ? width : next
      }
      resize(e, (ev) => setWidth(nextWidth(ev)), (release) => {
        if (!release) return setWidth(width)
        const finalW = nextWidth(release)
        setWidth(finalW)
        savePreference(DRAWER_WIDTH_KEY, String(finalW))
      })
    },
    [resize, width]
  )

  const toggleGroup = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const switchView = (mode: DrawerViewMode) => {
    if (mode === 'grouped') setExpandedKeys(new Set())
    if (searching) return setSearchView(mode)
    setViewMode(mode)
    savePreference(DRAWER_VIEW_KEY, mode)
  }

  const sidebar = collapsed ? (
    <CollapsedRail options={options} />
  ) : (
    <aside aria-label="会话栏" style={{ width: `${width}px` }} className="sm-library">
      <SessionFilters
        searchField={searchField}
        onResults={() => focusResults.current?.()}
        viewMode={viewMode}
        mod={mod}
        allThreeProvidersVisible={allThreeProvidersVisible}
        switchView={switchView}
        options={options}
      />

      {options.scanNotes.map((note) => (
        <div
          key={note.id}
          role="alert"
          className="mx-2 mb-1 flex max-h-28 shrink-0 items-start justify-between gap-2 overflow-auto rounded-lg bg-[var(--sm-wait-bg)] px-2.5 py-1.5 text-xs text-[var(--sm-wait)]"
        >
          <details className="min-w-0">
            <summary className="cursor-pointer">{note.label}</summary>
            <span className="break-all select-text">{note.detail}</span>
          </details>
          <button className="shrink-0 underline" onClick={() => options.retrySource(note.id)}>
            重试
          </button>
        </div>
      ))}
      {loading && filtered.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-xs text-[var(--sm-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在扫描本地会话…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-6 items-center justify-center-safe gap-2 px-4 text-center text-xs text-[var(--sm-muted)]">
          <span role="status">
            {options.searchingContents
              ? '正在检索正文…'
              : options.scanNotes.length || options.searchNote
                ? '结果不完整，请核对上方提示'
                : keyword
                  ? '没有匹配的会话'
                  : '暂无历史会话记录'}
          </span>
          {!keyword && !options.scanNotes.length && <SourceHelp options={options} />}
        </div>
      ) : (
        <SessionList
          anchor={anchor}
          focusResults={focusResults}
          searchField={searchField}
          grouped={viewMode === 'grouped'}
          groups={groups}
          filtered={filtered}
          expandedKeys={expandedKeys}
          toggleGroup={toggleGroup}
          menus={menus}
          options={options}
        />
      )}

      <div className="sm-library-footer">
        <FeishuButton options={options} />
      </div>
      {renderRowDropdown()}

      {/* 右侧边缘拖拽调宽把手 */}
      <div
        role="separator"
        title="拖拽调节会话栏宽度"
        onPointerDown={handleResizeStart}
        className="absolute inset-y-0 -right-[3px] z-20 w-[6px] touch-none cursor-col-resize transition-colors hover:bg-[var(--sm-fg)]/15"
      />
    </aside>
  )

  return (
    <>
      {sidebar}
      <SessionToolbar options={options} menus={menus} />
    </>
  )
})
