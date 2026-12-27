import type { Card } from './cards'
import type { Outbound } from './layout'
import type { ReactTo } from './replies'

export type Delivery = { status: 'skipped' | 'sent' | 'text' | 'updated'; messageId?: string }
export type Send = (
  payload: Outbound,
  update?: string,
  uuid?: string,
  valid?: () => boolean
) => Promise<Delivery | undefined>

// An optimistic receipt must not delay the job, clutter chat on success,
// or claim success after the final reaction has already superseded it.
export class Receipts {
  private pending = new Map<string, { fallback: string; failed?: boolean; skipped?: boolean }>()
  private cards = new WeakMap<Card, string>()
  constructor(private fallback: (text: string) => Promise<void>) {}
  attach(card: Card, receipt: string | undefined, label: string) {
    if (!receipt || this.pending.size >= 150) return
    this.cards.set(card, receipt)
    this.pending.set(receipt, { fallback: label + ' 已接收' })
  }
  private settle(id: string) {
    const item = this.pending.get(id)
    if (!item) return
    if (item.failed === false || item.skipped === false) this.pending.delete(id)
    else if (item.skipped && item.failed) {
      this.pending.delete(id)
      void this.fallback(item.fallback).catch(() => {})
    }
  }
  edited(card: Card, skipped: boolean) {
    const id = this.cards.get(card)
    const item = id && this.pending.get(id)
    if (!item || !id) return
    item.skipped = skipped
    this.settle(id)
  }
  wrap(react: ReactTo): ReactTo {
    return async (id, state) => {
      if (state !== 'working') this.pending.delete(id)
      const item = this.pending.get(id)
      try {
        await react(id, state)
        if (item) item.failed = false
      } catch {
        if (item) item.failed = true
      }
      this.settle(id)
    }
  }
}
