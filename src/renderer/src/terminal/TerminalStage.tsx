import { sessionKey } from '../utils'
import {
  lazy,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { ArrowRightLeft, Bell, CheckCircle2 } from 'lucide-react'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  ProviderAvailability,
  ProviderId,
  PtyLaunchKind,
  SessionMeta,
  SplitDirection,
  SplitDropZone,
  SplitLayoutNode,
  TerminalPaneModel
} from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { baseName, formatPastedPath, normalizeProjectKey, projectRootFromCwd } from '../utils'
import { pasteIntoPane } from './terminalRuntime'
import {
  analyzeProjectSubtrees,
  collectLeafIds,
  computeProjectGroupBoxes,
  resolvePaneMoveZone
} from './splitTree'
import { LaunchpadView } from './LaunchpadView'
import type { PaneRect } from './TerminalPaneCard'
const TerminalPaneCard = lazy(() =>
  import('./TerminalPaneCard').then((m) => ({ default: m.TerminalPaneCard }))
)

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

export interface SessionDragState {
  session: SessionMeta
  clientX: number
  clientY: number
}

export interface HoveredPaneDropTarget {
  paneId: string | null
  zone: SplitDropZone
}

export const TerminalStage = memo(function TerminalStage({
  layout,
  panes,
  activePaneId,
  zoomedPaneId,
  flashingPaneId,
  focusPulse,
  selectedDir,
  recentDirs,
  availability,
  useDarkSurface,
  isMac,
  sessionDrag,
  hoveredDropTarget,
  attentionNeedsInputCount,
  attentionDoneCount,
  attentionErrorCount,
  onPickDirectory,
  onSelectRecentDir,
  onLaunchFromEmpty,
  onFocusPane,
  onFocusDirection,
  onJumpAttention,
  onAdjustFontSize,
  onRestartPane,
  onCwdChanged,
  onSplitPane,
  onToggleZoom,
  onEqualize,
  onGroupByProject,
  hasScatteredProjects,
  onReportPaneRects,
  onSetSplitRatio,
  onMoveOrSwapPane,
  onClosePane,
  onRenamePane,
  onConvertCrossEngine,
  onSessionAutoDetected,
  onSpawnMeta,
  onStatusChange,
  onOpenQuickPalette,
  onToggleSidebar,
  onOpenDocPath,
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
  availability: ProviderAvailability
  useDarkSurface: boolean
  isMac: boolean
  sessionDrag: SessionDragState | null
  hoveredDropTarget: HoveredPaneDropTarget | null
  attentionNeedsInputCount: number
  attentionDoneCount: number
  attentionErrorCount: number
  onPickDirectory: () => void
  onSelectRecentDir: (dir: string) => void
  onLaunchFromEmpty: (kind: PtyLaunchKind, worktreeName?: string) => void
  onFocusPane: (paneId: string) => void
  onFocusDirection: (dir: 'left' | 'right' | 'up' | 'down') => void
  onJumpAttention: () => void
  onAdjustFontSize: (paneId: string, delta: number | 'reset') => void
  onRestartPane: (paneId: string) => void
  onCwdChanged: (paneId: string, nextCwd: string) => void
  onSplitPane: (targetPaneId: string, direction: SplitDirection, kind: PtyLaunchKind) => void
  onToggleZoom: (paneId: string) => void
  onEqualize: () => void
  onGroupByProject: () => void
  hasScatteredProjects: boolean
  onReportPaneRects?: (rects: Record<string, PaneRect>) => void
  onSetSplitRatio: (splitId: string, ratio: number) => void
  onMoveOrSwapPane: (sourcePaneId: string, targetPaneId: string, zone: SplitDropZone) => void
  onClosePane: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null) => void
  onConvertCrossEngine: (
    pane: TerminalPaneModel,
    direction: SplitDirection,
    targetProvider: ProviderId
  ) => void
  onSessionAutoDetected: (
    paneId: string,
    detected: {
      incarnation: number
      providerId: ProviderId
      sessionId: string
      sourcePath: string
      title: string | null
    }
  ) => void
  onSpawnMeta: (
    paneId: string,
    meta: { cwd: string; shellLabel: string; cwdFallback: boolean }
  ) => void
  onStatusChange: (
    paneId: string,
    status: PaneRuntimeStatus,
    detectedAgent?: PaneAgentKind | null,
    needsInputHint?: boolean,
    signal?: PaneStatusSignal,
    turnSeq?: number
  ) => void
  onOpenQuickPalette: () => void
  onToggleSidebar: () => void
  onOpenDocPath?: (filePath: string, line?: number) => void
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
  // 按创建顺序稳定渲染 TerminalPaneCard，即使归拢/重排布局也绝不触发 DOM insertBefore，100% 保持 xterm WebGL 与焦点
  const paneList = useMemo(
    () =>
      Object.values(panes)
        .filter((p): p is TerminalPaneModel => Boolean(p) && leafIdSet.has(p.id))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    [leafIdSet, panes]
  )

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
  const allClaimedSessionIds = useMemo(
    () =>
      paneList
        .map((p) =>
          p.boundSessionId && p.boundProviderId && p.status !== 'exited'
            ? sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId })
            : null
        )
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    [paneList]
  )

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
            availability={availability}
            isMac={isMac}
            onPickDirectory={onPickDirectory}
            onSelectRecentDir={onSelectRecentDir}
            onLaunch={onLaunchFromEmpty}
          />
          {sessionDrag && hoveredDropTarget && hoveredDropTarget.paneId === null && (
            <div className="pointer-events-none absolute inset-4 rounded-2xl border-2 border-dashed border-sky-400/80 bg-sky-500/15 flex items-center justify-center">
              <span className="rounded-lg bg-[#12161f]/90 px-4 py-2 text-xs font-medium text-sky-200 shadow-lg">
                松手在此开启「
                {sessionDrag.session.title ?? sessionDrag.session.sessionId.slice(0, 8)}」
              </span>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* 1. 递归布局骨架层（0 额外留白、不浪费任何终端像素的一体化 1px 细线网格） */}
          <div className="h-full w-full bg-[var(--sm-surface)]">
            <SplitSkeletonNode
              node={layout}
              onRegisterSlot={registerSlot}
              onSetSplitRatio={onSetSplitRatio}
            />
          </div>

          {/* 2. 扁平终端实例挂载层（key=pane.id 恒定不变，任何拆分/归拢/关闭/放大永不卸载 xterm） */}
          {paneList.map((pane) => {
            const isZoomed = zoomedPaneId === pane.id
            const visible = zoomedPaneId === null || isZoomed
            const effectiveRect: PaneRect | null = isZoomed ? zoomedRect : (rects[pane.id] ?? null)
            const isPaneDropHere = Boolean(paneDragSource && paneDropTarget?.paneId === pane.id)
            const dropZone =
              sessionDrag && hoveredDropTarget?.paneId === pane.id
                ? hoveredDropTarget.zone
                : isPaneDropHere
                  ? paneDropTarget!.zone
                  : null
            const dropIsSwap = isPaneDropHere && paneDropTarget?.zone === 'center'

            return (
              <Suspense key={pane.id} fallback={null}>
                <TerminalPaneCard
                  key={pane.id}
                  pane={pane}
                  rect={effectiveRect}
                  visible={visible}
                  isFocused={activePaneId === pane.id}
                  isZoomed={isZoomed}
                  canZoom={paneList.length > 1}
                  hasScatteredProjects={hasScatteredProjects}
                  isFlashing={flashingPaneId === pane.id}
                  focusSeq={focusPulse?.paneId === pane.id ? focusPulse.seq : null}
                  fontSize={pane.fontSize ?? 13.5}
                  useDarkSurface={useDarkSurface}
                  isMac={isMac}
                  externalDropActive={externalDropPaneId === pane.id}
                  sessionDropZone={dropZone}
                  dropIsSwap={dropIsSwap}
                  isDraggingSelf={paneDragSource?.paneId === pane.id}
                  allClaimedSessionIds={allClaimedSessionIds}
                  availability={availability}
                  onFocus={onFocusPane}
                  onStartHeaderDrag={handleStartPaneHeaderDrag}
                  onFocusDirection={onFocusDirection}
                  onJumpAttention={onJumpAttention}
                  onAdjustFontSize={onAdjustFontSize}
                  onRestartPane={onRestartPane}
                  onCwdChanged={onCwdChanged}
                  onSplit={onSplitPane}
                  onToggleZoom={onToggleZoom}
                  onEqualize={onEqualize}
                  onGroupByProject={onGroupByProject}
                  onCloseConfirmed={onClosePane}
                  onRenamePane={onRenamePane}
                  onConvertCrossEngine={onConvertCrossEngine}
                  onSessionAutoDetected={onSessionAutoDetected}
                  onSpawnMeta={onSpawnMeta}
                  onStatusChange={onStatusChange}
                  onOpenQuickPalette={onOpenQuickPalette}
                  onToggleSidebar={onToggleSidebar}
                  onOpenDocPath={onOpenDocPath}
                  onToast={onToast}
                />
              </Suspense>
            )
          })}

          {/* 3. 零空间同项目外包边框叠层：仅在 >=2 个同项目终端相邻时沿组外圈绘制柔和彩色细框，不占 1px 布局空间 */}
          {projectGroupBoxes.map((box, idx) => {
            const hasFocused = activePaneId !== null && box.paneIds.includes(activePaneId)
            const borderColor = useDarkSurface
              ? hasFocused
                ? box.palette.darkActive
                : box.palette.darkIdle
              : hasFocused
                ? box.palette.lightActive
                : box.palette.lightIdle

            return (
              <div
                key={`${box.projectKey}:${idx}`}
                style={{
                  left: `${box.left + 1}px`,
                  top: `${box.top + 1}px`,
                  width: `${Math.max(0, box.width - 2)}px`,
                  height: `${Math.max(0, box.height - 2)}px`,
                  borderColor
                }}
                className="pointer-events-none absolute z-20 rounded-[7px] border-[2.5px] transition-colors duration-150"
              />
            )
          })}

          {/* 4. 多开并发「注意力雷达」悬浮跳转胶囊：仅当存在后台待确认或未读完成窗格时浮现，平时 0 占用 */}
          {(attentionNeedsInputCount > 0 || attentionDoneCount > 0 || attentionErrorCount > 0) &&
            paneList.length > 1 && (
              <button
                type="button"
                onClick={onJumpAttention}
                title={`一键跳转到待处理终端 (${isMac ? '⌘⇧U / ⌥U' : 'Alt+U'})`}
                className={`absolute right-3 bottom-3 z-30 inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-xs transition-all hover:-translate-y-0.5 ${
                  attentionErrorCount > 0
                    ? 'border-red-500/45 bg-[var(--sm-surface-elevated)] text-red-500'
                    : attentionNeedsInputCount > 0
                      ? 'border-amber-500/45 bg-[var(--sm-surface-elevated)]/95 text-amber-600 dark:text-amber-300'
                      : 'border-emerald-500/35 bg-[var(--sm-surface-elevated)]/95 text-emerald-600 dark:text-emerald-300'
                }`}
              >
                {attentionNeedsInputCount > 0 || attentionErrorCount > 0 ? (
                  <Bell className="h-3.5 w-3.5 animate-pulse" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                <span>
                  {[
                    attentionNeedsInputCount && `${attentionNeedsInputCount} 待确认`,
                    attentionErrorCount && `${attentionErrorCount} 失败`,
                    attentionDoneCount && `${attentionDoneCount} 已完成`
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span className="rounded bg-[var(--sm-inset)] px-1.5 py-px font-mono text-[10px] text-[var(--sm-muted)]">
                  {isMac ? '⌥U' : 'Alt+U'}
                </span>
              </button>
            )}

          {/* 5. 窗格拖拽互换/重排时的跟随胶囊（Portal + GPU translate3d 直驱） */}
          {paneDragSource &&
            createPortal(
              <div
                ref={paneGhostRef}
                style={{
                  left: 0,
                  top: 0,
                  transform: `translate3d(${paneDragSource.initialX + 12}px, ${paneDragSource.initialY + 12}px, 0)`,
                  willChange: 'transform'
                }}
                className="pointer-events-none fixed z-50 flex max-w-64 items-center gap-2 rounded-lg border border-amber-400/55 bg-[#12161f]/95 px-3 py-1.5 text-xs text-zinc-100 shadow-2xl"
              >
                <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span className="truncate font-medium">{paneDragSource.label}</span>
                <span className="shrink-0 text-[10px] text-zinc-400">
                  {paneDropTarget
                    ? paneDropTarget.zone === 'center'
                      ? '松手互换'
                      : '松手停靠'
                    : '拖至目标窗格'}
                </span>
              </div>,
              document.body
            )}
        </>
      )}
    </div>
  )
})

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
    const box = container.getBoundingClientRect()
    const span = Math.max(1, isHorizontal ? box.width : box.height)
    const origin = isHorizontal ? box.left : box.top
    setDragging(true)

    let rafId: number | null = null
    let latestCoord = isHorizontal ? e.clientX : e.clientY

    const onMove = (ev: PointerEvent) => {
      latestCoord = isHorizontal ? ev.clientX : ev.clientY
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        onRatioChange((latestCoord - origin) / span)
      })
    }
    const onUp = (ev: PointerEvent) => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      const finalCoord = isHorizontal ? ev.clientX : ev.clientY
      onRatioChange((finalCoord - origin) / span)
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
