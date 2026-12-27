import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionMeta } from '@shared/types'
import { dropZoneToSplit, resolveDropZone } from '../terminal/splitTree'
import type { HoveredPaneDropTarget, SessionDragState } from '../terminal/TerminalStage'
import type { useTerminalActions } from './useTerminalActions'

export function useSessionDrag({
  setPreviewing,
  handleOpenSessionInTerminal
}: {
  setPreviewing: React.Dispatch<React.SetStateAction<SessionMeta | null>>
  handleOpenSessionInTerminal: ReturnType<typeof useTerminalActions>['handleOpenSessionInTerminal']
}) {
  const [sessionDrag, setSessionDrag] = useState<SessionDragState | null>(null)
  const [hoveredDropTarget, setHoveredDropTarget] = useState<HoveredPaneDropTarget | null>(null)
  const dragGhostRef = useRef<HTMLDivElement | null>(null)

  const suppressClickUntilRef = useRef<number>(0)
  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanup.current?.(), [])

  // Pointer Events 内部拖拽历史会话至右侧分屏（GPU translate3d 直驱幽灵胶囊，0 React 全树重渲染）
  const startPointerDrag = useCallback(
    (session: SessionMeta, startEvent: React.PointerEvent) => {
      if (cleanup.current) return
      const { pointerId } = startEvent
      const startX = startEvent.clientX
      const startY = startEvent.clientY
      let dragging = false
      let currentTarget: HoveredPaneDropTarget | null = null
      let dragRafId: number | null = null
      let latestX = startX
      let latestY = startY

      const computeTarget = (cx: number, cy: number): HoveredPaneDropTarget | null => {
        const hit = document.elementFromPoint(cx, cy)
        const stage = hit?.closest('[data-terminal-stage]')
        if (!stage) return null
        const card = hit?.closest<HTMLElement>('[data-pane-card-id]')
        if (card?.dataset.paneCardId) {
          return {
            paneId: card.dataset.paneCardId,
            zone: resolveDropZone(card.getBoundingClientRect(), cx, cy)
          }
        }
        // Only the empty launchpad accepts a drop outside a pane. A compact
        // tab, split handle or menu isn't an implicit target.
        return stage.querySelector('[data-pane-card-id]') ? null : { paneId: null, zone: 'center' }
      }

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        latestX = ev.clientX
        latestY = ev.clientY
        const dist = Math.hypot(latestX - startX, latestY - startY)
        if (!dragging && dist > 6) {
          dragging = true
          setPreviewing(null)
          setSessionDrag({ session, clientX: latestX, clientY: latestY })
        }
        if (dragging && dragRafId === null) {
          dragRafId = requestAnimationFrame(() => {
            dragRafId = null
            if (dragGhostRef.current) {
              dragGhostRef.current.style.transform = `translate3d(${latestX + 12}px, ${latestY + 12}px, 0)`
            }
            const nextTarget = computeTarget(latestX, latestY)
            const changed =
              (currentTarget?.paneId ?? null) !== (nextTarget?.paneId ?? null) ||
              (currentTarget?.zone ?? null) !== (nextTarget?.zone ?? null)
            currentTarget = nextTarget
            if (changed) {
              setHoveredDropTarget(nextTarget)
            }
          })
        }
      }

      const cleanupDrag = () => {
        cleanup.current = null
        if (dragRafId !== null) {
          cancelAnimationFrame(dragRafId)
          dragRafId = null
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setSessionDrag(null)
        setHoveredDropTarget(null)
      }

      const onCancel = (ev?: Event) => {
        if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return
        if (dragging) {
          suppressClickUntilRef.current = Date.now() + 180
        }
        cleanupDrag()
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          onCancel()
        }
      }

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const wasDragging = dragging
        // A release can beat the next animation frame. Never act on the last
        // painted target when the pointer has already left that pane.
        const dropTarget = wasDragging ? computeTarget(ev.clientX, ev.clientY) : null
        cleanupDrag()
        if (wasDragging) {
          suppressClickUntilRef.current = Date.now() + 180
          if (dropTarget) {
            if (dropTarget.paneId === null) {
              handleOpenSessionInTerminal(session)
            } else {
              const { direction, placeFirst } = dropZoneToSplit(dropTarget.zone)
              handleOpenSessionInTerminal(session, {
                targetPaneId: dropTarget.paneId,
                direction,
                placeFirst
              })
            }
          }
        }
      }

      cleanup.current = cleanupDrag
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [handleOpenSessionInTerminal, setPreviewing]
  )

  return { sessionDrag, hoveredDropTarget, dragGhostRef, suppressClickUntilRef, startPointerDrag }
}
