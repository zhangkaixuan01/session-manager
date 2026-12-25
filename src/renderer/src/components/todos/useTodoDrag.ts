import { useCallback, useEffect, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import type { CalendarPosition } from './TodoCalendar'
import { carryoverBadgeLabel, pendingOrderKey, completedOrderKey } from './todoModel'

export interface DraggingTodoGhost {
  id: string
  indexLabel: number
  text: string
  completed: boolean
  rolledOverLabel: string | null
  left: number
  width: number
  initialY: number
}

export function useTodoDrag({
  setItems,
  editingId,
  setDateMenuPos,
  setTodoCtxMenu,
  itemsRef,
  selectedDateRef,
  dayItems
}: {
  setItems: React.Dispatch<React.SetStateAction<TodoItem[]>>
  editingId: string | null
  setDateMenuPos: React.Dispatch<React.SetStateAction<CalendarPosition | null>>
  setTodoCtxMenu: React.Dispatch<
    React.SetStateAction<{ itemId: string; x: number; y: number } | null>
  >
  itemsRef: React.RefObject<TodoItem[]>
  selectedDateRef: React.RefObject<string>
  dayItems: TodoItem[]
}) {
  const [draggingTodo, setDraggingTodo] = useState<DraggingTodoGhost | null>(null)

  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const suppressRowClickUntilRef = useRef(0)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const dayItemsRef = useRef(dayItems)
  dayItemsRef.current = dayItems

  // 按住待办上下拖动自由调整顺序（未完成组与已完成组内实时换位并同步更新序号，Esc 可撤销）
  const handleRowPointerDown = useCallback(
    (sourceItem: TodoItem, startEv: React.PointerEvent<HTMLDivElement>) => {
      if (startEv.button !== 0) return
      const targetEl = startEv.target as HTMLElement | null
      if (targetEl?.closest('button, input, textarea')) return
      if (editingId !== null) return

      const sameGroupCount = dayItemsRef.current.filter(
        (it) => it.completed === sourceItem.completed
      ).length
      if (sameGroupCount < 2) return

      const selfInitialEl = rowElsRef.current.get(sourceItem.id)
      if (!selfInitialEl) return
      const initialBox = selfInitialEl.getBoundingClientRect()

      const startX = startEv.clientX
      const startY = startEv.clientY
      const grabOffsetY = startY - initialBox.top
      const sourceId = sourceItem.id
      const sourceCompleted = sourceItem.completed
      const targetDate = selectedDateRef.current
      const snapshotBeforeDrag = itemsRef.current

      let dragging = false
      let rafId: number | null = null
      let latestX = startX
      let latestY = startY

      const reorderTowardY = (cy: number) => {
        const selfEl = rowElsRef.current.get(sourceId)
        if (selfEl) {
          const selfBox = selfEl.getBoundingClientRect()
          if (cy >= selfBox.top && cy <= selfBox.bottom) return
        }

        const groupItems = dayItemsRef.current.filter((it) => it.completed === sourceCompleted)
        const currIdx = groupItems.findIndex((it) => it.id === sourceId)
        if (currIdx === -1 || groupItems.length < 2) return

        let targetIdx = currIdx
        if (cy < (selfEl?.getBoundingClientRect().top ?? cy)) {
          for (let i = currIdx - 1; i >= 0; i--) {
            const box = rowElsRef.current.get(groupItems[i]!.id)?.getBoundingClientRect()
            if (!box) continue
            if (cy < box.top + box.height / 2) {
              targetIdx = i
            } else {
              break
            }
          }
        } else {
          for (let i = currIdx + 1; i < groupItems.length; i++) {
            const box = rowElsRef.current.get(groupItems[i]!.id)?.getBoundingClientRect()
            if (!box) continue
            if (cy > box.top + box.height / 2) {
              targetIdx = i
            } else {
              break
            }
          }
        }

        if (targetIdx === currIdx) return

        const reordered = [...groupItems]
        const [moved] = reordered.splice(currIdx, 1)
        if (!moved) return
        reordered.splice(targetIdx, 0, moved)

        const baseKey = Math.min(
          ...reordered.map((it) => (sourceCompleted ? completedOrderKey(it) : pendingOrderKey(it)))
        )
        const nextOrderById = new Map<string, number>()
        reordered.forEach((it, idx) => {
          nextOrderById.set(it.id, baseKey + idx * 1000)
        })

        // 同步更新浮标上的实时序号
        const doneOffset = sourceCompleted
          ? dayItemsRef.current.filter((it) => !it.completed).length
          : 0
        setDraggingTodo((prev) =>
          prev ? { ...prev, indexLabel: doneOffset + targetIdx + 1 } : prev
        )

        setItems((prev) =>
          prev.map((it) => {
            if (it.activeDate !== targetDate || it.completed !== sourceCompleted) return it
            const assigned = nextOrderById.get(it.id)
            if (assigned === undefined) return it
            return { ...it, sortOrder: assigned }
          })
        )
      }

      const tickDrag = () => {
        rafId = null
        if (!dragging) return

        let ghostY = latestY - grabOffsetY
        let didAutoScroll = false
        const scrollEl = listScrollRef.current
        if (scrollEl) {
          const listBox = scrollEl.getBoundingClientRect()
          ghostY = Math.max(
            listBox.top - 6,
            Math.min(ghostY, listBox.bottom - initialBox.height + 6)
          )
          // 靠近列表上下边缘时持续自动平滑滚屏
          const edgeZone = 26
          if (latestY < listBox.top + edgeZone && scrollEl.scrollTop > 0) {
            scrollEl.scrollTop -= Math.ceil((listBox.top + edgeZone - latestY) * 0.35)
            didAutoScroll = true
          } else if (
            latestY > listBox.bottom - edgeZone &&
            scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight
          ) {
            scrollEl.scrollTop += Math.ceil((latestY - (listBox.bottom - edgeZone)) * 0.35)
            didAutoScroll = true
          }
        }

        if (dragGhostRef.current) {
          dragGhostRef.current.style.transform = `translate3d(0, ${Math.round(ghostY)}px, 0)`
        }
        reorderTowardY(latestY)
        if (didAutoScroll && rafId === null) {
          rafId = requestAnimationFrame(tickDrag)
        }
      }

      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        dragCleanupRef.current = null
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setDraggingTodo(null)
      }
      dragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!dragging && Math.hypot(latestX - startX, latestY - startY) > 4) {
          dragging = true
          setDateMenuPos(null)
          setTodoCtxMenu(null)
          window.getSelection()?.removeAllRanges()
          document.body.style.cursor = 'grabbing'
          document.body.style.userSelect = 'none'

          const currIdx = dayItemsRef.current.findIndex((it) => it.id === sourceId)
          const liveBox = rowElsRef.current.get(sourceId)?.getBoundingClientRect() ?? initialBox
          const rolledOver = sourceItem.createdDate < sourceItem.activeDate
          setDraggingTodo({
            id: sourceId,
            indexLabel: currIdx >= 0 ? currIdx + 1 : 1,
            text: sourceItem.text,
            completed: sourceItem.completed,
            rolledOverLabel: rolledOver
              ? carryoverBadgeLabel(sourceItem.createdDate, sourceItem.activeDate)
              : null,
            left: liveBox.left,
            width: liveBox.width,
            initialY: Math.round(latestY - grabOffsetY)
          })
        }
        if (!dragging) return
        if (rafId === null) {
          rafId = requestAnimationFrame(tickDrag)
        }
      }

      const onUp = () => {
        const wasDragging = dragging
        cleanup()
        if (wasDragging) {
          suppressRowClickUntilRef.current = Date.now() + 240
        }
      }

      const onCancel = () => {
        const wasDragging = dragging
        cleanup()
        if (wasDragging) {
          setItems(snapshotBeforeDrag)
        }
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          suppressRowClickUntilRef.current = Date.now() + 240
          cleanup()
          setItems(snapshotBeforeDrag)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [editingId]
  )

  return {
    draggingTodo,
    listScrollRef,
    rowElsRef,
    dragGhostRef,
    suppressRowClickUntilRef,
    handleRowPointerDown
  }
}
