import { memo, useEffect, useMemo, useRef } from 'react'
import { MoreHorizontal, Pin, Play } from 'lucide-react'
import type { BoundSessionLiveState, SessionMeta } from '@shared/types'
import {
  baseName,
  cleanDirectory,
  cleanSummaryText,
  formatCompactTime,
  projectRootFromCwd,
  providerLabel
} from '../../utils'
import { SearchMatch } from '../SearchMatch'
import { TaskBadge } from '../TaskBadge'
import { ProviderLogo } from '../ProviderLogo'
import type { DrawerSessionActions } from './drawerTypes'

export const SessionCardRow = memo(function SessionCardRow({
  tabIndex,
  rowKey,
  session,
  showProjectName,
  projectLabel,
  selectedForPreview,
  isOpenInTerminal,
  boundLiveState,
  matchedSnippet,
  keyword,
  menuOpen,
  onToggleMenu,
  actions
}: {
  tabIndex: number
  rowKey: string
  session: SessionMeta
  showProjectName: boolean
  projectLabel?: string
  selectedForPreview: boolean
  isOpenInTerminal: boolean
  boundLiveState?: BoundSessionLiveState
  matchedSnippet?: string
  keyword: string
  menuOpen: boolean
  onToggleMenu: (
    rowKey: string,
    session: SessionMeta,
    trigger: HTMLElement,
    anchorRect: { left: number; right: number; top: number; bottom: number }
  ) => void
  actions: DrawerSessionActions
}) {
  const isWorking = boundLiveState?.status === 'working' || (session.running && !boundLiveState)
  const attention = boundLiveState?.attention
  const keepStatus = attention === 'needs-input' || attention === 'error' || attention === 'unverified'
  const live = session.running || isOpenInTerminal
  const dir = cleanDirectory(session.projectDir ?? '')
  const worktree = dir !== projectRootFromCwd(dir) ? '工作树 ' + baseName(dir) : ''
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cleanedSummary = useMemo(() => {
    const s = cleanSummaryText(session.summary)
    if (s && session.title && s === cleanSummaryText(session.title)) {
      return ''
    }
    return s
  }, [session.summary, session.title])

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    }
  }, [])

  return (
    <div
      tabIndex={tabIndex}
      data-item=""
      role="group"
      aria-label={
        providerLabel(session.providerId) +
        ' ' +
        (session.title ?? session.sessionId) +
        (projectLabel ? '，' + projectLabel : '') +
        (worktree ? '，' + worktree : '') +
        '，空格预览，回车打开'
      }
      onKeyDown={(e) => {
        if (
          e.target !== e.currentTarget ||
          e.nativeEvent.isComposing ||
          e.ctrlKey ||
          e.altKey ||
          e.metaKey
        )
          return
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault()
          e.stopPropagation()
          onToggleMenu(rowKey, session, e.currentTarget, e.currentTarget.getBoundingClientRect())
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) {
            if (e.key === 'Enter') actions.onOpenTerminal(session)
            else actions.onPreview(session)
          }
        }
      }}
      onMouseEnter={() => {
        if (!actions.onPrefetchPreview) return
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null
          actions.onPrefetchPreview?.(session)
        }, 80)
      }}
      onMouseLeave={() => {
        if (hoverTimerRef.current) {
          clearTimeout(hoverTimerRef.current)
          hoverTimerRef.current = null
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const target = e.target as HTMLElement
        if (target.closest('button')) return
        actions.onStartPointerDrag(session, e)
      }}
      onClick={(e) => {
        // 双击的第 2 下不重复翻转预览态，交由 onDoubleClick 直接进终端并自动收起预览
        if (e.detail >= 2) return
        actions.onPreview(session)
      }}
      onDoubleClick={() => {
        actions.onOpenTerminal(session)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onToggleMenu(rowKey, session, e.currentTarget, {
          left: e.clientX,
          right: e.clientX,
          top: e.clientY,
          bottom: e.clientY
        })
      }}
      className={`group/row relative ${showProjectName ? '' : 'ml-2.5'} cursor-pointer rounded-md px-2 py-1.5 transition-colors select-none ${
        selectedForPreview ? 'bg-[var(--sm-selected)]' : 'hover:bg-[var(--sm-hover)]'
      }`}
    >
      {/* 第 1 行：固定 20px 行高 + 重要状态与操作分开占位，悬停时保留状态，行高与标题宽度不变 */}
      <div className="flex h-[20px] items-center gap-1.5">
        <span
          title={`${providerLabel(session.providerId)}${isWorking ? '（运行中）' : live ? '（已打开）' : ''}`}
          className="shrink-0"
        >
          <ProviderLogo provider={session.providerId} size={13} />
        </span>
        {actions.isPinned(session) && (
          <Pin
            aria-label="已置顶"
            className="h-3 w-3 shrink-0 -rotate-45 text-[var(--sm-fg-subtle)]"
            strokeWidth={2}
          />
        )}
        <span
          className="min-w-0 flex-1 truncate text-[13px] leading-[20px] font-medium text-[var(--sm-fg)]"
          title={`${session.title ?? session.sessionId}\n单击预览 · 双击在终端打开`}
        >
          <SearchMatch text={session.title ?? '(无标题)'} query={keyword} />
        </span>

        <div className={`relative flex h-5 shrink-0 items-center justify-end ${keepStatus ? 'w-[94px]' : 'w-12'}`}>
          {/* 默认态：注意力雷达状态（待确认 / 已完成 / 运行中 / 已打开）或时间 */}
          <div
            className={`flex items-center justify-end transition-opacity duration-75 ${
              keepStatus ? '' : menuOpen
                ? 'opacity-0'
                : 'group-hover/row:opacity-0 group-focus-within/row:opacity-0'
            }`}
          >
            {attention || isWorking ? (
              <TaskBadge state={attention ?? 'working'} />
            ) : isOpenInTerminal ? (
              <span className="sm-badge">{boundLiveState?.collapsed ? '已折叠' : '已打开'}</span>
            ) : (
              <span
                title={session.possiblyRunning ? '检测到近期活动，暂时无法确认这条会话是否还在运行。' : undefined}
                className="font-mono text-[11px] leading-none tabular-nums text-[var(--sm-faint)]"
              >
                {formatCompactTime(session.lastActiveAt ?? session.createdAt)}
              </span>
            )}
          </div>

          {/* 操作区使用预留空间，避免遮挡重要状态 */}
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={`absolute inset-y-0 flex items-center justify-end gap-0.5 transition-opacity duration-75 ${keepStatus ? 'right-12' : 'right-0'} ${
              menuOpen
                ? 'pointer-events-auto opacity-100'
                : 'pointer-events-none opacity-0 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100'
            }`}
          >
            <RowActionBtn
              tabIndex={tabIndex}
              title={isOpenInTerminal ? '定位到该终端窗格' : '在终端中打开（或直接双击此行）'}
              onClick={() => actions.onOpenTerminal(session)}
            >
              <Play className="h-2.5 w-2.5 fill-current" />
            </RowActionBtn>
            <RowActionBtn
              tabIndex={tabIndex}
              title="更多操作（右键）"
              menuOpen={menuOpen}
              onClick={(e) => onToggleMenu(rowKey, session, e.currentTarget, e.currentTarget.getBoundingClientRect())}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </RowActionBtn>
          </div>
        </div>
      </div>

      {/* 第 2 行：若命中了历史正文关键字则优先展示命中上下文片段，否则展示单行摘要 */}
      <div className="mt-0.5 flex h-4 items-center pl-[19px]">
        <div title={dir || undefined} className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--sm-muted)]">
          {showProjectName && projectLabel && <SearchMatch text={projectLabel + ' · '} query={keyword} />}
          {worktree && <SearchMatch text={worktree + ' · '} query={keyword} />}
          {matchedSnippet ? (
            <span title={matchedSnippet}><SearchMatch text={matchedSnippet} query={keyword} /></span>
          ) : (
            <SearchMatch
              text={cleanedSummary || (session.archived ? '已归档会话' : session.sessionId.slice(0, 12))}
              query={keyword}
            />
          )}
        </div>
      </div>
    </div>
  )
})

function RowActionBtn({
  tabIndex,
  title,
  menuOpen,
  onClick,
  children
}: {
  tabIndex: number
  title: string
  menuOpen?: boolean
  onClick: React.MouseEventHandler<HTMLButtonElement>
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      title={title}
      aria-haspopup={menuOpen === undefined ? undefined : 'menu'}
      aria-expanded={menuOpen}
      onClick={onClick}
      className="flex h-5 w-5 items-center justify-center rounded text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
    >
      {children}
    </button>
  )
}
