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

export function isValidTodoItem(raw: unknown): raw is TodoItem {
  if (!raw || typeof raw !== 'object') return false
  const o = raw as Record<string, unknown>
  return (
    typeof o.id === 'string' &&
    typeof o.text === 'string' &&
    typeof o.activeDate === 'string' &&
    typeof o.createdDate === 'string' &&
    typeof o.completed === 'boolean' &&
    typeof o.createdAt === 'number'
  )
}

export function normalizeTodoItem(it: TodoItem): TodoItem {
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

export function loadCachedTodos(todayKey: string): TodoItem[] {
  try {
    const raw = localStorage.getItem(TODOS_LOCAL_CACHE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid = parsed.filter(isValidTodoItem).map(normalizeTodoItem)
    return rolloverUnfinishedTodos(valid, todayKey).items
  } catch {
    return []
  }
}

let todoSeq = 0
export function mintTodoId(): string {
  todoSeq += 1
  return `todo-${Date.now()}-${todoSeq}`
}

export function addDailyTodo(prev: TodoItem[], trimmed: string, targetDate: string, now: number) {
  let maxOrder = now - 1000
  for (const it of prev) {
    if (!it.completed && it.activeDate === targetDate) {
      maxOrder = Math.max(maxOrder, pendingOrderKey(it))
    }
  }
  const entry: TodoItem = {
    id: mintTodoId(),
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
      if (it.completed && it.activeDate === target.activeDate) {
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
      // 若在往日历史视图里把某条取消完成，自动顺延归入今日，避免遗留在历史日期不可见
      activeDate: !nextCompleted && it.activeDate < currToday ? currToday : it.activeDate
    }
  })
  return next
}
