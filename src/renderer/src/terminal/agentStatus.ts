import type { PaneAgentKind, PaneRuntimeStatus } from '@shared/types'

const CLAUDE_IDLE = '\u2733' // ✳
const GEMINI_READY = '\u25c7' // ◇  Ready (folder)
const GEMINI_WORKING = '\u2726' // ✦  Thinking... (folder)
const GEMINI_HOURGLASS = '\u23f3' // ⏳ Working... (folder)
const GEMINI_ACTION = '\u270b' // ✋ Action Required (folder)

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

  const lower = title.toLowerCase()
  const mentionsClaude = lower.includes('claude') || title.startsWith(CLAUDE_IDLE)
  const mentionsCodex = lower.includes('codex')
  const mentionsGemini =
    lower.includes('gemini') ||
    title.startsWith(GEMINI_READY) ||
    title.startsWith(GEMINI_WORKING) ||
    title.startsWith(GEMINI_ACTION)
  const detectedAgent: PaneAgentKind | null = mentionsClaude
    ? 'claude'
    : mentionsCodex
      ? 'codex'
      : mentionsGemini
        ? 'gemini'
        : null

  if (title.startsWith(GEMINI_ACTION) || lower.includes('action required')) {
    return {
      status: 'idle',
      detectedAgent: detectedAgent ?? 'gemini',
      forceNeedsInput: true
    }
  }
  if (title === CLAUDE_IDLE || title.startsWith(`${CLAUDE_IDLE} `) || title.startsWith('* ')) {
    return { status: 'idle', detectedAgent: detectedAgent ?? 'claude' }
  }
  if (
    title.startsWith(GEMINI_READY) ||
    lower === 'gemini' ||
    lower.startsWith('gemini - ')
  ) {
    return { status: 'idle', detectedAgent: 'gemini' }
  }
  if (
    title.startsWith(GEMINI_WORKING) ||
    title.startsWith(GEMINI_HOURGLASS) ||
    hasSpinnerGlyph(title) ||
    title.startsWith('. ')
  ) {
    return { status: 'working', detectedAgent }
  }
  return { status: null, detectedAgent }
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[a-zA-Z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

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

const NEEDS_INPUT_NOTIFICATION_RE =
  /permission|approv|confirm|action required|waiting for (?:your )?input|needs? (?:your )?input|allow|授权|确认|审批/i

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
 * xterm 自动应答终端查询时也会触发 onData（DA 设备属性、光标位置、焦点事件、OSC/DCS 回复），
 * 这些不是用户按键，不能拿来消警或抑制响铃。
 */
export function isAutomaticTerminalReply(input: string): boolean {
  return (
    input.startsWith('\x1b]') ||
    input.startsWith('\x1bP') ||
    // eslint-disable-next-line no-control-regex
    /^\x1b\[(?:\?[\d;]*c|>[\d;]*c|\d+;\d+R|[IO]|\?[\d;]*\$y|\?\d*u)$/.test(input)
  )
}

/** 鼠标按键编码去掉修饰键（Shift 4 / Alt 8 / Ctrl 16）与拖动位（32）后，2 表示右键 */
const isRightButtonCode = (code: number) => (code & ~(4 | 8 | 16 | 32)) === 2

/**
 * 右键鼠标上报（SGR `ESC[<b;x;yM/m` 或传统 `ESC[M` + 3 字节）。右键在本应用只用于打开菜单，
 * 不能写入 PTY——ConPTY 下 conhost 会把它当作「快速编辑右键粘贴」。
 */
export function isRightButtonMouseReport(input: string): boolean {
  // eslint-disable-next-line no-control-regex
  const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(input)
  if (sgr) return isRightButtonCode(Number(sgr[1]))
  if (input.length === 6 && input.startsWith('\x1b[M')) {
    return isRightButtonCode(input.charCodeAt(3) - 32)
  }
  return false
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
