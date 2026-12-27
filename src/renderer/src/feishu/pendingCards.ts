import { type Card } from './cards'
import { DeliveryAttempt } from './deliveryAttempt'

// These are reminders only. Replaying transport may re-render a button,
// but can never call a button handler or submit a terminal request.
export class PendingCards {
  private entries = new Map<Card, DeliveryAttempt>()
  constructor(private send: (info: Card, uuid: string) => Promise<boolean>) {}
  get active() {
    return this.entries.size > 0
  }
  add(info: Card, valid: () => boolean) {
    if (this.entries.size >= 48) this.entries.delete(this.entries.keys().next().value!)
    const original = info.valid
    info.valid = () => valid() && (original?.() ?? true)
    this.entries.set(info, new DeliveryAttempt())
    return this.check()
  }
  reconnect() {
    for (const attempt of this.entries.values()) attempt.reconnect()
  }
  async check() {
    await Promise.all(
      [...this.entries].map(async ([info, attempt]) => {
        if (!info.valid?.() || !attempt.automatic || Date.now() >= (info.expiresAt ?? Infinity)) {
          this.entries.delete(info)
          return
        }
        if (!attempt.start()) return
        const sent = await this.send(info, attempt.uuid).catch(() => false)
        attempt.finish(sent)
        if (sent) this.entries.delete(info)
      })
    )
  }
}
