import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind } from '@shared/types'

// Match the physical editor, not a bare prompt glyph in a transcript. The
// caller supplies a viewport row, which need not be the final cursor row.
export function emptyNativeEditorAt(term: Terminal, kind: PaneAgentKind, y: number, redraw = false) {
  const b = term.buffer.active
  const row = b.baseY + y
  const line = b.getLine(row)
  if (!line || y < 0 || y >= term.rows) return false
  const text = line.translateToString(true)
  if (kind === 'codex') {
    if (text === '› Ask Codex to do anything' && line.getCell(2)?.isDim()) return true
    // Some console redraws omit the dim attribute. Require Codex's own
    // footer as corroboration. Never use this to clear a local draft.
    if (!redraw || !/^›(?: +Ask Codex to do anything)? *$/u.test(text)) return false
    for (let n = 1; n <= Math.min(6, term.rows - y - 1); n++) {
      if (/\? for shortcuts\b/.test(b.getLine(row + n)?.translateToString(true) ?? '')) return true
    }
    return false
  }
  // A blank line in a multi-line draft is not an empty editor.
  const rule = (n: number) => /^─{3,}$/u.test(b.getLine(n)?.translateToString(true).trim() ?? '')
  if (!rule(row - 1) || !rule(row + 1)) return false
  if (kind === 'claude') {
    // On blur Claude removes the inverse cursor, leaving a marker and NBSP.
    if (redraw) return /^❯[ \u00a0]*$/u.test(text)
    const cursor = line.getCell(2)
    return !!cursor && (cursor.isInverse() ? /^❯[ \u00a0] $/u.test(text) : text === '❯\u00a0')
  }
  return (
    kind === 'gemini' &&
    !!line.getCell(3)?.isInverse() &&
    text === ' >   Type your message or @path/to/file'
  )
}
