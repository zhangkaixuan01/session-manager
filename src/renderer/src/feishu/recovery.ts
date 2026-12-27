import type { TaskInfo } from './replies'

const storageKey = 'sm-feishu-progress-v1'
const maximum = 50
const minute = 60_000
type Hint = [id: number, sentMinute: number]
type Snapshot = { key?: string; last: number; hints: Hint[] }
let writer: Recovery | undefined

const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && id < Number.MAX_SAFE_INTEGER

function recent(rows: unknown[]): Hint[] {
  const current = Math.floor(Date.now() / minute)
  const seen = new Set<number>()
  const hints: Hint[] = []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) continue
    const [id, sent] = row
    if (!validId(id) || seen.has(id) || !Number.isSafeInteger(sent)) continue
    if (sent < 0 || sent > current || current - sent >= 60) continue
    seen.add(id)
    hints.push([id, sent])
  }
  return hints.sort((a, b) => b[1] - a[1] || b[0] - a[0]).slice(0, maximum)
}

function read(): Snapshot {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw && raw.length <= 8192) {
      const data = JSON.parse(raw)
      if (validId(data.last) && Array.isArray(data.hints) && data.hints.length <= maximum)
        return { key: data.key, last: data.last, hints: recent(data.hints) }
    }
  } catch {
    // A corrupt or unavailable cache must never prevent normal pairing.
  }
  return { last: 0, hints: [] }
}

export function clearRecovery(keepNumber = false) {
  writer = undefined
  const last = keepNumber ? read().last : 0
  try {
    localStorage.removeItem(storageKey)
    if (last) localStorage.setItem(storageKey, JSON.stringify({ last, hints: [] }))
  } catch {
    // Storage may be disabled. A different authorization scope cannot read it.
  }
}

// These hints carry no pane, recipient, body, title or executable handle.
// Only an explicit credential save or restore supplies a scope from Rust.
export class Recovery {
  private key = ''
  private last = 0
  private previous: Hint[] = []
  private active: Hint[] = []
  private written?: string

  attach(key: string) {
    if (writer === this && this.key === key) return
    writer = undefined
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return
    const stored = read()
    writer = this
    this.key = key
    this.written = undefined
    this.active = []
    this.previous = stored.key === key ? stored.hints : []
    if (stored.key === undefined || stored.key === key)
      this.last = Math.max(this.last, stored.last, ...this.previous.map(([id]) => id))
    this.persist()
  }

  nextId(): string {
    this.last++
    this.persist()
    return 'T' + this.last
  }

  save(tasks: TaskInfo[]) {
    if (writer !== this) return
    const rows: Hint[] = []
    for (const task of tasks) {
      if (!/^T[1-9]\d*$/.test(task.id)) continue
      const id = Number(task.id.slice(1))
      if (!validId(id)) continue
      this.last = Math.max(this.last, id)
      if (['working', 'prompt', 'local', 'pending', 'unknown', 'lost'].includes(task.phase))
        rows.push([id, Math.floor(task.sent / minute)])
    }
    this.active = recent(rows)
    this.persist()
  }

  private persist() {
    if (writer !== this) return
    this.previous = recent(this.previous)
    const hints = recent([...this.active, ...this.previous])
    const value = this.last ? JSON.stringify({ key: this.key, last: this.last, hints }) : ''
    if (this.written === value) return
    try {
      if (value) localStorage.setItem(storageKey, value)
      else localStorage.removeItem(storageKey)
      this.written = value
    } catch {
      // Task submission and delivery are independent of this optional cache.
    }
  }

  summary(): string {
    if (writer !== this) return ''
    this.persist()
    if (!this.previous.length) return ''
    const shown = this.previous.slice(0, 4).map(([id, sent]) => {
      const time = new Date(sent * minute)
      return (
        'T' +
        id +
        ' · ' +
        time.getHours() +
        '时' +
        String(time.getMinutes()).padStart(2, '0') +
        '分'
      )
    })
    const label = this.previous.length > 4 ? '最近 4 项　' : ''
    return (
      '上次连接有 ' +
      this.previous.length +
      ' 项结果待核对，请查看本机。\n' +
      label +
      shown.join('　')
    )
  }
}
