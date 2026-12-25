import { useCallback, useRef, useState } from 'react'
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

  // Pointer Events 内部拖拽历史会话至右侧分屏（GPU translate3d 直驱幽灵胶囊，0 React 全树重渲染）
  const startPointerDrag = useCallback(
    (session: SessionMeta, startEvent: React.PointerEvent) => {
      const startX = startEvent.clientX
      const startY = startEvent.clientY
      let dragging = false
      let currentTarget: HoveredPaneDropTarget | null = null
      let dragRafId: number | null = null
      let latestX = startX
      let latestY = startY

      const computeTarget = (cx: number, cy: number): HoveredPaneDropTarget | null => {
        const els = document.elementsFromPoint(cx, cy)
        for (const el of els) {
          if (el instanceof HTMLElement && el.dataset.paneCardId) {
            const box = el.getBoundingClientRect()
            return {
              paneId: el.dataset.paneCardId,
              zone: resolveDropZone(box, cx, cy)
            }
          }
        }
        for (const el of els) {
          if (el instanceof HTMLElement && 'terminalStage' in el.dataset) {
            return { paneId: null, zone: 'center' }
          }
        }
        return null
      }

      const onMove = (ev: PointerEvent) => {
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

      const onCancel = () => {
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

      const onUp = () => {
        const wasDragging = dragging
        const dropTarget = currentTarget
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

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [handleOpenSessionInTerminal]
  )

  return { sessionDrag, hoveredDropTarget, dragGhostRef, suppressClickUntilRef, startPointerDrag }
}
