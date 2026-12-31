import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager'
import type {
  AppInfo,
  ConvertResult,
  DeleteResult,
  DetectedSession,
  DocFilePayload,
  DocFileStat,
  DocWorkspace,
  PreparedUpdateInfo,
  PreviewResult,
  PreviewRequest,
  ProjectDocEntry,
  ProviderId,
  PtyEvent,
  PtyInspectResult,
  PtySpawnArgs,
  PtySpawnResult,
  RenameResult,
  SessionMeta,
  TodoItem,
  UpdateCheckResult,
  UpdateProgressEvent
} from '@shared/types'

let searchSequence = 0

export type ExitStatus = { revision: number; busy: boolean; uncertain: boolean }

type FileArgs = Pick<SessionMeta, 'providerId' | 'sourcePath' | 'sessionId' | 'contentRevision'>
export function historyFile(s: SessionMeta): FileArgs {
  const { providerId, sourcePath, sessionId, contentRevision } = s
  return { providerId, sourcePath, sessionId, contentRevision }
}

export function previewKey(s: SessionMeta | null) {
  return [
    'preview',
    s?.providerId,
    s?.sessionId,
    s?.sourcePath,
    s?.contentRevision ?? s?.lastActiveAt
  ]
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

async function inspectWithTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('检查终端状态超时')), 3000)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export const api = {
  listSessions: async (providerId: ProviderId, quick = false) => {
    type List = { pending?: boolean; sessions: SessionMeta[]; issues: { count: number; first: string | null } }
    const result = await invoke<List | SessionMeta[]>('list_sessions', { providerId, quick })
    if (Array.isArray(result)) return { pending: false, sessions: result, issues: { count: 0, first: null } }
    if (!result.sessions.length && result.issues.count)
      throw new Error(result.issues.first || '未能读取会话目录')
    return result
  },

  renameSession: (args: FileArgs & { sessionId: string; newTitle: string }) =>
    invoke<RenameResult>('rename_session', { args }),

  deleteSession: (args: FileArgs, confirmed?: string) =>
    invoke<DeleteResult>('delete_session', { args, confirmed }),

  previewSession: (args: FileArgs, page: PreviewRequest = {}, signal?: AbortSignal) => {
    if (signal?.aborted) return Promise.reject<PreviewResult>(signal.reason)
    const requestId = String(++searchSequence)
    const cancel = () => { void invoke('cancel_preview', { requestId }).catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    return invoke<PreviewResult>('preview_session', { args, page, requestId })
      .finally(() => signal?.removeEventListener('abort', cancel))
  },
  latestTurn: (args: FileArgs) => invoke<PreviewResult>('preview_session', { args, latestTurn: true }),

  exportSession: (args: FileArgs) => invoke<number | null>('export_session', { args }),

  searchSessionContents: (
    query: string,
    scope: 'sidebar' | 'palette',
    provider: ProviderId | 'all',
    signal: AbortSignal
  ) => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const requestId = String(++searchSequence)
    const cancel = () => {
      void invoke('cancel_session_search', { scope, requestId }).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    return invoke<{
      hits: Record<string, string>
      bySource?: Record<string, string>
      incomplete: number
      limited: boolean
    }>('search_session_contents', {
      query,
      scope,
      requestId,
      provider: provider === 'all' ? null : provider
    }).finally(() => signal.removeEventListener('abort', cancel))
  },

  convertSession: (
    args: FileArgs & { sessionId: string; targetProvider?: ProviderId; title?: string }
  ) => invoke<ConvertResult>('convert_session', { args }),

  pickDirectory: (initialDir?: string | null) =>
    invoke<string | null>('pick_directory', { initialDir: initialDir ?? null }),

  pickDocFiles: (initialDir?: string | null) =>
    invoke<string[]>('pick_doc_files', { initialDir: initialDir ?? null }),

  pickSaveDocFile: (initialDir?: string | null, suggestedName?: string | null) =>
    invoke<string | null>('pick_save_doc_file', {
      initialDir: initialDir ?? null,
      suggestedName: suggestedName ?? null
    }),

  readDocFile: (path: string) => invoke<DocFilePayload>('read_doc_file', { path }),

  statDocFile: (path: string, checkVersion = false) =>
    invoke<DocFileStat>('stat_doc_file', { path, checkVersion }),

  writeDocFile: (args: {
    path: string
    content: string
    lineEnding: string
    hasBom: boolean
    expectedVersion: string | null
    protectedPaths: string[]
    exportOnly?: boolean
  }) => invoke<DocFileStat>('write_doc_file', args),

  loadDocWorkspace: () => invoke<DocWorkspace | null>('load_doc_workspace'),
  saveDocWorkspace: (workspace: DocWorkspace) => invoke<void>('save_doc_workspace', { workspace }),

  listProjectDocs: (dir: string) => invoke<ProjectDocEntry[]>('list_project_docs', { dir }),

  resolveDocLinks: (cwd: string, candidates: string[]) =>
    invoke<Array<string | null>>('resolve_doc_links', { cwd, candidates }),

  revealDocInFolder: (path: string) => invoke<void>('reveal_doc_in_folder', { path }),

  loadTodos: () => invoke<TodoItem[] | null>('load_todos'),

  saveTodos: (items: TodoItem[]) => invoke<void>('save_todos', { items }),

  saveClipboardImage: () => invoke<string | null>('save_clipboard_image'),

  ptySpawn: (args: PtySpawnArgs, onEvent: (ev: PtyEvent) => void) => {
    const channel = new Channel<PtyEvent>(onEvent)
    return invoke<PtySpawnResult>('pty_spawn', { args, onEvent: channel })
  },

  ptyWrite: (paneId: string, data: string) => invoke<void>('pty_write', { paneId, data }),

  ptyResize: (paneId: string, cols: number, rows: number) =>
    invoke<void>('pty_resize', { paneId, cols, rows }),

  ptyKill: (paneId: string) => invoke<void>('pty_kill', { paneId }),

  ptyKillAll: () => invoke<void>('pty_kill_all'),

  ptySyncCwd: (paneId: string, cwd: string) => invoke<void>('pty_sync_cwd', { paneId, cwd }),

  ptyPollCwd: (paneId: string) => invoke<string | null>('pty_poll_cwd', { paneId }),

  ptyInspect: (paneId: string) =>
    inspectWithTimeout(invoke<PtyInspectResult>('pty_inspect', { paneId })),

  exitStatus: () => inspectWithTimeout(invoke<ExitStatus>('pty_exit_status')),
  beginExit: (revision: number, confirmed: boolean) =>
    invoke<boolean>('pty_begin_exit', { revision, confirmed }),
  cancelExit: () => invoke<number>('pty_cancel_exit'),

  ptyDetectSession: (paneId: string, claimedIds: string[]) =>
    invoke<DetectedSession | null>('pty_detect_session', { paneId, claimedIds }),

  resolveGitBranch: (cwd: string) => invoke<string | null>('resolve_git_branch', { cwd }),

  setTheme: (theme: 'light' | 'dark') => invoke<void>('set_theme', { theme }),

  setWindowAttention: (title: string, requestAttention: boolean) =>
    invoke<void>('set_window_attention', { title, requestAttention }),

  notifyDesktop: (args: { paneId: string; title: string; body: string }) =>
    invoke<void>('notify_desktop', { args }),

  /** 系统通知被点击（主窗口已由后端恢复并聚焦）；返回取消监听函数 */
  onNotificationActivated: (handler: (paneId: string) => void): Promise<() => void> =>
    listen<{ paneId: string }>('notification-activated', (ev) => handler(ev.payload.paneId)),

  checkUpdates: () => invoke<UpdateCheckResult>('check_updates'),

  prepareUpdate: (version: string, onProgress: (ev: UpdateProgressEvent) => void) => {
    const channel = new Channel<UpdateProgressEvent>(onProgress)
    return invoke<PreparedUpdateInfo>('prepare_update', { version, onProgress: channel })
  },

  applyUpdate: (version: string) => invoke<{ exiting: boolean }>('apply_update', { version }),

  openExternal: (url: string) => invoke<void>('open_external', { url }),

  openWebLink: (url: string) => invoke<void>('open_web_link', { url }),

  appInfo: () => invoke<AppInfo>('app_info'),
  markWorkspaceSaved: () => invoke<void>('mark_workspace_saved'),

  copyText: (text: string) => writeText(text),

  readClipboardText: async (): Promise<string> => {
    try {
      return await readText()
    } catch {
      return ''
    }
  }
}
