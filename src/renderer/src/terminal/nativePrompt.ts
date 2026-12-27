import type { Terminal } from '@xterm/xterm'
import { detectNeedsInputPrompt } from './agentStatus'

const marker = /^\s*[│┃╭]?\s*[›❯>»](?:\s+|$)/u
const selectedOption = /^\s*[│┃╭]?\s*[›❯>»●]\s*\d+[.)、]\s*/u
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
}

// xterm renders a mixture of scrollback, a live editor and modal controls.
// Never interpret an old answer above a fresh editor as a pending dialog.
// During paste, additionally check every changed line around the cursor.
// The only exception is a verified echo of this exact paste in the editor.
export function inspectNativePrompt(
  term: Terminal,
  before?: NativePrompt,
  paste = ''
): NativePrompt {
  const b = term.buffer.active
  const top = paste ? 0 : Math.max(0, b.cursorY - 9)
  const cursor = b.cursorY - top
  const rows: string[] = []
  const wrapped: boolean[] = []
  for (let y = top; y < Math.min(term.rows, b.cursorY + 7); y++) {
    const row = b.getLine(b.baseY + y)
    rows.push(row?.translateToString(true) ?? '')
    wrapped.push(!!row?.isWrapped)
  }
  let start = cursor
  while (start > 0 && wrapped[start]) start--
  const normalized = (s: string) => s.replace(/\s+/gu, ' ').trim()
  // Hard line breaks in a pasted message need not be xterm soft wraps.
  // Only span multiple lines if their combined text matches the pasted task.
  let echo = false
  if (before && paste) {
    const task = normalized(paste)
    for (let y = start; y >= 0; y--) {
      if (!marker.test(rows[y]) || selectedOption.test(rows[y])) continue
      // A CLI can indent hard-wrapped continuations even inside a word.
      // Match one row at a time. Only consume a space at a row boundary
      // when the original task contains one there.
      let offset = 0
      for (let i = y; i <= cursor; i++) {
        const part = normalized(i === y ? rows[i].replace(marker, '') : rows[i])
        if (i !== y && task[offset] === ' ') offset++
        if (!task.startsWith(part, offset)) {
          offset = -1
          break
        }
        offset += part.length
      }
      if (offset === task.length) {
        start = y
        echo = true
        break
      }
    }
  }
  const line = rows[start] ?? ''
  const editor = marker.test(line) && !selectedOption.test(line)
  const visible = { editor, rows, wrapped, top }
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
      if (nearest && variants.some((s) => question.test(s))) return { ...visible, blocked: true }
      nearest = false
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
