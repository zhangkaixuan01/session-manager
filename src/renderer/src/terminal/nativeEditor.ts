import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind } from '@shared/types'

// Match the physical editor, not a bare prompt glyph in a transcript. The
// caller supplies a viewport row, which need not be the final cursor row.
export function emptyNativeEditorAt(
  term: Terminal,
  kind: PaneAgentKind,
  y: number,
  check: 'draft' | 'footer' | 'settled' = 'draft'
) {
  const b = term.buffer.active
  const row = b.baseY + y
  const line = b.getLine(row)
  if (!line || y < 0 || y >= term.rows) return false
  const text = line.translateToString(true)
  if (kind === 'codex') {
    const hint = '› Ask Codex to do anything'
    if (check !== 'footer' && text === hint && line.getCell(2)?.isDim()) return true
    // Never use a partial hint or a footer to discard a local edit. At
    // narrow widths Codex clips the hint one column before the right edge.
    if (check === 'draft') return false
    const clipped =
      text.length >= '› Ask Codex'.length &&
      text.length === term.cols - 1 &&
      hint.startsWith(text)
    if (!clipped && !/^›(?: +Ask Codex to do anything)? *$/u.test(text)) return false
    // ConPTY can lose dim styling. Compact footers also omit the shortcuts
    // legend. Require an actual CLI footer, not a marker from the transcript.
    for (let n = 1; n <= Math.min(6, term.rows - y - 1); n++) {
      const footer = b.getLine(row + n)?.translateToString(true).trim() ?? ''
      if (/^← for agents\b|(?:^|·\s*)\? for shortcuts\b/u.test(footer)) return true
      if (n === 1 && footer) return false
    }
    return false
  }
  // A blank line in a multi-line draft is not an empty editor.
  const rule = (n: number) => /^─{3,}$/u.test(b.getLine(n)?.translateToString(true).trim() ?? '')
  if (!rule(row - 1) || !rule(row + 1)) return false
  if (kind === 'claude') {
    // On blur Claude removes the inverse cursor, leaving a marker and NBSP.
    if (check !== 'draft') {
      if (!/^❯[ \u00a0]*$/u.test(text)) return false
      if (check === 'settled') return true
      if (y + 2 >= term.rows) return false
      const footer = b.getLine(row + 2)?.translateToString(true) ?? ''
      return /\? for shortcuts\b|(?:mode|edits|permissions) on\b|shift\+tab to cycle/i.test(footer)
    }
    const cursor = line.getCell(2)
    return !!cursor && (cursor.isInverse() ? /^❯[ \u00a0] $/u.test(text) : text === '❯\u00a0')
  }
  return (
    kind === 'gemini' &&
    check !== 'footer' &&
    !!line.getCell(3)?.isInverse() &&
    text === ' >   Type your message or @path/to/file'
  )
}
