import type { TerminalPaneModel } from '@shared/types'
import type { PendingNotice } from '../terminal/desktopNotice'

// Reply matching may take 8s. Bound the extra wait for a slow or stalled send.
// Start the clock when there is a desktop alert, not when the CLI starts work.
const MAX_WAIT_MS = 20_000
class Delivery {
  private pending?: Promise<boolean>
  private result?: boolean
  private resolve?: (delivered: boolean) => void
  private timer?: ReturnType<typeof setTimeout>
  wait() {
    if (this.result !== undefined) return Promise.resolve(this.result)
    return (this.pending ??= new Promise<boolean>((resolve) => {
      this.resolve = resolve
      this.timer = setTimeout(() => this.settle(false), MAX_WAIT_MS)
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
  inputSent(delivered: boolean): void
  close(delivered?: boolean): void
}

// One entry per active Feishu turn. An input request and the eventual result
// have independent delivery outcomes, even when they share a terminal.
export class NoticeDelivery {
  private turns = new Map<
    string,
    {
      incarnation: number
      seq: number
      input: Delivery
      result: Delivery
    }
  >()
  start(pane: TerminalPaneModel, seq: number): TurnDelivery {
    const turn = {
      incarnation: pane.incarnation,
      seq,
      input: new Delivery(),
      result: new Delivery()
    }
    const previous = this.turns.get(pane.id)
    previous?.input.settle(false)
    previous?.result.settle(false)
    this.turns.set(pane.id, turn)
    return {
      inputSent: (delivered) => turn.input.settle(delivered),
      close: (delivered = false) => {
        turn.input.settle(false)
        turn.result.settle(delivered)
        if (this.turns.get(pane.id) === turn) this.turns.delete(pane.id)
      }
    }
  }
  wait(notice: PendingNotice) {
    const turn = this.turns.get(notice.paneId)
    if (!turn || turn.incarnation !== notice.incarnation || turn.seq !== notice.seq) return
    return (notice.kind === 'needs-input' ? turn.input : turn.result).wait()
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
