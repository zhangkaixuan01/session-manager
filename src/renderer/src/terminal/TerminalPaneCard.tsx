import { AgentComposer } from '../feishu/AgentComposer'
import { agentOnly } from '../feishu/terminal'
import { memo, useCallback, useLayoutEffect, useRef } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import { api } from '../api'
import { formatPastedPath } from '../utils'
import type { LivePaneRef, PaneRect, TerminalPaneCardProps } from './pane/paneTypes'
import { DARK_XTERM_THEME, LIGHT_XTERM_THEME } from './pane/xtermView'
import { useTerminalSession } from './pane/useTerminalSession'
import { useTerminalViewport } from './pane/useTerminalViewport'
import { usePaneControls } from './pane/usePaneControls'
import { PaneHeader } from './pane/PaneHeader'
import { PaneMenus } from './pane/PaneMenus'
import { PaneMessages } from './pane/PaneMessages'
import { PaneSearch } from './pane/PaneSearch'
export type { PaneRect, TerminalPaneCardProps } from './pane/paneTypes'

import '@xterm/xterm/css/xterm.css'

export const TerminalPaneCard = memo(function TerminalPaneCard(props: TerminalPaneCardProps) {
  const {
    pane,
    visible,
    isFocused,
    canZoom,
    hasScatteredProjects,
    isFlashing,
    focusSeq,
    fontSize,
    useDarkSurface,
    externalDropActive,
    sessionDropZone,
    dropIsSwap = false,
    availability,
    onFocus,
    onCloseConfirmed,
    onRenamePane,
    onToast
  } = props
  // 保留最后可见的网格尺寸。冷启动时，已折叠的终端也要有可用的输入区。
  const lastRect = useRef<PaneRect>({ left: 0, top: 0, width: 800, height: 500 })
  useLayoutEffect(() => {
    if (visible && props.rect && props.rect.width >= 20 && props.rect.height >= 20) {
      lastRect.current = props.rect
    }
  }, [visible, props.rect])
  const rect = pane.collapsed ? lastRect.current : props.rect
  const hostRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const focusInput = useCallback(() => (composerRef.current ?? termRef.current)?.focus(), [])
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const lastPtySizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 })
  const resizeThrottleRef = useRef<{
    lastFitAt: number
    timer: ReturnType<typeof setTimeout> | null
  }>({ lastFitAt: 0, timer: null })

  const canSessionForkOrConvert = Boolean(
    pane.boundSessionId && pane.boundProviderId && pane.boundSourcePath
  )
  const paneWidth = rect?.width ?? 0
  const showInlineClose = paneWidth >= 210
  const showInlineSplitActions = paneWidth >= 380

  const controls = usePaneControls({
    pane,
    canZoom,
    hasScatteredProjects,
    fontSize,
    availability,
    onCloseConfirmed,
    onRenamePane,
    onToast,
    focusInput,
    canSessionForkOrConvert,
    showInlineClose,
    showInlineSplitActions
  })

  const {
    renaming,
    gitRefreshRef,
    searchOpen,
    setSearchOpen,
    ctxMenu,
    openContextMenu,
    requestClosePane,
    startInlineRename
  } = controls
  const hasValidRect = Boolean(rect && rect.width >= 20 && rect.height >= 20)
  const bootedLayoutRef = useRef(false)
  if (hasValidRect || agentOnly(pane)) {
    bootedLayoutRef.current = true
  }
  const canBoot = bootedLayoutRef.current

  // Stable refs for callbacks inside xterm event listeners
  const currentPane = { ...props, renaming, searchOpen, requestClosePane, startInlineRename }
  const latestRef: LivePaneRef = useRef(currentPane)
  latestRef.current = currentPane

  const handleSmartPaste = useCallback(async () => {
    const text = await api.readClipboardText()
    if (text) {
      termRef.current?.paste(text)
      return
    }
    try {
      const savedImg = await api.saveClipboardImage()
      if (savedImg) {
        const formatted = formatPastedPath(savedImg, latestRef.current.isMac)
        // 走 xterm 括号粘贴：Claude Code / Codex 会把括号内的图片路径识别为 [Image #N] 附件
        if (termRef.current) {
          termRef.current.paste(formatted)
          termRef.current.paste(' ')
        } else {
          await api.ptyWrite(latestRef.current.pane.id, `${formatted} `)
        }
        latestRef.current.onToast('info', '已将剪贴板截图保存并粘贴路径到终端')
      }
    } catch (err) {
      latestRef.current.onToast('error', `粘贴截图失败：${String(err)}`)
    }
  }, [])

  const handleCopySelection = useCallback(async (): Promise<boolean> => {
    const term = termRef.current
    if (!term || !term.hasSelection()) return false
    const selected = term.getSelection()
    if (!selected) return false
    await api.copyText(selected)
    term.clearSelection()
    return true
  }, [])

  const { starting, agent, detachedDraft, discardDetached } = useTerminalSession({
    pane,
    fontSize,
    useDarkSurface,
    hostRef,
    termRef,
    fitRef,
    searchRef,
    lastPtySizeRef,
    resizeThrottleRef,
    gitRefreshRef,
    setSearchOpen,
    canBoot,
    latestRef,
    handleSmartPaste,
    handleCopySelection
  })

  useTerminalViewport({
    pane,
    starting,
    rect,
    visible,
    isFocused,
    focusSeq,
    fontSize,
    useDarkSurface,
    cardRef,
    focusInput,
    termRef,
    fitRef,
    lastPtySizeRef,
    resizeThrottleRef,
    renaming,
    searchOpen,
    hasValidRect,
    canBoot,
    latestRef
  })

  const runSearch = useCallback((forward: boolean, query: string) => {
    const addon = searchRef.current
    if (!addon || !query) return
    if (forward) {
      addon.findNext(query, { incremental: true })
    } else {
      addon.findPrevious(query)
    }
  }, [])

  const pendingDraft = pane.status === 'exited' ? agent?.snapshot().draft : undefined

  return (
    <div
      ref={cardRef}
      id={'terminal-' + pane.id}
      data-pane-card-id={pane.id}
      inert={!visible}
      onPointerDownCapture={(e) => {
        const target = e.target as HTMLElement | null
        // 折叠后台窗格时保留当前输入焦点和后台未读标记。
        if (target?.closest('[data-collapse-pane]')) {
          e.preventDefault()
          return
        }
        if (!isFocused || pane.attention || pane.unreadDone) {
          onFocus(pane.id)
          if (!isFocused) return
        }
        if (
          !renaming &&
          !searchOpen &&
          target &&
          !target.closest('button, input, textarea, a, details, [role="menu"]') &&
          !e.currentTarget.contains(document.activeElement)
        ) {
          requestAnimationFrame(() => {
            termRef.current?.focus()
          })
        }
      }}
      style={
        rect
          ? {
              left: `${rect.left}px`,
              top: `${rect.top}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              visibility: visible && hasValidRect ? 'visible' : 'hidden',
              pointerEvents: visible && hasValidRect ? 'auto' : 'none'
            }
          : {
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              visibility: 'hidden',
              pointerEvents: 'none'
            }
      }
      className={`group/pane absolute flex flex-col overflow-hidden bg-[var(--sm-surface)] text-[var(--sm-fg)] ${
        isFlashing
          ? 'ring-1 ring-inset ring-amber-500/70'
          : externalDropActive
            ? 'ring-1 ring-inset ring-[var(--sm-fg)]/40'
            : ''
      }`}
    >
      {/* 多分屏激活态顶部 2px 焦点指示线（单屏不画多余线条） */}
      {canZoom && isFocused && (
        <div
          className="pointer-events-none absolute inset-x-1.5 top-0 z-20 h-[2px] rounded-b-full bg-[var(--sm-accent)]/50"
        />
      )}

      <PaneHeader
        options={props}
        controls={controls}
        paneWidth={paneWidth}
        showInlineClose={showInlineClose}
        showInlineSplitActions={showInlineSplitActions}
      />

      {starting && (
        <div role="status" className="truncate px-3 py-1 text-xs text-[var(--sm-muted)]">
          终端启动中，暂不能输入…
        </div>
      )}
      <PaneMessages options={props} controls={controls} />

      {/* 终端主体 + 浮层区 */}
      <div
        className="relative min-h-0 flex-1"
        onMouseDown={(e) => {
          if (!searchOpen && !ctxMenu && e.button === 0 && e.target === e.currentTarget) {
            e.preventDefault()
            termRef.current?.focus()
          }
        }}
        onContextMenu={openContextMenu}
      >
        <div
          className="h-full w-full"
          style={{
            paddingInline: Math.min(12, paneWidth * 0.05),
            paddingBlock: Math.min(8, (rect?.height ?? 0) * 0.04)
          }}
          onMouseDown={(e) => {
            if (!searchOpen && !ctxMenu && e.button === 0 && e.target === e.currentTarget) {
              e.preventDefault()
              termRef.current?.focus()
            }
          }}
        >
          <div
            ref={hostRef}
            className="sm-xterm-host h-full w-full overflow-auto"
            style={
              {
                '--sm-term-bg': (useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME).background,
                '--sm-term-fg': (useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME).foreground
              } as React.CSSProperties
            }
          />
        </div>

        <PaneSearch controls={controls} runSearch={runSearch} />

        <PaneMenus
          options={props}
          controls={controls}
          termRef={termRef}
          handleSmartPaste={handleSmartPaste}
          handleCopySelection={handleCopySelection}
          canSessionForkOrConvert={canSessionForkOrConvert}
          showInlineClose={showInlineClose}
          showInlineSplitActions={showInlineSplitActions}
        />

        {/* 外部文件拖入视觉高亮遮罩 */}
        {externalDropActive && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-sky-500/10 backdrop-blur-[1px]">
            <div className="rounded-lg border border-sky-400/60 bg-[#12161f]/90 px-3 py-1.5 text-xs font-medium text-sky-200 shadow-lg">
              松手将文件路径插入终端
            </div>
          </div>
        )}

        {/* 会话拖入分屏 / 窗格拖拽重排与中心对调预览热区 */}
        {sessionDropZone && (
          <div className="pointer-events-none absolute inset-1.5 z-20">
            <div
              className={`absolute flex items-center justify-center rounded-lg border-2 transition-all duration-75 ${
                dropIsSwap
                  ? 'inset-0 border-amber-400/80 bg-amber-500/12'
                  : 'border-sky-400/80 bg-sky-500/20'
              } ${
                sessionDropZone === 'left'
                  ? 'inset-y-0 left-0 w-1/2'
                  : sessionDropZone === 'right'
                    ? 'inset-y-0 right-0 w-1/2'
                    : sessionDropZone === 'top'
                      ? 'inset-x-0 top-0 h-1/2'
                      : sessionDropZone === 'bottom'
                        ? 'inset-x-0 bottom-0 h-1/2'
                        : 'inset-0'
              }`}
            >
              {dropIsSwap && (
                <span className="rounded-md border border-amber-400/50 bg-[#12161f]/90 px-3 py-1 text-xs font-medium text-amber-200 shadow-lg">
                  松手与此窗格互换位置
                </span>
              )}
            </div>
          </div>
        )}
      </div>
      {(pendingDraft || detachedDraft) && (
        <div className="shrink-0 border-t border-[var(--sm-border)] px-3 py-2 text-xs">
          <div className="mb-1 flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate">
              {pendingDraft ? '未发送的本机草稿' : '上次会话的草稿未自动带入'}
            </span>
            <button
              type="button"
              className="shrink-0 underline"
              onClick={() =>
                void api.copyText(pendingDraft || detachedDraft || '').then(
                  () => onToast('success', '已复制草稿'),
                  () => onToast('error', '复制失败，请手动选择并复制')
                )
              }
            >
              复制草稿
            </button>
            {!pendingDraft && (
              <button type="button" className="shrink-0 underline" onClick={discardDetached}>
                丢弃
              </button>
            )}
          </div>
          <textarea
            rows={2}
            readOnly
            aria-label="待恢复的本机草稿"
            value={pendingDraft || detachedDraft}
            className="w-full resize-none rounded border border-[var(--sm-border)] bg-transparent p-1"
          />
        </div>
      )}
      {agent && pane.status !== 'exited' && (
        <AgentComposer key={pane.incarnation} agent={agent} latestRef={latestRef} field={composerRef} />
      )}
    </div>
  )
})
