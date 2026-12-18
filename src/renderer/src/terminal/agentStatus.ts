import type { PaneAgentKind, PaneRuntimeStatus } from '@shared/types'

const CLAUDE_IDLE = '\u2733' // ✳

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

export function classifyTerminalTitle(
  rawTitle: string
): { status: PaneRuntimeStatus | null; detectedAgent: PaneAgentKind | null } {
  const title = rawTitle.trim()
  if (!title) return { status: null, detectedAgent: null }

  const lower = title.toLowerCase()
  const mentionsClaude = lower.includes('claude') || title.startsWith(CLAUDE_IDLE)
  const mentionsCodex = lower.includes('codex')
  const detectedAgent: PaneAgentKind | null = mentionsClaude
    ? 'claude'
    : mentionsCodex
      ? 'codex'
      : null

  if (title === CLAUDE_IDLE || title.startsWith(`${CLAUDE_IDLE} `) || title.startsWith('* ')) {
    return { status: 'idle', detectedAgent: detectedAgent ?? 'claude' }
  }
  if (hasSpinnerGlyph(title) || title.startsWith('. ')) {
    return { status: 'working', detectedAgent }
  }
  return { status: null, detectedAgent }
}
