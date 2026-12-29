import type { TerminalPaneCardProps } from './paneTypes'
import type { PaneControls } from './usePaneControls'
import { baseName, TITLE_LIMIT, titleBytes, isImeComposing, providerLabel } from '../../utils'
import {
  Bell,
  CheckCircle2,
  Columns2,
  GitBranch,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pencil,
  Rows2,
  SquareTerminal,
  X
} from 'lucide-react'
import { ProviderLogo } from '../../components/ProviderLogo'
import { PaneLink } from '../../feishu/PaneLink'
import { canEditBinding } from '../paneIdentity'

function PaneIconBtn({
  title,
  danger,
  onClick,
  children
}: {
  title: string
  dark?: boolean
  danger?: boolean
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
      className={`rounded p-1 transition-colors ${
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
  const showRenameHint = paneWidth >= 235
  const showDirSuffix = paneWidth >= 345
  const moreMenuOpen = controls.moreMenuPos !== null
  return (
    <>
      {/* 30px 高辨识度窗格任务标题栏（支持按住微拖 >6px 互换或重排分屏位置，原地单击照常改名） */}
      <div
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
        className={`relative flex h-[30px] shrink-0 select-none items-center border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)]/55 text-[12.5px] ${
          paneWidth < 120 ? 'gap-0.5 px-1' : paneWidth < 180 ? 'gap-1.5 px-2' : 'gap-1.5 px-3'
        } ${canZoom && !isZoomed && !renaming ? 'cursor-grab active:cursor-grabbing' : ''} ${
          isDraggingSelf ? 'opacity-50' : ''
        }`}
      >
        {/* 终端 / Agent 类型图标（超窄屏 <135px 自动让位给任务标题） */}
        {showLeadIcon && (
          <span
            className={`flex shrink-0 items-center ${pane.status === 'working' ? 'animate-pulse' : ''}`}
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
          </span>
        )}

        {!renaming && <PaneLink options={options} width={paneWidth} />}
        {!renaming && pane.structured && pane.boundSessionId && !pane.boundSourcePath &&
          !pane.historyDeleted && paneWidth >= 420 && (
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
            title="管理会话关联"
            className="shrink-0 rounded border border-[var(--sm-border)] px-1 py-0.5 text-[10px] text-[var(--sm-muted)] hover:bg-[var(--sm-hover)]"
          >
            {pane.detectionPaused ? '识别已暂停' : '未关联'}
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
                title={`${pane.customTitle} · ${pane.cwd}（点击修改名称 / F2）`}
                className={`min-w-0 truncate font-semibold tracking-[-0.01em] hover:underline ${
                  isFocused ? 'text-[var(--sm-fg)]' : 'text-[var(--sm-fg)]/88'
                }`}
              >
                {pane.customTitle}
              </button>
              {showDirSuffix && (
                <span
                  className="shrink-0 truncate font-mono text-[11px] text-[var(--sm-muted)]"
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
              title={`目录：${pane.cwd}\n点击为该任务命名 (F2)`}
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

          {gitBranch && !renaming && paneWidth >= (pane.customTitle ? 390 : 280) && (
            <span
              title={`Git 分支：${gitBranch}`}
              className="inline-flex max-w-[120px] shrink-0 items-center gap-0.5 font-mono text-[10.5px] text-[var(--sm-muted)]"
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0 opacity-75" />
              <span className="truncate">{gitBranch}</span>
            </span>
          )}

          {/* 多开并发注意力雷达徽章：区分「待确认」(amber 呼吸) 与「已完成」(emerald) */}
          {!isFocused && pane.attention === 'needs-input' ? (
            <span
              title="该终端正在等待你的确认或输入"
              className="inline-flex shrink-0 animate-pulse items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300"
            >
              <Bell className="h-2.5 w-2.5" />
              {paneWidth >= 210 && <span>待确认</span>}
            </span>
          ) : !isFocused && pane.attention === 'error' ? (
            <span className="shrink-0 text-xs text-red-500">失败</span>
          ) : !isFocused && pane.attention === 'unverified' ? (
            <span title="已空闲，结果待核对" className="shrink-0 text-xs text-[var(--sm-fg-subtle)]">
              待核对
            </span>
          ) : (
            !isFocused &&
            (pane.attention === 'done' || pane.unreadDone) && (
              <span
                title="后台任务已完成"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-300"
              >
                <CheckCircle2 className="h-2.5 w-2.5" />
                {paneWidth >= 230 && <span>已完成</span>}
              </span>
            )
          )}
        </div>

        {/* 右侧工具组：窗格变窄时自动将拆分/放大/关闭逐级折叠进 ···，绝不挤压标题 */}
        <div
          data-no-pane-drag=""
          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
            isFocused || moreMenuOpen
              ? 'opacity-100'
              : 'opacity-0 group-hover/pane:opacity-100 focus-within:opacity-100'
          }`}
        >
          {showInlineSplitActions && (
            <>
              <PaneIconBtn
                dark={useDarkSurface}
                title={`向右拆分终端 (${isMac ? '⌘D' : 'Alt+Shift+D'})`}
                onClick={() => onSplit(pane.id, 'horizontal', 'shell')}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </PaneIconBtn>

              <PaneIconBtn
                dark={useDarkSurface}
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
