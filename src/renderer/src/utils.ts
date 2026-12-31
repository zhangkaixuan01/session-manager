import type {
  BoundSessionLiveState,
  ProviderAvailability,
  ProviderId,
  PtyLaunchKind,
  SessionMeta
} from '@shared/types'

export const ALL_PROVIDERS: readonly ProviderId[] = ['claude', 'codex', 'gemini'] as const

export function isProviderId(v: unknown): v is ProviderId {
  return v === 'claude' || v === 'codex' || v === 'gemini'
}

export function providerLabel(provider: ProviderId): string {
  switch (provider) {
    case 'claude':
      return 'Claude Code'
    case 'codex':
      return 'Codex'
    case 'gemini':
      return 'Gemini CLI'
  }
}

export function providerShortLabel(provider: ProviderId): string {
  switch (provider) {
    case 'claude':
      return 'Claude'
    case 'codex':
      return 'Codex'
    case 'gemini':
      return 'Gemini'
  }
}

export function providerToLaunchKind(provider: ProviderId): PtyLaunchKind {
  return provider
}

/** 计算某个源会话可转换的目标引擎列表（仅展示本机已安装的目标 CLI；若处于无 CLI 的纯预览环境则回退为可见引擎） */
export function conversionTargetsFor(
  source: ProviderId,
  availability: ProviderAvailability
): ProviderId[] {
  const anyInstalled =
    availability.installed.claude || availability.installed.codex || availability.installed.gemini
  return ALL_PROVIDERS.filter((p) => {
    if (p === source) return false
    return anyInstalled ? availability.installed[p] : availability.visible[p]
  })
}

export function isMacPlatform(osHint?: string): boolean {
  if (osHint) return osHint === 'macos' || osHint === 'darwin'
  if (typeof navigator !== 'undefined') {
    return /Mac|iPhone|iPad/i.test(navigator.userAgent)
  }
  return false
}

/** 详细时间：今天 HH:mm / 昨天 HH:mm / 今年 M月d日 / 往年 yyyy-M-d */
export function formatTime(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  const now = new Date()
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (ms >= todayStart) return `今天 ${hhmm}`
  if (ms >= todayStart - 86400000) return `昨天 ${hhmm}`
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** 紧凑相对时间，用于高密度侧边会话卡片 */
export function formatCompactTime(ms: number | null): string {
  if (ms === null) return '—'
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
  const d = new Date(ms)
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (ms >= todayStart) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (ms >= todayStart - 86_400_000) return '昨天'
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`
  return `${String(d.getFullYear()).slice(2)}/${d.getMonth() + 1}/${d.getDate()}`
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function sessionKey({ providerId, sessionId }: { providerId: string; sessionId: string }) {
  return providerId + ':' + sessionId.toLowerCase()
}

// A CLI binds to a logical session. A preview, export or body hit belongs
// to one physical history, even when different files share the same ID.
export function historyKey(s: Pick<SessionMeta, 'providerId' | 'sessionId' | 'sourcePath'>) {
  return sessionKey(s) + ':' + s.sourcePath
}

// A provider ID locks a single writer. Display state belongs to a particular file.
export function differentHistory(
  owner: { boundSourcePath?: string | null; cwd?: string | null },
  sourcePath?: string | null,
  projectDir?: string | null
) {
  if (owner.boundSourcePath && sourcePath) return owner.boundSourcePath !== sourcePath
  return Boolean(owner.cwd && projectDir && owner.cwd !== projectDir)
}

export function historyOwner(
  states: ReadonlyMap<string, BoundSessionLiveState> | undefined,
  s: Pick<SessionMeta, 'providerId' | 'sessionId' | 'sourcePath'> & { projectDir?: string | null }
) {
  const state = states?.get(sessionKey(s))
  return state && !differentHistory(state, s.sourcePath, s.projectDir) ? state : undefined
}

export function cleanDirectory(dir: string) {
  // Whitespace can be part of a real directory name. Never change its target.
  if (!dir.trim()) return ''
  if (/^[\\/]+$/.test(dir)) return dir[0]
  if (/^[a-z]:[\\/]+$/i.test(dir)) return dir.slice(0, 3)
  return dir.replace(/[\\/]+$/, '')
}

export const titleBytes = (value: string) => new TextEncoder().encode(value.trim()).length
export const TITLE_LIMIT = 512

export function baseName(dir: string): string {
  const t = dir.replace(/[\\/]+$/, '')
  if (t === '') return dir || '根目录'
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'))
  return i === -1 ? t : t.slice(i + 1)
}

/** 提取项目根目录路径：自动剥离尾部斜杠及 Claude Code `/.claude/worktrees/<name>` 子目录，使同项目的隔离分支终端归入同一项目组 */
export function projectRootFromCwd(dir: string | null | undefined): string {
  const raw = cleanDirectory(dir ?? '')
  const suffix = raw.search(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/i)
  return suffix < 0 ? raw : cleanDirectory(raw.slice(0, suffix + 1))
}

/** 跨平台项目路径归一化 Key：解决 Windows 盘符大小写、尾部斜杠及 `.claude/worktrees` 子目录导致同项目分散问题 */
export function normalizeProjectKey(dir: string | null | undefined, isMac = false): string {
  const raw = projectRootFromCwd(dir)
  if (raw === '') return ''
  const stripped = cleanDirectory(raw)
  if (stripped === '') return isMac ? '/' : raw
  if (isMac) {
    return stripped.replace(/\\/g, '/')
  }
  return stripped.replace(/\//g, '\\').toLowerCase()
}

/** 按平台 Shell 语法安全包裹字面量路径（防空格断裂与 $() 命令注入） */
export function escapeShellPath(filePath: string, isMac: boolean): string {
  if (isMac) {
    return `'${filePath.replace(/'/g, "'\\''")}'`
  }
  return `'${filePath.replace(/'/g, "''")}'`
}

// eslint-disable-next-line no-control-regex
const CONTROL_BYTE_RE = /[\u0000-\u001f\u007f]/
const POSIX_PASTE_UNSAFE_RE = /[ "'`$;&|<>(){}[\]*?!#\\]/
const WINDOWS_PASTE_UNSAFE_RE = /[ "'`$;&|<>(){}[\]*?!#^%]/

/**
 * 粘贴 / 拖入文件路径的格式：安全路径原样输出，让 Claude Code / Codex 通过括号粘贴识别为图片附件；
 * 含空格或元字符时 macOS 用反斜杠转义（Claude 只剥一层引号，`'\''` 会残留），Windows 用单引号。
 */
export function formatPastedPath(filePath: string, isMac: boolean): string {
  if (CONTROL_BYTE_RE.test(filePath)) return escapeShellPath(filePath, isMac)
  const unsafe = isMac ? POSIX_PASTE_UNSAFE_RE : WINDOWS_PASTE_UNSAFE_RE
  if (!unsafe.test(filePath)) return filePath
  if (isMac) return filePath.replace(/[^a-zA-Z0-9_./@:\-\u0080-\uffff]/g, '\\$&')
  return `'${filePath.replace(/'/g, "''")}'`
}

/** 统一保护中文输入法（IME）组合输入态，防止拼音回车选英文词误提交 */
export function isImeComposing(e: {
  nativeEvent?: KeyboardEvent
  isComposing?: boolean
  keyCode?: number
}): boolean {
  if (e.nativeEvent) {
    return e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
  }
  return Boolean(e.isComposing) || e.keyCode === 229
}

export interface ProjectGroup {
  key: string
  dir: string
  label: string
  count: number
  runningCount: number
  needsInputCount: number
  lastActive: number | null
  sessions: SessionMeta[]
}

export function groupByProject(
  sessions: SessionMeta[],
  isMac = false,
  boundStates?: ReadonlyMap<string, BoundSessionLiveState>
): ProjectGroup[] {
  const map = new Map<string, ProjectGroup>()
  for (const s of sessions) {
    // A worktree belongs to the project, but its activity must never retarget
    // the group's "new terminal" action to that worktree.
    const rawDir = projectRootFromCwd(s.projectDir)
    const key = normalizeProjectKey(s.projectDir, isMac)
    let g = map.get(key)
    if (!g) {
      g = {
        key,
        dir: rawDir,
        label: rawDir === '' ? '未记录目录' : baseName(rawDir),
        count: 0,
        runningCount: 0,
        needsInputCount: 0,
        lastActive: null,
        sessions: []
      }
      map.set(key, g)
    }
    g.count++
    const liveState = historyOwner(boundStates, s)
    if (liveState?.attention === 'needs-input') {
      g.needsInputCount++
    }
    if (s.running || Boolean(liveState)) {
      g.runningCount++
    }
    g.sessions.push(s)
    const t = s.lastActiveAt ?? s.createdAt
    if (t !== null && (g.lastActive === null || t > g.lastActive)) g.lastActive = t
  }
  return [...map.values()].sort((a, b) => {
    const aActive = a.needsInputCount > 0 || a.runningCount > 0
    const bActive = b.needsInputCount > 0 || b.runningCount > 0
    if (bActive !== aActive) {
      return bActive ? 1 : -1
    }
    return (b.lastActive ?? 0) - (a.lastActive ?? 0)
  })
}

/** 清理侧栏单行摘要中的原始 Markdown 标记、HTML 实体（如 &#x20;）、换行转义反斜杠与冗长裸链接噪音 */
export function cleanSummaryText(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (full, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    })
    .replace(/&#([0-9]{1,7});/g, (full, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    })
    .replace(/&(nbsp|lt|gt|amp|quot|apos);/gi, (full, name: string) => {
      switch (name.toLowerCase()) {
        case 'nbsp':
          return ' '
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'amp':
          return '&'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default:
          return full
      }
    })
    .replace(/\\(?=\s|$)/g, ' ')
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1')
    .replace(/[*_`~#>|]+/g, ' ')
    .replace(/https?:\/\/([^\s/)]+)[^\s)]*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 全维度检索：标题 + 摘要 + 项目路径 + sessionId */
export function filterSessions(sessions: SessionMeta[], keyword: string): SessionMeta[] {
  const q = keyword.trim().toLowerCase()
  if (q === '') return sessions
  return sessions.filter(
    (s) =>
      (s.title?.toLowerCase().includes(q) ?? false) ||
      (s.editableTitle?.toLowerCase().includes(q) ?? false) ||
      (s.summary?.toLowerCase().includes(q) ?? false) ||
      (s.projectDir?.toLowerCase().includes(q) ?? false) ||
      s.sessionId.toLowerCase().includes(q)
  )
}
