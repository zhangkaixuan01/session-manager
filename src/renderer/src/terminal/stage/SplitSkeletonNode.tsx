import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { SplitDirection, SplitLayoutNode } from '@shared/types'
import { useResizeGesture } from '../../components/useResizeGesture'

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
      {/* 扣除分隔线后只计算第一块，第二块填满余量，避免嵌套分屏累积舍入误差。 */}
      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={{ flex: `0 0 calc((100% - 1px) * ${ratio})` }}
      >
        <SplitSkeletonNode
          node={node.first}
          onRegisterSlot={onRegisterSlot}
          onSetSplitRatio={onSetSplitRatio}
        />
      </div>

      <SplitResizeHandle
        splitId={node.id}
        ratio={ratio}
        direction={node.direction}
        containerRef={containerRef}
        onRatioChange={(next) => onSetSplitRatio(node.id, next)}
      />

      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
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
  splitId,
  ratio,
  direction,
  containerRef,
  onRatioChange
}: {
  splitId: string
  ratio: number
  direction: SplitDirection
  containerRef: React.RefObject<HTMLDivElement | null>
  onRatioChange: (ratio: number) => void
}) {
  const isHorizontal = direction === 'horizontal'
  const [dragging, setDragging] = useState(false)

  const resize = useResizeGesture(splitId)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const container = containerRef.current
    if (!container) return
    const box = container.getBoundingClientRect()
    const span = Math.max(1, isHorizontal ? box.width : box.height)
    const origin = isHorizontal ? box.left : box.top
    const update = (ev: PointerEvent) => {
      const coordinate = isHorizontal ? ev.clientX : ev.clientY
      onRatioChange((coordinate - origin) / span)
    }
    const started = resize(e, update, (release) => {
      if (release) update(release)
      else onRatioChange(ratio)
      setDragging(false)
    })
    if (started) setDragging(true)
  }

  return (
    <div
      role="separator"
      title="拖拽调整分屏比例 · 双击均分"
      onPointerDown={handlePointerDown}
      onDoubleClick={() => onRatioChange(0.5)}
      className={`group/sep relative z-20 shrink-0 touch-none select-none ${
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
        className={`pointer-events-none absolute rounded-full transition-colors ${
          isHorizontal
            ? 'top-1/2 left-1/2 h-8 max-h-full w-[3px] -translate-x-1/2 -translate-y-1/2'
            : 'top-1/2 left-1/2 h-[3px] w-8 max-w-full -translate-x-1/2 -translate-y-1/2'
        } ${
          dragging
            ? 'bg-[var(--sm-ring)] duration-0'
            : 'bg-transparent duration-150 group-hover/sep:bg-[var(--sm-ring)]'
        }`}
      />
    </div>
  )
}
