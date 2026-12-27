import { useCallback, useRef, useState } from 'react'
import { isTabDirty, type DocTab } from '../docWorkspace'

export function useTabDrag({
  setTabs,
  setActiveTabId,
  setOpenMenuPos,
  setTabCtxMenu,
  activeDragCleanupRef,
  tabsRef,
  focusTabEditor
}: {
  setTabs: React.Dispatch<React.SetStateAction<DocTab[]>>
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>
  setOpenMenuPos: React.Dispatch<React.SetStateAction<{ x: number; y: number } | null>>
  setTabCtxMenu: React.Dispatch<
    React.SetStateAction<{ tabId: string; x: number; y: number } | null>
  >
  activeDragCleanupRef: React.RefObject<(() => void) | null>
  tabsRef: React.RefObject<DocTab[]>
  focusTabEditor: (domKey: string, jumpToLine?: number) => void
}) {
  const [draggingTab, setDraggingTab] = useState<{
    domKey: string
    title: string
    dirty: boolean
    initialX: number
    initialY: number
  } | null>(null)

  const tabBarRef = useRef<HTMLDivElement | null>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const tabGhostRef = useRef<HTMLDivElement | null>(null)

  const suppressTabClickUntilRef = useRef<number>(0)

  // 标签按住拖动换位（支持单排与多排跨行实时重排，防抖动且 Esc 可随时撤销）
  const handleTabPointerDown = useCallback(
    (sourceTab: DocTab, startEv: React.PointerEvent<HTMLDivElement>) => {
      if (startEv.button !== 0 || activeDragCleanupRef.current) return
      if ((startEv.target as HTMLElement | null)?.closest('button')) return
      if (tabsRef.current.length < 2) return

      const startX = startEv.clientX
      const startY = startEv.clientY
      const sourceDomKey = sourceTab.domKey
      const pointerId = startEv.pointerId
      const order = new Map(tabsRef.current.map((t, i) => [t.domKey, i]))
      let dragging = false
      let rafId: number | null = null
      let latestX = startX
      let latestY = startY

      const reorderTowardPointer = (cx: number, cy: number) => {
        const barBox = tabBarRef.current?.getBoundingClientRect()
        if (!barBox || cy < barBox.top - 28 || cy > barBox.bottom + 28) return

        const selfEl = tabElsRef.current.get(sourceDomKey)
        if (selfEl) {
          const selfBox = selfEl.getBoundingClientRect()
          if (
            cx >= selfBox.left &&
            cx <= selfBox.right &&
            cy >= selfBox.top - 3 &&
            cy <= selfBox.bottom + 3
          ) {
            return
          }
        }

        const curr = tabsRef.current
        const otherBoxes: Array<{ domKey: string; box: DOMRect }> = []
        for (const t of curr) {
          if (t.domKey === sourceDomKey) continue
          const el = tabElsRef.current.get(t.domKey)
          if (el) otherBoxes.push({ domKey: t.domKey, box: el.getBoundingClientRect() })
        }
        if (otherBoxes.length === 0) return

        // 优先匹配指针当前所在标签行；跨行时匹配垂直距离最近的行
        let rowMatches = otherBoxes.filter(({ box }) => cy >= box.top - 4 && cy <= box.bottom + 4)
        if (rowMatches.length === 0) {
          let bestDist = Infinity
          let nearestRowMid = 0
          for (const { box } of otherBoxes) {
            const midY = (box.top + box.bottom) / 2
            const d = Math.abs(cy - midY)
            if (d < bestDist) {
              bestDist = d
              nearestRowMid = midY
            }
          }
          rowMatches = otherBoxes.filter(
            ({ box }) => Math.abs((box.top + box.bottom) / 2 - nearestRowMid) <= 14
          )
        }
        if (rowMatches.length === 0) return

        rowMatches.sort((a, b) => a.box.left - b.box.left)

        let anchorDomKey: string | null = null
        let placeAfter = false

        for (const item of rowMatches) {
          if (cx >= item.box.left - 2 && cx <= item.box.right + 2) {
            anchorDomKey = item.domKey
            placeAfter = cx >= item.box.left + item.box.width / 2
            break
          }
        }
        if (!anchorDomKey) {
          const first = rowMatches[0]!
          const last = rowMatches[rowMatches.length - 1]!
          if (cx < first.box.left) {
            anchorDomKey = first.domKey
            placeAfter = false
          } else if (cx > last.box.right) {
            anchorDomKey = last.domKey
            placeAfter = true
          }
        }
        if (!anchorDomKey) return

        setTabs((prev) => {
          const dragged = prev.find((t) => t.domKey === sourceDomKey)
          if (!dragged) return prev
          const without = prev.filter((t) => t.domKey !== sourceDomKey)
          const anchorIdx = without.findIndex((t) => t.domKey === anchorDomKey)
          if (anchorIdx === -1) return prev
          const insertIdx = placeAfter ? anchorIdx + 1 : anchorIdx
          const next = [...without.slice(0, insertIdx), dragged, ...without.slice(insertIdx)]
          if (next.every((t, i) => t.domKey === prev[i]?.domKey)) return prev
          return next
        })
      }

      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        if (activeDragCleanupRef.current === cleanup) {
          activeDragCleanupRef.current = null
        }
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setDraggingTab(null)
      }
      activeDragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        latestX = ev.clientX
        latestY = ev.clientY
        if (!dragging && Math.hypot(latestX - startX, latestY - startY) > 5) {
          dragging = true
          document.body.style.cursor = 'grabbing'
          document.body.style.userSelect = 'none'
          setOpenMenuPos(null)
          setTabCtxMenu(null)
          setActiveTabId(sourceTab.id)
          setDraggingTab({
            domKey: sourceDomKey,
            title: sourceTab.title,
            dirty: isTabDirty(sourceTab),
            initialX: latestX,
            initialY: latestY
          })
        }
        if (!dragging) return
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            if (tabGhostRef.current) {
              tabGhostRef.current.style.transform = `translate3d(${latestX + 10}px, ${latestY + 10}px, 0)`
            }
            reorderTowardPointer(latestX, latestY)
          })
        }
      }

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        if (dragging && (rafId !== null || ev.clientX !== latestX || ev.clientY !== latestY)) {
          reorderTowardPointer(ev.clientX, ev.clientY)
        }
        cleanup()
        if (dragging) {
          suppressTabClickUntilRef.current = Date.now() + 260
          focusTabEditor(sourceDomKey)
        }
      }

      const onCancel = (ev?: Event) => {
        if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return
        cleanup()
        if (!dragging) return
        // Roll back order only. Keep edits, saves and any tabs added or removed mid-drag.
        setTabs((prev) => {
          const restored = prev
            .filter((tab) => order.has(tab.domKey))
            .sort((a, b) => order.get(a.domKey)! - order.get(b.domKey)!)
          let i = 0
          return prev.map((tab) => (order.has(tab.domKey) ? restored[i++]! : tab))
        })
        suppressTabClickUntilRef.current = Date.now() + 260
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          onCancel()
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [focusTabEditor]
  )

  return {
    draggingTab,
    tabBarRef,
    tabElsRef,
    tabGhostRef,
    suppressTabClickUntilRef,
    handleTabPointerDown
  }
}
