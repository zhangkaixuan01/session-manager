import type { TodoItem } from '@shared/types'
import { completedOrderKey, pendingOrderKey, todosOnDay } from './todoModel'

// A drag only owns one row's position. Do not carry the old list into a
// preview, a commit or a cancel: another writer may have changed it meanwhile.
export interface TodoMove {
  day: string
  completed: boolean
  source: string
  anchor: string
  after: boolean
}

export function previewMove(rows: TodoItem[], move: TodoMove | null): TodoItem[] {
  if (!move) return rows
  const find = (id: string) =>
    rows.findIndex(
      (it) => it.id === id && it.activeDate === move.day && it.completed === move.completed
    )
  const from = find(move.source)
  const anchor = find(move.anchor)
  if (from < 0 || anchor < 0 || from === anchor) return rows
  const to = anchor + Number(move.after) - Number(from < anchor)
  if (to === from) return rows
  const reordered = rows.slice()
  reordered.splice(from, 1)
  reordered.splice(to, 0, rows[from])
  return reordered
}

export function commitMove(items: TodoItem[], move: TodoMove): TodoItem[] {
  const group = todosOnDay(items, move.day).filter((it) => it.completed === move.completed)
  const rows = previewMove(group, move)
  if (rows === group) return items

  // Keep untouched rows' sort keys (and their open Feishu actions) valid.
  const key = move.completed ? completedOrderKey : pendingOrderKey
  const i = rows.findIndex((it) => it.id === move.source)
  const left = i ? key(rows[i - 1]) : key(rows[i + 1]) - 2000
  const right = i + 1 < rows.length ? key(rows[i + 1]) : left + 2000
  const middle = Math.floor((left + right) / 2)
  if (Number.isSafeInteger(middle) && middle > left && middle < right) {
    return items.map((it) => (it === rows[i] ? { ...it, sortOrder: middle } : it))
  }
  // The on-disk sort key is an integer. Re-space this group only if full.
  const base = key(group[0])
  const orders = new Map(rows.map((it, index) => [it, base + index * 1000]))
  return items.map((it) => {
    const sortOrder = orders.get(it)
    return sortOrder === undefined || sortOrder === key(it) ? it : { ...it, sortOrder }
  })
}
