import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { PaneAgentKind, SplitDropZone, TerminalPaneModel } from '@shared/types'
import { api, isTauriRuntime } from '../../api'
import { baseName, formatPastedPath } from '../../utils'
import { pasteIntoPane } from '../terminalRuntime'
import { resolvePaneMoveZone } from '../splitTree'
import type { PaneRect } from '../TerminalPaneCard'

export function usePaneDrag({
  panes,
  activePaneId,
  zoomedPaneId,
  isMac,
  onFocusPane,
  onMoveOrSwapPane,
  onToast,
  stageRef,
  rects,
  leafIds
}: {
  panes: Record<string, TerminalPaneModel>
  activePaneId: string | null
  zoomedPaneId: string | null
  isMac: boolean
  onFocusPane: (paneId: string) => void
  onMoveOrSwapPane: (sourcePaneId: string, targetPaneId: string, zone: SplitDropZone) => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  stageRef: React.RefObject<HTMLDivElement | null>
  rects: Record<string, PaneRect>
  leafIds: string[]
}) {
  const [externalDropPaneId, setExternalDropPaneId] = useState<string | null>(null)
  const [paneDragSource, setPaneDragSource] = useState<{
    paneId: string
    label: string
    agentKind: PaneAgentKind
    initialX: number
    initialY: number
  } | null>(null)
  const [paneDropTarget, setPaneDropTarget] = useState<{
    paneId: string
    zone: SplitDropZone
  } | null>(null)
  const paneGhostRef = useRef<HTMLDivElement | null>(null)

  // Tauri 原生外部文件拖拽通道（物理像素换算逻辑坐标命中目标终端窗格）
  const latestDropState = useRef({
    rects,
    panes,
    leafCount: leafIds.length,
    zoomedPaneId,
    activePaneId,
    isMac,
    onFocusPane,
    onToast
  })
  latestDropState.current = {
    rects,
    panes,
    leafCount: leafIds.length,
    zoomedPaneId,
    activePaneId,
    isMac,
    onFocusPane,
    onToast
  }

  // 窗格 30px 顶栏拖拽：中心对调位置（Swap） + 四边重新停靠分屏（Re-dock），全程 GPU translate3d 直驱零卡顿
  const handleStartPaneHeaderDrag = useCallback(
    (sourcePaneId: string, startEvent: React.PointerEvent) => {
      if (latestDropState.current.leafCount < 2 || latestDropState.current.zoomedPaneId !== null) {
        return
      }
      const startX = startEvent.clientX
      const startY = startEvent.clientY
      let dragging = false
      let dragRafId: number | null = null
      let latestX = startX
      let latestY = startY
      let currentTarget: { paneId: string; zone: SplitDropZone } | null = null

      const computePaneTarget = (
        cx: number,
        cy: number
      ): { paneId: string; zone: SplitDropZone } | null => {
        const stage = stageRef.current
        if (!stage) return null
        const stageBox = stage.getBoundingClientRect()
        if (
          cx < stageBox.left ||
          cx > stageBox.right ||
          cy < stageBox.top ||
          cy > stageBox.bottom
        ) {
          return null
        }
        const relX = cx - stageBox.left
        const relY = cy - stageBox.top
        const currentRects = latestDropState.current.rects
        for (const [id, r] of Object.entries(currentRects)) {
          if (
            relX >= r.left &&
            relX <= r.left + r.width &&
            relY >= r.top &&
            relY <= r.top + r.height
          ) {
            if (id === sourcePaneId) return null
            const zone = resolvePaneMoveZone(
              {
                left: stageBox.left + r.left,
                top: stageBox.top + r.top,
                width: r.width,
                height: r.height
              },
              cx,
              cy
            )
            return { paneId: id, zone }
          }
        }
        return null
      }

      const cleanup = () => {
        if (dragRafId !== null) {
          cancelAnimationFrame(dragRafId)
          dragRafId = null
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setPaneDragSource(null)
        setPaneDropTarget(null)
      }

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!dragging && Math.hypot(latestX - startX, latestY - startY) > 6) {
          dragging = true
          const src = latestDropState.current.panes[sourcePaneId]
          const label = src?.customTitle || (src?.cwd ? baseName(src.cwd) : '终端窗格')
          setPaneDragSource({
            paneId: sourcePaneId,
            label,
            agentKind: src?.agentKind ?? 'shell',
            initialX: latestX,
            initialY: latestY
          })
        }
        if (dragging && dragRafId === null) {
          dragRafId = requestAnimationFrame(() => {
            dragRafId = null
            if (paneGhostRef.current) {
              paneGhostRef.current.style.transform = `translate3d(${latestX + 12}px, ${latestY + 12}px, 0)`
            }
            const nextTarget = computePaneTarget(latestX, latestY)
            const changed =
              (currentTarget?.paneId ?? null) !== (nextTarget?.paneId ?? null) ||
              (currentTarget?.zone ?? null) !== (nextTarget?.zone ?? null)
            currentTarget = nextTarget
            if (changed) {
              setPaneDropTarget(nextTarget)
            }
          })
        }
      }

      const onCancel = () => {
        cleanup()
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          cleanup()
        }
      }

      const onUp = () => {
        const dropped = dragging ? currentTarget : null
        cleanup()
        if (dropped && dropped.paneId !== sourcePaneId) {
          onMoveOrSwapPane(sourcePaneId, dropped.paneId, dropped.zone)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [onMoveOrSwapPane]
  )

  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    const hitTestPane = (physX: number, physY: number): string | null => {
      const stage = stageRef.current
      if (!stage) return null
      const dpr = window.devicePixelRatio || 1
      const clientX = physX / dpr
      const clientY = physY / dpr
      const stageBox = stage.getBoundingClientRect()
      if (
        clientX < stageBox.left ||
        clientX > stageBox.right ||
        clientY < stageBox.top ||
        clientY > stageBox.bottom
      ) {
        return null
      }
      const { zoomedPaneId: zoomed, rects: currentRects } = latestDropState.current
      if (zoomed) return zoomed
      const relX = clientX - stageBox.left
      const relY = clientY - stageBox.top
      for (const [id, r] of Object.entries(currentRects)) {
        if (
          relX >= r.left &&
          relX <= r.left + r.width &&
          relY >= r.top &&
          relY <= r.top + r.height
        ) {
          return id
        }
      }
      return null
    }

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (cancelled) return
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over') {
          setExternalDropPaneId(hitTestPane(payload.position.x, payload.position.y))
        } else if (payload.type === 'leave') {
          setExternalDropPaneId(null)
        } else if (payload.type === 'drop') {
          const targetId = hitTestPane(payload.position.x, payload.position.y)
          setExternalDropPaneId(null)
          if (targetId && payload.paths.length > 0) {
            const isMacNow = latestDropState.current.isMac
            latestDropState.current.onFocusPane(targetId)
            // 逐个路径走括号粘贴，使拖入的图片在 Claude Code / Codex 中成为附件而非普通文字
            let pasted = true
            for (const p of payload.paths) {
              pasted = pasteIntoPane(targetId, formatPastedPath(p, isMacNow)) && pasted
              pasteIntoPane(targetId, ' ')
            }
            if (!pasted) {
              const escaped = payload.paths.map((p) => formatPastedPath(p, isMacNow)).join(' ')
              void api.ptyWrite(targetId, `${escaped} `).catch((err) => {
                latestDropState.current.onToast('error', `写入文件路径失败：${String(err)}`)
              })
            }
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
      .catch(() => {})

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  return {
    externalDropPaneId,
    paneDragSource,
    paneDropTarget,
    paneGhostRef,
    handleStartPaneHeaderDrag
  }
}
