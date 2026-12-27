import type { Terminal } from '@xterm/xterm'
import type { PaneAgentKind } from '@shared/types'
import { isCursorNavigation } from '../agentStatus'

// Backspace, line/word deletion, navigation and forward delete.
const EDIT_KEYS = new Set(['\x7f', '\b', '\x15', '\x17', '\x0b', '\x1b[3~'])

// Track the type of local input, never its contents. The CLI owns the editor.
export class TerminalDraft {
  private state: 'empty' | 'spaces' | 'text' | 'editing' | 'edited' = 'empty'

  reset() {
    this.state = 'empty'
  }

  record(input: string, term: Terminal, kind: PaneAgentKind) {
    // History navigation can recall text even from an empty editor. A cursor
    // move or redraw alone must neither manufacture text nor erase a draft.
    if (isCursorNavigation(input)) {
      if (/[AB]$/.test(input)) this.state = 'editing'
      return
    }
    if (input === '\x03') {
      if (this.state !== 'empty') this.state = 'editing'
      return
    }
    if (EDIT_KEYS.has(input)) {
      this.state = 'editing'
    } else if (/^[\x01\x02\x05\x06\x0c]$/.test(input)) {
      return
    } else if (
      /^ +$/.test(input) &&
      (this.state === 'spaces' || (this.state !== 'editing' && !this.present(term, kind)))
    ) {
      this.state = 'spaces'
    } else {
      this.state = 'text'
    }
  }

  parsed() {
    if (this.state === 'editing') this.state = 'edited'
  }

  shouldArmOnEnter(term: Terminal, kind: PaneAgentKind, reportsWork: boolean) {
    if (this.state === 'spaces') {
      this.reset()
      return false
    }
    // Enter can beat the redraw after Backspace. Keep protecting the draft
    // until the editor visibly clears or the CLI actually reports work.
    if (this.state === 'editing' && reportsWork) return false
    return this.present(term, kind)
  }

  present(term: Terminal, kind: PaneAgentKind) {
    if (this.state === 'empty') return false
    if (this.state === 'text' || this.state === 'spaces') return true
    // Check the live editor at send time. A delayed redraw can show the old
    // placeholder briefly before a recalled history entry appears.
    return !this.emptyEditor(term, kind)
  }

  emptyEditor(term: Terminal, kind: PaneAgentKind) {
    const b = term.buffer.active
    const row = b.baseY + b.cursorY
    const line = b.getLine(row)
    if (!line || line.isWrapped) return false
    const text = line.translateToString(true)
    const cursor = line.getCell(b.cursorX)
    if (kind === 'codex') {
      return b.cursorX === 2 && !!cursor?.isDim() && text === '› Ask Codex to do anything'
    }
    // Never interpret one blank line in a multi-line draft as an empty editor.
    const rule = (y: number) => /^─{3,}$/u.test(b.getLine(y)?.translateToString(true).trim() ?? '')
    if (!cursor || !rule(row - 1) || !rule(row + 1)) return false
    if (kind === 'claude') {
      // Opening the desktop review dialog blurs xterm. Claude removes the
      // inverse cursor cell on blur, leaving just the marker and NBSP.
      return b.cursorX === 2 && (cursor.isInverse() ? /^❯[ \u00a0] $/u.test(text) : text === '❯\u00a0')
    }
    if (kind === 'gemini') {
      return !!cursor.isInverse() && b.cursorX === 3 && text === ' >   Type your message or @path/to/file'
    }
    return false
  }
}
