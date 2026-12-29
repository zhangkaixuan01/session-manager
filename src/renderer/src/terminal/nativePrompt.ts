import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind } from '@shared/types'
import { detectNeedsInputPrompt } from './agentStatus'
import { emptyNativeEditorAt, isCodexRule } from './nativeEditor'

const marker = /^\s*[│┃╭]?\s*[›❯>»](?:\s+|$)/u
const selectedOption = /^\s*[│┃╭]?\s*[›❯>»●]\s*\d+[.)、]\s*/u
const numberedOption = /^\s*[│┃╭]?\s*\d+[.)、]\s*/u
const trust =
  /trust (?:the |this )?(?:folder|directory|workspace|files)|esc to cancel|confirm you trust|是否信任/i
// A bare input cursor can belong to a yes/no dialog. Check the question
// above it, even if the CLI left blank rows before the editor.
const question =
  /^\s*[│┃]?\s*(?:是否信任|(?:do you |can you |confirm you )?trust (?:this |the )?(?:folder|directory|workspace|files)|do you want to (?:proceed|make this edit|create|run|allow|execute|delete)|press enter to continue|apply this change\?)|(?:\([yn]\/[yn]\)|\[[yn]\/[yn]\])\s*[:?]?\s*[│┃]?\s*$/i

function looksInteractive(line: string) {
  return selectedOption.test(line) || trust.test(line) || detectNeedsInputPrompt(line)
}

export function activeInputPrompt(term: Terminal, tail: string) {
  const visible = inspectNativePrompt(term)
  return visible.blocked || (!visible.editor && detectNeedsInputPrompt(tail))
}

export interface NativePrompt {
  editor: boolean
  blocked: boolean
  rows: string[]
  wrapped: boolean[]
  top: number
  emptyRow?: number
  recoveredRow?: number
}

const normalized = (s: string) => s.replace(/\s+/gu, ' ').trim()

// A CLI can indent hard-wrapped continuations even inside a word. Only
// consume a space at a boundary when the original task contains one there.
function echoEnd(rows: string[], start: number, limit: number, task: string) {
  if (!rows[start] || !marker.test(rows[start]) || selectedOption.test(rows[start])) return -1
  let offset = 0
  for (let i = start; i <= limit; i++) {
    const part = normalized(i === start ? rows[i].replace(marker, '') : rows[i])
    if (i !== start && task[offset] === ' ') offset++
    if (!task.startsWith(part, offset)) return -1
    offset += part.length
    if (offset === task.length) return i
  }
  return -1
}

interface EditorRecovery {
  kind: PaneAgentKind
  initial: boolean
}

// ConPTY can leave the cursor in the footer or mark the editor as a
// continuation of a full-width separator. Check only the last visible
// candidate and stop at a dialog, a draft or an unrecognized marker.
function recoveredEditor(term: Terminal, recovery: EditorRecovery, rows: string[], top: number) {
  const cursor = term.buffer.active.cursorY - top
  const last = rows.findLastIndex((s) => s.trim())
  for (let i = last; i >= Math.max(0, last - 6); i--) {
    const line = rows[i]
    if (looksInteractive(line) || question.test(line)) return
    if (!marker.test(line)) continue
    if (rows.slice(cursor, i).some((s) => !/^[\s─]*$/u.test(s))) return
    // A cursor parked in blank padding is not evidence of a live editor.
    // Require the CLI's own footer there, as on a freshly restored pane.
    const check = recovery.initial || Math.abs(i - cursor) > 6 ? 'footer' : 'settled'
    return emptyNativeEditorAt(term, recovery.kind, top + i, check) ? top + i : undefined
  }
}

// Require the exact echo in the same editor, followed by its boundary.
function recoveredEcho(
  rows: string[],
  row: number,
  before: NativePrompt,
  task: string,
  codex?: Terminal
) {
  const old = row - before.top
  const previous = before.rows[old]
  const boundary = (before.rows[old + 1] ?? '').trim()
  let start = row
  const framed = codex && isCodexRule(boundary, codex.cols) && before.rows[old - 1] === boundary
  if (framed) {
    // Codex grows upwards when a paste wraps. Only follow the top rule
    // if the bottom rule and the live cursor still anchor the original row.
    if (rows[row + 1] !== boundary) return
    const upper = rows.lastIndexOf(boundary, row - 1)
    if (upper < 0) return
    start = upper + 1
    if (start !== row && (before.emptyRow !== row || codex.buffer.active.cursorY !== row)) return
  }
  const end = echoEnd(rows, start, framed ? row : rows.length - 1, task)
  if (end < 0 || (framed && end !== row)) return
  if (rows[start][0] !== previous[0] || rows[start] === previous) return
  // In a compact Codex window the footer itself can be the next line.
  // An extra draft line must not be mistaken for part of that footer.
  if (boundary !== (rows[end + 1] ?? '').trim()) return
  if (rows.slice(end + 1).some((s) => marker.test(s) || looksInteractive(s) || question.test(s))) {
    return
  }
  return { start, end }
}

interface Inspection {
  recovery?: EditorRecovery
  before?: NativePrompt
  paste?: string
}

// xterm renders a mixture of scrollback, a live editor and modal controls.
// Never interpret an old answer above a fresh editor as a pending dialog.
// During paste, additionally check every changed line around the cursor.
// The only exception is a verified echo of this exact paste in the editor.
export function inspectNativePrompt(
  term: Terminal,
  { recovery, before, paste = '' }: Inspection = {}
): NativePrompt {
  const b = term.buffer.active
  const top = paste || recovery ? 0 : Math.max(0, b.cursorY - 9)
  let cursor = b.cursorY - top
  const rows: string[] = []
  const wrapped: boolean[] = []
  const limit = recovery ? term.rows : Math.min(term.rows, b.cursorY + 7)
  for (let y = top; y < limit; y++) {
    const row = b.getLine(b.baseY + y)
    // ConPTY may retain cells beyond the visible width after narrowing.
    // A rule also ends a logical line, even if the entire frame is marked
    // wrapped. Keep the editor itself subject to recovery and echo checks.
    const text = row?.translateToString(true, 0, term.cols) ?? ''
    rows.push(text)
    wrapped.push(!!row?.isWrapped && !(recovery?.kind === 'codex' && isCodexRule(text, term.cols)))
  }
  let start = cursor
  while (start > 0 && wrapped[start]) start--
  // A multi-line paste can scroll the editor up. Prefer the ordinary
  // cursor-terminated echo before considering a parked cursor.
  const task = normalized(paste)
  let echo = false
  let recoveredRow = before?.recoveredRow
  if (before && task && recoveredRow === undefined) {
    for (let y = start; y >= 0; y--) {
      if (echoEnd(rows, y, cursor, task) === cursor) {
        start = y
        echo = true
        break
      }
    }
  }
  // If the cursor moved away during paste, only the editor verified
  // before writing is a candidate. Never look for a new one in history.
  if (recovery && !marker.test(rows[start]) && recoveredRow === undefined) {
    recoveredRow = before ? before.emptyRow : recoveredEditor(term, recovery, rows, top)
  }
  // ConPTY can toggle isWrapped across redraws of the very same Codex
  // editor. With a full frame, always verify the empty input and its echo,
  // even when the cursor appears directly on the prompt this time.
  const directFrame =
    !before &&
    recovery?.kind === 'codex' &&
    start === cursor &&
    marker.test(rows[cursor]) &&
    isCodexRule(rows[cursor - 1] ?? '', term.cols) &&
    rows[cursor + 1] === rows[cursor - 1]
  const emptyRow =
    recovery &&
    (paste || directFrame) &&
    !before &&
    emptyNativeEditorAt(term, recovery.kind, b.cursorY, recovery.initial && !directFrame ? 'footer' : 'settled')
      ? b.cursorY
      : undefined
  if (directFrame) recoveredRow = emptyRow
  if (recoveredRow !== undefined) {
    start = cursor = recoveredRow - top
    if (before) {
      const codex = recovery?.kind === 'codex' ? term : undefined
      const match = recoveredEcho(rows, start, before, task, codex)
      if (!match) return { editor: false, blocked: false, rows, wrapped, top }
      start = match.start
      cursor = match.end
      echo = true
    }
    wrapped[start] = false
  }
  const line = rows[start] ?? ''
  const editor = marker.test(line) && !selectedOption.test(line) && (!directFrame || emptyRow !== undefined)
  const visible = { editor, rows, wrapped, top, emptyRow, recoveredRow }
  // Read logical lines. A soft wrap may split either a word or a space
  // trimmed by translateToString(true). Hard breaks remain independent.
  let nearest = true
  for (let end = rows.length; end > 0; ) {
    const last = end - 1
    let first = last
    while (first > 0 && wrapped[first]) first--
    end = first
    if (echo && first >= start && last <= cursor) continue
    const parts = rows.slice(first, last + 1)
    if (parts.every((s) => !s.trim())) continue
    const variants = parts.length === 1 ? parts : [parts.join(''), parts.join(' ')]
    if (editor && last < start) {
      if (nearest) {
        if (variants.some((s) => question.test(s))) return { ...visible, blocked: true }
        if (recoveredRow !== undefined) {
          // Walk the adjacent option list past unselected choices. Stop at
          // ordinary transcript text so an older menu stays in history.
          if (variants.some((s) => selectedOption.test(s) || trust.test(s)))
            return { ...visible, blocked: true }
          if (parts.every((s) => /^[\s─]*$/u.test(s)) || numberedOption.test(parts[0])) continue
        }
        nearest = false
      }
      if (
        !before ||
        parts.every((text, i) => {
          const old = top + first + i - before.top
          return before.rows[old] === text && before.wrapped[old] === wrapped[first + i]
        })
      )
        continue
    }
    if (variants.some(looksInteractive)) return { ...visible, blocked: true }
  }
  return { ...visible, blocked: false }
}
