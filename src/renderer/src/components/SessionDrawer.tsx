import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  FolderTree,
  GitBranch,
  Loader2,
  Moon,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  SquareTerminal,
  Sun,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import type { ProviderId, PtyLaunchKind, SessionMeta } from '@shared/types'
import {
  baseName,
  cleanSummaryText,
  filterSessions,
  formatCompactTime,
  groupByProject
} from '../utils'

export type ProviderFilter = 'all' | ProviderId
export type DrawerViewMode = 'grouped' | 'timeline'

const DRAWER_WIDTH_KEY = 'sm-drawer-width-v1'
const DRAWER_VIEW_KEY = 'sm-drawer-view-v1'

export interface DrawerSessionActions {
  onPreview: (s: SessionMeta) => void
  onOpenTerminal: (s: SessionMeta) => void
  onConvertToSplit: (s: SessionMeta) => void
  onRename: (s: SessionMeta) => void
  onDelete: (s: SessionMeta) => void
  onStartPointerDrag: (s: SessionMeta, e: React.PointerEvent) => void
  onNewTerminalInDir: (dir: string) => void
  onPickDirectory: () => void
}

export function SessionDrawer({
  collapsed,
  onToggleCollapse,
  allSessions,
  counts,
  loading,
  refreshing,
  onRefresh,
  isDark,
  onToggleTheme,
  onOpenQuickPalette,
  onCreateTerminal,
  onPickDirAndLaunch,
  onSwitchDefaultDir,
  onSelectRecentDir,
  selectedDir,
  recentDirs,
  version,
  checkingUpdate,
  onCheckUpdates,
  providerFilter,
  onProviderFilterChange,
  keyword,
  onKeywordChange,
  previewingId,
  boundSessionIds,
  isMac,
  actions,
  onVisibleListChange
}: {
  collapsed: boolean
  onToggleCollapse: () => void
  allSessions: SessionMeta[]
  counts: { all: number; claude: number; codex: number }
  loading: boolean
  refreshing: boolean
  onRefresh: () => void
  isDark: boolean
  onToggleTheme: () => void
  onOpenQuickPalette: () => void
  onCreateTerminal: (kind: PtyLaunchKind) => void
  onPickDirAndLaunch: () => void
  onSwitchDefaultDir: () => void
  onSelectRecentDir: (dir: string) => void
  selectedDir: string
  recentDirs: string[]
  version: string
  checkingUpdate: boolean
  onCheckUpdates: () => void
  providerFilter: ProviderFilter
  onProviderFilterChange: (next: ProviderFilter) => void
  keyword: string
  onKeywordChange: (next: string) => void
  previewingId: string | null
  boundSessionIds: ReadonlyMap<string, string>
  isMac: boolean
  actions: DrawerSessionActions
  onVisibleListChange: (ordered: SessionMeta[]) => void
}) {
  const [width, setWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= 256 && saved <= 460 ? saved : 304
  })
  const [viewMode, setViewMode] = useState<DrawerViewMode>(() => {
    return localStorage.getItem(DRAWER_VIEW_KEY) === 'timeline' ? 'timeline' : 'grouped'
  })
  const [foldedKeys, setFoldedKeys] = useState<Record<string, boolean>>({})
  const [openMenuSessionKey, setOpenMenuSessionKey] = useState<string | null>(null)
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [dirMenuOpen, setDirMenuOpen] = useState(false)

  const mod = isMac ? '⌘' : 'Ctrl+'

  useEffect(() => {
    if (!openMenuSessionKey && !newMenuOpen && !dirMenuOpen) return
    const close = () => {
      setOpenMenuSessionKey(null)
      setNewMenuOpen(false)
      setDirMenuOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [openMenuSessionKey, newMenuOpen, dirMenuOpen])

  const filtered = useMemo(() => {
    const byProvider =
      providerFilter === 'all'
        ? allSessions
        : allSessions.filter((s) => s.providerId === providerFilter)
    return filterSessions(byProvider, keyword)
  }, [allSessions, providerFilter, keyword])

  const groups = useMemo(() => groupByProject(filtered, isMac), [filtered, isMac])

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
      const onMove = (ev: PointerEvent) => {
        const next = Math.min(460, Math.max(256, startW + (ev.clientX - startX)))
        setWidth(next)
      }
      const onUp = (ev: PointerEvent) => {
        const finalW = Math.min(460, Math.max(256, startW + (ev.clientX - startX)))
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

  const renderNewDropdown = (alignLeft = false) =>
    newMenuOpen ? (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className={`absolute top-full z-40 mt-1 w-52 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-xl ${
          alignLeft ? 'left-0' : 'right-0'
        }`}
      >
        <DrawerMenuRow
          icon={<SquareTerminal className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
          label={isMac ? '打开终端 (zsh)' : '打开 PowerShell'}
          onClick={() => {
            setNewMenuOpen(false)
            onCreateTerminal('shell')
          }}
        />
        <DrawerMenuRow
          icon={<Sparkles className="h-3.5 w-3.5 text-[#c66a4b]" />}
          label="新建 Claude Code"
          onClick={() => {
            setNewMenuOpen(false)
            onCreateTerminal('claude')
          }}
        />
        <DrawerMenuRow
          icon={<GitBranch className="h-3.5 w-3.5 text-[#c66a4b]" />}
          label="新建 Claude (-w Worktree)"
          onClick={() => {
            setNewMenuOpen(false)
            onCreateTerminal('claude-worktree')
          }}
        />
        <DrawerMenuRow
          icon={<Terminal className="h-3.5 w-3.5 text-[#1d8f6e]" />}
          label="新建 Codex"
          onClick={() => {
            setNewMenuOpen(false)
            onCreateTerminal('codex')
          }}
        />
        <div className="my-1 border-t border-[var(--sm-border)]" />
        <DrawerMenuRow
          icon={<FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
          label="选择文件夹并打开终端…"
          onClick={() => {
            setNewMenuOpen(false)
            onPickDirAndLaunch()
          }}
        />
        <div className="my-1 border-t border-[var(--sm-border)]" />
        <DrawerMenuRow
          icon={<RefreshCw className={`h-3.5 w-3.5 text-[var(--sm-faint)] ${checkingUpdate ? 'animate-spin' : ''}`} />}
          label={checkingUpdate ? '正在检查更新…' : `检查版本更新 (v${version})`}
          onClick={() => {
            setNewMenuOpen(false)
            onCheckUpdates()
          }}
        />
      </div>
    ) : null

  // 折叠态：40px 极简垂直窄轨，不占用右侧终端任何顶部高度
  if (collapsed) {
    return (
      <aside className="flex h-full w-[40px] shrink-0 flex-col items-center justify-between border-r border-[var(--sm-border)] bg-[var(--sm-sidebar)] py-2 select-none">
        <div className="flex flex-col items-center gap-1.5">
          <RailBtn title={`展开会话栏 (${mod}B)`} onClick={onToggleCollapse}>
            <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
          </RailBtn>

          <div className="relative" onPointerDown={(e) => e.stopPropagation()}>
            <RailBtn
              title="新建终端"
              onClick={() => onCreateTerminal('shell')}
              onContextMenu={(e) => {
                e.preventDefault()
                setNewMenuOpen((v) => !v)
              }}
            >
              <Plus className="h-4 w-4" strokeWidth={1.85} />
            </RailBtn>
            {renderNewDropdown(true)}
          </div>

          <RailBtn title={`快速切换或新建 (${mod}K)`} onClick={onOpenQuickPalette}>
            <Search className="h-3.5 w-3.5" strokeWidth={1.75} />
          </RailBtn>
        </div>

        <div className="flex flex-col items-center gap-1.5">
          <RailBtn
            title={isDark ? '切换亮色外观' : '切换暗色外观'}
            onClick={onToggleTheme}
          >
            {isDark ? (
              <Sun className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <Moon className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </RailBtn>
        </div>
      </aside>
    )
  }

  return (
    <aside
      style={{ width: `${width}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-[var(--sm-border)] bg-[var(--sm-sidebar)] select-none"
    >
      {/* 1. 一体化侧栏顶栏：左侧收起/主题，右侧「当前默认目录 + 新建」紧邻展示，一目了然 */}
      <div className="flex h-[38px] shrink-0 items-center justify-between gap-1.5 px-2.5">
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={`收起会话栏 (${mod}B)`}
            onClick={onToggleCollapse}
            className="rounded p-1.5 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            title={isDark ? '切换为亮色外观' : '切换为暗色外观'}
            onClick={onToggleTheme}
            className="rounded p-1.5 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            {isDark ? (
              <Sun className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <Moon className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </button>
        </div>

        <div className="flex min-w-0 items-center justify-end gap-1.5">
          {/* 紧挨在「+ 新建」左侧的默认启动目录胶囊（点一下即可切换最近目录或浏览新目录） */}
          <div className="relative min-w-0" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => {
                setNewMenuOpen(false)
                if (recentDirs.length > 1) {
                  setDirMenuOpen((v) => !v)
                } else {
                  onSwitchDefaultDir()
                }
              }}
              title={`新建默认目录：${selectedDir || '~'}\n点击切换默认目录`}
              className="inline-flex h-[24px] max-w-[132px] min-w-0 items-center gap-1 rounded-md bg-[var(--sm-inset)] px-2 text-[11px] text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              <FolderOpen className="h-3 w-3 shrink-0 opacity-75" strokeWidth={1.75} />
              <span className="truncate font-mono">
                {selectedDir ? baseName(selectedDir) : '~'}
              </span>
            </button>

            {dirMenuOpen && (
              <div className="absolute top-full right-0 z-40 mt-1 w-56 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-xl">
                <div className="px-3 py-1 text-[10.5px] text-[var(--sm-faint)]">
                  新建终端默认目录
                </div>
                {recentDirs.slice(0, 6).map((dir) => {
                  const active = dir.toLowerCase() === selectedDir.toLowerCase()
                  return (
                    <button
                      key={dir}
                      type="button"
                      title={dir}
                      onClick={() => {
                        setDirMenuOpen(false)
                        onSelectRecentDir(dir)
                      }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                    >
                      <span className="truncate font-mono text-[11.5px]">{baseName(dir)}</span>
                      {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--sm-fg)]" />}
                    </button>
                  )
                })}
                <div className="my-1 border-t border-[var(--sm-border)]" />
                <DrawerMenuRow
                  icon={<FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
                  label="选择其他文件夹…"
                  onClick={() => {
                    setDirMenuOpen(false)
                    onSwitchDefaultDir()
                  }}
                />
              </div>
            )}
          </div>

          {/* 新建分体按钮 */}
          <div
            className="relative flex shrink-0 items-center"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => onCreateTerminal('shell')}
              title={`在 ${selectedDir ? baseName(selectedDir) : '~'} 新建 ${isMac ? '终端' : 'PowerShell'}`}
              className="inline-flex h-[24px] items-center gap-1 rounded-l-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2 text-[11.5px] font-medium text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover)]"
            >
              <Plus className="h-3 w-3" strokeWidth={2} />
              <span>新建</span>
            </button>
            <button
              type="button"
              title="选择新建终端或 AI 会话类型"
              onClick={() => {
                setDirMenuOpen(false)
                setNewMenuOpen((v) => !v)
              }}
              className="inline-flex h-[24px] items-center rounded-r-md border border-l-0 border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
            >
              <ChevronDown className="h-3 w-3" />
            </button>

            {renderNewDropdown(false)}
          </div>
        </div>
      </div>

      {/* 2. 全局唯一搜索框 + 纯文字紧凑过滤栏 */}
      <div className="space-y-2 border-b border-[var(--sm-border)] px-2.5 pb-2.5">
        <div className="flex h-[28px] items-center gap-1.5 rounded-md border border-transparent bg-[var(--sm-inset)] px-2 transition-colors focus-within:border-[var(--sm-border-strong)] focus-within:bg-[var(--sm-surface)]">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" strokeWidth={1.75} />
          <input
            value={keyword}
            onChange={(e) => onKeywordChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && keyword !== '') {
                e.stopPropagation()
                onKeywordChange('')
              }
            }}
            placeholder="搜索会话、目录或 ID…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
          />
          {keyword !== '' ? (
            <button
              type="button"
              onClick={() => onKeywordChange('')}
              className="text-[var(--sm-muted)] hover:text-[var(--sm-fg)]"
            >
              <X className="h-3 w-3" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenQuickPalette}
              title={`打开全局命令与快速跳转面板 (${mod}K)`}
              className="shrink-0 rounded border border-[var(--sm-border)] bg-[var(--sm-surface)]/70 px-1 py-px font-mono text-[10px] text-[var(--sm-muted)] transition-colors hover:text-[var(--sm-fg)]"
            >
              {mod}K
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-0.5 text-[11.5px]">
            <FilterTab
              active={providerFilter === 'all'}
              label="全部"
              count={counts.all}
              onClick={() => onProviderFilterChange('all')}
            />
            <FilterTab
              active={providerFilter === 'claude'}
              label="Claude"
              count={counts.claude}
              onClick={() => onProviderFilterChange('claude')}
            />
            <FilterTab
              active={providerFilter === 'codex'}
              label="Codex"
              count={counts.codex}
              onClick={() => onProviderFilterChange('codex')}
            />
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              title="刷新会话列表"
              onClick={onRefresh}
              className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
                strokeWidth={1.75}
              />
            </button>
            <button
              type="button"
              title={viewMode === 'grouped' ? '切换为最近活跃时间流' : '切换为按项目目录分组'}
              onClick={() => switchView(viewMode === 'grouped' ? 'timeline' : 'grouped')}
              className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              {viewMode === 'grouped' ? (
                <Clock className="h-3.5 w-3.5" strokeWidth={1.75} />
              ) : (
                <FolderTree className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* 3. 会话列表主体 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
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
                  selectedForPreview={previewingId === s.sessionId}
                  isOpenInTerminal={boundSessionIds.has(s.sessionId.toLowerCase())}
                  menuOpen={openMenuSessionKey === rowKey}
                  onToggleMenu={() =>
                    setOpenMenuSessionKey((curr) => (curr === rowKey ? null : rowKey))
                  }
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
                      {g.runningCount > 0 && (
                        <span className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                      )}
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
                            selectedForPreview={previewingId === s.sessionId}
                            isOpenInTerminal={boundSessionIds.has(s.sessionId.toLowerCase())}
                            menuOpen={openMenuSessionKey === rowKey}
                            onToggleMenu={() =>
                              setOpenMenuSessionKey((curr) => (curr === rowKey ? null : rowKey))
                            }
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

      {/* 右侧边缘拖拽调宽把手 */}
      <div
        role="separator"
        title="拖拽调节会话栏宽度"
        onPointerDown={handleResizeStart}
        className="absolute inset-y-0 -right-[3px] z-20 w-[6px] cursor-col-resize transition-colors hover:bg-[var(--sm-fg)]/15"
      />
    </aside>
  )
}

function RailBtn({
  title,
  onClick,
  onContextMenu,
  children
}: {
  title: string
  onClick: () => void
  onContextMenu?: (e: React.MouseEvent) => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
    >
      {children}
    </button>
  )
}

function FilterTab({
  active,
  label,
  count,
  onClick
}: {
  active: boolean
  label: string
  count: number
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors ${
        active
          ? 'bg-[var(--sm-surface)] font-medium text-[var(--sm-fg)] shadow-2xs ring-1 ring-[var(--sm-border)]'
          : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]'
      }`}
    >
      <span>{label}</span>
      <span className="font-mono text-[10px] tabular-nums text-[var(--sm-faint)]">{count}</span>
    </button>
  )
}

const SessionCardRow = memo(function SessionCardRow({
  session,
  showProjectName,
  selectedForPreview,
  isOpenInTerminal,
  menuOpen,
  onToggleMenu,
  actions
}: {
  rowKey: string
  session: SessionMeta
  showProjectName: boolean
  selectedForPreview: boolean
  isOpenInTerminal: boolean
  menuOpen: boolean
  onToggleMenu: () => void
  actions: DrawerSessionActions
}) {
  const isClaude = session.providerId === 'claude'
  const live = session.running || isOpenInTerminal
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cleanedSummary = useMemo(() => {
    const s = cleanSummaryText(session.summary)
    if (s && session.title && s === cleanSummaryText(session.title)) {
      return ''
    }
    return s
  }, [session.summary, session.title])

  useEffect(() => {
    return () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current)
    }
  }, [])

  return (
    <div
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const target = e.target as HTMLElement
        if (target.closest('button')) return
        actions.onStartPointerDrag(session, e)
      }}
      onClick={() => {
        if (clickTimerRef.current) clearTimeout(clickTimerRef.current)
        clickTimerRef.current = setTimeout(() => {
          clickTimerRef.current = null
          actions.onPreview(session)
        }, 160)
      }}
      onDoubleClick={() => {
        if (clickTimerRef.current) {
          clearTimeout(clickTimerRef.current)
          clickTimerRef.current = null
        }
        actions.onOpenTerminal(session)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onToggleMenu()
      }}
      className={`group/row relative cursor-pointer rounded-md px-2 py-1.5 transition-colors select-none ${
        selectedForPreview
          ? 'bg-[var(--sm-hover-strong)]'
          : 'hover:bg-[var(--sm-hover)]'
      }`}
    >
      {/* 第 1 行：固定 20px 行高 + 右侧固定 44px 叠层切换（仅切换 opacity，0 布局重排、彻底杜绝悬停上下抖动） */}
      <div className="flex h-[20px] items-center gap-1.5">
        <span
          title={`${isClaude ? 'Claude Code' : 'Codex'}${live ? '（运行中）' : ''}`}
          className={`h-[6px] w-[6px] shrink-0 rounded-full ${
            isClaude ? 'bg-[#c66a4b]' : 'bg-[#1d8f6e]'
          } ${live ? 'opacity-100' : 'opacity-65'}`}
        />
        <span
          className="min-w-0 flex-1 truncate text-[12.5px] leading-[20px] font-medium tracking-[-0.01em] text-[var(--sm-fg)]"
          title={`${session.title ?? session.sessionId}\n单击预览 · 双击在终端打开`}
        >
          {session.title ?? '(无标题)'}
        </span>

        <div className="relative flex h-[20px] w-[44px] shrink-0 items-center justify-end">
          {/* 默认态：时间或已打开状态 */}
          <div
            className={`flex items-center justify-end transition-opacity duration-75 ${
              menuOpen ? 'opacity-0' : 'opacity-100 group-hover/row:opacity-0'
            }`}
          >
            {isOpenInTerminal ? (
              <span className="rounded bg-[var(--sm-inset)] px-1.5 py-px text-[10px] leading-tight font-medium text-[var(--sm-fg-subtle)]">
                已打开
              </span>
            ) : (
              <span className="font-mono text-[10.5px] leading-none tabular-nums text-[var(--sm-faint)]">
                {formatCompactTime(session.lastActiveAt ?? session.createdAt)}
              </span>
            )}
          </div>

          {/* 悬停态：绝对定位覆盖在同一 44×20 槽位内，不触发布局尺寸变化 */}
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={`absolute inset-0 flex items-center justify-end gap-0.5 transition-opacity duration-75 ${
              menuOpen
                ? 'pointer-events-auto opacity-100'
                : 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100'
            }`}
          >
            <RowActionBtn
              title={isOpenInTerminal ? '定位到该终端窗格' : '在终端中打开（或直接双击此行）'}
              onClick={() => actions.onOpenTerminal(session)}
            >
              <Play className="h-2.5 w-2.5 fill-current" />
            </RowActionBtn>
            <RowActionBtn title="更多操作（右键）" onClick={onToggleMenu}>
              <MoreHorizontal className="h-3.5 w-3.5" />
            </RowActionBtn>
          </div>
        </div>
      </div>

      {/* 第 2 行：干净完整展示单行摘要，不再被悬浮按钮盒遮挡 */}
      <div className="mt-0.5 flex h-4 items-center pl-3">
        <div className="min-w-0 flex-1 truncate text-[11px] text-[var(--sm-muted)]">
          {showProjectName && session.projectDir ? `${baseName(session.projectDir)} · ` : ''}
          {cleanedSummary || (session.archived ? '已归档会话' : session.sessionId.slice(0, 12))}
        </div>
      </div>

      {/* 精简为 4 项核心操作的行级菜单（去掉冗余分屏/分叉与过时的复制命令） */}
      {menuOpen && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute top-full right-2 z-30 mt-1 w-44 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-xl"
        >
          <DrawerMenuRow
            icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
            label={`转为 ${isClaude ? 'Codex' : 'Claude'} 打开`}
            onClick={() => {
              onToggleMenu()
              actions.onConvertToSplit(session)
            }}
          />
          <DrawerMenuRow
            icon={<Pencil className="h-3.5 w-3.5" />}
            label="重命名"
            onClick={() => {
              onToggleMenu()
              actions.onRename(session)
            }}
          />
          <div className="my-1 border-t border-[var(--sm-border)]" />
          <DrawerMenuRow
            danger
            icon={<Trash2 className="h-3.5 w-3.5" />}
            label="删除"
            onClick={() => {
              onToggleMenu()
              actions.onDelete(session)
            }}
          />
        </div>
      )}
    </div>
  )
})

function RowActionBtn({
  title,
  onClick,
  children
}: {
  title: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="flex h-5 w-5 items-center justify-center rounded text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
    >
      {children}
    </button>
  )
}

function DrawerMenuRow({
  icon,
  label,
  danger,
  onClick
}: {
  icon: React.ReactNode
  label: string
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors ${
        danger
          ? 'text-red-500 hover:bg-red-500/10'
          : 'hover:bg-[var(--sm-hover-strong)]'
      }`}
    >
      <span className="opacity-75">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}
