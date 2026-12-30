import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, ChevronUp, SquareTerminal } from 'lucide-react'
import type { TerminalPaneModel } from '@shared/types'
import { ProviderLogo } from '../../components/ProviderLogo'
import { TaskBadge } from '../../components/TaskBadge'
import { useFeishuNumber } from '../../feishu/paneInfo'
import { baseName, providerLabel } from '../../utils'

const paneName = (pane: TerminalPaneModel) => pane.customTitle || baseName(pane.cwd) || '~'

function CollapsedPane({
  pane,
  ordinal,
  onExpand
}: {
  pane: TerminalPaneModel
  ordinal?: number
  onExpand: (id: string) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const number = useFeishuNumber(pane)
  const name = paneName(pane)
  const suffix = ordinal && !number ? '· ' + ordinal : ''
  const engine = pane.agentKind === 'shell' ? '终端' : providerLabel(pane.agentKind)
  const state =
    pane.attention ?? (pane.unreadDone ? 'done' : pane.status === 'working' ? 'working' : null)
  const title = ['展开窗格', number, suffix ? name + ' ' + suffix : name, engine, pane.cwd]
    .filter(Boolean)
    .join(' · ')

  useLayoutEffect(() => {
    button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])

  return (
    <button
      ref={button}
      type="button"
      data-collapsed-pane={pane.id}
      title={title}
      aria-expanded={false}
      aria-controls={'terminal-' + pane.id}
      onClick={() => onExpand(pane.id)}
      className="flex h-6 max-w-56 shrink-0 items-center gap-1.5 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2 text-xs font-medium text-[var(--sm-fg-subtle)] transition-colors hover:border-[var(--sm-accent)] hover:bg-[var(--sm-selected)] hover:text-[var(--sm-fg)]"
    >
      {pane.agentKind === 'shell' ? (
        <SquareTerminal size={14} className="shrink-0" />
      ) : (
        <ProviderLogo provider={pane.agentKind} />
      )}
      {number && <span className="text-[11px] text-[var(--sm-muted)]">{number}</span>}
      <span className="truncate">{name}</span>
      {suffix && <span className="shrink-0 text-[var(--sm-muted)]">{suffix}</span>}
      {state ? (
        <TaskBadge state={state} />
      ) : pane.status === 'exited' ? (
        <span className="sm-badge">已退出</span>
      ) : null}
      <ChevronUp size={13} className="shrink-0 text-[var(--sm-muted)]" aria-label="展开窗格" />
    </button>
  )
}

export function CollapsedPaneBar({
  panes,
  onExpand,
  onExpandAll
}: {
  panes: TerminalPaneModel[]
  onExpand: (id: string) => void
  onExpandAll: () => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const row = useRef<HTMLDivElement>(null)
  const [scrollable, setScrollable] = useState<'none' | 'left' | 'right' | 'both'>('none')
  const overflow = scrollable !== 'none'

  // 同名窗格按完整分屏中的顺序编号，展开其中一个时其余编号保持不变。
  const counts = new Map<string, number>()
  const entries = panes
    .map((pane) => {
      const key = pane.agentKind + ':' + paneName(pane)
      const ordinal = (counts.get(key) ?? 0) + 1
      counts.set(key, ordinal)
      return { pane, key, ordinal }
    })
    .filter(({ pane }) => pane.collapsed)

  useLayoutEffect(() => {
    const list = viewport.current!
    const content = row.current!
    const measure = () => {
      const left = list.scrollLeft > 1
      const right = list.scrollWidth - list.clientWidth - list.scrollLeft > 1
      setScrollable(left ? (right ? 'both' : 'left') : (right ? 'right' : 'none'))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    observer.observe(content)
    list.addEventListener('scroll', measure)
    return () => {
      list.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [])

  const scroll = (direction: number) => {
    const list = viewport.current!
    list.scrollBy({ left: direction * list.clientWidth * 0.8, behavior: 'smooth' })
  }
  const action =
    'shrink-0 rounded p-1 enabled:hover:bg-[var(--sm-hover-strong)] enabled:hover:text-[var(--sm-fg)] disabled:opacity-30'

  return (
    <div
      role="region"
      aria-label="已折叠的窗格"
      className="flex h-9 min-w-0 shrink-0 select-none items-center gap-1 border-t border-[var(--sm-border-strong)] bg-[var(--sm-heading)] px-2 text-xs text-[var(--sm-muted)]"
    >
      <span className="shrink-0 px-1 tabular-nums">已折叠 {entries.length}</span>
      {overflow && (
        <button
          type="button"
          className={action}
          disabled={scrollable === 'right'}
          title="向左滚动"
          onClick={() => scroll(-1)}
        >
          <ChevronLeft size={14} />
        </button>
      )}
      <div
        ref={viewport}
        className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
        onWheel={(event) => {
          if (!event.deltaX && !event.ctrlKey && !event.metaKey) {
            event.currentTarget.scrollLeft += event.deltaY
          }
        }}
      >
        <div ref={row} className="flex w-max items-center gap-1.5">
          {entries.map(({ pane, key, ordinal }) => (
            <CollapsedPane
              key={pane.id}
              pane={pane}
              ordinal={counts.get(key)! > 1 ? ordinal : undefined}
              onExpand={onExpand}
            />
          ))}
        </div>
      </div>
      {overflow && (
        <button
          type="button"
          className={action}
          disabled={scrollable === 'left'}
          title="向右滚动"
          onClick={() => scroll(1)}
        >
          <ChevronRight size={14} />
        </button>
      )}
      {entries.length > 1 && (
        <button type="button" className={action} onClick={onExpandAll}>
          全部展开
        </button>
      )}
    </div>
  )
}
