import type {
  BoundSessionLiveState,
  ProviderAvailability,
  PtyLaunchKind,
  ProviderId,
  SessionMeta
} from '@shared/types'

export type ProviderFilter = 'all' | ProviderId
export type DrawerViewMode = 'grouped' | 'timeline'

export interface DrawerSessionActions {
  onPreview: (s: SessionMeta) => void
  onPrefetchPreview?: (s: SessionMeta) => void
  onOpenTerminal: (s: SessionMeta) => void
  onConvertToSplit: (s: SessionMeta, targetProvider: ProviderId) => void
  onCopyResumeCommand: (s: SessionMeta) => void
  onRename: (s: SessionMeta) => void
  onDelete: (s: SessionMeta) => void
  onStartPointerDrag: (s: SessionMeta, e: React.PointerEvent) => void
  onNewTerminalInDir: (dir: string) => void
  onPickDirectory: () => void
  isPinned: (s: SessionMeta) => boolean
  onTogglePin: (s: SessionMeta) => void
}

export interface SessionDrawerProps {
  activeHistoryId: string | null
  collapsedTabs: React.ReactNode
  layoutButton: React.ReactNode
  collapsed: boolean
  onToggleCollapse: () => void
  allSessions: SessionMeta[]
  counts: { all: number; claude: number; codex: number; gemini: number }
  availability: ProviderAvailability
  loading: boolean
  scanNotes: { id: ProviderId; label: string; detail: string }[]
  retrySource: (id: ProviderId) => void
  refreshing: boolean
  onRefresh: () => void
  isDark: boolean
  onToggleTheme: () => void
  docDrawerOpen: boolean
  docDirtyCount: number
  onToggleDocDrawer: () => void
  onOpenQuickPalette: () => void
  onCreateTerminal: (kind: PtyLaunchKind, linkedDir?: string) => void
  onPickDirAndLaunch: () => void
  onSwitchDefaultDir: () => void
  onSelectRecentDir: (dir: string) => void
  selectedDir: string
  recentDirs: string[]
  version: string
  availableUpdateVersion?: string | null
  checkingUpdate: boolean
  onCheckUpdates: () => void
  onOpenFeishu: () => void
  feishuStatus: string | null
  desktopNotifyEnabled: boolean
  onToggleDesktopNotify: () => void
  onOpenAvailableUpdate?: () => void
  providerFilter: ProviderFilter
  onProviderFilterChange: (next: ProviderFilter) => void
  keyword: string
  onKeywordChange: (next: string) => void
  contentMatches?: Readonly<Record<string, string>>
  searchingContents?: boolean
  searchNote?: string
  previewingId: string | null
  boundSessionIds: ReadonlyMap<string, string>
  boundSessionStates?: ReadonlyMap<string, BoundSessionLiveState>
  isMac: boolean
  actions: DrawerSessionActions
  onVisibleListChange: (ordered: SessionMeta[]) => void
}
