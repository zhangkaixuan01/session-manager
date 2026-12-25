import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { SplitDirection, SplitLayoutNode } from '@shared/types'

export function SplitSkeletonNode({
  node,
  onRegisterSlot,
  onSetSplitRatio
}: {
  node: SplitLayoutNode
  onRegisterSlot: (paneId: string, el: HTMLDivElement | null) => void
  onSetSplitRatio: (splitId: string, ratio: number) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  if (node.type === 'leaf') {
    return <LeafSlot paneId={node.paneId} onRegisterSlot={onRegisterSlot} />
  }

  const isHorizontal = node.direction === 'horizontal'
  const ratio = node.ratio

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full min-h-0 min-w-0 ${isHorizontal ? 'flex-row' : 'flex-col'}`}
    >
      <div className="min-h-0 min-w-0 overflow-hidden" style={{ flex: `${ratio} 1 0%` }}>
        <SplitSkeletonNode
          node={node.first}
          onRegisterSlot={onRegisterSlot}
          onSetSplitRatio={onSetSplitRatio}
        />
      </div>

      <SplitResizeHandle
        direction={node.direction}
        containerRef={containerRef}
        onRatioChange={(next) => onSetSplitRatio(node.id, next)}
      />

      <div className="min-h-0 min-w-0 overflow-hidden" style={{ flex: `${1 - ratio} 1 0%` }}>
        <SplitSkeletonNode
          node={node.second}
          onRegisterSlot={onRegisterSlot}
          onSetSplitRatio={onSetSplitRatio}
        />
      </div>
    </div>
  )
}

const LeafSlot = memo(function LeafSlot({
  paneId,
  onRegisterSlot
}: {
  paneId: string
  onRegisterSlot: (paneId: string, el: HTMLDivElement | null) => void
}) {
  const elRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    onRegisterSlot(paneId, elRef.current)
    return () => onRegisterSlot(paneId, null)
  }, [paneId, onRegisterSlot])

  return <div ref={elRef} data-pane-slot={paneId} className="h-full w-full min-h-0 min-w-0" />
})

function SplitResizeHandle({
  direction,
  containerRef,
  onRatioChange
}: {
  direction: SplitDirection
  containerRef: React.RefObject<HTMLDivElement | null>
  onRatioChange: (ratio: number) => void
}) {
  const isHorizontal = direction === 'horizontal'
  const [dragging, setDragging] = useState(false)

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const container = containerRef.current
    if (!container) return
    const box = container.getBoundingClientRect()
    const span = Math.max(1, isHorizontal ? box.width : box.height)
    const origin = isHorizontal ? box.left : box.top
    setDragging(true)

    let rafId: number | null = null
    let latestCoord = isHorizontal ? e.clientX : e.clientY

    const onMove = (ev: PointerEvent) => {
      latestCoord = isHorizontal ? ev.clientX : ev.clientY
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        onRatioChange((latestCoord - origin) / span)
      })
    }
    const onUp = (ev: PointerEvent) => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      const finalCoord = isHorizontal ? ev.clientX : ev.clientY
      onRatioChange((finalCoord - origin) / span)
      setDragging(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div
      role="separator"
      title="拖拽调整分屏比例 · 双击均分"
      onPointerDown={handlePointerDown}
      onDoubleClick={() => onRatioChange(0.5)}
      className={`group/sep relative z-20 shrink-0 select-none bg-[var(--sm-border)] ${
        isHorizontal ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize'
      }`}
    >
      {/* 11px 宽隐形可抓取热区 */}
      <div
        className={`absolute ${
          isHorizontal ? '-inset-x-[5px] inset-y-0' : 'inset-x-0 -inset-y-[5px]'
        }`}
      />
      {/* 悬停停驻或拖动时浮现的克制指示线 */}
      <div
        className={`pointer-events-none absolute transition-colors ${
          isHorizontal
            ? 'inset-y-0 left-1/2 w-[2px] -translate-x-1/2'
            : 'inset-x-0 top-1/2 h-[2px] -translate-y-1/2'
        } ${
          dragging
            ? 'bg-[var(--sm-fg-subtle)] duration-0'
            : 'bg-transparent delay-150 duration-150 group-hover/sep:bg-[var(--sm-muted)]/45'
        }`}
      />
    </div>
  )
}
