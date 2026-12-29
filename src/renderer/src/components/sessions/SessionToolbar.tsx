import type { SessionDrawerProps } from './drawerTypes'
import type { useSessionMenus } from './useSessionMenus'
import {
  ArrowUpCircle,
  ChevronDown,
  FileText,
  FolderOpen,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Sun
} from 'lucide-react'
import { clampMenuCoords } from './drawerPosition'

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

export function CollapsedRail({
  mod,
  options,
  menus
}: {
  mod: '⌘' | 'Ctrl+'
  options: SessionDrawerProps
  menus: ReturnType<typeof useSessionMenus>
}) {
  const {
    onToggleCollapse,
    isDark,
    onToggleTheme,
    docDrawerOpen,
    docDirtyCount,
    onToggleDocDrawer,
    onOpenQuickPalette,
    onCreateTerminal,
    availableUpdateVersion,
    onOpenAvailableUpdate,
    isMac
  } = options
  const { setNewMenuPos, newGroupRef, newMenuEstHeight, renderNewDropdown } = menus

  return (
    <aside className="flex h-full w-[40px] shrink-0 flex-col items-center justify-between border-r border-[var(--sm-border)] bg-[var(--sm-sidebar)] py-2 select-none">
      <div className="flex flex-col items-center gap-1.5">
        <RailBtn title={`展开会话栏 (${mod}B)`} onClick={onToggleCollapse}>
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </RailBtn>

        <div ref={newGroupRef} className="relative" onPointerDown={(e) => e.stopPropagation()}>
          <RailBtn
            title="新建终端"
            onClick={() => onCreateTerminal('shell')}
            onContextMenu={(e) => {
              e.preventDefault()
              const box = e.currentTarget.getBoundingClientRect()
              setNewMenuPos((curr) =>
                curr ? null : clampMenuCoords(box, 208, newMenuEstHeight, true)
              )
            }}
          >
            <Plus className="h-4 w-4" strokeWidth={1.85} />
          </RailBtn>
          {renderNewDropdown()}
        </div>

        <RailBtn title={`快速切换或新建 (${mod}K)`} onClick={onOpenQuickPalette}>
          <Search className="h-3.5 w-3.5" strokeWidth={1.75} />
        </RailBtn>

        <button
          type="button"
          title={`文档与待办 (${isMac ? '⌘⇧B' : 'Ctrl+Shift+B'})`}
          onClick={onToggleDocDrawer}
          className={`relative flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
            docDrawerOpen
              ? 'bg-[var(--sm-hover-strong)] text-[var(--sm-fg)]'
              : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
          }`}
        >
          <FileText className="h-3.5 w-3.5" strokeWidth={1.8} />
          {docDirtyCount > 0 && (
            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
          )}
        </button>
      </div>

      <div className="flex flex-col items-center gap-1.5">
        {availableUpdateVersion && onOpenAvailableUpdate && (
          <button
            type="button"
            title={`发现新版本 v${availableUpdateVersion}，点击一键更新`}
            onClick={onOpenAvailableUpdate}
            className="relative flex h-7 w-7 items-center justify-center rounded-md text-emerald-500 transition-colors hover:bg-emerald-500/15"
          >
            <ArrowUpCircle className="h-4 w-4" strokeWidth={1.9} />
            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
          </button>
        )}
        <RailBtn title={isDark ? '切换亮色外观' : '切换暗色外观'} onClick={onToggleTheme}>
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

export function SessionToolbar({
  mod,
  options,
  menus
}: {
  mod: '⌘' | 'Ctrl+'
  options: SessionDrawerProps
  menus: ReturnType<typeof useSessionMenus>
}) {
  const {
    onToggleCollapse,
    isDark,
    onToggleTheme,
    docDrawerOpen,
    docDirtyCount,
    onToggleDocDrawer,
    onCreateTerminal,
    onSwitchDefaultDir,
    selectedDir,
    recentDirs,
    availableUpdateVersion,
    onOpenAvailableUpdate,
    isMac
  } = options
  const {
    setRowMenu,
    setNewMenuPos,
    setDirMenuPos,
    dirBtnRef,
    newGroupRef,
    newMenuEstHeight,
    dirLabels,
    dirMenuPos,
    newMenuPos,
    renderNewDropdown,
    renderDirDropdown
  } = menus

  return (
    <div className="@container flex h-[38px] shrink-0 items-center justify-between gap-1.5 px-2.5">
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
          title={`文档与待办 (${isMac ? '⌘⇧B' : 'Ctrl+Shift+B'})`}
          onClick={onToggleDocDrawer}
          className={`relative rounded p-1.5 transition-colors ${
            docDrawerOpen
              ? 'bg-[var(--sm-hover-strong)] text-[var(--sm-fg)]'
              : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
          }`}
        >
          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} />
          {docDirtyCount > 0 && (
            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
          )}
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
        {availableUpdateVersion && onOpenAvailableUpdate && (
          <button
            type="button"
            onClick={onOpenAvailableUpdate}
            title={`发现新版本 v${availableUpdateVersion}，点击查看更新内容并一键升级`}
            className="ml-0.5 inline-flex h-[22px] max-w-[92px] shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-1 @[312px]:px-2 text-[11px] font-medium text-emerald-600 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
          >
            <ArrowUpCircle className="h-3 w-3 shrink-0" strokeWidth={2} />
            <span className="hidden truncate font-mono @[312px]:inline">
              v{availableUpdateVersion}
            </span>
          </button>
        )}
      </div>

      <div className="flex min-w-0 items-center justify-end gap-1.5">
        {/* 紧挨在「+ 新建」左侧的默认启动目录胶囊（下拉菜单通过 Portal + 视口边界钳制，永不超出窗口左边缘） */}
        <div className="relative min-w-0 max-w-[132px]" onPointerDown={(e) => e.stopPropagation()}>
          <button
            ref={dirBtnRef}
            type="button"
            aria-haspopup={recentDirs.length > 1 ? 'menu' : undefined}
            aria-expanded={recentDirs.length > 1 ? !!dirMenuPos : undefined}
            onClick={() => {
              setNewMenuPos(null)
              setRowMenu(null)
              if (recentDirs.length > 1) {
                setDirMenuPos((curr) => {
                  if (curr) return null
                  const box = dirBtnRef.current?.getBoundingClientRect()
                  if (!box) return { x: 8, y: 38 }
                  const estH = Math.min(6, recentDirs.length) * 30 + 72
                  return clampMenuCoords(box, 224, estH, true)
                })
              } else {
                onSwitchDefaultDir()
              }
            }}
            title={`新建默认目录：${selectedDir || '~'}\n点击切换默认目录`}
            className="inline-flex h-[24px] max-w-full min-w-0 items-center gap-1 rounded-md bg-[var(--sm-inset)] px-1.5 text-[11px] text-[var(--sm-fg-subtle)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <FolderOpen className="h-3 w-3 shrink-0 opacity-75" strokeWidth={1.75} />
            <span className="truncate font-mono">{dirLabels.get(selectedDir) || '~'}</span>
          </button>

          {renderDirDropdown()}
        </div>

        {/* 新建分体按钮 */}
        <div
          ref={newGroupRef}
          className="relative flex shrink-0 items-center"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => onCreateTerminal('shell')}
            title={`在 ${selectedDir || '~'} 新建 ${isMac ? '终端' : 'PowerShell'}`}
            className="inline-flex h-[24px] items-center gap-1 rounded-l-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2 text-[11.5px] font-medium text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover)]"
          >
            <Plus className="h-3 w-3" strokeWidth={2} />
            <span>新建</span>
          </button>
          <button
            type="button"
            title="选择新建终端或 AI 会话类型"
            aria-haspopup="menu"
            aria-expanded={!!newMenuPos}
            onClick={() => {
              setDirMenuPos(null)
              setRowMenu(null)
              setNewMenuPos((curr) => {
                if (curr) return null
                const box = newGroupRef.current?.getBoundingClientRect()
                if (!box) return { x: 8, y: 38 }
                return clampMenuCoords(box, 208, newMenuEstHeight, false)
              })
            }}
            className="inline-flex h-[24px] items-center rounded-r-md border border-l-0 border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
          >
            <ChevronDown className="h-3 w-3" />
          </button>

          {renderNewDropdown()}
        </div>
      </div>
    </div>
  )
}
