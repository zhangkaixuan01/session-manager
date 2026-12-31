export type ProviderId = 'claude' | 'codex' | 'gemini'

export interface InstalledProviders {
  claude: boolean
  codex: boolean
  gemini: boolean
}

export interface ProviderAvailability {
  installed: InstalledProviders
  versions?: Partial<Record<ProviderId, string>>
  visible: InstalledProviders
  /** 首次冷启动尚未收到后端 app_info 探测结果时为 true，避免首帧闪现未安装提示 */
  detecting?: boolean
}

/** 标题来源：custom=用户改名 / auto=CLI 自动生成 / firstMessage=首条消息 / dir=目录名 */
export type TitleSource = 'custom' | 'auto' | 'firstMessage' | 'dir'

export interface SessionMeta {
  providerId: ProviderId
  sessionId: string
  title: string | null
  /** 完整的自定义标题。title 仅用于显示，可能经过截断或折叠空白。 */
  editableTitle?: string
  /** 文件修订号，独立于对话的最后活动时间。 */
  contentRevision?: string
  titleSource: TitleSource
  summary: string | null
  projectDir: string | null
  /** 毫秒时间戳 */
  createdAt: number | null
  /** 毫秒时间戳 */
  lastActiveAt: number | null
  sourcePath: string
  resumeCommand: string
  /** Codex archived_sessions 中的会话 */
  archived: boolean
  /** 会话正在运行 */
  running: boolean
  /** 仅有近期文件活动等间接证据，远程恢复仍须避开该会话。 */
  possiblyRunning?: boolean
}

export interface PreviewMessage {
  role: 'user' | 'assistant'
  ts: number | null
  text: string
}

export interface PreviewRequest {
  revision?: string
  before?: number
  after?: number
  resume?: number
  keyword?: string
  latest?: boolean
}

export interface PreviewResult {
  page?: {
    start: number
    end: number
    total: number
    revision: string
    split: boolean
    continuations?: number[]
    continuesAfter?: boolean
    recovered?: boolean
    previousMatch?: number | null
    nextMatch?: number | null
  }
  warning?: string | null
  messages: PreviewMessage[]
  truncated: boolean
}

export interface RenameResult {
  ok: boolean
  error?: string
  warnings: string[]
  /** Codex 专用：state 数据库是否成功更新 */
  dbUpdated?: boolean
}

export interface DeleteResult {
  reason?: string
  confirmation?: string
  paths?: string[]
  ok: boolean
  error?: string
  /** 一并移入回收站的关联文件数（Claude sidecar / Codex 兄弟形态） */
  extraTrashed?: number
}

/** 跨 CLI 转换或同 CLI 分叉克隆结果 */
export interface ConvertResult {
  ok: boolean
  error?: string
  /** 目标 CLI 的 resume 命令（codex resume <id> / claude --resume <id>） */
  resumeCommand?: string
  newSessionId?: string
  newSourcePath?: string
  newTitle?: string
  projectDir?: string
  /** 副本落在哪一侧 */
  targetProvider?: ProviderId
  /** 转换提示（如丢弃的思考记录数） */
  warnings: string[]
}

export interface AppInfo {
  workspaceSaved?: boolean
  trial?: boolean
  installKind?: UpdateInstallKind
  /** 应用版本（package.json version） */
  version: string
  /** 运行平台：'windows' | 'macos' | 'linux' */
  os?: string
  /** 用户主目录 */
  homeDir?: string | null
  /** 本机已探测到的 CLI 可执行文件状态 */
  installedProviders?: InstalledProviders
  installedVersions?: Partial<Record<ProviderId, string>>
  /** Windows 系统 Build 号（用于 xterm ConPTY 重绘对齐） */
  windowsBuildNumber?: number | null
}

export type UpdateInstallKind =
  | 'windows-installer'
  | 'windows-portable'
  | 'macos-dmg'
  | 'browser-only'

/** 检查更新结果（GitHub Releases latest） */
export interface UpdateCheckResult {
  trial?: boolean
  currentVersion: string
  latestVersion: string | null
  hasUpdate: boolean
  /** Release 页面地址 */
  releaseUrl: string | null
  /** 更新说明（截断） */
  notes: string | null
  /** 当前运行形态对应的一键更新模式 */
  installKind?: UpdateInstallKind
  /** 请求失败时的错误信息（仓库不存在 / 网络不通） */
  error?: string
}

export type UpdateProgressEvent =
  | {
      stage: 'downloading'
      downloadedBytes: number
      totalBytes: number | null
      percent: number | null
    }
  | { stage: 'verifying' }
  | {
      stage: 'ready'
      installKind: UpdateInstallKind
      assetName: string
    }

export interface PreparedUpdateInfo {
  version: string
  installKind: UpdateInstallKind
  assetName: string
  sha256: string
}

/* ==================== 内置分屏终端类型 ==================== */

export type PtyLaunchKind = 'shell' | 'claude' | 'claude-worktree' | 'codex' | 'gemini'
export type PaneAgentKind = 'shell' | 'claude' | 'codex' | 'gemini'
export type PaneRuntimeStatus = 'idle' | 'working' | 'exited'
export type PaneAttentionKind = 'error' | 'needs-input' | 'done' | 'unverified' | null
/** 状态上报附带的明确信号：done = CLI 报告本轮结束；ack = 用户已在该终端输入；shell = 已退回外层交互式 Shell 提示符 */
export type PaneStatusSignal =
  | 'error' | 'done' | 'ack' | 'shell' | 'prompt' | 'resume' | 'cancelled' | 'recovered' | 'quiet'

export interface BoundSessionLiveState {
  boundSourcePath?: string | null
  cwd?: string | null
  paneId: string
  collapsed?: boolean
  status: PaneRuntimeStatus
  attention: PaneAttentionKind
}

export interface PtySpawnArgs {
  agentOnly?: boolean
  structured?: boolean
  forkSessionId?: string
  paneId: string
  cwd?: string | null
  launchKind: PtyLaunchKind
  resumeSessionId?: string | null
  worktreeName?: string | null
  cols: number
  rows: number
}

export interface PtySpawnResult {
  remoteGeneration?: string | null
  remotePrompts?: boolean
  paneId: string
  shellLabel: string
  effectiveCwd: string
  cwdFallback: boolean
  pid: number | null
  spawnedAtMs: number
}

export type AgentQuestion = {
  question: string
  options: { label: string; description?: string }[]
  multiSelect?: boolean
  custom?: boolean
}
export type AgentPrompt =
  | { kind: 'permission'; tool: string; cwd: string; details: string }
  | { kind: 'question'; questions: AgentQuestion[] }

export type AgentEvent =
  | { kind: 'ready'; sessionId: string }
  | { kind: 'start'; remote: boolean; text: string; turn: string }
  | { kind: 'error'; message: string }
  | { kind: 'prompt'; prompt: AgentPrompt; id: string }
  | { kind: 'resolve'; id: string }
  | { kind: 'end'; failed: boolean; cancelled?: boolean; body: string }

export type PtyEvent = { type: 'agent'; event: AgentEvent } | { type: 'output'; text: string } | { type: 'inputError'; message: string } | { type: 'exit'; code: number | null }

export interface PtyInspectResult {
  alive: boolean
  hasRunningChildren: boolean
  childNames: string[]
}

export interface DetectedSession {
  providerId: ProviderId
  sessionId: string
  sourcePath: string
  title: string | null
}

/** horizontal = 左右并排（向右拆分）；vertical = 上下叠放（向下拆分） */
export type SplitDirection = 'horizontal' | 'vertical'

export type SplitDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export type SplitLayoutNode =
  | { type: 'leaf'; paneId: string }
  | {
      type: 'split'
      id: string
      direction: SplitDirection
      ratio: number
      first: SplitLayoutNode
      second: SplitLayoutNode
    }

export interface TerminalPaneModel {
  /** 折叠只改变显示区域，保留分屏位置、进程和会话关联。 */
  collapsed?: boolean
  /** 选择的启动模式。飞书停用时本次运行会退回原生模式，保留下次联动偏好。 */
  preferStructured?: boolean
  structured?: boolean
  /** 保留已退出窗格的输出，但已删除的历史不可再用于自动续接。 */
  historyDeleted?: boolean
  forkSessionId?: string
  id: string
  cwd: string
  agentKind: PaneAgentKind
  launchKind: PtyLaunchKind
  /** 用户自定义或继承的会话名称；新建会话默认为 null，后续可随时修改 */
  customTitle: string | null
  /** 当前绑定的真实 CLI 会话信息（恢复或新建自动捕获后填充） */
  boundSessionId: string | null
  boundProviderId: ProviderId | null
  boundSourcePath: string | null
  worktreeName?: string | null
  shellLabel?: string
  detectionPaused?: boolean
  conversion?: {
    source: ProviderId
    target: ProviderId
    sessionId: string
    path: string | null
    cwd: string
    warnings: string[]
  }
  /** 当前窗格独立终端字号（默认 13.5，支持每个分屏独立 Ctrl+滚轮缩放） */
  fontSize?: number
  /** 冷启动恢复多窗格时的梯次错峰延迟毫秒数（焦点窗格与手动新建窗格均为 0） */
  bootDelayMs?: number
  status: PaneRuntimeStatus
  /** 待确认持续到实际恢复。后台结果区分已完成、出错和仅观察到空闲。 */
  attention?: PaneAttentionKind
  /** 非焦点窗格完成本轮输出后的未读提示 */
  unreadDone: boolean
  /** 仅新任务推进轮次，菜单导航和审批属于原任务。 */
  turnSeq?: number
  /** 当前轮次的执行结果，独立于前后台提醒及已读状态。 */
  turnOutcome?: 'done' | 'failed' | 'cancelled' | 'unknown'
  /** 已结算过「已完成」提醒的轮次序号 */
  settledDoneTurnSeq?: number
  /** 当前仍然被阻塞的轮次，恢复后释放。 */
  settledNeedsInputTurnSeq?: number
  /** 同轮先后出现的不同阻塞，重绘不递增。 */
  blockSeq?: number
  /** 前台收到的阻塞保留徽标，不重复通知系统。 */
  quietBlock?: boolean
  /** 当前轮次有尚未处理的结构化确认请求，期间终端的空闲信号不能结算任务。 */
  promptPending?: boolean
  /** 递增序号，用于原地重启终端实例 */
  incarnation: number
  createdAt: number
}

/* ==================== 左侧离线文档读写抽屉 ==================== */

export interface DocFilePayload {
  path: string
  content: string
  version: string
  mtimeMs: number | null
  sizeBytes: number
  readOnly: boolean
  readOnlyReason: string | null
  truncated: boolean
  lineEnding: 'crlf' | 'lf' | string
  hasBom?: boolean
}

export interface DocOpenRequest {
  path: string
  line?: number
  seq: number
}

export interface DocFileStat {
  exists: boolean
  version: string | null
  mtimeMs: number | null
  sizeBytes: number
}

export interface DocWorkspace {
  width?: number
  fontSize?: number
  docSplitRatio?: number
  activeTabId?: string
  tabs: Array<{
    id: string
    path: string | null
    unsavedDraft?: string | null
    baseVersion?: string | null
    kind?: string
  }>
  recentPaths?: string[]
}

export interface ProjectDocEntry {
  path: string
  relName: string
  sizeBytes: number
}

export interface TodoItem {
  id: string
  text: string
  /** 当前展示归属日期 YYYY-MM-DD（未完成项跨天自动顺延为今日；已完成项固定在完成当日） */
  activeDate: string
  /** 首次创建日期 YYYY-MM-DD */
  createdDate: string
  completed: boolean
  completedAt: number | null
  createdAt: number
  /** 用户手动拖拽调整后的排序权重（未拖拽时回退到 createdAt） */
  sortOrder?: number
}
