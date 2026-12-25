import { useCallback, useEffect, useRef, useState } from 'react'
import type { DocWorkspace } from '@shared/types'

const DEFAULT_WIDTH = 440
const MIN_WIDTH = 310
const DEFAULT_FONT_SIZE = 13
export const DEFAULT_DOC_SPLIT_RATIO = 0.5

export function useDocumentLayout({
  initialPersisted,
  isMac
}: {
  initialPersisted: DocWorkspace
  isMac: boolean
}) {
  const [width, setWidth] = useState<number>(() => {
    const w = initialPersisted.width
    return typeof w === 'number' && w >= MIN_WIDTH && w <= 960 ? w : DEFAULT_WIDTH
  })
  const [fontSize, setFontSize] = useState<number>(() => {
    const fs = initialPersisted.fontSize
    return typeof fs === 'number' && fs >= 11 && fs <= 20 ? fs : DEFAULT_FONT_SIZE
  })
  const [docSplitRatio, setDocSplitRatio] = useState<number>(() => {
    const r = initialPersisted.docSplitRatio
    return typeof r === 'number' && r >= 0.18 && r <= 0.82 ? r : DEFAULT_DOC_SPLIT_RATIO
  })
  const [draggingSplit, setDraggingSplit] = useState(false)

  const drawerRef = useRef<HTMLElement | null>(null)
  const docZoneRef = useRef<HTMLDivElement | null>(null)

  const activeDragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.()
    }
  }, [])

  const pointerInsideRef = useRef(false)

  // 右侧边框拖拽调宽（rAF 合并，顺滑不抖，含失焦/中断自动清理）
  const startResize = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      activeDragCleanupRef.current?.()
      const startX = e.clientX
      const startW = width
      let latestW = startW
      let rafId: number | null = null
      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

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
      }
      activeDragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.58))
        latestW = Math.max(MIN_WIDTH, Math.min(maxW, startW + (ev.clientX - startX)))
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            setWidth(latestW)
          })
        }
      }
      const onUp = () => {
        cleanup()
        setWidth(latestW)
      }
      const onCancel = () => {
        cleanup()
        setWidth(latestW)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
    },
    [width]
  )

  // 上方文件编辑区与下方每日待办区的上下分界拖拽调比（默认 50% / 50%，双击恢复对半）
  const startVerticalSplitResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const drawer = drawerRef.current
    if (!drawer) return
    activeDragCleanupRef.current?.()
    const box = drawer.getBoundingClientRect()
    const totalH = Math.max(1, box.height)
    const topOrigin = box.top
    setDraggingSplit(true)

    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'

    let rafId: number | null = null
    let latestY = e.clientY

    const clampRatio = (clientY: number) =>
      Math.max(0.18, Math.min(0.82, (clientY - topOrigin) / totalH))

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
      setDraggingSplit(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
    }
    activeDragCleanupRef.current = cleanup

    const onMove = (ev: PointerEvent) => {
      latestY = ev.clientY
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        setDocSplitRatio(clampRatio(latestY))
      })
    }
    const onUp = (ev: PointerEvent) => {
      cleanup()
      setDocSplitRatio(clampRatio(ev.clientY))
    }
    const onCancel = () => {
      cleanup()
      setDocSplitRatio(clampRatio(latestY))
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
  }, [])

  // Ctrl + 滚轮独立缩放上方文档编辑区字号
  useEffect(() => {
    const el = docZoneRef.current
    if (!el) return
    let wheelAccum = 0
    const onWheel = (ev: WheelEvent) => {
      if (!(isMac ? ev.metaKey : ev.ctrlKey)) return
      ev.preventDefault()
      ev.stopPropagation()
      if (ev.deltaY === 0) return
      if (Math.abs(ev.deltaY) >= 40) {
        wheelAccum = 0
        setFontSize((prev) => Math.max(11, Math.min(20, prev + (ev.deltaY < 0 ? 1 : -1))))
      } else {
        wheelAccum += ev.deltaY
        if (Math.abs(wheelAccum) >= 45) {
          const step = wheelAccum < 0 ? 1 : -1
          wheelAccum = 0
          setFontSize((prev) => Math.max(11, Math.min(20, prev + step)))
        }
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => el.removeEventListener('wheel', onWheel, { capture: true })
  }, [isMac])

  return {
    width,
    fontSize,
    docSplitRatio,
    setDocSplitRatio,
    draggingSplit,
    drawerRef,
    docZoneRef,
    activeDragCleanupRef,
    pointerInsideRef,
    startResize,
    startVerticalSplitResize
  }
}
