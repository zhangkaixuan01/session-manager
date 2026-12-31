import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { TerminalPaneModel } from '@shared/types'
import { CollapsedPane, CollapsedPaneMenu, paneName } from './CollapsedPanes'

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
    .map(({ pane, key, ordinal }) => ({ pane, ordinal: counts.get(key)! > 1 ? ordinal : undefined }))

  useLayoutEffect(() => {
    const list = viewport.current!
    const content = row.current!
    const bar = list.parentElement!
    const measure = () => {
      // 按整行可用宽度判断。窗口拉宽时，两侧箭头也要让出自己的位置。
      if (list.scrollWidth <= bar.clientWidth + 1) {
        setScrollable('none')
        return
      }
      const left = list.scrollLeft > 1
      const right = list.scrollWidth - list.clientWidth - list.scrollLeft > 1
      setScrollable(left ? (right ? 'both' : 'left') : (right ? 'right' : 'none'))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    observer.observe(list)
    observer.observe(content)
    list.addEventListener('scroll', measure)
    return () => {
      list.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [])

  const scroll = (direction: -1 | 1) => {
    // WebKit 不一定会把按像素滚动的终点吸附到标签上，直接对齐首个未完整显示的标签。
    const bounds = viewport.current!.getBoundingClientRect()
    const tabs = Array.from(row.current!.children)
    if (direction < 0) tabs.reverse()
    const target = tabs.find((tab) => {
      const rect = tab.getBoundingClientRect()
      return direction > 0 ? rect.right > bounds.right : rect.left < bounds.left
    }) ?? tabs.at(-1)
    target?.scrollIntoView({
      block: 'nearest',
      inline: direction > 0 ? 'start' : 'end',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    })
  }
  const action =
    'shrink-0 rounded p-1 enabled:hover:bg-[var(--sm-hover-strong)] enabled:hover:text-[var(--sm-fg)] disabled:opacity-30'

  return (
    <div
      role="region"
      aria-label="已折叠的窗格"
      className="flex items-center text-xs text-[var(--sm-muted)]"
    >
      <div className="sm-tab-strip flex min-w-0 items-center">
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
          className="sm-tab-scroll min-w-0 overflow-x-auto p-1 [scrollbar-width:none]"
          onWheel={(event) => {
            if (overflow && !event.deltaX && event.deltaY && !event.ctrlKey && !event.metaKey) {
              scroll(event.deltaY > 0 ? 1 : -1)
            }
          }}
        >
          <div ref={row} className="sm-tab-track grid w-fit grid-flow-col items-center gap-1.5">
            {entries.map((entry) => (
              <CollapsedPane
                key={entry.pane.id}
                entry={entry}
                display={overflow ? 'compact' : 'tab'}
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
      </div>
      {entries.length > 1 && (
        <CollapsedPaneMenu entries={entries} onExpand={onExpand} onExpandAll={onExpandAll} />
      )}
    </div>
  )
}
