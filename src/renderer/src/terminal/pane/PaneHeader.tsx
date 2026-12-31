import type { TerminalPaneCardProps } from './paneTypes'
import type { PaneControls } from './usePaneControls'
import { baseName, TITLE_LIMIT, titleBytes, isImeComposing, providerLabel } from '../../utils'
import {
  Columns2,
  GitBranch,
  Maximize2,
  Minimize2,
  Minus,
  MoreHorizontal,
  Pencil,
  Rows2,
  SquareTerminal,
  X
} from 'lucide-react'
import { TaskBadge } from '../../components/TaskBadge'
import { ProviderLogo } from '../../components/ProviderLogo'
import { PaneLink } from '../../feishu/PaneLink'
import { canEditBinding } from '../paneIdentity'

function PaneIconBtn({
  title,
  danger,
  split,
  onClick,
  children
}: {
  title: string
  dark?: boolean
  danger?: boolean
  split?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={`rounded p-1 transition-[opacity,background-color,color] ${split ? 'sm-split-tool' : ''} ${
        danger
          ? 'text-[var(--sm-muted)] hover:bg-red-500/12 hover:text-red-500'
          : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
      }`}
    >
      {children}
    </button>
  )
}

export function PaneHeader({
  options,
  controls,
  paneWidth,
  showInlineClose,
  showInlineSplitActions
}: {
  options: TerminalPaneCardProps
  controls: PaneControls
  paneWidth: number
  showInlineClose: boolean
  showInlineSplitActions: boolean
}) {
  const {
    pane,
    isFocused,
    isZoomed,
    canZoom,
    useDarkSurface,
    isMac,
    isDraggingSelf,
    onStartHeaderDrag,
    onSplit,
    onToggleZoom
  } = options
  const {
    renaming,
    setRenaming,
    gitBranch,
    renameDraft,
    setRenameDraft,
    renameInputRef,
    skipBlurSubmitRef,
    suppressTitleClickUntilRef,
    moreBtnRef,
    requestClosePane,
    restoreTerminalFocus,
    startInlineRename,
    submitRename,
    toggleMoreMenu
  } = controls
  const dirShort = pane.cwd ? baseName(pane.cwd) : '~'
  const showLeadIcon = paneWidth >= 135
  const showRenameHint = paneWidth >= 460
  const showDirSuffix = paneWidth >= 450
  const attention = pane.attention ?? (pane.unreadDone ? 'done' : null)
  const detail = [pane.cwd, gitBranch && 'Git 分支 · ' + gitBranch].filter(Boolean).join(' · ')
  const moreMenuOpen = controls.moreMenuPos !== null
  return (
    <>
      {/* 窗格任务标题栏（支持按住微拖 >6px 互换或重排分屏位置，原地单击照常改名） */}
      <div
        onContextMenu={controls.openContextMenu}
        onPointerDown={(e) => {
          if (e.button !== 0 || !canZoom || isZoomed || renaming || !onStartHeaderDrag) return
          const target = e.target as HTMLElement | null
          if (target?.closest('[data-no-pane-drag], input')) return
          const sx = e.clientX
          const sy = e.clientY
          const watchMove = (mv: PointerEvent) => {
            if (Math.hypot(mv.clientX - sx, mv.clientY - sy) > 6) {
              suppressTitleClickUntilRef.current = Date.now() + 260
              window.removeEventListener('pointermove', watchMove)
            }
          }
          const clearWatch = () => {
            window.removeEventListener('pointermove', watchMove)
            window.removeEventListener('pointerup', clearWatch)
            window.removeEventListener('pointercancel', clearWatch)
          }
          window.addEventListener('pointermove', watchMove)
          window.addEventListener('pointerup', clearWatch)
          window.addEventListener('pointercancel', clearWatch)
          onStartHeaderDrag(pane.id, e)
        }}
        className={`sm-pane-titlebar relative flex shrink-0 select-none items-center border-b border-[var(--sm-border)] text-[13px] ${
          paneWidth < 120 ? 'gap-0.5 px-0.5' : paneWidth < 420 ? 'gap-1 px-1.5' : 'gap-1.5 pr-2 pl-3'
        } ${canZoom && !isZoomed && !renaming ? 'cursor-grab active:cursor-grabbing' : ''} ${
          isDraggingSelf ? 'opacity-50' : ''
        }`}
      >
        {/* 终端 / Agent 类型图标（超窄屏 <135px 自动让位给任务标题） */}
        {showLeadIcon && (
          <span
            className="relative flex shrink-0 items-center"
            data-working={pane.status === 'working' || undefined}
            title={
              pane.agentKind === 'shell'
                ? pane.cwd
                : `${providerLabel(pane.agentKind)} · ${pane.cwd}`
            }
          >
            {pane.agentKind === 'shell' ? (
              <SquareTerminal
                size={14}
                strokeWidth={1.85}
                className={isFocused ? 'text-[var(--sm-fg)]' : 'text-[var(--sm-muted)]'}
              />
            ) : (
              <ProviderLogo provider={pane.agentKind} size={16} />
            )}
            {pane.status === 'working' && (
              <span
                className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-[var(--sm-accent)] ring-1 ring-[var(--sm-heading)]"
                aria-label="运行中"
                title="运行中"
              />
            )}
          </span>
        )}

        {!renaming && <PaneLink options={options} width={paneWidth} />}
        {!renaming && pane.structured && pane.boundSessionId && !pane.boundSourcePath &&
          !pane.historyDeleted && paneWidth >= 520 && (
            <span
              title={`已记录会话 ${pane.boundSessionId}。等待本机历史文件可用后再同步标题和转换。`}
              className="shrink-0 text-[10px] text-[var(--sm-muted)]"
            >
              等待历史文件
            </span>
          )}
        {canEditBinding(pane) && pane.agentKind !== 'shell' && !pane.boundSessionId && paneWidth >= 275 && (
          <button
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => options.onEditBinding(pane.id)}
            title="管理会话关联 · 关联本机历史记录，与飞书配对分开管理"
            className="shrink-0 rounded border border-[var(--sm-border)] px-1 py-0.5 text-[11px] text-[var(--sm-muted)] hover:bg-[var(--sm-hover)]"
          >
            {pane.detectionPaused ? '识别已暂停' : '历史未关联'}
          </button>
        )}
        {/* 会话命名区：始终占据最高优先级弹性宽度，确保窄分屏也能看清任务名 */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {renaming ? (
            <div
              className="flex min-w-0 flex-1 items-center gap-1"
              onBlur={(e) => {
                if (e.currentTarget.contains(e.relatedTarget)) return
                if (!skipBlurSubmitRef.current) submitRename(false)
                skipBlurSubmitRef.current = false
              }}
            >
              <input
                ref={renameInputRef}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    skipBlurSubmitRef.current = true
                    submitRename()
                  } else if (e.key === 'Escape') {
                    skipBlurSubmitRef.current = true
                    setRenaming(false)
                    restoreTerminalFocus()
                  }
                }}
                aria-invalid={titleBytes(renameDraft) > TITLE_LIMIT}
                title={
                  controls.localOnly
                    ? '仅改窗格名'
                    : controls.renameTarget?.boundSourcePath || '仅改窗格名'
                }
                placeholder="输入任务/会话名称…"
                className="h-[22px] w-full max-w-52 min-w-0 rounded border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-1.5 text-xs font-medium text-[var(--sm-fg)] outline-none"
              />
              {controls.renameTarget?.boundSourcePath && (
                <button
                  type="button"
                  aria-pressed={controls.localOnly}
                  title={
                    '关联历史 ' +
                    controls.renameTarget.boundSessionId +
                    ' · ' +
                    controls.renameTarget.boundSourcePath +
                    '，点击切换改名范围'
                  }
                  aria-label="仅改窗格名"
                  className="shrink-0 rounded bg-[var(--sm-inset)] px-1 py-0.5 text-[10px]"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    controls.setLocalOnly(!controls.localOnly)
                    renameInputRef.current?.focus()
                  }}
                >
                  {controls.localOnly || !renameDraft.trim()
                    ? '仅窗格'
                    : '同步历史 · ' + controls.renameTarget.boundSessionId?.slice(-6)}
                </button>
              )}
            </div>
          ) : pane.customTitle ? (
            <>
              <button
                type="button"
                onClick={startInlineRename}
                title={`${pane.customTitle} · ${detail}（点击修改名称 / F2）`}
                className={`min-w-0 truncate font-semibold tracking-[-0.01em] hover:underline ${
                  isFocused ? 'text-[var(--sm-fg)]' : 'text-[var(--sm-fg)]/88'
                }`}
              >
                {pane.customTitle}
              </button>
              {showDirSuffix && (
                <span
                  className="max-w-[min(34%,112px)] truncate font-mono text-[11px] text-[var(--sm-muted)]"
                  title={pane.cwd}
                >
                  · {dirShort}
                </span>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={startInlineRename}
              title={`目录：${detail}\n点击为该任务命名 (F2)`}
              className={`flex min-w-0 items-center gap-1.5 truncate transition-colors hover:text-[var(--sm-fg)] ${
                isFocused
                  ? 'font-semibold text-[var(--sm-fg)]'
                  : 'font-medium text-[var(--sm-fg-subtle)]'
              }`}
            >
              <span className="truncate">{dirShort}</span>
              {showRenameHint && (
                <span className="hidden shrink-0 items-center gap-0.5 text-[11px] font-normal text-[var(--sm-muted)] group-hover/pane:inline-flex">
                  <Pencil className="h-2.5 w-2.5" />
                  <span>命名</span>
                </span>
              )}
            </button>
          )}

          {gitBranch && !renaming && paneWidth >= (pane.customTitle ? 520 : 450) && (
            <span
              title={`Git 分支：${gitBranch}`}
              className="inline-flex min-w-0 max-w-[min(24%,120px)] items-center gap-0.5 font-mono text-[11px] text-[var(--sm-muted)]"
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0 opacity-75" />
              <span className="truncate">{gitBranch}</span>
            </span>
          )}

          {!isFocused && !renaming && attention && paneWidth >= 96 && (
            <TaskBadge state={attention} compact={paneWidth < 300} withIcon />
          )}
        </div>

        {/* 右侧工具组：窗格变窄时自动将拆分/放大/关闭逐级折叠进 ···，绝不挤压标题 */}
        <div
          data-no-pane-drag=""
          className={`sm-pane-tools flex shrink-0 items-center gap-px transition-opacity ${
            isFocused || moreMenuOpen
              ? 'opacity-100'
              : 'opacity-70 group-hover/pane:opacity-100 focus-within:opacity-100'
          }`}
        >
          {showInlineSplitActions && (
            <>
              <PaneIconBtn
                dark={useDarkSurface}
                split
                title={`向右拆分终端 (${isMac ? '⌘D' : 'Alt+Shift+D'})`}
                onClick={() => onSplit(pane.id, 'horizontal', 'shell')}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </PaneIconBtn>

              <PaneIconBtn
                dark={useDarkSurface}
                split
                title={`向下拆分终端 (${isMac ? '⌘⇧D' : 'Alt+Shift+E'})`}
                onClick={() => onSplit(pane.id, 'vertical', 'shell')}
              >
                <Rows2 className="h-3.5 w-3.5" />
              </PaneIconBtn>

              {(canZoom || isZoomed) && (
                <PaneIconBtn
                  dark={useDarkSurface}
                  title={
                    isZoomed
                      ? `还原分屏网格 (${isMac ? '⌘⇧Enter' : 'Alt+Shift+Z'})`
                      : `临时最大化当前窗格 (${isMac ? '⌘⇧Enter' : 'Alt+Shift+Z'})`
                  }
                  onClick={() => onToggleZoom(pane.id)}
                >
                  {isZoomed ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                </PaneIconBtn>
              )}
            </>
          )}

          {paneWidth >= 260 && (
            <button
              type="button"
              data-collapse-pane=""
              aria-label="折叠窗格"
              title="折叠窗格 · 保留终端在后台运行"
              onClick={() => {
                controls.setSearchOpen(false)
                options.onCollapse(pane.id)
              }}
              className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
          )}

          {/* 更多动作触发器（菜单通过 Portal 挂载到 body，突破窄窗格 overflow-hidden 限制） */}
          <div ref={moreBtnRef} onPointerDown={(e) => e.stopPropagation()}>
            <PaneIconBtn
              dark={useDarkSurface}
              title="更多终端与会话操作"
              onClick={() => {
                if (moreBtnRef.current) toggleMoreMenu(moreBtnRef.current)
              }}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </PaneIconBtn>
          </div>

          {showInlineClose && (
            <PaneIconBtn
              dark={useDarkSurface}
              danger
              title="关闭窗格"
              onClick={() => void requestClosePane()}
            >
              <X className="h-3.5 w-3.5" />
            </PaneIconBtn>
          )}
        </div>
      </div>
    </>
  )
}
