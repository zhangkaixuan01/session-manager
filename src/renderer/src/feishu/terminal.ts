import { PromptInbox } from './prompts'
import { Channel, invoke } from '@tauri-apps/api/core'
import type { TerminalPaneModel as Pane } from '@shared/types'
import { inspectNativePrompt } from '../terminal/nativePrompt'
import type { NoticeDelivery } from './noticeDelivery'
import type { TerminalEvents } from '../terminal/pane/terminalActivity'
import {
  paneInfo,
  projectShared,
  promptsShared,
  publishPaneInfo,
  requiresBindingReview,
  setPaneProjects,
  type InterruptedInput
} from './paneInfo'

interface Target extends TerminalEvents {
  generation: string
  remotePrompts: boolean
  pending?: boolean
  lastEscape?: number
}
const targets = new Map<string, Target>()
export function shareProjects(projects: ReadonlySet<string>, allowPrompts = true) {
  setPaneProjects(projects, allowPrompts)
}
export function agentOnly(pane: Pane) {
  return projectShared(pane.cwd) && ['codex', 'claude', 'gemini'].includes(pane.launchKind)
}
// A new launch begins at turn zero. Even a draft typed and then erased
// locally changes the context of a pending "create and send" request.
export function pristineTarget(p: Pane) {
  const target = targets.get(p.id)
  return (
    !!target &&
    target.pane.incarnation === p.incarnation &&
    !p.turnSeq &&
    !target.activity.turnSeq &&
    !target.activity.lastUserInputAt
  )
}
export function capabilities(p: Pane) {
  const target = targets.get(p.id)
  const writable =
    !!target &&
    target.pane.incarnation === p.incarnation &&
    !target.activity.disposed &&
    !target.activity.atShellPrompt &&
    target.activity.phase === 'running' &&
    p.status !== 'exited' &&
    p.launchKind === p.agentKind &&
    agentOnly(p) &&
    !requiresBindingReview(p)
  const structured = !!target?.activity.agent && target.pane.incarnation === p.incarnation
  const remotePrompts = writable && promptsShared() && target.remotePrompts
  return { writable, structured, remotePrompts }
}
export function registerTarget(
  events: TerminalEvents,
  generation: string,
  remotePrompts = !!events.activity.agent || events.pane.agentKind === 'claude'
) {
  const target = { ...events, generation, remotePrompts }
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

// A restored PTY starts at turn zero even if its transcript contains many
// messages. A background CLI may not re-address the editor until focus-in.
function editorRecovery(p: Pane, target: Target) {
  const turn = p.turnSeq ?? 0
  if (p.status !== 'idle' || target.activity.turnSeq !== turn) return
  if (turn > 0) {
    if (p.settledDoneTurnSeq === turn) return { kind: p.agentKind, initial: false }
    return
  }
  if (!target.activity.spawned || (p.agentKind !== 'codex' && p.agentKind !== 'claude')) return
  return { kind: p.agentKind, initial: true }
}

// A final redraw and a follow-up can arrive in the same event loop turn.
// Wait for the parser, not the next animation frame of a hidden window.
// This is only a read barrier. The caller still checks the live pane again.
export function waitForRedraw(p: Pane) {
  const target = targets.get(p.id)
  if (!target?.activity.outputPending) return
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      parsed.dispose()
      resolve()
    }
    const timer = setTimeout(finish, 450)
    const parsed = target.term.onWriteParsed(() => {
      if (!target.activity.outputPending) finish()
    })
  })
}

export function unavailable(p: Pane): string | null {
  if (p.agentKind === 'shell' || p.status === 'exited') return '已退出'
  if (needsAttention(p)) return '待本机确认'
  if (p.status === 'working') return '运行中'
  const target = targets.get(p.id)
  if (requiresBindingReview(p)) return '待本机核对关联'
  if (!target || !capabilities(p).writable) return '仅查看'
  const { activity: a, term } = target
  if (target.pending) return '正在提交'
  if (a.agent) {
    const { phase, draft } = a.agent.snapshot()
    if (draft || Date.now() - a.lastUserInputAt < 1000) return '本机正在输入'
    if (phase === 'idle') return null
    return phase === 'working' ? '运行中' : '未就绪'
  }
  const prompt = inspectNativePrompt(term, { recovery: editorRecovery(p, target) })
  if (prompt.blocked) return '待本机确认'
  if (paneInfo(p)?.interrupted?.seq === a.turnSeq) return '请在本机检查输入'
  if (Date.now() - a.lastUserInputAt < 1000 || a.draft.present(term, p.agentKind))
    return '本机正在输入'
  if ((p.turnSeq ?? 0) > 0 && (p.settledDoneTurnSeq ?? 0) < (p.turnSeq ?? 0)) return '等待本轮结束'
  if (a.outputPending) return '等待终端刷新'
  if (!term.modes.bracketedPasteMode) return '等待粘贴模式'
  if (!prompt.editor) return '等待输入提示'
  return null
}

export async function escapePane(link: string, p: Pane, tracked: boolean, createdAt?: number) {
  const target = targets.get(p.id)
  if (!target || !capabilities(p).writable) throw Error('仅查看的会话不能接收 Esc。')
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

export class NotEnqueuedError extends Error {}

function notEnqueued(err: unknown) {
  // The legacy native rejection string is also definitive. Other transport
  // errors must never be treated as evidence that the paste was rejected.
  const reason = err instanceof Error ? err.message : String(err)
  return reason.startsWith('[not-enqueued] ') || reason === '终端繁忙或已断开'
}

function blockInput(target: Target, seq: number, stage: InterruptedInput['stage']) {
  if (targets.get(target.pane.id) === target && target.activity.turnSeq === seq) {
    publishPaneInfo(target.pane, { interrupted: { seq, stage } })
  }
}

// Desktop-only acknowledgement. Never sends keys, resubmits a prompt, clears
// user text or re-enables a stale target after a change of pane or turn.
export function recoverInput(p: Pane, interrupted: InterruptedInput) {
  const target = targets.get(p.id)
  if (
    !target ||
    !capabilities(p).writable ||
    target.pending ||
    target.activity.agent ||
    paneInfo(p)?.interrupted !== interrupted ||
    target.activity.turnSeq !== interrupted.seq
  )
    throw Error('窗格或轮次已变化，请核对当前状态。')
  const { activity: a, term, latestRef } = target
  const now = latestRef.current.pane
  if (
    now.status !== 'idle' ||
    needsAttention(now) ||
    a.atShellPrompt ||
    now.boundSessionId !== p.boundSessionId ||
    now.cwd !== p.cwd ||
    a.outputPending ||
    !term.modes.bracketedPasteMode ||
    a.draft.present(term, now.agentKind) ||
    !a.draft.emptyEditor(term, now.agentKind) ||
    inspectNativePrompt(term).blocked ||
    Date.now() - a.lastUserInputAt < 1000
  )
    throw Error('请先在终端核对任务、清空输入并等待一秒。不能确认空闲时请重新打开会话。')
  if (
    (interrupted.stage === 'submit-unknown' || interrupted.stage === 'enter-refused') &&
    (now.settledDoneTurnSeq ?? 0) < interrupted.seq
  ) {
    a.fallbackTurnArmed = false
    latestRef.current.onStatusChange(p.id, 'idle', null, false, 'recovered', interrupted.seq)
  }
  a.draft.reset()
  publishPaneInfo(p, { interrupted: undefined })
}

export async function submit(
  link: string,
  p: Pane,
  text: string,
  live: () => boolean,
  notices: NoticeDelivery,
  imageId?: string
) {
  const target = targets.get(p.id)
  const latest = target?.latestRef.current.pane
  if (
    !target ||
    !latest ||
    latest.incarnation !== p.incarnation ||
    latest.cwd !== p.cwd ||
    latest.agentKind !== p.agentKind ||
    latest.boundSessionId !== p.boundSessionId ||
    latest.turnSeq !== p.turnSeq ||
    unavailable(latest) ||
    !validPrompt(text) ||
    !live()
  )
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
        text: imageId ? { message: text, imageId } : { message: text },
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
  const before = a.turnSeq
  const decisionEpoch = a.decisionEpoch
  const inspection = { recovery: editorRecovery(p, target), paste: text }
  const editor = inspectNativePrompt(target.term, inspection)
  if (!editor.editor || editor.blocked) throw Error('终端状态已变化，未发送。请核对输入提示。')
  target.pending = true
  try {
    await invoke('feishu_input', { ...args, text, onPrompt: new Channel() })
  } catch (err) {
    target.pending = false
    if (notEnqueued(err)) throw new NotEnqueuedError('终端未接收任务，文字尚未写入，可以重试。')
    blockInput(target, before, 'paste-unknown')
    throw Error('操作未能确认。文字可能已填入，未按回车。请在电脑上核对输入。')
  }
  // Keep the paste and Enter separate for TUIs with paste detection. Recheck
  // the incarnation and abort if local typing, exit or a permission prompt intervened.
  await new Promise((r) => setTimeout(r, 260))
  if (a.outputPending && targets.get(p.id) === target) await waitForRedraw(p)
  target.pending = false
  const current = latestRef.current.pane
  const after =
    !a.disposed && targets.get(p.id) === target
      ? inspectNativePrompt(target.term, { ...inspection, before: editor })
      : undefined
  if (
    !live() ||
    targets.get(p.id) !== target ||
    !capabilities(current).writable ||
    a.turnSeq !== before ||
    inputAt !== a.lastUserInputAt ||
    a.phase !== 'running' ||
    a.disposed ||
    a.atShellPrompt ||
    current.status !== 'idle' ||
    needsAttention(current) ||
    a.outputPending ||
    !after?.editor ||
    after.blocked ||
    current.cwd !== p.cwd ||
    current.turnSeq !== p.turnSeq ||
    current.boundSessionId !== p.boundSessionId ||
    !target.term.modes.bracketedPasteMode
  ) {
    blockInput(target, before, 'pasted')
    throw Error('终端有变化，文字可能已填入，未按回车。请在电脑上检查。')
  }
  a.advanceTurn(Date.now(), true)
  const seq = a.turnSeq
  // The PTY can emit completion before the Enter IPC promise resolves.
  const delivery = notices.start(p, seq)
  try {
    target.pending = true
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
          a.decisionEpoch === decisionEpoch &&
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
    return { seq, delivery, inbox }
  } catch (error) {
    delivery.close()
    blockInput(target, seq, notEnqueued(error) ? 'enter-refused' : 'submit-unknown')
    throw Error(
      notEnqueued(error)
        ? '文字已填入，回车未入队。请在电脑上核对。'
        : '无法确认任务是否已提交。请先在电脑上核对执行记录，避免重复执行。'
    )
  } finally {
    target.pending = false
  }
}
