import type { PaneAgentKind, PaneRuntimeStatus } from '@shared/types'

const CLAUDE_IDLE = '\u2733' // ✳
const GEMINI_READY = '\u25c7' // ◇  Ready (folder)
const GEMINI_WORKING = '\u2726' // ✦  Thinking... (folder)
const GEMINI_HOURGLASS = '\u23f3' // ⏳ Working... (folder)
const GEMINI_SILENT_WORKING = '\u23f2' // ⏲ Silent working (Gemini CLI)
const GEMINI_ACTION = '\u270b' // ✋ Action Required (folder)

// 路径边界安全的整词匹配，避免 `D:\codes\claude-demo` / `v0_4_0_gemini_cli` 等目录名把普通 Shell 误标为 Agent 窗格
const CLAUDE_TOKEN_RE = /(?:^|[^\w./\\-])claude(?:\.(?:exe|cmd|bat|ps1))?(?![\w./\\-])/i
const CODEX_TOKEN_RE = /(?:^|[^\w./\\-])codex(?:\.(?:exe|cmd|bat|ps1))?(?![\w./\\-])/i
const GEMINI_TOKEN_RE = /(?:^|[^\w./\\-])gemini(?:\.(?:exe|cmd|bat|ps1))?(?![\w./\\-])/i
const TITLE_ACTION_REQUIRED_RE = /\baction required\b/i
const TITLE_WORKING_WORD_RE = /\b(?:working|thinking|running)\b/i
const TITLE_IDLE_WORD_RE = /\b(?:ready|idle|done)\b/i

function hasSpinnerGlyph(title: string): boolean {
  for (const ch of title) {
    const code = ch.codePointAt(0)
    if (code === undefined) continue
    // Braille spinner range (\u2800-\u28ff) & Claude 2.1+ quarter-circle range (\u25d0-\u25d3)
    if ((code >= 0x2800 && code <= 0x28ff) || (code >= 0x25d0 && code <= 0x25d3)) {
      return true
    }
  }
  return false
}

export function classifyTerminalTitle(rawTitle: string): {
  status: PaneRuntimeStatus | null
  detectedAgent: PaneAgentKind | null
  forceNeedsInput?: boolean
} {
  const title = rawTitle.trim()
  if (!title) return { status: null, detectedAgent: null }

  const mentionsClaude = CLAUDE_TOKEN_RE.test(title) || title.startsWith(CLAUDE_IDLE)
  const mentionsCodex = CODEX_TOKEN_RE.test(title)
  const mentionsGemini =
    GEMINI_TOKEN_RE.test(title) ||
    title.startsWith(GEMINI_READY) ||
    title.startsWith(GEMINI_WORKING) ||
    title.startsWith(GEMINI_HOURGLASS) ||
    title.startsWith(GEMINI_SILENT_WORKING) ||
    title.startsWith(GEMINI_ACTION)
  const detectedAgent: PaneAgentKind | null = mentionsClaude
    ? 'claude'
    : mentionsCodex
      ? 'codex'
      : mentionsGemini
        ? 'gemini'
        : null

  if (
    title.startsWith(GEMINI_ACTION) ||
    (detectedAgent !== null && TITLE_ACTION_REQUIRED_RE.test(title))
  ) {
    return {
      status: 'idle',
      detectedAgent: detectedAgent ?? 'gemini',
      forceNeedsInput: true
    }
  }
  if (title === CLAUDE_IDLE || title.startsWith(`${CLAUDE_IDLE} `) || title.startsWith('* ')) {
    return { status: 'idle', detectedAgent: detectedAgent ?? 'claude' }
  }
  if (title.startsWith(GEMINI_READY)) {
    return { status: 'idle', detectedAgent: 'gemini' }
  }
  if (
    title.startsWith(GEMINI_WORKING) ||
    title.startsWith(GEMINI_HOURGLASS) ||
    title.startsWith(GEMINI_SILENT_WORKING) ||
    hasSpinnerGlyph(title) ||
    title.startsWith('. ') ||
    (detectedAgent !== null && TITLE_WORKING_WORD_RE.test(title))
  ) {
    return { status: 'working', detectedAgent }
  }
  if (detectedAgent !== null && TITLE_IDLE_WORD_RE.test(title)) {
    return { status: 'idle', detectedAgent }
  }
  return { status: null, detectedAgent }
}

// eslint-disable-next-line no-control-regex
const CSI_CURSOR_JUMP_RE = /\x1b\[\d*(?:;\d*)?[Hf]/g
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;:?<>=!]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|[@-Z\\-_])/g

/**
 * 将输出块剥离 ANSI 转义后追加到可见文本尾缓冲（CSI 光标行跳转先折算为换行），
 * 避免 24-bit 彩色状态栏（单行可达 500+ 转义字符）把审批提示挤出检测窗口。
 */
export function appendVisibleOutputTail(prevTail: string, chunk: string, maxChars = 600): string {
  if (!chunk) return prevTail
  const visible = chunk.replace(CSI_CURSOR_JUMP_RE, '\n').replace(ANSI_ESCAPE_RE, '')
  if (!visible) return prevTail
  return (prevTail + visible).slice(-maxChars)
}

export type ProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'

export interface ProgramStatusReport {
  state: ProgramStatusState
  kind?: 'permission' | 'question' | 'auth'
  agent?: PaneAgentKind
}

const PROGRAM_STATUS_STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear'])
const PROGRAM_STATUS_KINDS = new Set(['permission', 'question', 'auth'])

/**
 * 解析 OSC 7501（Program Status Protocol）报文体：`state=working:app=codex:...`。
 * 只关心根记录（无 `id=`）；子代理记录、探针 `?` 与畸形报文一律忽略。
 */
export function parseProgramStatus(body: string): ProgramStatusReport | null {
  if (body.length > 4096) return null
  const trimmed = body.trim()
  if (!trimmed || trimmed === '?') return null
  const pairs = new Map<string, string>()
  for (const pair of trimmed.split(':')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    pairs.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
  if (pairs.has('id')) return null
  const state = pairs.get('state')
  if (!state || !PROGRAM_STATUS_STATES.has(state)) return null
  const report: ProgramStatusReport = { state: state as ProgramStatusState }
  const kind = pairs.get('kind')
  if (state === 'blocked' && kind && PROGRAM_STATUS_KINDS.has(kind)) {
    report.kind = kind as ProgramStatusReport['kind']
  }
  const app = (pairs.get('app') ?? '').toLowerCase()
  if (app.includes('claude')) report.agent = 'claude'
  else if (app.includes('codex')) report.agent = 'codex'
  else if (app.includes('gemini')) report.agent = 'gemini'
  return report
}

// 注意：排除 `waiting for your input`（Claude Code 空闲 60s 的常规提示符提醒）以及宽泛的 `allow`/`confirm`
// （会误命中 `Allowed by auto mode` / `task confirmed` 等正常输出）。
const NEEDS_INPUT_NOTIFICATION_RE =
  /permission|approv(?:e|al)|action required|授权|审批|待确认/i

/** 原生终端通知（OSC 9 / OSC 777 / BEL）是在等用户拍板，还是本轮已结束 */
export function notificationNeedsInput(message: string, recentOutputTail: string): boolean {
  return NEEDS_INPUT_NOTIFICATION_RE.test(message) || detectNeedsInputPrompt(recentOutputTail)
}

/** OSC 9 的参数：`9;<cwd>` 是目录同步；其它纯数字子命令（ConEmu 的 `4;` 进度条、`12` 提示符标记等）忽略；其余是桌面通知文本 */
export function classifyOsc9(data: string): { kind: 'cwd'; dir: string } | { kind: 'ignored' } | { kind: 'notify'; message: string } | null {
  if (data.startsWith('9;')) {
    const dir = data.slice(2).replace(/^"(.*)"$/, '$1').trim()
    return dir ? { kind: 'cwd', dir } : null
  }
  if (/^\d+(?:;|$)/.test(data)) return { kind: 'ignored' }
  const message = data.trim()
  return message ? { kind: 'notify', message } : null
}

/** OSC 777：`notify;<title>;<body>` */
export function parseOsc777Notify(data: string): string | null {
  if (!data.startsWith('notify;')) return null
  return data.slice('notify;'.length).replace(/;/g, ' ').trim()
}

/**
 * xterm 自动应答终端查询时也会触发 onData，不能拿来消警或标记本机草稿。
 * 模式查询的应答有 ANSI 和 DEC 两种，只有后者带问号。Codex 启动时会同时查询两种模式。
 */
export function isAutomaticTerminalReply(input: string): boolean {
  return (
    input.startsWith('\x1b]') ||
    input.startsWith('\x1bP') ||
    // eslint-disable-next-line no-control-regex
    /^\x1b\[(?:[?>][\d;]*c|\??\d+;\d+(?:R|\$y)|0n|[IO]|\?\d*u|[468];\d+;\d+t)$/.test(input)
  )
}

/** 鼠标按键编码去掉修饰键（Shift 4 / Alt 8 / Ctrl 16）与拖动位（32）后，2 表示右键 */
const isRightButtonCode = (code: number) => (code & ~(4 | 8 | 16 | 32)) === 2

function parseMouseReportCode(input: string): number | null {
  // eslint-disable-next-line no-control-regex
  const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(input)
  if (sgr) return Number(sgr[1])
  if (input.length === 6 && input.startsWith('\x1b[M')) {
    return input.charCodeAt(3) - 32
  }
  return null
}

export function isMouseReport(input: string): boolean {
  return parseMouseReportCode(input) !== null
}

/**
 * 右键鼠标上报（SGR `ESC[<b;x;yM/m` 或传统 `ESC[M` + 3 字节）。右键在本应用只用于打开菜单，
 * 不能写入 PTY——ConPTY 下 conhost 会把它当作「快速编辑右键粘贴」。
 */
export function isRightButtonMouseReport(input: string): boolean {
  const code = parseMouseReportCode(input)
  return code !== null && isRightButtonCode(code)
}

/** 被动鼠标上报（滚轮滚动或无按键悬停移动）：既不算用户消警，也不开启新一轮任务 */
export function isPassiveMouseReport(input: string): boolean {
  const code = parseMouseReportCode(input)
  if (code === null) return false
  if ((code & 64) !== 0) return true
  return (code & 32) !== 0 && (code & 3) === 3
}

// eslint-disable-next-line no-control-regex
const BRACKETED_PASTE_BLOCK_RE = /\x1b\[200~[\s\S]*?\x1b\[201~/g
// eslint-disable-next-line no-control-regex
const CSI_PLAIN_ENTER_RE = /\x1b\[(?:13(?:;1)?u|27;1;13~)/
// eslint-disable-next-line no-control-regex
const ALT_ENTER_RE = /\x1b[\r\n]/g

export function isEnterKey(input: string): boolean {
  return input === '\r' || input === '\n' || CSI_PLAIN_ENTER_RE.exec(input)?.[0] === input
}

// Arrow and Home/End navigation in both application and normal cursor modes.
export function isCursorNavigation(input: string): boolean {
  return /^\x1b(?:O[ABCDHF]|\[(?:1(?:;\d+)?)?[ABCDHF]|\[[1478](?:;\d+)?~)$/.test(input)
}

// An approval (including a local answer) belongs to the task that requested it.
// Only submissions outside bracketed paste and outside a prompt start a new turn.
export function isUserTurnSubmit(input: string, wasNeedsInput = false): boolean {
  if (
    !input ||
    isAutomaticTerminalReply(input) ||
    isRightButtonMouseReport(input) ||
    isPassiveMouseReport(input)
  ) {
    return false
  }
  if (wasNeedsInput) return false
  const outsidePaste = input.replace(BRACKETED_PASTE_BLOCK_RE, '')
  if (!outsidePaste) return false
  if (CSI_PLAIN_ENTER_RE.test(outsidePaste)) return true
  const plainKeys = outsidePaste.replace(ALT_ENTER_RE, '').replace(ANSI_ESCAPE_RE, '')
  return plainKeys.includes('\r') || plainKeys.includes('\n')
}

/**
 * 识别 Claude Code / Codex 是否正停在交互式审批或确认提示（如工具权限询问 y/n、选项菜单）等待用户拍板
 */
export function detectNeedsInputPrompt(recentOutputTail: string): boolean {
  if (!recentOutputTail) return false
  const plain = recentOutputTail.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '')
  const tailLines = plain
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-5)
    .join('\n')
  if (!tailLines) return false

  return (
    /\([yY]\/[nN]\)|\[[yY]\/[nN]\]/.test(tailLines) ||
    /Do you want to (?:proceed|make this edit|create|run|allow|execute|delete)/i.test(tailLines) ||
    /Yes,\s*(?:allow|and don't ask|proceed)/i.test(tailLines) ||
    /Allow\s+(?:once|for this session|always|command|tool|execution)/i.test(tailLines) ||
    /Apply this change\?|Waiting for user confirmation/i.test(tailLines) ||
    /Approve\s+(?:this|command|patch|edit)/i.test(tailLines) ||
    /Press Enter to continue/i.test(tailLines) ||
    /(?:^|\n)\s*[❯›>●]\s*1\.\s*(?:Yes|Allow|Approve)/i.test(tailLines)
  )
}
