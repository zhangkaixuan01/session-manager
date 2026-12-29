import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind } from '@shared/types'

export function isCodexRule(text: string, cols: number) {
  return text.length === cols && /^─{3,}$/u.test(text)
}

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
  const text = line.translateToString(true, 0, term.cols)
  if (kind === 'codex') {
    const hint = '› Ask Codex to do anything'
    const value = text.trimEnd()
    const dimHint = value === hint && !!line.getCell(2)?.isDim()
    // On Windows Codex draws two full-width rules. ConPTY can pad the
    // editor with spaces and mark every row of the frame as a soft wrap.
    const read = (n: number) => b.getLine(n)?.translateToString(true, 0, term.cols) ?? ''
    const framed =
      y > 0 &&
      y + 1 < term.rows &&
      isCodexRule(read(row - 1), term.cols) &&
      isCodexRule(read(row + 1), term.cols)
    if (check === 'draft') return dimHint && (!line.isWrapped || framed)
    if (check === 'settled' && dimHint && !line.isWrapped) return true
    // Never use a partial hint or a footer to discard a local edit. At
    // narrow widths Codex clips the hint one column before the right edge.
    const clipped =
      value.length >= '› Ask Codex'.length &&
      term.cols - 1 < hint.length &&
      value === hint.slice(0, term.cols - 1).trimEnd()
    if (!clipped && !/^›(?: +Ask Codex to do anything)?$/u.test(value)) return false
    // ConPTY can lose dim styling. Compact footers also omit the shortcuts
    // legend. Require an actual CLI footer, not a marker from the transcript.
    for (let n = 1; n <= Math.min(6, term.rows - y - 1); n++) {
      const footer = read(row + n).trim()
      if (/^← for agents\b|(?:^|·\s*)\? for shortcuts\b/u.test(footer)) return true
      if (n === 1 && footer && !framed) return false
    }
    return false
  }
  if (check === 'draft' && line.isWrapped) return false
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
