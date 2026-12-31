import {
  ArrowUpCircle, ChevronDown, ChevronRight, Contrast, FileText, Folder,
  PanelLeft, Plus, Search, Send
} from 'lucide-react'
import type { SessionDrawerProps } from './drawerTypes'
import type { useSessionMenus } from './useSessionMenus'
import { clampMenuCoords } from './drawerPosition'

type ToolbarProps = {
  options: SessionDrawerProps
  menus: ReturnType<typeof useSessionMenus>
}

export function FeishuButton({ options }: Pick<ToolbarProps, 'options'>) {
  const { collapsed, feishuStatus, onOpenFeishu } = options
  const label = '飞书联动 · ' + (feishuStatus ?? '未连接')
  return (
    <button
      type="button"
      title={label + '，点击管理'}
      aria-label={label + '，管理'}
      onClick={onOpenFeishu}
      className="sm-feishu"
      data-status={feishuStatus}
    >
      <span className="sm-feishu-icon"><Send size={15} /></span>
      {!collapsed && (
        <>
          <span className="truncate">{label}</span>
          <span className="ml-auto flex shrink-0 items-center text-xs text-[var(--sm-muted)]">
            管理<ChevronRight size={13} />
          </span>
        </>
      )}
    </button>
  )
}

export function CollapsedRail({ options }: Pick<ToolbarProps, 'options'>) {
  const mod = options.isMac ? '⌘' : 'Ctrl+'
  return (
    <aside aria-label="会话栏" className="sm-library sm-rail">
      <button
        type="button"
        className="sm-tool"
        title={`展开会话栏 (${mod}B)`}
        aria-expanded={false}
        onClick={options.onToggleCollapse}
      >
        <PanelLeft size={18} />
      </button>
      <button
        type="button"
        className="sm-tool"
        title={`快速切换或新建 (${mod}K)`}
        onClick={options.onOpenQuickPalette}
      >
        <Search size={16} />
      </button>
      <FeishuButton options={options} />
    </aside>
  )
}

export function SessionToolbar({ options, menus }: ToolbarProps) {
  const {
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

  const toggleNewMenu = () => {
    setDirMenuPos(null)
    setRowMenu(null)
    const box = newGroupRef.current?.getBoundingClientRect()
    if (box) setNewMenuPos(newMenuPos ? null : clampMenuCoords(box, 208, newMenuEstHeight, false))
  }

  return (
    <header className="sm-toolbar" data-has-tabs={options.collapsedTabs ? '' : undefined}>
      <h1>工作区</h1>
      <ChevronRight size={13} className="shrink-0 text-[var(--sm-muted)]" />
      <div className="sm-project-menu min-w-0" onPointerDown={(e) => e.stopPropagation()}>
        <button
          ref={dirBtnRef}
          type="button"
          aria-haspopup={recentDirs.length > 1 ? 'menu' : undefined}
          aria-expanded={recentDirs.length > 1 ? !!dirMenuPos : undefined}
          onClick={(event) => {
            setNewMenuPos(null)
            setRowMenu(null)
            if (recentDirs.length > 1) {
              const box = event.currentTarget.getBoundingClientRect()
              const estH = Math.min(6, recentDirs.length) * 30 + 72
              setDirMenuPos(dirMenuPos ? null : clampMenuCoords(box, 224, estH, true))
            } else {
              onSwitchDefaultDir()
            }
          }}
          title={`新建默认目录：${selectedDir || '~'}\n点击切换默认目录`}
          className="sm-project"
        >
          <Folder size={16} />
          <span className="truncate">{dirLabels.get(selectedDir) || '~'}</span>
          <ChevronDown size={12} />
        </button>
        {renderDirDropdown()}
      </div>

      <div className="sm-toolbar-tabs">{options.collapsedTabs}</div>
      {availableUpdateVersion && onOpenAvailableUpdate && (
        <button
          type="button"
          onClick={onOpenAvailableUpdate}
          title={`发现新版本 v${availableUpdateVersion}，点击查看更新内容并一键升级`}
          className="flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--sm-ok-bg)] px-2 text-xs font-medium text-[var(--sm-ok)] hover:underline"
        >
          <ArrowUpCircle size={15} />
          <span className="sm-update-version hidden max-w-24 truncate min-[1100px]:inline">v{availableUpdateVersion}</span>
        </button>
      )}
      <div role="group" aria-label="视图" className="sm-tool-group">
        <button
          type="button"
          title={`文档与待办 (${isMac ? '⌘⇧B' : 'Ctrl+Shift+B'})`}
          aria-pressed={docDrawerOpen}
          onClick={onToggleDocDrawer}
          className="sm-tool relative"
        >
          <FileText size={17} />
          {docDirtyCount > 0 && (
            <span className="absolute top-1 right-1 size-1.5 rounded-full bg-amber-500" aria-label="有未保存的文档" />
          )}
        </button>
        {options.layoutButton}
        <button
          type="button"
          title={isDark ? '切换为亮色外观' : '切换为暗色外观'}
          onClick={onToggleTheme}
          className="sm-tool"
        >
          <Contrast size={17} />
        </button>
      </div>

      <div
        ref={newGroupRef}
        className="sm-create"
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault()
          toggleNewMenu()
        }}
      >
        <button
          type="button"
          onClick={() => {
            setNewMenuPos(null)
            setDirMenuPos(null)
            setRowMenu(null)
            onCreateTerminal('shell')
          }}
          title={`在 ${selectedDir || '~'} 新建 ${isMac ? '终端' : 'PowerShell'}`}
        >
          <Plus size={16} strokeWidth={2.3} />
          <span>新建</span>
        </button>
        <button
          type="button"
          title="选择新建终端或 AI 会话类型"
          aria-haspopup="menu"
          aria-expanded={!!newMenuPos}
          onClick={toggleNewMenu}
        >
          <ChevronDown size={13} strokeWidth={2.2} />
        </button>
        {renderNewDropdown()}
      </div>
    </header>
  )
}
