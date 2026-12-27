import type { TerminalPaneCardProps } from './paneTypes'
import { canEditBinding } from '../paneIdentity'
import type { PaneControls } from './usePaneControls'
import { createPortal } from 'react-dom'
import type { Terminal } from '@xterm/xterm'
import {
  ArrowRightLeft,
  Link2,
  Columns2,
  Eraser,
  Maximize2,
  Minimize2,
  Pencil,
  Rows2,
  Search,
  X
} from 'lucide-react'
import { conversionTargetsFor, providerShortLabel } from '../../utils'

function MenuRow({
  icon,
  label,
  shortcut,
  danger,
  onClick
}: {
  icon?: React.ReactNode
  label: string
  shortcut?: string
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors ${
        danger
          ? 'text-red-500 hover:bg-red-500/15 dark:text-red-400'
          : 'hover:bg-[var(--sm-hover-strong)]'
      }`}
    >
      <span className="flex items-center gap-2 truncate">
        {icon && <span className="opacity-70">{icon}</span>}
        <span className="truncate">{label}</span>
      </span>
      {shortcut && <span className="shrink-0 font-mono text-[10px] opacity-50">{shortcut}</span>}
    </button>
  )
}

export function PaneMenus({
  options,
  controls,
  termRef,
  handleSmartPaste,
  handleCopySelection,
  canSessionForkOrConvert,
  showInlineClose,
  showInlineSplitActions
}: {
  options: TerminalPaneCardProps
  controls: PaneControls
  termRef: React.RefObject<Terminal | null>
  handleSmartPaste: () => Promise<void>
  handleCopySelection: () => Promise<boolean>
  canSessionForkOrConvert: boolean
  showInlineClose: boolean
  showInlineSplitActions: boolean
}) {
  const {
    pane,
    isZoomed,
    canZoom,
    hasScatteredProjects,
    fontSize,
    isMac,
    availability,
    onAdjustFontSize,
    onSplit,
    onToggleZoom,
    onEqualize,
    onGroupByProject,
    onRenamePane,
    onConvertCrossEngine
  } = options
  const {
    setSearchOpen,
    moreMenuPos,
    setMoreMenuPos,
    ctxMenu,
    setCtxMenu,
    moreMenuElRef,
    ctxMenuElRef,
    requestClosePane,
    restoreTerminalFocus,
    startInlineRename
  } = controls
  const mod = isMac ? '⌘' : 'Ctrl+'
  return (
    <>
      {/* 顶栏 ··· 菜单与右键菜单均通过 Portal 渲染在视口顶层，突破窄分屏 overflow-hidden 遮挡 */}
      {moreMenuPos &&
        createPortal(
          <div
            ref={moreMenuElRef}
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: `${moreMenuPos.x}px`, top: `${moreMenuPos.y}px` }}
            className="fixed z-50 max-h-[calc(100vh-16px)] overflow-y-auto w-[212px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
          >
            {/* 窄窗格自动收纳进来的拆分与最大化操作 */}
            {!showInlineSplitActions && (
              <>
                <MenuRow
                  icon={<Columns2 className="h-3.5 w-3.5" />}
                  label="向右拆分终端"
                  shortcut={isMac ? '⌘D' : 'Alt+Shift+D'}
                  onClick={() => {
                    setMoreMenuPos(null)
                    onSplit(pane.id, 'horizontal', 'shell')
                  }}
                />
                <MenuRow
                  icon={<Rows2 className="h-3.5 w-3.5" />}
                  label="向下拆分终端"
                  shortcut={isMac ? '⌘⇧D' : 'Alt+Shift+E'}
                  onClick={() => {
                    setMoreMenuPos(null)
                    onSplit(pane.id, 'vertical', 'shell')
                  }}
                />
                {(canZoom || isZoomed) && (
                  <MenuRow
                    icon={
                      isZoomed ? (
                        <Minimize2 className="h-3.5 w-3.5" />
                      ) : (
                        <Maximize2 className="h-3.5 w-3.5" />
                      )
                    }
                    label={isZoomed ? '还原分屏网格' : '最大化当前窗格'}
                    onClick={() => {
                      setMoreMenuPos(null)
                      onToggleZoom(pane.id)
                    }}
                  />
                )}
                <div className="my-1 border-t border-[var(--sm-border)]" />
              </>
            )}

            <MenuRow
              icon={<Pencil className="h-3.5 w-3.5" />}
              label="重命名会话"
              shortcut="F2"
              onClick={startInlineRename}
            />
            {canEditBinding(pane) && (
              <MenuRow
                icon={<Link2 className="h-3.5 w-3.5" />}
                label="管理会话关联"
                onClick={() => {
                  setMoreMenuPos(null)
                  options.onEditBinding(pane.id)
                }}
              />
            )}
            {pane.customTitle && (
              <MenuRow
                label="清除自定义名称"
                onClick={() => {
                  setMoreMenuPos(null)
                  onRenamePane(pane, null)
                  restoreTerminalFocus()
                }}
              />
            )}
            <MenuRow
              icon={<Search className="h-3.5 w-3.5" />}
              label="终端内搜索"
              shortcut={`${mod}F`}
              onClick={() => {
                setMoreMenuPos(null)
                setSearchOpen(true)
              }}
            />
            {canSessionForkOrConvert &&
              pane.boundProviderId &&
              (() => {
                const targets = conversionTargetsFor(pane.boundProviderId, availability)
                if (targets.length === 0) return null
                return (
                  <>
                    <div className="my-1 border-t border-[var(--sm-border)]" />
                    {targets.map((tp) => (
                      <MenuRow
                        key={tp}
                        icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                        label={`转为 ${providerShortLabel(tp)} 打开`}
                        onClick={() => {
                          setMoreMenuPos(null)
                          onConvertCrossEngine(pane, 'horizontal', tp)
                        }}
                      />
                    ))}
                  </>
                )
              })()}
            <div className="my-1 border-t border-[var(--sm-border)]" />
            {canZoom && (
              <>
                {hasScatteredProjects && (
                  <MenuRow
                    label="按项目归拢所有窗格"
                    onClick={() => {
                      setMoreMenuPos(null)
                      onGroupByProject()
                      restoreTerminalFocus()
                    }}
                  />
                )}
                <MenuRow
                  label="均分所有窗格比例"
                  onClick={() => {
                    setMoreMenuPos(null)
                    onEqualize()
                    restoreTerminalFocus()
                  }}
                />
              </>
            )}
            {fontSize !== 13.5 && (
              <MenuRow
                label={`重置此窗格字号 (${fontSize}px)`}
                onClick={() => {
                  setMoreMenuPos(null)
                  onAdjustFontSize(pane.id, 'reset')
                  restoreTerminalFocus()
                }}
              />
            )}
            <MenuRow
              icon={<Eraser className="h-3.5 w-3.5" />}
              label="清空终端屏幕"
              onClick={() => {
                setMoreMenuPos(null)
                termRef.current?.clear()
                restoreTerminalFocus()
              }}
            />
            {!showInlineClose && (
              <>
                <div className="my-1 border-t border-[var(--sm-border)]" />
                <MenuRow
                  danger
                  icon={<X className="h-3.5 w-3.5" />}
                  label="关闭终端窗格"
                  onClick={() => void requestClosePane()}
                />
              </>
            )}
          </div>,
          document.body
        )}

      {ctxMenu &&
        createPortal(
          <div
            ref={ctxMenuElRef}
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
            className="fixed z-50 w-[212px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
          >
            <MenuRow
              label="复制选中内容"
              shortcut={`${mod}C`}
              onClick={() => {
                setCtxMenu(null)
                void handleCopySelection().finally(restoreTerminalFocus)
              }}
            />
            <MenuRow
              label="粘贴（支持剪贴板截图）"
              shortcut={`${mod}V`}
              onClick={() => {
                setCtxMenu(null)
                void handleSmartPaste().finally(restoreTerminalFocus)
              }}
            />
            <div className="my-1 border-t border-[var(--sm-border)]" />
            <MenuRow
              icon={<Columns2 className="h-3.5 w-3.5" />}
              label="向右拆分终端"
              shortcut={isMac ? '⌘D' : 'Alt+Shift+D'}
              onClick={() => {
                setCtxMenu(null)
                onSplit(pane.id, 'horizontal', 'shell')
              }}
            />
            <MenuRow
              icon={<Rows2 className="h-3.5 w-3.5" />}
              label="向下拆分终端"
              shortcut={isMac ? '⌘⇧D' : 'Alt+Shift+E'}
              onClick={() => {
                setCtxMenu(null)
                onSplit(pane.id, 'vertical', 'shell')
              }}
            />
            <div className="my-1 border-t border-[var(--sm-border)]" />
            <MenuRow
              icon={<Search className="h-3.5 w-3.5" />}
              label="终端内搜索"
              shortcut={`${mod}F`}
              onClick={() => {
                setCtxMenu(null)
                setSearchOpen(true)
              }}
            />
            <MenuRow
              icon={<Eraser className="h-3.5 w-3.5" />}
              label="清空终端屏幕"
              onClick={() => {
                setCtxMenu(null)
                termRef.current?.clear()
                restoreTerminalFocus()
              }}
            />
          </div>,
          document.body
        )}
    </>
  )
}
