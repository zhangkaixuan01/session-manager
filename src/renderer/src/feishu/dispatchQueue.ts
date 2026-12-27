import type { TerminalPaneModel as Pane } from '@shared/types'
import type { Request } from './bot'
import type { Launch } from './launch'
import { samePane } from './replies'
import type { Targets } from './targets'
import { pristineTarget } from './terminal'

const START_TIMEOUT = 120_000
type Opening = { launch: Launch; at: number; epoch: number; warned?: boolean }
type Ready =
  | { kind: 'expired'; request: Request }
  | { kind: 'failed'; request?: Request; timeout: boolean }
  | { kind: 'waiting'; request?: Request; pane: Pane; state: string }
  | { kind: 'ready'; request?: Request; pane: Pane; direct: boolean }
  | { kind: 'remind'; request: Request; pane: Pane; until: number }

// A launch reserves the pane for its first task before the CLI becomes idle.
// Only takeReady may hand that task over to dispatch. A hold is a reminder,
// never permission to execute. There is no automatic replay after submitting.
//
// Owner       Event                         Next
// opening     second task                   keep first, return second unsent
// opening     reconnect or local input      require preview on readiness
// opening     pristine + ready              reserve for submission or preview
// opening     timeout, pane lost, expired   fail without submitting
// held        ready                         remind once, wait for user
// either      cancellation                  consume request without submitting
// submitting  accepted                      hand off to Replies
// submitting  definitely not enqueued       allow explicit retry only
// submitting  unknown                       consume and ask user to verify
export class DispatchQueue {
  private opening = new Map<string, Opening>()
  private held = new Map<Request, { pane: Pane; until: number }>()
  private submitting = new Map<string, Request>()

  get busy() {
    return !!(this.opening.size || this.held.size || this.submitting.size)
  }
  disconnected() {
    for (const { launch } of this.opening.values()) launch.sendWhenReady = false
  }
  owns(request: Request) {
    return [...this.opening.values()].some(
      ({ launch }) =>
        launch.request === request ||
        (!!request.todo && launch.request?.todo?.id === request.todo.id)
    )
  }
  start(id: string, launch: Launch, epoch: number) {
    if (this.opening.has(id) || this.submitting.has(id))
      throw Error('会话已经启动，任务未发送。请刷新会话列表。')
    if (launch.request) this.held.delete(launch.request)
    this.opening.set(id, { launch, at: Date.now(), epoch })
  }
  starting(p: Pane) {
    const entry = this.opening.get(p.id)
    return (
      !!entry &&
      p.incarnation === 1 &&
      p.cwd === entry.launch.cwd &&
      p.agentKind === entry.launch.provider
    )
  }
  reserved(p: Pane) {
    if (this.submitting.has(p.id)) return '正在提交'
    if (this.starting(p) && this.opening.get(p.id)?.launch.request) return '正在启动'
  }
  // A message sent during a taskless launch may occupy the empty slot, but
  // it was not part of the launch confirmation and always needs a preview.
  offer(p: Pane, request: Request) {
    if (!this.starting(p)) return false
    const entry = this.opening.get(p.id)!
    if (!entry.launch.request && !this.owns(request)) {
      this.held.delete(request)
      entry.launch.request = request
      entry.launch.sendWhenReady = false
    }
    return entry.launch.request === request
  }
  consume(request: Request) {
    if (request.used) throw Error('这条任务已处理或取消，请重新发送。')
    this.held.delete(request)
    for (const { launch } of this.opening.values()) {
      if (launch.request === request) {
        launch.request = undefined
        launch.sendWhenReady = false
      }
    }
    request.used = true
  }
  reserve(p: Pane, request: Request) {
    if (this.reserved(p)) throw Error('会话已有任务正在提交，请稍后重试。')
    if (this.owns(request)) throw Error('这条任务已有会话正在启动，请先取消或等待就绪。')
    const todoId = request.todo?.id
    if (todoId && [...this.submitting.values()].some((r) => r.todo?.id === todoId))
      throw Error('这条待办已经发给会话，请等待处理结果。')
    // A taskless launch can be used as soon as the real terminal is ready.
    // Avoid a stale ready notification when direct send beats the poll.
    if (this.starting(p)) this.opening.delete(p.id)
    this.consume(request)
    this.submitting.set(p.id, request)
    return () => this.submitting.delete(p.id)
  }
  hold(pane: Pane, req: Request) {
    if (this.owns(req)) throw Error('这条任务已有会话正在启动，请稍候。')
    if (this.held.size >= 24) throw Error('保留的任务过多，请先处理部分任务。')
    if (
      [...this.held].some(
        ([r, h]) =>
          h.pane.id === pane.id && r.text === req.text && r.imageId === req.imageId && !r.used
      )
    )
      return false
    this.held.set(req, {
      pane,
      until: Math.min(Date.now() + 600_000, req.imageExpiresAt ?? Infinity)
    })
    return true
  }

  // Consume one event immediately before its handler runs. A network await in
  // that handler must not freeze the remainder of the queue at an old state.
  *takeReady(
    targets: Targets,
    state: (pane: Pane) => string,
    live: () => boolean
  ): Generator<Ready> {
    for (const [id, entry] of this.opening) {
      if (!live()) return
      const { launch, at, epoch } = entry
      const request = launch.request
      const elapsed = Date.now() - at
      if (elapsed < 750) continue
      if (request?.imageExpiresAt !== undefined && Date.now() >= request.imageExpiresAt) {
        this.opening.delete(id)
        yield { kind: 'expired', request }
        continue
      }
      const pane = targets.panes.find((p) => p.id === id && this.starting(p))
      if (!pane) {
        this.opening.delete(id)
        yield { kind: 'failed', request, timeout: false }
        continue
      }
      const status = state(pane)
      if (status !== '空闲') {
        if (elapsed >= START_TIMEOUT) {
          this.opening.delete(id)
          yield { kind: 'failed', request, timeout: true }
        } else if (!entry.warned && (status === '待本机确认' || elapsed > 15000)) {
          entry.warned = true
          yield { kind: 'waiting', request, pane, state: status }
        }
        continue
      }
      this.opening.delete(id)
      const direct =
        !!request &&
        !!launch.sendWhenReady &&
        elapsed < START_TIMEOUT &&
        epoch === targets.epoch &&
        !entry.warned &&
        pristineTarget(pane) &&
        (!launch.session || launch.session.sessionId === pane.boundSessionId) &&
        (!!request.todo || !!request.once || samePane(pane, targets.current))
      yield { kind: 'ready', pane, request, direct }
    }
    for (const [request, held] of this.held) {
      if (!live()) return
      if (request.used || Date.now() >= held.until) {
        this.held.delete(request)
        if (
          !request.used &&
          request.imageExpiresAt !== undefined &&
          Date.now() >= request.imageExpiresAt
        )
          yield { kind: 'expired', request }
        continue
      }
      const pane = targets.panes.find((p) => samePane(held.pane, p))
      if (!pane || !targets.canShare(pane)) {
        this.held.delete(request)
        continue
      }
      if (this.reserved(pane) || state(pane) !== '空闲') continue
      this.held.delete(request)
      yield { kind: 'remind', request, pane, until: held.until }
    }
  }
}
