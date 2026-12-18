import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitDropZone,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { escapeShellPath } from '../utils'
import { collectLeafIds } from './splitTree'
import { LaunchpadView } from './LaunchpadView'
import { TerminalPaneCard, type PaneRect } from './TerminalPaneCard'

export interface SessionDragState {
  session: SessionMeta
  clientX: number
  clientY: number
}

export interface HoveredPaneDropTarget {
  paneId: string | null
  zone: SplitDropZone
}

export function TerminalStage({
  layout,
  panes,
  activePaneId,
  zoomedPaneId,
  flashingPaneId,
  focusPulse,
  selectedDir,
  recentDirs,
  useDarkSurface,
  isMac,
  sessionDrag,
  hoveredDropTarget,
  onPickDirectory,
  onSelectRecentDir,
  onLaunchFromEmpty,
  onFocusPane,
  onSplitPane,
  onToggleZoom,
  onEqualize,
  onSetSplitRatio,
  onClosePane,
  onRenamePane,
  onConvertCrossEngine,
  onSessionAutoDetected,
  onSpawnMeta,
  onStatusChange,
  onOpenQuickPalette,
  onToggleSidebar,
  onToast
}: {
  layout: SplitLayoutNode | null
  panes: Record<string, TerminalPaneModel>
  activePaneId: string | null
  zoomedPaneId: string | null
  flashingPaneId: string | null
  focusPulse: { paneId: string; seq: number } | null
  selectedDir: string
  recentDirs: string[]
  useDarkSurface: boolean
  isMac: boolean
  sessionDrag: SessionDragState | null
  hoveredDropTarget: HoveredPaneDropTarget | null
  onPickDirectory: () => void
  onSelectRecentDir: (dir: string) => void
  onLaunchFromEmpty: (kind: PtyLaunchKind, worktreeName?: string) => void
  onFocusPane: (paneId: string) => void
  onSplitPane: (targetPaneId: string, direction: SplitDirection, kind: PtyLaunchKind) => void
  onToggleZoom: (paneId: string) => void
  onEqualize: () => void
  onSetSplitRatio: (splitId: string, ratio: number) => void
  onClosePane: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null) => void
  onConvertCrossEngine: (pane: TerminalPaneModel, direction: SplitDirection) => void
  onSessionAutoDetected: (
    paneId: string,
    detected: { providerId: 'claude' | 'codex'; sessionId: string; sourcePath: string }
  ) => void
  onSpawnMeta: (paneId: string, meta: { cwd: string; shellLabel: string; cwdFallback: boolean }) => void
  onStatusChange: (
    paneId: string,
    status: PaneRuntimeStatus,
    detectedAgent?: PaneAgentKind | null
  ) => void
  onOpenQuickPalette: () => void
  onToggleSidebar: () => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const slotElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const roRef = useRef<ResizeObserver | null>(null)
  const [rects, setRects] = useState<Record<string, PaneRect>>({})
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })
  const [externalDropPaneId, setExternalDropPaneId] = useState<string | null>(null)

  const leafIds = useMemo(() => collectLeafIds(layout), [layout])
  const paneList = useMemo(
    () => leafIds.map((id) => panes[id]).filter((p): p is TerminalPaneModel => Boolean(p)),
    [leafIds, panes]
  )
  const allClaimedSessionIds = useMemo(
    () =>
      paneList
        .map((p) => p.boundSessionId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    [paneList]
  )

  const measureSlots = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    const stageBox = stage.getBoundingClientRect()
    const nextW = Math.round(stageBox.width)
    const nextH = Math.round(stageBox.height)
    setStageSize((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }))

    const next: Record<string, PaneRect> = {}
    for (const [paneId, el] of slotElsRef.current.entries()) {
      const box = el.getBoundingClientRect()
      next[paneId] = {
        left: Math.round(box.left - stageBox.left),
        top: Math.round(box.top - stageBox.top),
        width: Math.max(0, Math.round(box.width)),
        height: Math.max(0, Math.round(box.height))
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

  // Tauri 原生外部文件拖拽通道（物理像素换算逻辑坐标命中目标终端窗格）
  const latestDropState = useRef({
    rects,
    zoomedPaneId,
    activePaneId,
    isMac,
    onFocusPane,
    onToast
  })
  latestDropState.current = { rects, zoomedPaneId, activePaneId, isMac, onFocusPane, onToast }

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
        if (relX >= r.left && relX <= r.left + r.width && relY >= r.top && relY <= r.top + r.height) {
          return id
        }
      }
      return null
    }

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (cancelled) return
        const payload = event.payload
        if (payload.type === 'over') {
          setExternalDropPaneId(hitTestPane(payload.position.x, payload.position.y))
        } else if (payload.type === 'leave') {
          setExternalDropPaneId(null)
        } else if (payload.type === 'drop') {
          const targetId = hitTestPane(payload.position.x, payload.position.y)
          setExternalDropPaneId(null)
          if (targetId && payload.paths.length > 0) {
            const escaped = payload.paths
              .map((p) => escapeShellPath(p, latestDropState.current.isMac))
              .join(' ')
            latestDropState.current.onFocusPane(targetId)
            void api.ptyWrite(targetId, `${escaped} `).catch((err) => {
              latestDropState.current.onToast('error', `写入文件路径失败：${String(err)}`)
            })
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

  return (
    <div
      ref={stageRef}
      data-terminal-stage=""
      className="relative h-full w-full min-h-0 min-w-0 overflow-hidden"
    >
      {!layout || paneList.length === 0 ? (
        <div className="relative h-full w-full">
          <LaunchpadView
            selectedDir={selectedDir}
            recentDirs={recentDirs}
            isMac={isMac}
            onPickDirectory={onPickDirectory}
            onSelectRecentDir={onSelectRecentDir}
            onLaunch={onLaunchFromEmpty}
          />
          {sessionDrag && hoveredDropTarget && hoveredDropTarget.paneId === null && (
            <div className="pointer-events-none absolute inset-4 rounded-2xl border-2 border-dashed border-sky-400/80 bg-sky-500/15 flex items-center justify-center">
              <span className="rounded-lg bg-[#12161f]/90 px-4 py-2 text-xs font-medium text-sky-200 shadow-lg">
                松手在此开启「{sessionDrag.session.title ?? sessionDrag.session.sessionId.slice(0, 8)}」
              </span>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* 1. 递归布局骨架层（无边距一体化工作台网格 + 1px 建筑级细分割线） */}
          <div className="h-full w-full bg-[var(--sm-surface)]">
            <SplitSkeletonNode
              node={layout}
              onRegisterSlot={registerSlot}
              onSetSplitRatio={onSetSplitRatio}
            />
          </div>

          {/* 2. 扁平终端实例挂载层（key=pane.id 恒定不变，任何拆分/关闭/放大永不卸载 xterm） */}
          {paneList.map((pane) => {
            const isZoomed = zoomedPaneId === pane.id
            const visible = zoomedPaneId === null || isZoomed
            const effectiveRect: PaneRect | null = isZoomed
              ? {
                  left: 0,
                  top: 0,
                  width: Math.max(0, stageSize.width),
                  height: Math.max(0, stageSize.height)
                }
              : (rects[pane.id] ?? null)
            const dropZone =
              sessionDrag && hoveredDropTarget?.paneId === pane.id
                ? hoveredDropTarget.zone
                : null

            return (
              <TerminalPaneCard
                key={pane.id}
                pane={pane}
                rect={effectiveRect}
                visible={visible}
                isFocused={activePaneId === pane.id}
                isZoomed={isZoomed}
                canZoom={paneList.length > 1}
                isFlashing={flashingPaneId === pane.id}
                focusSeq={focusPulse?.paneId === pane.id ? focusPulse.seq : null}
                useDarkSurface={useDarkSurface}
                isMac={isMac}
                externalDropActive={externalDropPaneId === pane.id}
                sessionDropZone={dropZone}
                allClaimedSessionIds={allClaimedSessionIds}
                onFocus={onFocusPane}
                onSplit={onSplitPane}
                onToggleZoom={onToggleZoom}
                onEqualize={onEqualize}
                onCloseConfirmed={onClosePane}
                onRenamePane={onRenamePane}
                onConvertCrossEngine={onConvertCrossEngine}
                onSessionAutoDetected={onSessionAutoDetected}
                onSpawnMeta={onSpawnMeta}
                onStatusChange={onStatusChange}
                onOpenQuickPalette={onOpenQuickPalette}
                onToggleSidebar={onToggleSidebar}
                onToast={onToast}
              />
            )
          })}
        </>
      )}
    </div>
  )
}

function SplitSkeletonNode({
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

      {/* Bento 6px 呼吸间距 + 12px 宽抓取热区分隔条（双击 50:50 均分） */}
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
    setDragging(true)

    const onMove = (ev: PointerEvent) => {
      const box = container.getBoundingClientRect()
      const next = isHorizontal
        ? (ev.clientX - box.left) / Math.max(1, box.width)
        : (ev.clientY - box.top) / Math.max(1, box.height)
      onRatioChange(next)
    }
    const onUp = () => {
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
