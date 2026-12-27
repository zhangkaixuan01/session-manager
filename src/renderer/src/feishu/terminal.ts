import { PromptInbox } from './prompts'
import { Channel, invoke } from '@tauri-apps/api/core'
import type { TerminalPaneModel as Pane } from '@shared/types'
import { detectNeedsInputPrompt } from '../terminal/agentStatus'
import type { NoticeDelivery } from './noticeDelivery'
import type { TerminalEvents } from '../terminal/pane/terminalActivity'

interface Target extends TerminalEvents {
  generation: string
  interruptedAt?: number
  lastEscape?: number
}
const targets = new Map<string, Target>()
let sharedProjects: ReadonlySet<string> = new Set()
export function shareProjects(projects: ReadonlySet<string>) {
  sharedProjects = projects
}
export function agentOnly(pane: Pane) {
  return sharedProjects.has(pane.cwd) && ['codex', 'claude', 'gemini'].includes(pane.launchKind)
}
export function registerTarget(events: TerminalEvents, generation: string) {
  const target = { ...events, generation }
  targets.set(events.pane.id, target)
  return () => {
    if (targets.get(events.pane.id) === target) targets.delete(events.pane.id)
  }
}

export function needsAttention(p: Pane) {
  return (
    p.attention === 'needs-input' ||
    ((p.turnSeq ?? 0) > 0 &&
      p.turnSeq === p.settledNeedsInputTurnSeq &&
      p.settledDoneTurnSeq !== p.turnSeq)
  )
}

function screen(target: Target) {
  const b = target.term.buffer.active
  const lines = []
  for (let y = Math.max(0, b.cursorY - 9); y < Math.min(target.term.rows, b.cursorY + 7); y++) {
    lines.push(b.getLine(b.baseY + y)?.translateToString(true) ?? '')
  }
  return lines.join('\n')
}

export function unavailable(p: Pane): string | null {
  if (p.agentKind === 'shell' || p.status === 'exited') return '已退出'
  if (needsAttention(p)) return '待本机确认'
  if (p.status === 'working') return '运行中'
  const target = targets.get(p.id)
  if (!target || target.pane.incarnation !== p.incarnation || !agentOnly(p)) return '仅查看'
  const { activity: a, term } = target
  if (a.disposed || a.atShellPrompt || a.phase !== 'running' || p.launchKind !== p.agentKind)
    return '未就绪'
  if (a.agent) {
    const { phase, draft } = a.agent.snapshot()
    if (draft || Date.now() - a.lastUserInputAt < 1000) return '本机正在输入'
    if (phase === 'idle') return null
    return phase === 'working' ? '运行中' : '未就绪'
  }
  const tail = screen(target)
  if (
    detectNeedsInputPrompt(tail) ||
    /(?:^|\n)\s*[›❯>]\s*\d+[.)]\s|trust (?:the |this )?(?:folder|directory|workspace|files)|esc to cancel|confirm you trust|是否信任/i.test(
      tail
    )
  )
    return '待本机确认'
  if (target.interruptedAt !== undefined && a.turnSeq === target.interruptedAt)
    return '请在本机检查输入'
  if (Date.now() - a.lastUserInputAt < 1000 || a.draft.present(term, p.agentKind)) return '本机正在输入'
  if ((p.turnSeq ?? 0) > 0 && (p.settledDoneTurnSeq ?? 0) < (p.turnSeq ?? 0)) return '等待本轮结束'
  if (!term.modes.bracketedPasteMode || !/(?:^|\n)\s*[│┃╭]?\s*[›❯>»](?:\s|$)/u.test(tail))
    return '等待输入提示'
  return null
}

export async function escapePane(link: string, p: Pane, tracked: boolean, createdAt?: number) {
  const target = targets.get(p.id)
  if (!target || !agentOnly(p) || target.pane.incarnation !== p.incarnation)
    throw Error('仅查看的会话不能接收 Esc。')
  const { activity: a, latestRef, generation } = target
  const now = Date.now()
  const current = latestRef.current.pane
  if (
    a.disposed ||
    a.phase !== 'running' ||
    a.atShellPrompt ||
    current.status === 'exited' ||
    current.agentKind !== p.agentKind ||
    current.cwd !== p.cwd ||
    current.boundSessionId !== p.boundSessionId ||
    a.turnSeq !== (p.turnSeq ?? 0) ||
    current.turnSeq !== p.turnSeq ||
    (createdAt !== undefined &&
      (Math.abs(now - createdAt) > 15000 || createdAt + 500 < a.lastTurnArmedAt))
  )
    throw Error('会话或轮次已变化，请核对状态后再停止。')
  if (a.lastUserInputAt > a.lastTurnArmedAt && now - a.lastUserInputAt < 1500)
    throw Error('电脑正在操作，请稍后再试。')
  if (target.lastEscape && now - target.lastEscape < 1500) throw Error('刚刚已发送 Esc，请稍等。')
  if (p.status !== 'working' && !needsAttention(p) && !tracked)
    throw Error('当前没有正在执行的任务，未发送 Esc。')
  target.lastEscape = now
  await invoke('feishu_control', {
    link,
    paneId: p.id,
    generation,
    action: a.agent ? { kind: 'escape', turn: a.agent.turn } : { kind: 'escape' }
  })
}

export function validPrompt(text: string) {
  return (
    !!text.trim() &&
    !/^[\/!$>]/.test(text.trimStart()) &&
    !/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text) &&
    new TextEncoder().encode(text).length <= 8192
  )
}

export async function submit(
  link: string,
  p: Pane,
  text: string,
  live: () => boolean,
  notices: NoticeDelivery
) {
  const target = targets.get(p.id)
  if (!target || unavailable(p) || !validPrompt(text) || !live())
    throw Error('目标或任务已变化，未发送。')
  const { activity: a, latestRef, generation } = target
  const args = { link, paneId: p.id, generation }
  const inputAt = a.lastUserInputAt
  if (a.agent) {
    const seq = a.agent.begin()
    const delivery = notices.start(p, seq)
    const inbox = new PromptInbox(
      args,
      () => {
        const pane = latestRef.current.pane
        return (
          live() &&
          targets.get(p.id) === target &&
          a.turnSeq === seq &&
          !a.disposed &&
          a.phase === 'running' &&
          pane.cwd === p.cwd &&
          pane.agentKind === p.agentKind &&
          (!p.boundSessionId || p.boundSessionId === pane.boundSessionId)
        )
      },
      () => {}
    )
    try {
      const turn = await invoke<string>('feishu_input', {
        ...args,
        text: { message: text },
        onPrompt: inbox.channel
      })
      inbox.start(turn)
      return { seq, delivery, inbox }
    } catch (error) {
      delivery.close()
      a.agent.failed()
      throw error
    }
  }
  target.interruptedAt = a.turnSeq
  await invoke('feishu_input', { ...args, text, onPrompt: new Channel() })
  // Keep the paste and Enter separate for TUIs with paste detection. Recheck
  // the incarnation and abort if local typing, exit or a permission prompt intervened.
  await new Promise((r) => setTimeout(r, 260))
  const current = latestRef.current.pane
  if (
    !live() ||
    targets.get(p.id) !== target ||
    inputAt !== a.lastUserInputAt ||
    a.phase !== 'running' ||
    a.disposed ||
    a.atShellPrompt ||
    current.status !== 'idle' ||
    needsAttention(current) ||
    detectNeedsInputPrompt(screen(target)) ||
    current.cwd !== p.cwd ||
    current.turnSeq !== p.turnSeq ||
    current.boundSessionId !== p.boundSessionId ||
    !target.term.modes.bracketedPasteMode
  ) {
    throw Error('终端有变化，文字可能已填入，未按回车。请在电脑上检查。')
  }
  a.advanceTurn(Date.now(), true)
  const seq = a.turnSeq
  // The PTY can emit completion before the Enter IPC promise resolves.
  const delivery = notices.start(p, seq)
  try {
    target.interruptedAt = seq
    a.lastActivityAt = Date.now()
    latestRef.current.onStatusChange(p.id, 'idle', null, false, 'ack', seq)
    const inbox = new PromptInbox(
      args,
      () => {
        const pane = latestRef.current.pane
        return (
          live() &&
          targets.get(p.id) === target &&
          !a.disposed &&
          a.phase === 'running' &&
          !a.atShellPrompt &&
          a.turnSeq === seq &&
          a.lastUserInputAt === inputAt &&
          pane.cwd === p.cwd &&
          pane.agentKind === 'claude' &&
          (!p.boundSessionId || pane.boundSessionId === p.boundSessionId)
        )
      },
      (pending) => {
        if (
          a.disposed ||
          a.phase !== 'running' ||
          a.turnSeq !== seq ||
          targets.get(p.id) !== target
        )
          return
        a.lastActivityAt = Date.now()
        a.doneSettledAt = 0
        latestRef.current.onStatusChange(
          p.id,
          pending ? 'idle' : 'working',
          null,
          pending,
          pending ? 'prompt' : 'resume',
          seq
        )
      }
    )
    const turn = await invoke<string>('feishu_input', {
      ...args,
      text: null,
      onPrompt: inbox.channel
    })
    inbox.start(turn)
    target.interruptedAt = undefined
    return { seq, delivery, inbox }
  } catch (error) {
    delivery.close()
    throw error
  }
}
