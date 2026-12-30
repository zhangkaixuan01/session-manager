import { sessionKey } from '../utils'
import { lazy, Suspense, memo, useMemo } from 'react'
import { createPortal } from 'react-dom'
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
import { LaunchpadView } from './LaunchpadView'
import type { PaneRect } from './TerminalPaneCard'
import { SplitSkeletonNode } from './stage/SplitSkeletonNode'
import { CollapsedPaneBar } from './stage/CollapsedPaneBar'
import { collectLeafIds, pruneMissingLeaves } from './splitTree'
import { useStageGeometry } from './stage/useStageGeometry'
import { usePaneDrag } from './stage/usePaneDrag'

const TerminalPaneCard = lazy(() =>
  import('./TerminalPaneCard').then((m) => ({ default: m.TerminalPaneCard }))
)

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
  attentionUnverifiedCount,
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
  onCollapsePane,
  onExpandAllPanes,
  onEqualize,
  onGroupByProject,
  hasScatteredProjects,
  onReportPaneRects,
  onSetSplitRatio,
  onMoveOrSwapPane,
  onClosePane,
  onRenamePane,
  onCreatePaneCopy,
  onConversionAction,
  onEditBinding,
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
  attentionUnverifiedCount: number
  attentionErrorCount: number
  onPickDirectory: () => void
  onSelectRecentDir: (dir: string) => void
  onLaunchFromEmpty: (kind: PtyLaunchKind, worktreeName?: string, linkedDir?: string) => void
  onFocusPane: (paneId: string) => void
  onFocusDirection: (dir: 'left' | 'right' | 'up' | 'down') => void
  onJumpAttention: () => void
  onAdjustFontSize: (paneId: string, delta: number | 'reset') => void
  onRestartPane: (paneId: string) => void
  onCwdChanged: (paneId: string, nextCwd: string) => void
  onSplitPane: (targetPaneId: string, direction: SplitDirection, kind: PtyLaunchKind) => void
  onToggleZoom: (paneId: string) => void
  onCollapsePane: (paneId: string) => void
  onExpandAllPanes: () => void
  onEqualize: () => void
  onGroupByProject: () => void
  hasScatteredProjects: boolean
  onReportPaneRects?: (rects: Record<string, PaneRect>) => void
  onSetSplitRatio: (splitId: string, ratio: number) => void
  onMoveOrSwapPane: (sourcePaneId: string, targetPaneId: string, zone: SplitDropZone) => void
  onClosePane: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null, localOnly?: boolean) => void
  onCreatePaneCopy: (
    pane: TerminalPaneModel,
    direction: SplitDirection,
    targetProvider: ProviderId
  ) => void
  onConversionAction: (pane: TerminalPaneModel, action: 'resume' | 'dismiss') => void
  onEditBinding: (paneId: string) => void
  onSessionAutoDetected: (
    paneId: string,
    detected: {
      incarnation: number
      providerId: ProviderId
      sessionId: string
      sourcePath: string | null
      title: string | null
    }
  ) => void
  onSpawnMeta: (
    paneId: string,
    meta: { cwd: string; shellLabel: string; cwdFallback: boolean; structured: boolean }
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
  // 只有分屏骨架参与折叠。终端保持原来的挂载顺序，关联、进程和输出都随原实例保留。
  const { paneList, leaves, visibleLayout } = useMemo(() => {
    const leaves = collectLeafIds(layout).map((id) => panes[id]).filter(Boolean)
    const visibleLayout = leaves.some((p) => p.collapsed)
      ? pruneMissingLeaves(layout, new Set(leaves.filter((p) => !p.collapsed).map((p) => p.id)))
      : layout
    const paneList = [...leaves].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    return { paneList, leaves, visibleLayout }
  }, [layout, panes])
  const { stageRef, rects, zoomedRect, leafIds, projectGroupBoxes, registerSlot } =
    useStageGeometry({ layout: visibleLayout, panes, zoomedPaneId, isMac, onReportPaneRects })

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

  const {
    externalDropPaneId,
    paneDragSource,
    paneDropTarget,
    paneGhostRef,
    handleStartPaneHeaderDrag
  } = usePaneDrag({
    panes,
    zoomedPaneId,
    isMac,
    onFocusPane,
    onMoveOrSwapPane,
    onToast,
    stageRef,
    leafIds
  })

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-col">
      <div
        ref={stageRef}
        data-terminal-stage=""
        className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {/* 1. 只为展开的窗格分配空间，全部折叠后可以直接新建会话。 */}
        {!visibleLayout ? (
          <div data-terminal-launchpad="" className="relative h-full w-full">
            <LaunchpadView
              allCollapsed={leaves.length > 0}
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
          <div
            style={{ visibility: zoomedPaneId ? 'hidden' : 'visible' }}
            className="h-full w-full bg-[var(--sm-surface)]"
          >
            <SplitSkeletonNode
              node={visibleLayout}
              onRegisterSlot={registerSlot}
              onSetSplitRatio={onSetSplitRatio}
            />
          </div>
        )}

        <>
          {/* 2. 扁平终端实例挂载层（key=pane.id 恒定不变，任何拆分/归拢/关闭/放大永不卸载 xterm） */}
          {paneList.map((pane) => {
            const isZoomed = zoomedPaneId === pane.id
            const visible = !pane.collapsed && (zoomedPaneId === null || isZoomed)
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
                  canZoom={leafIds.length > 1}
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
                  onCollapse={onCollapsePane}
                  onEqualize={onEqualize}
                  onGroupByProject={onGroupByProject}
                  onCloseConfirmed={onClosePane}
                  onRenamePane={onRenamePane}
                  onCreatePaneCopy={onCreatePaneCopy}
                  onConversionAction={onConversionAction}
                  onEditBinding={onEditBinding}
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
                className="pointer-events-none absolute z-20 rounded-md border opacity-55 transition-colors duration-150"
              />
            )
          })}

          {/* 4. 多开并发「注意力雷达」悬浮跳转胶囊：仅当存在后台待确认或未读完成窗格时浮现，平时 0 占用 */}
          {(attentionNeedsInputCount + attentionDoneCount + attentionUnverifiedCount + attentionErrorCount > 0) &&
            paneList.length > 1 && (
              <button
                type="button"
                onClick={onJumpAttention}
                title={`一键跳转到待处理终端 (${isMac ? '⌘⇧U / ⌥U' : 'Alt+U'})`}
                className={`absolute right-3 bottom-3 z-30 inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium shadow-sm transition-colors hover:border-current ${
                  attentionErrorCount > 0
                    ? 'border-[var(--sm-error)]/40 bg-[var(--sm-surface-elevated)] text-[var(--sm-error)]'
                    : attentionNeedsInputCount > 0 || attentionUnverifiedCount > 0
                      ? 'border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] text-[var(--sm-wait)]'
                      : 'border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] text-[var(--sm-ok)]'
                }`}
              >
                {attentionNeedsInputCount + attentionErrorCount + attentionUnverifiedCount > 0 ? (
                  <Bell className="h-3.5 w-3.5" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                <span>
                  {[
                    attentionNeedsInputCount && `${attentionNeedsInputCount} 待确认`,
                    attentionErrorCount && `${attentionErrorCount} 失败`,
                    attentionUnverifiedCount && `${attentionUnverifiedCount} 待核对`,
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
      </div>
      {leafIds.length < leaves.length && (
        <CollapsedPaneBar panes={leaves} onExpand={onFocusPane} onExpandAll={onExpandAllPanes} />
      )}
    </div>
  )
})
