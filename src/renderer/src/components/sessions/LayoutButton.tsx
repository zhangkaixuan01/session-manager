import {
  Columns2, FolderTree, GalleryHorizontal, LayoutPanelLeft, Maximize2, Minimize2,
  PanelsTopLeft, RotateCcw, Rows2, type LucideIcon
} from 'lucide-react'
import type { TerminalWorkspace } from '../../terminal/useTerminalWorkspace'
import type { TerminalPaneCardProps } from '../../terminal/pane/paneTypes'
import { DrawerMenu } from './DrawerMenu'
import { useToolbarMenu } from './useToolbarMenu'

type LayoutOptions = {
  workspace: TerminalWorkspace
  onSplit: TerminalPaneCardProps['onSplit']
  onReopen: () => void
}

type LayoutAction = [icon: LucideIcon, label: string, run: (() => void) | null]

function layoutActions({ workspace, onSplit, onReopen }: LayoutOptions): LayoutAction[] {
  const { activePaneId, zoomedPaneId, panes } = workspace
  const all = Object.values(panes)
  const visible = all.filter((pane) => !pane.collapsed).length
  const active = activePaneId ? panes[activePaneId] : undefined
  const target = active && !active.collapsed ? active.id : null
  const equalize = () => {
    if (zoomedPaneId) workspace.toggleZoomPane(zoomedPaneId)
    workspace.equalizeAllPanes()
  }
  return [
    [Columns2, '向右拆分', target ? () => onSplit(target, 'horizontal', 'shell') : null],
    [Rows2, '向下拆分', target ? () => onSplit(target, 'vertical', 'shell') : null],
    zoomedPaneId
      ? [Minimize2, '还原分屏', () => workspace.toggleZoomPane(zoomedPaneId)]
      : [Maximize2, '最大化当前窗格', target && visible > 1 ? () => workspace.toggleZoomPane(target) : null],
    [GalleryHorizontal, '均分窗格', visible > 1 ? equalize : null],
    [FolderTree, '按项目归拢', workspace.hasScatteredProjects ? workspace.groupPanesByProject : null],
    [PanelsTopLeft, '展开全部窗格', all.length > visible ? workspace.expandAllPanes : null],
    [RotateCcw, '重新打开已关闭的窗格', onReopen]
  ]
}

export function LayoutButton(options: LayoutOptions) {
  const { position, anchor, trigger, toggle, dismiss } = useToolbarMenu(208, 224)

  return (
    <div ref={anchor}>
      <button
        type="button"
        className="sm-tool"
        aria-haspopup="menu"
        aria-expanded={!!position}
        title="分屏布局"
        ref={trigger}
        onClick={toggle}
      >
        <LayoutPanelLeft size={17} />
      </button>
      {position && (
        <DrawerMenu
          label="分屏布局"
          position={position}
          trigger={trigger.current}
          width="w-52"
          onDismiss={dismiss}
        >
          {layoutActions(options).map(([Icon, label, run]) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={!run}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left enabled:hover:bg-[var(--sm-hover-strong)]"
              onClick={() => {
                dismiss()
                run?.()
              }}
            >
              <Icon size={15} />
              {label}
            </button>
          ))}
        </DrawerMenu>
      )}
    </div>
  )
}
