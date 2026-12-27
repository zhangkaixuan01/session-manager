import { randomKey } from './cards'

// Per outbound message, never per HTTP call or per task. An ambiguous send
// must reuse its ID. Leave margin for requests already queued in the client.
const RETRY_WINDOW = 180_000
const DELAYS = [5_000, 15_000, 45_000]

function deliveryId() {
  const h = randomKey()
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16)
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '4' + h.slice(13, 16),
    variant + h.slice(17, 20),
    h.slice(20)
  ].join('-')
}

export class DeliveryAttempt {
  readonly uuid = deliveryId()
  private started?: number
  private attempts = 0
  private nextAt = 0
  private resumed = false
  sending = false
  delivered = false

  get attempted() {
    return this.started !== undefined
  }

  get expired() {
    return this.started !== undefined && Date.now() - this.started >= RETRY_WINDOW
  }
  get automatic() {
    return !this.delivered && !this.expired && this.attempts <= DELAYS.length
  }
  get ready() {
    return this.automatic && !this.sending && Date.now() >= this.nextAt
  }
  reconnect() {
    if (this.delivered || this.expired) return
    // The old request may still be waiting for an HTTP response when the
    // socket reconnects. Never race it, but don't lose the reconnect either.
    if (this.sending) this.resumed = true
    else this.nextAt = this.attempts = 0
  }
  start(manual = false) {
    if (this.sending || this.delivered || this.expired || (!manual && !this.ready)) return false
    this.started ??= Date.now()
    this.sending = true
    return true
  }
  finish(delivered: boolean) {
    if (!this.sending) return
    this.sending = false
    this.delivered = delivered
    this.nextAt = Date.now() + (DELAYS[this.attempts++] ?? 0)
    if (this.resumed) {
      this.resumed = false
      this.reconnect()
    }
  }
}
