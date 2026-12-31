import type { TodoItem } from '@shared/types'

export const TODOS_LOCAL_CACHE_KEY = 'sm-daily-todos-v1'
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 获取用户本地时区日历键 YYYY-MM-DD（严禁使用 UTC toISOString，保证本地零点精准切日） */
export function getLocalDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [yRaw, mRaw, dRaw] = dateKey.split('-')
  const y = Number.parseInt(yRaw ?? '', 10)
  const m = Number.parseInt(mRaw ?? '', 10)
  const d = Number.parseInt(dRaw ?? '', 10)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return getLocalDateKey()
  }
  const dt = new Date(y, m - 1, d + deltaDays)
  return getLocalDateKey(dt)
}

function formatShortMonthDay(dateKey: string): string {
  const parts = dateKey.split('-')
  const m = Number.parseInt(parts[1] ?? '', 10)
  const d = Number.parseInt(parts[2] ?? '', 10)
  if (!Number.isFinite(m) || !Number.isFinite(d)) return dateKey
  return `${m}/${d}`
}

export function formatDateHeaderLabel(dateKey: string, todayKey: string): string {
  const [yRaw, mRaw, dRaw] = dateKey.split('-')
  const y = Number.parseInt(yRaw ?? '', 10)
  const m = Number.parseInt(mRaw ?? '', 10)
  const d = Number.parseInt(dRaw ?? '', 10)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return dateKey

  const md = `${m}月${d}日`
  if (dateKey === todayKey) return `今日 · ${md}`
  if (dateKey === shiftDateKey(todayKey, -1)) return `昨日 · ${md}`

  const dt = new Date(y, m - 1, d)
  const wd = WEEKDAY_NAMES[dt.getDay()] ?? ''
  const nowYear = new Date().getFullYear()
  return y === nowYear ? `${md} ${wd}` : `${y}年${md}`
}

export function carryoverBadgeLabel(createdDate: string, activeDate: string): string {
  if (createdDate === shiftDateKey(activeDate, -1)) return '昨日顺延'
  return `${formatShortMonthDay(createdDate)} 顺延`
}

export const CALENDAR_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const

interface CalendarCell {
  dateKey: string
  day: number
  inCurrentMonth: boolean
}

export function parseYmFromDateKey(dateKey: string): { year: number; month: number } {
  const parts = dateKey.split('-')
  const y = Number.parseInt(parts[0] ?? '', 10)
  const m = Number.parseInt(parts[1] ?? '', 10)
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) {
    const now = new Date()
    return { year: now.getFullYear(), month: now.getMonth() + 1 }
  }
  return { year: y, month: m }
}

export function buildMonthGrid(year: number, month: number): CalendarCell[] {
  const firstDay = new Date(year, month - 1, 1)
  // 周一作为第一列（0..6 => 周一..周日）
  const mondayOffset = (firstDay.getDay() + 6) % 7
  const daysInMonth = new Date(year, month, 0).getDate()
  const totalCells = mondayOffset + daysInMonth <= 35 ? 35 : 42

  const cells: CalendarCell[] = []
  for (let i = 0; i < totalCells; i++) {
    const dt = new Date(year, month - 1, 1 - mondayOffset + i)
    cells.push({
      dateKey: getLocalDateKey(dt),
      day: dt.getDate(),
      inCurrentMonth: dt.getFullYear() === year && dt.getMonth() + 1 === month
    })
  }
  return cells
}

/**
 * 跨日顺延核心纯函数：凡是归属日期早于今日（`activeDate < todayKey`）且尚未点击完成的待办，
 * 自动将其 `activeDate` 顺延至 `todayKey`（保留原 `createdDate`）；已完成项留在完成当日不动。
 */
export function rolloverUnfinishedTodos(
  items: TodoItem[],
  todayKey: string
): { items: TodoItem[]; changed: boolean } {
  let changed = false
  const next = items.map((item) => {
    if (!item.completed && item.activeDate < todayKey) {
      changed = true
      return {
        ...item,
        activeDate: todayKey
      }
    }
    return item
  })
  return { items: changed ? next : items, changed }
}

function isValidTodoItem(raw: unknown): raw is TodoItem {
  if (!raw || typeof raw !== 'object') return false
  const o = raw as Record<string, unknown>
  return (
    typeof o.id === 'string' &&
    o.id.length > 0 &&
    typeof o.text === 'string' &&
    typeof o.activeDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(o.activeDate) &&
    shiftDateKey(o.activeDate, 0) === o.activeDate &&
    typeof o.createdDate === 'string' &&
    typeof o.completed === 'boolean' &&
    Number.isSafeInteger(o.createdAt) &&
    (o.completedAt == null || Number.isSafeInteger(o.completedAt)) &&
    (o.sortOrder == null || Number.isSafeInteger(o.sortOrder))
  )
}

function normalizeTodoItem(it: TodoItem): TodoItem {
  return {
    ...it,
    completedAt: typeof it.completedAt === 'number' ? it.completedAt : null,
    sortOrder:
      typeof it.sortOrder === 'number' && Number.isFinite(it.sortOrder) ? it.sortOrder : undefined
  }
}

export function pendingOrderKey(it: TodoItem): number {
  return it.sortOrder ?? it.createdAt
}

export function completedOrderKey(it: TodoItem): number {
  return it.sortOrder ?? it.completedAt ?? it.createdAt
}

export function todosOnDay(items: TodoItem[], day: string): TodoItem[] {
  return items
    .filter((it) => it.activeDate === day)
    .sort((a, b) => {
      if (a.completed !== b.completed) return a.completed ? 1 : -1
      const key = a.completed ? completedOrderKey : pendingOrderKey
      return key(a) - key(b) || a.createdAt - b.createdAt
    })
}

export type MutateTodos = (
  change: (items: TodoItem[], day: string, now: number) => TodoItem[],
  now?: number
) => void

export function parseTodoRows(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw) || !raw.every(isValidTodoItem))
    throw new Error('待办记录格式异常，已保留原数据')
  if (new Set(raw.map((it) => it.id)).size !== raw.length)
    throw new Error('待办编号重复，已保留原数据')
  return raw.map(normalizeTodoItem)
}

// Only a read-only fallback may filter damaged rows. A migration must never
// write that partial list over the only copy of the original cache.
export function loadCachedTodos(mode: 'migrate' | 'preview'): TodoItem[] {
  try {
    const raw = localStorage.getItem(TODOS_LOCAL_CACHE_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (mode === 'preview' && Array.isArray(parsed))
      return parsed.filter(isValidTodoItem).map(normalizeTodoItem)
    return parseTodoRows(parsed)
  } catch {
    if (mode === 'migrate') throw Error('待办缓存无法完整读取，已暂停迁移并保留原数据')
    return []
  }
}

let todoSeq = 0
export function mintTodoId(): string {
  todoSeq += 1
  return `todo-${Date.now()}-${todoSeq}`
}

export function addDailyTodo(
  prev: TodoItem[],
  trimmed: string,
  targetDate: string,
  now: number,
  id = mintTodoId()
) {
  let maxOrder = now - 1000
  for (const it of prev) {
    if (!it.completed && it.activeDate === targetDate) {
      maxOrder = Math.max(maxOrder, pendingOrderKey(it))
    }
  }
  const entry: TodoItem = {
    id,
    text: trimmed,
    activeDate: targetDate,
    createdDate: targetDate,
    completed: false,
    completedAt: null,
    createdAt: now,
    sortOrder: Math.max(now, maxOrder + 1000)
  }
  return [...prev, entry]
}

export function toggleDailyTodo(prev: TodoItem[], id: string, currToday: string, now: number) {
  const target = prev.find((it) => it.id === id)
  if (!target) return prev
  const nextCompleted = !target.completed
  let nextCompletedAt: number | null = null
  if (nextCompleted) {
    let maxDone = now - 1000
    for (const it of prev) {
      if (it.completed && it.activeDate === currToday) {
        maxDone = Math.max(maxDone, completedOrderKey(it))
      }
    }
    nextCompletedAt = Math.max(now, maxDone + 1000)
  }
  const next = prev.map((it) => {
    if (it.id !== id) return it
    return {
      ...it,
      completed: nextCompleted,
      completedAt: nextCompleted ? now : null,
      sortOrder: nextCompletedAt ?? now,
      // Explicit completion is archived today. Restoring a historical row also
      // brings it to today, even after a backwards clock or time-zone change.
      activeDate: currToday
    }
  })
  return next
}
