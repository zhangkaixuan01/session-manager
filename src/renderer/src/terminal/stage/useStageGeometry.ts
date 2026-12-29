import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SplitLayoutNode, TerminalPaneModel } from '@shared/types'
import { normalizeProjectKey, projectRootFromCwd } from '../../utils'
import { analyzeProjectSubtrees, computeProjectGroupBoxes } from '../projectLayout'
import { collectLeafIds } from '../splitTree'
import type { PaneRect } from '../TerminalPaneCard'

/** 清晰高辨识度的项目组边框色盘（亮/暗色独立校准对比度，既一眼区分项目组又不显廉价荧光） */
const PROJECT_GROUP_PALETTE = [
  // 1. 灰蓝 (Slate Blue)
  {
    darkIdle: 'rgba(96, 156, 248, 0.58)',
    darkActive: 'rgba(110, 168, 255, 0.88)',
    lightIdle: 'rgba(46, 112, 218, 0.56)',
    lightActive: 'rgba(37, 99, 212, 0.86)'
  },
  // 2. 青绿 (Sage Emerald)
  {
    darkIdle: 'rgba(64, 194, 148, 0.58)',
    darkActive: 'rgba(78, 210, 162, 0.88)',
    lightIdle: 'rgba(20, 154, 110, 0.56)',
    lightActive: 'rgba(15, 138, 96, 0.86)'
  },
  // 3. 琥珀 (Warm Amber)
  {
    darkIdle: 'rgba(232, 168, 76, 0.58)',
    darkActive: 'rgba(244, 182, 90, 0.88)',
    lightIdle: 'rgba(202, 128, 24, 0.58)',
    lightActive: 'rgba(188, 112, 14, 0.88)'
  },
  // 4. 雾紫 (Lavender Indigo)
  {
    darkIdle: 'rgba(166, 132, 244, 0.58)',
    darkActive: 'rgba(180, 148, 255, 0.88)',
    lightIdle: 'rgba(124, 84, 216, 0.56)',
    lightActive: 'rgba(112, 68, 208, 0.86)'
  },
  // 5. 雾青 (Cyan Teal)
  {
    darkIdle: 'rgba(68, 190, 212, 0.58)',
    darkActive: 'rgba(84, 208, 228, 0.88)',
    lightIdle: 'rgba(14, 144, 168, 0.56)',
    lightActive: 'rgba(10, 130, 154, 0.86)'
  },
  // 6. 陶粉 (Terracotta Rose)
  {
    darkIdle: 'rgba(228, 118, 108, 0.58)',
    darkActive: 'rgba(242, 132, 122, 0.88)',
    lightIdle: 'rgba(204, 78, 68, 0.56)',
    lightActive: 'rgba(192, 64, 54, 0.86)'
  }
] as const

function hashProjectKey(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function useStageGeometry({
  layout,
  panes,
  zoomedPaneId,
  isMac,
  onReportPaneRects
}: {
  layout: SplitLayoutNode | null
  panes: Record<string, TerminalPaneModel>
  zoomedPaneId: string | null
  isMac: boolean
  onReportPaneRects: ((rects: Record<string, PaneRect>) => void) | undefined
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const slotElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const roRef = useRef<ResizeObserver | null>(null)
  const [rects, setRects] = useState<Record<string, PaneRect>>({})
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })

  const zoomedRect = useMemo<PaneRect>(
    () => ({
      left: 0,
      top: 0,
      width: Math.max(0, stageSize.width),
      height: Math.max(0, stageSize.height)
    }),
    [stageSize.width, stageSize.height]
  )
  const leafIds = useMemo(() => collectLeafIds(layout), [layout])
  const leafIdSet = useMemo(() => new Set(leafIds), [leafIds])

  const projectGroupBoxes = useMemo(() => {
    if (!layout || zoomedPaneId !== null || leafIds.length <= 1) return []
    const getProj = (paneId: string) => {
      const rawDir = panes[paneId]?.cwd ?? ''
      return {
        key: normalizeProjectKey(rawDir, isMac),
        dir: projectRootFromCwd(rawDir)
      }
    }
    const infoMap = analyzeProjectSubtrees(layout, getProj)
    const boxes = computeProjectGroupBoxes(layout, infoMap, rects)

    // 确定性哈希分配色盘，并在同屏多项目组间自动线性探查避碰，保证相邻项目组边框颜色必定不同
    const usedSlots = new Set<number>()
    const colorByKey = new Map<string, (typeof PROJECT_GROUP_PALETTE)[number]>()
    for (const box of boxes) {
      if (colorByKey.has(box.projectKey)) continue
      let slot = hashProjectKey(box.projectKey) % PROJECT_GROUP_PALETTE.length
      for (let step = 0; step < PROJECT_GROUP_PALETTE.length; step++) {
        const candidate = (slot + step) % PROJECT_GROUP_PALETTE.length
        if (!usedSlots.has(candidate)) {
          slot = candidate
          usedSlots.add(candidate)
          break
        }
      }
      colorByKey.set(box.projectKey, PROJECT_GROUP_PALETTE[slot])
    }

    return boxes.map((box) => ({
      ...box,
      palette: colorByKey.get(box.projectKey) ?? PROJECT_GROUP_PALETTE[0]
    }))
  }, [layout, zoomedPaneId, leafIds.length, panes, isMac, rects])

  const measureSlots = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    const stageBox = stage.getBoundingClientRect()
    const nextW = Math.round(stageBox.width)
    const nextH = Math.round(stageBox.height)
    setStageSize((prev) =>
      prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
    )

    const next: Record<string, PaneRect> = {}
    for (const [paneId, el] of slotElsRef.current.entries()) {
      const box = el.getBoundingClientRect()
      // 按边界取整，避免多层分屏缩放后相邻窗格覆盖分隔线或多出空隙。
      const left = Math.round(box.left - stageBox.left)
      const top = Math.round(box.top - stageBox.top)
      next[paneId] = {
        left,
        top,
        width: Math.max(0, Math.round(box.right - stageBox.left) - left),
        height: Math.max(0, Math.round(box.bottom - stageBox.top) - top)
      }
    }
    setRects((prev) => {
      const prevKeys = Object.keys(prev)
      const nextKeys = Object.keys(next)
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((k) => {
          const a = prev[k]
          const b = next[k]
          return (
            Boolean(a) &&
            a.left === b.left &&
            a.top === b.top &&
            a.width === b.width &&
            a.height === b.height
          )
        })
      ) {
        return prev
      }
      return next
    })
  }, [])

  useEffect(() => {
    onReportPaneRects?.(rects)
  }, [rects, onReportPaneRects])

  useLayoutEffect(() => {
    measureSlots()
  }, [layout, zoomedPaneId, measureSlots])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const ro = new ResizeObserver(() => {
      measureSlots()
    })
    roRef.current = ro
    ro.observe(stage)
    for (const el of slotElsRef.current.values()) {
      ro.observe(el)
    }
    return () => {
      ro.disconnect()
      if (roRef.current === ro) {
        roRef.current = null
      }
    }
  }, [layout, measureSlots])

  const registerSlot = useCallback(
    (paneId: string, el: HTMLDivElement | null) => {
      const prevEl = slotElsRef.current.get(paneId)
      if (prevEl && prevEl !== el) {
        roRef.current?.unobserve(prevEl)
      }
      if (el) {
        slotElsRef.current.set(paneId, el)
        roRef.current?.observe(el)
      } else {
        slotElsRef.current.delete(paneId)
      }
      measureSlots()
    },
    [measureSlots]
  )
  return { stageRef, rects, zoomedRect, leafIds, leafIdSet, projectGroupBoxes, registerSlot }
}
