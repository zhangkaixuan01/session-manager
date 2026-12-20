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
