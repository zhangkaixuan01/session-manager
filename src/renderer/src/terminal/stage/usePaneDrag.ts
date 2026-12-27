import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { PaneAgentKind, SplitDropZone, TerminalPaneModel } from '@shared/types'
import { api, isTauriRuntime } from '../../api'
import { baseName, formatPastedPath } from '../../utils'
import { pasteIntoPane } from '../terminalRuntime'
import { resolvePaneMoveZone } from '../splitTree'

// Geometry snapshots can include hidden panes while a compact tab strip,
// menu or dialog is above them. Only a visibly hit pane can receive a drop.
function paneAt(stage: HTMLElement | null, x: number, y: number) {
  const card = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-pane-card-id]')
  return card && stage?.contains(card) ? card : null
}

export function usePaneDrag({
  panes,
  zoomedPaneId,
  isMac,
  onFocusPane,
  onMoveOrSwapPane,
  onToast,
  stageRef,
  leafIds
}: {
  panes: Record<string, TerminalPaneModel>
  zoomedPaneId: string | null
  isMac: boolean
  onFocusPane: (paneId: string) => void
  onMoveOrSwapPane: (sourcePaneId: string, targetPaneId: string, zone: SplitDropZone) => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  stageRef: React.RefObject<HTMLDivElement | null>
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
  const cancelDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelDrag.current?.(), [])

  // Tauri 原生外部文件拖拽通道（物理像素换算逻辑坐标命中目标终端窗格）
  const latestDropState = useRef({
    panes,
    leafCount: leafIds.length,
    zoomedPaneId,
    isMac,
    onFocusPane,
    onToast
  })
  latestDropState.current = {
    panes,
    leafCount: leafIds.length,
    zoomedPaneId,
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
      if (cancelDrag.current) return
      const { pointerId } = startEvent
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
        if (latestDropState.current.zoomedPaneId !== null) return null
        const card = paneAt(stageRef.current, cx, cy)
        const paneId = card?.dataset.paneCardId
        if (!card || !paneId || paneId === sourcePaneId) return null
        return { paneId, zone: resolvePaneMoveZone(card.getBoundingClientRect(), cx, cy) }
      }

      const cleanup = () => {
        cancelDrag.current = null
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
        if (ev.pointerId !== pointerId) return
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

      const onCancel = (ev: Event) => {
        if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return
        cleanup()
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          cleanup()
        }
      }

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const dropped = dragging ? computePaneTarget(ev.clientX, ev.clientY) : null
        cleanup()
        if (dropped && dropped.paneId !== sourcePaneId) {
          onMoveOrSwapPane(sourcePaneId, dropped.paneId, dropped.zone)
        }
      }

      cancelDrag.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [onMoveOrSwapPane, stageRef]
  )

  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    const hitTestPane = (physX: number, physY: number): string | null => {
      const dpr = window.devicePixelRatio || 1
      const id = paneAt(stageRef.current, physX / dpr, physY / dpr)?.dataset.paneCardId
      const pane = id && latestDropState.current.panes[id]
      return pane && pane.status !== 'exited' ? pane.id : null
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
  }, [stageRef])

  return {
    externalDropPaneId,
    paneDragSource,
    paneDropTarget,
    paneGhostRef,
    handleStartPaneHeaderDrag
  }
}
