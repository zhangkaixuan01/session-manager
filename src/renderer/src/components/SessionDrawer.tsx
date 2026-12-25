import { sessionKey, filterSessions, groupByProject } from '../utils'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Plus } from 'lucide-react'
import type { SessionMeta } from '@shared/types'
import type { SessionDrawerProps, DrawerViewMode } from './sessions/drawerTypes'
import { SessionCardRow } from './sessions/SessionCardRow'
import { useSessionMenus } from './sessions/useSessionMenus'
import { CollapsedRail, SessionToolbar } from './sessions/SessionToolbar'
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
    previewingId,
    boundSessionIds,
    boundSessionStates,
    isMac,
    actions,
    onVisibleListChange
  } = options

  const [width, setWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= 256 && saved <= 460 ? saved : 304
  })
  const [viewMode, setViewMode] = useState<DrawerViewMode>(() => {
    return localStorage.getItem(DRAWER_VIEW_KEY) === 'timeline' ? 'timeline' : 'grouped'
  })
  const [foldedKeys, setFoldedKeys] = useState<Record<string, boolean>>({})

  const mod = isMac ? '⌘' : 'Ctrl+'

  const allThreeProvidersVisible =
    availability.visible.claude && availability.visible.codex && availability.visible.gemini

  const menus = useSessionMenus(options)
  const { rowMenu, setRowMenu, renderRowDropdown, toggleRowMenu } = menus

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
      const hit = contentMatches[sessionKey(s)]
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
    if (viewMode === 'timeline' || keyword.trim() !== '') return filtered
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

  const handleResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const startX = e.clientX
      const startW = width
      let rafId: number | null = null
      let latestX = startX
      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        if (rafId !== null) return
        rafId = requestAnimationFrame(() => {
          rafId = null
          const next = Math.min(460, Math.max(256, startW + (latestX - startX)))
          setWidth((prev) => (prev === next ? prev : next))
        })
      }
      const onUp = (ev: PointerEvent) => {
        if (rafId !== null) cancelAnimationFrame(rafId)
        const finalW = Math.min(460, Math.max(256, startW + (ev.clientX - startX)))
        setWidth(finalW)
        localStorage.setItem(DRAWER_WIDTH_KEY, String(finalW))
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [width]
  )

  const toggleGroup = (key: string) => {
    setFoldedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const switchView = (mode: DrawerViewMode) => {
    setViewMode(mode)
    localStorage.setItem(DRAWER_VIEW_KEY, mode)
  }

  // 折叠态：40px 极简垂直窄轨，不占用右侧终端任何顶部高度
  if (collapsed) {
    return <CollapsedRail mod={mod} options={options} menus={menus} />
  }

  return (
    <aside
      style={{ width: `${width}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-[var(--sm-border)] bg-[var(--sm-sidebar)] select-none"
    >
      {/* 1. 一体化侧栏顶栏：左侧收起/主题，右侧「当前默认目录 + 新建」紧邻展示，一目了然 */}
      <SessionToolbar mod={mod} options={options} menus={menus} />

      {/* 2. 全局唯一搜索框 + 纯文字紧凑过滤栏 */}
      <SessionFilters
        viewMode={viewMode}
        mod={mod}
        allThreeProvidersVisible={allThreeProvidersVisible}
        switchView={switchView}
        options={options}
      />

      {/* 3. 会话列表主体 */}
      <div
        onScroll={() => {
          if (rowMenu) setRowMenu(null)
        }}
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
      >
        {loading && allSessions.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-[var(--sm-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在扫描本地会话…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-[var(--sm-muted)]">
            <span>{keyword ? '没有匹配的会话' : '暂无历史会话记录'}</span>
            {!keyword && (
              <button
                type="button"
                onClick={actions.onPickDirectory}
                className="rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2.5 py-1 text-[11px] text-[var(--sm-fg)] hover:bg-[var(--sm-hover)]"
              >
                打开文件夹启动终端
              </button>
            )}
          </div>
        ) : viewMode === 'timeline' || keyword.trim() !== '' ? (
          <div className="space-y-px">
            {filtered.map((s) => {
              const rowKey = `${s.providerId}:${s.sessionId}:${s.sourcePath}`
              return (
                <SessionCardRow
                  key={rowKey}
                  rowKey={rowKey}
                  session={s}
                  showProjectName
                  selectedForPreview={previewingId === sessionKey(s)}
                  isOpenInTerminal={boundSessionIds.has(sessionKey(s))}
                  boundLiveState={boundSessionStates?.get(sessionKey(s))}
                  matchedSnippet={
                    keyword.trim().length >= 2 ? contentMatches?.[sessionKey(s)] : undefined
                  }
                  menuOpen={rowMenu?.key === rowKey}
                  onToggleMenu={toggleRowMenu}
                  actions={actions}
                />
              )
            })}
          </div>
        ) : (
          <div className="space-y-1">
            {groups.map((g) => {
              const folded = Boolean(foldedKeys[g.key])
              return (
                <div key={g.key}>
                  {/* 项目目录折叠头 */}
                  <div className="group/grp flex h-[26px] items-center gap-1 rounded px-1.5 text-[11.5px] hover:bg-[var(--sm-hover)]">
                    <button
                      type="button"
                      onClick={() => toggleGroup(g.key)}
                      title={g.dir || '未记录目录'}
                      className="flex min-w-0 flex-1 items-center gap-1 text-left"
                    >
                      {folded ? (
                        <ChevronRight className="h-3 w-3 shrink-0 text-[var(--sm-faint)]" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--sm-faint)]" />
                      )}
                      <span className="truncate font-medium text-[var(--sm-fg-subtle)]">
                        {g.label}
                      </span>
                      {g.needsInputCount > 0 ? (
                        <span
                          title={`组内有 ${g.needsInputCount} 个终端正在等待你的确认`}
                          className="ml-0.5 h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500"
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
                        title={`在 ${g.label} 目录新建终端`}
                        onClick={() => actions.onNewTerminalInDir(g.dir)}
                        className=" pointer-events-none inline-flex rounded p-0.5 text-[var(--sm-muted)] opacity-0 transition-opacity hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)] group-hover/grp:pointer-events-auto group-hover/grp:opacity-100"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    )}
                    <span className="w-5 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-[var(--sm-faint)]">
                      {g.count}
                    </span>
                  </div>

                  {!folded && (
                    <div className="mt-px space-y-px pl-2.5">
                      {g.sessions.map((s) => {
                        const rowKey = `${s.providerId}:${s.sessionId}:${s.sourcePath}`
                        return (
                          <SessionCardRow
                            key={rowKey}
                            rowKey={rowKey}
                            session={s}
                            showProjectName={false}
                            selectedForPreview={previewingId === sessionKey(s)}
                            isOpenInTerminal={boundSessionIds.has(sessionKey(s))}
                            boundLiveState={boundSessionStates?.get(sessionKey(s))}
                            matchedSnippet={
                              keyword.trim().length >= 2
                                ? contentMatches?.[sessionKey(s)]
                                : undefined
                            }
                            menuOpen={rowMenu?.key === rowKey}
                            onToggleMenu={toggleRowMenu}
                            actions={actions}
                          />
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {renderRowDropdown()}

      {/* 右侧边缘拖拽调宽把手 */}
      <div
        role="separator"
        title="拖拽调节会话栏宽度"
        onPointerDown={handleResizeStart}
        className="absolute inset-y-0 -right-[3px] z-20 w-[6px] cursor-col-resize transition-colors hover:bg-[var(--sm-fg)]/15"
      />
    </aside>
  )
})
