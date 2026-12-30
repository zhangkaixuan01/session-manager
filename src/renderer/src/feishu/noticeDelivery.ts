import type { TerminalPaneModel } from '@shared/types'
import type { PendingNotice } from '../terminal/desktopNotice'

// Keep a separate deadline for approvals. A final answer can still be
// arriving after the terminal turns idle, before delivery even starts.
export const REPLY_GRACE_MS = 45_000
class Delivery {
  constructor(private timeout = 20_000) {}
  private pending?: Promise<boolean>
  private result?: boolean
  private resolve?: (delivered: boolean) => void
  private timer?: ReturnType<typeof setTimeout>
  wait() {
    if (this.result !== undefined) return Promise.resolve(this.result)
    return (this.pending ??= new Promise<boolean>((resolve) => {
      this.resolve = resolve
      this.timer = setTimeout(() => this.settle(false), this.timeout)
    }))
  }
  settle(delivered: boolean) {
    if (this.result !== undefined) return
    this.result = delivered
    clearTimeout(this.timer)
    this.resolve?.(delivered)
    this.resolve = undefined
  }
  releaseWaiter() {
    if (this.resolve) this.settle(false)
  }
}

export interface TurnDelivery {
  inputSent(delivered: boolean, blockSeq?: number): void
  close(delivered?: boolean): void
}

// A turn may require several independent approvals. Neither the first
// approval's receipt nor a late callback can silence a subsequent alert.
class ApprovalDelivery {
  private seq = 1
  private delivery = new Delivery()
  current(seq = 1) {
    if (seq < this.seq) return
    if (seq > this.seq) {
      this.delivery.settle(false)
      this.seq = seq
      this.delivery = new Delivery()
    }
    return this.delivery
  }
  close() {
    this.delivery.settle(false)
  }
  releaseWaiter() {
    this.delivery.releaseWaiter()
  }
}

export class NoticeDelivery {
  private turns = new Map<
    string,
    {
      incarnation: number
      seq: number
      input: ApprovalDelivery
      result: Delivery
    }
  >()
  start(pane: TerminalPaneModel, seq: number): TurnDelivery {
    const turn = {
      incarnation: pane.incarnation,
      seq,
      input: new ApprovalDelivery(),
      result: new Delivery(REPLY_GRACE_MS + 12_000)
    }
    const previous = this.turns.get(pane.id)
    previous?.input.close()
    previous?.result.settle(false)
    this.turns.set(pane.id, turn)
    return {
      inputSent: (delivered, blockSeq) => turn.input.current(blockSeq)?.settle(delivered),
      close: (delivered = false) => {
        turn.input.close()
        turn.result.settle(delivered)
        if (this.turns.get(pane.id) === turn) this.turns.delete(pane.id)
      }
    }
  }
  wait(notice: PendingNotice) {
    const turn = this.turns.get(notice.paneId)
    if (!turn || turn.incarnation !== notice.incarnation || turn.seq !== notice.seq) return
    return notice.kind === 'needs-input'
      ? turn.input.current(notice.blockSeq)?.wait()
      : turn.result.wait()
  }
  // A temporary disconnect should release current alerts but must not change
  // the route of tasks that will finish after the connection recovers.
  releaseWaiting() {
    for (const turn of this.turns.values()) {
      turn.input.releaseWaiter()
      turn.result.releaseWaiter()
    }
  }
}
