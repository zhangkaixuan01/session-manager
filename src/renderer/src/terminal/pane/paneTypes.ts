import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  ProviderAvailability,
  ProviderId,
  PtyLaunchKind,
  SplitDirection,
  SplitDropZone,
  TerminalPaneModel
} from '@shared/types'

export interface PaneRect {
  left: number
  top: number
  width: number
  height: number
}

export interface TerminalPaneCardProps {
  pane: TerminalPaneModel
  rect: PaneRect | null
  visible: boolean
  isFocused: boolean
  isZoomed: boolean
  canZoom: boolean
  hasScatteredProjects: boolean
  isFlashing: boolean
  focusSeq: number | null
  fontSize: number
  useDarkSurface: boolean
  isMac: boolean
  externalDropActive: boolean
  sessionDropZone: SplitDropZone | null
  dropIsSwap?: boolean
  isDraggingSelf?: boolean
  allClaimedSessionIds: string[]
  availability: ProviderAvailability
  onFocus: (paneId: string) => void
  onStartHeaderDrag?: (paneId: string, e: React.PointerEvent) => void
  onFocusDirection: (dir: 'left' | 'right' | 'up' | 'down') => void
  onJumpAttention: () => void
  onAdjustFontSize: (paneId: string, delta: number | 'reset') => void
  onRestartPane: (paneId: string) => void
  onCwdChanged: (paneId: string, nextCwd: string) => void
  onSplit: (targetPaneId: string, direction: SplitDirection, launchKind: PtyLaunchKind) => void
  onToggleZoom: (paneId: string) => void
  onCollapse: (paneId: string) => void
  onEqualize: () => void
  onGroupByProject: () => void
  onCloseConfirmed: (paneId: string) => void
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
}

export type LivePaneRef = React.RefObject<
  TerminalPaneCardProps & {
    renaming: boolean
    searchOpen: boolean
    requestClosePane: () => Promise<void>
    startInlineRename: () => void
  }
>
