import { readPreference, savePreference } from '../preferences'
import { historyKey, filterSessions, groupByProject } from '../utils'
import { memo, useCallback, useEffect, useMemo, useState, useRef } from 'react'
import { Loader2 } from 'lucide-react'
import { useResizeGesture } from './useResizeGesture'
import type { SessionMeta } from '@shared/types'
import type { SessionDrawerProps, DrawerViewMode } from './sessions/drawerTypes'
import { SessionList, type ListAnchor } from './sessions/SessionList'
import { useSessionMenus } from './sessions/useSessionMenus'
import { CollapsedRail, SessionToolbar } from './sessions/SessionToolbar'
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
    return Number.isFinite(saved) && saved >= 256 && saved <= 460 ? saved : 304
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
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [searchFolded, setSearchFolded] = useState<Record<string, boolean>>({})
  const foldedKeys = searching ? searchFolded : folded
  useEffect(() => setSearchFolded({}), [keyword, providerFilter])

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
      if (!foldedKeys[g.key]) {
        list.push(...g.sessions)
      }
    }
    return list
  }, [viewMode, keyword, filtered, groups, foldedKeys])

  useEffect(() => {
    onVisibleListChange(flatVisibleOrder)
  }, [flatVisibleOrder, onVisibleListChange])

  const resize = useResizeGesture(collapsed)
  const handleResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const startX = e.clientX
      const nextWidth = (ev: PointerEvent) => Math.min(460, Math.max(256, width + ev.clientX - startX))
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
    const setFoldedKeys = searching ? setSearchFolded : setFolded
    setFoldedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const switchView = (mode: DrawerViewMode) => {
    if (searching) return setSearchView(mode)
    setViewMode(mode)
    savePreference(DRAWER_VIEW_KEY, mode)
  }

  // 折叠态：40px 极简垂直窄轨，不占用右侧终端任何顶部高度
  if (collapsed) {
    return <CollapsedRail mod={mod} options={options} menus={menus} />
  }

  return (
    <aside
      style={{ width: `${width}px` }}
      className="relative flex h-full min-w-[256px] flex-col border-r border-[var(--sm-border)] bg-[var(--sm-sidebar)] select-none"
    >
      {/* 1. 一体化侧栏顶栏：左侧收起/主题，右侧「当前默认目录 + 新建」紧邻展示，一目了然 */}
      <SessionToolbar mod={mod} options={options} menus={menus} />
      {options.feishuStatus && (
        <button className="mx-2 mb-1 flex items-center justify-between rounded-md bg-[var(--sm-selected)] px-2 py-1 text-[11px] text-[var(--sm-accent)] hover:underline" onClick={options.onOpenFeishu}>
          <span>飞书联动 · {options.feishuStatus}</span>
          <span>管理</span>
        </button>
      )}

      {/* 搜索与引擎筛选 */}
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
          className="flex items-start justify-between gap-2 border-b border-[var(--sm-border)] bg-amber-500/10 px-3 py-1.5 text-xs"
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
        <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-[var(--sm-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在扫描本地会话…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-6 items-center justify-center gap-2 px-4 text-center text-xs text-[var(--sm-muted)]">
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
          foldedKeys={foldedKeys}
          toggleGroup={toggleGroup}
          menus={menus}
          options={options}
        />
      )}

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
})
