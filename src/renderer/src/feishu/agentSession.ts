import { invoke } from '@tauri-apps/api/core'
import type { AgentEvent, AgentPrompt } from '@shared/types'
import type { TerminalEvents } from '../terminal/pane/terminalActivity'

type View = {
  phase: 'starting' | 'idle' | 'working' | 'failed'
  prompt?: { id: string; content: AgentPrompt }
  draft: string
}

function plain(text: string) {
  // Agent text is data, including sequences that look like terminal commands.
  return text
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replaceAll('\n', '\r\n')
}

export class AgentSession {
  private generation?: string
  private prompts = new Map<string, AgentPrompt>()
  private view: View = { phase: 'starting', draft: '' }
  private listeners = new Set<() => void>()
  private editRevision = 0
  sessionId?: string
  turn?: string
  focus?: () => void
  constructor(private events: TerminalEvents, draft = '') {
    this.view.draft = draft
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  snapshot = () => this.view
  private update(patch: Partial<View>) {
    this.view = { ...this.view, ...patch }
    for (const fn of this.listeners) fn()
  }
  attach(generation: string) {
    this.generation = generation
  }
  receive(ev: AgentEvent) {
    const { term, activity: a, latestRef, pane } = this.events
    const status = latestRef.current.onStatusChange
    a.lastActivityAt = Date.now()
    switch (ev.kind) {
      case 'ready':
        // The protocol has already verified the ID and, on resume, matched
        // the requested session. Transcript creation can lag the first turn.
        this.sessionId = ev.sessionId
        if (!pane.boundSessionId && (pane.launchKind === 'codex' || pane.launchKind === 'gemini')) {
          latestRef.current.onSessionAutoDetected(pane.id, {
            incarnation: pane.incarnation,
            sessionId: ev.sessionId,
            providerId: pane.launchKind,
            sourcePath: null,
            title: null
          })
        }
        term.writeln(
          'ⓘ ' + (pane.agentKind === 'gemini' ? 'Gemini CLI' : 'Codex') + ' · 飞书联动已就绪'
        )
        this.update({ phase: 'idle' })
        break
      case 'start':
        this.turn = ev.turn
        term.writeln('\r\n\x1b[36m' + (ev.remote ? '飞书' : '本机') + ' ›\x1b[0m ' + plain(ev.text))
        break
      case 'error':
        this.update({ phase: 'failed' })
        term.writeln(plain(ev.message))
        break
      case 'prompt':
      case 'resolve': {
        if (ev.kind === 'prompt') this.prompts.set(ev.id, ev.prompt)
        else this.prompts.delete(ev.id)
        const first = this.prompts.entries().next().value
        this.update({ prompt: first && { id: first[0], content: first[1] } })
        status(
          pane.id,
          first ? 'idle' : 'working',
          null,
          !!first,
          first ? 'prompt' : 'resume',
          a.turnSeq
        )
        break
      }
      case 'end':
        if (this.prompts.size) status(pane.id, 'working', null, false, 'resume', a.turnSeq)
        this.prompts.clear()
        this.turn = undefined
        this.update({ phase: 'idle', prompt: undefined })
        a.doneSettledAt = Date.now()
        const outcome = ev.cancelled ? 'cancelled' : ev.failed ? 'error' : 'done'
        status(pane.id, 'idle', null, false, outcome, a.turnSeq)
        term.writeln(
          (ev.cancelled ? '\x1b[33m■ ' : ev.failed ? '\x1b[31m! ' : '\x1b[32m● ') +
            '\x1b[0m' +
            plain(ev.body || '本轮已结束，没有文字回复。')
        )
    }
  }
  begin() {
    const { activity: a, latestRef, pane } = this.events
    if (!this.generation || this.view.phase !== 'idle' || a.disposed) throw Error('会话暂不可用。')
    this.update({ phase: 'working' })
    a.advanceTurn()
    latestRef.current.onStatusChange(pane.id, 'working', null, false, 'ack', a.turnSeq)
    return a.turnSeq
  }
  failed() {
    if (!this.turn && !this.events.activity.disposed && this.view.phase === 'working')
      this.receive({ kind: 'end', failed: true, body: '未能发起本轮对话，请检查会话状态。' })
  }
  private async local(action: object) {
    if (!this.generation || this.events.activity.disposed) throw Error('会话已变化。')
    await invoke('agent_local', {
      paneId: this.events.pane.id,
      generation: this.generation,
      action
    })
  }
  private warn = (error: unknown) =>
    this.events.latestRef.current.onToast('error', String(error).replace(/^\[interrupt-unconfirmed\]\s*/, ''))
  edit(text: string) {
    this.editRevision++
    this.events.activity.lastUserInputAt = Date.now()
    this.update({ draft: text })
  }
  async send() {
    const text = this.view.draft
    const revision = this.editRevision
    if (!text.trim() || this.view.phase !== 'idle') return
    try {
      this.begin()
      await this.local({ kind: 'send', text: text.trim() })
      if (this.editRevision === revision && !this.events.activity.disposed) this.edit('')
    } catch (error) {
      this.failed()
      this.warn(error)
    }
  }
  answer(id: string, decision: object) {
    if (this.prompts.has(id))
      void this.local({
        kind: 'control',
        action: { kind: 'answer', turn: this.turn, id, decision }
      }).catch(this.warn)
  }
  stop() {
    if (this.turn)
      void this.local({ kind: 'control', action: { kind: 'escape', turn: this.turn } }).catch(
        this.warn
      )
  }
  input(input: string) {
    if (input === '\x1b' || input === '\x03') return this.stop()
    this.focus?.()
    if (input === '\r') void this.send()
    else if (input === '\x7f') this.edit(Array.from(this.view.draft).slice(0, -1).join(''))
    else if (!input.startsWith('\x1b')) this.edit(this.view.draft + input.replaceAll('\r', '\n'))
  }
}
