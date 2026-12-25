import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import { createPortal } from 'react-dom'
import {
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Pencil,
  Plus,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import type { TodoItem } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { isImeComposing } from '../utils'
import { useSnapshotWriter, type SnapshotFlusher } from './useSnapshotWriter'

const TODOS_LOCAL_CACHE_KEY = 'sm-daily-todos-v1'
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 获取用户本地时区日历键 YYYY-MM-DD（严禁使用 UTC toISOString，保证本地零点精准切日） */
function getLocalDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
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

function formatDateHeaderLabel(dateKey: string, todayKey: string): string {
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

function carryoverBadgeLabel(createdDate: string, activeDate: string): string {
  if (createdDate === shiftDateKey(activeDate, -1)) return '昨日顺延'
  return `${formatShortMonthDay(createdDate)} 顺延`
}

const CALENDAR_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const

interface CalendarCell {
  dateKey: string
  day: number
  inCurrentMonth: boolean
}

function parseYmFromDateKey(dateKey: string): { year: number; month: number } {
  const parts = dateKey.split('-')
  const y = Number.parseInt(parts[0] ?? '', 10)
  const m = Number.parseInt(parts[1] ?? '', 10)
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) {
    const now = new Date()
    return { year: now.getFullYear(), month: now.getMonth() + 1 }
  }
  return { year: y, month: m }
}

function buildMonthGrid(year: number, month: number): CalendarCell[] {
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
function rolloverUnfinishedTodos(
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
    typeof o.text === 'string' &&
    typeof o.activeDate === 'string' &&
    typeof o.createdDate === 'string' &&
    typeof o.completed === 'boolean' &&
    typeof o.createdAt === 'number'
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

function pendingOrderKey(it: TodoItem): number {
  return it.sortOrder ?? it.createdAt
}

function completedOrderKey(it: TodoItem): number {
  return it.sortOrder ?? it.completedAt ?? it.createdAt
}

function loadCachedTodos(todayKey: string): TodoItem[] {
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

interface DraggingTodoGhost {
  id: string
  indexLabel: number
  text: string
  completed: boolean
  rolledOverLabel: string | null
  left: number
  width: number
  initialY: number
}

let todoSeq = 0
function mintTodoId(): string {
  todoSeq += 1
  return `todo-${Date.now()}-${todoSeq}`
}

export const TodoPanel = memo(function TodoPanel({
  flushRef,
  hasActiveTerminal = false,
  onSendToTerminal,
  onToast
}: {
  flushRef?: MutableRefObject<SnapshotFlusher | null>
  hasActiveTerminal?: boolean
  onSendToTerminal?: (text: string) => void
  onToast?: (kind: 'success' | 'error' | 'info', text: string) => void
}) {
  const [todayKey, setTodayKey] = useState<string>(() => getLocalDateKey())
  const [selectedDate, setSelectedDate] = useState<string>(() => getLocalDateKey())
  const [items, setItems] = useState<TodoItem[]>(() => loadCachedTodos(getLocalDateKey()))
  const [newText, setNewText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [dateMenuPos, setDateMenuPos] = useState<{
    x: number
    y: number
    year: number
    month: number
    mode: 'day' | 'month' | 'year'
    yearPageEnd: number
  } | null>(null)
  const [todoCtxMenu, setTodoCtxMenu] = useState<{
    itemId: string
    x: number
    y: number
  } | null>(null)
  const [draggingTodo, setDraggingTodo] = useState<DraggingTodoGhost | null>(null)

  const itemsRef = useRef(items)
  itemsRef.current = items
  const todayKeyRef = useRef(todayKey)
  todayKeyRef.current = todayKey
  const selectedDateRef = useRef(selectedDate)
  selectedDateRef.current = selectedDate
  const [ready, setReady] = useState(!isTauriRuntime())
  const [readError, setReadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const savedItems = useRef<TodoItem[] | null>(null)
  const dateBtnRef = useRef<HTMLButtonElement | null>(null)
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const suppressRowClickUntilRef = useRef(0)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  // 只有确实没有磁盘文件时才迁移缓存。成功读取的 [] 表示用户已清空列表。
  useEffect(() => {
    if (!isTauriRuntime()) return
    let cancelled = false
    setReadError(null)
    void api
      .loadTodos()
      .then((disk) => {
        if (cancelled) return
        if (disk !== null && (!Array.isArray(disk) || !disk.every(isValidTodoItem))) {
          throw new Error('待办记录格式异常')
        }
        const initial =
          disk === null ? loadCachedTodos(todayKeyRef.current) : disk.map(normalizeTodoItem)
        savedItems.current = disk === null && initial.length ? null : initial
        setItems(rolloverUnfinishedTodos(initial, todayKeyRef.current).items)
        setReady(true)
      })
      .catch((err) => {
        if (!cancelled) setReadError(String(err))
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const save = useCallback(async (value: TodoItem[]) => {
    if (isTauriRuntime() && value !== savedItems.current) {
      await api.saveTodos(value)
      savedItems.current = value
    }
    try {
      localStorage.setItem(TODOS_LOCAL_CACHE_KEY, JSON.stringify(value))
    } catch (err) {
      if (!isTauriRuntime()) throw err
    }
  }, [])
  const { flush, pending, error: saveError } = useSnapshotWriter(ready ? items : null, save, 240)

  useEffect(() => {
    if (!flushRef) return
    flushRef.current = { flush, pending }
    return () => {
      flushRef.current = null
    }
  }, [flushRef, flush, pending])

  // 跨零点自动切日与未完成顺延（应用彻夜不关也能在 00:00 自动把昨日未完成顺延到新今日）
  useEffect(() => {
    const checkRollover = () => {
      const nowKey = getLocalDateKey()
      const prevToday = todayKeyRef.current
      if (nowKey === prevToday) return
      todayKeyRef.current = nowKey
      setTodayKey(nowKey)
      setItems((prev) => {
        const rolled = rolloverUnfinishedTodos(prev, nowKey)
        return rolled.items
      })
      setSelectedDate((currSel) => (currSel === prevToday ? nowKey : currSel))
    }
    const onVisibility = () => {
      if (!document.hidden) checkRollover()
    }
    const timer = setInterval(checkRollover, 30_000)
    window.addEventListener('focus', checkRollover)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', checkRollover)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    if (editingId) {
      requestAnimationFrame(() => {
        const el = editInputRef.current
        if (!el) return
        el.focus()
        const len = el.value.length
        el.setSelectionRange(len, len)
      })
    }
  }, [editingId])

  useEffect(() => {
    if (!dateMenuPos && !todoCtxMenu) return
    const closeAll = () => {
      setDateMenuPos(null)
      setTodoCtxMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (todoCtxMenu) {
        setTodoCtxMenu(null)
        return
      }
      setDateMenuPos((prev) => {
        if (!prev) return null
        if (prev.mode !== 'day') return { ...prev, mode: 'day' }
        return null
      })
    }
    window.addEventListener('pointerdown', closeAll)
    window.addEventListener('resize', closeAll)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', closeAll)
      window.removeEventListener('resize', closeAll)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [dateMenuPos, todoCtxMenu])

  const isToday = selectedDate === todayKey

  // 当前所选日期下的待办（未完成排上方并按 sortOrder/创建时间升序，已完成沉底并按完成顺序升序）
  const dayItems = useMemo(() => {
    const filtered = items.filter((it) => it.activeDate === selectedDate)
    const pending = filtered
      .filter((it) => !it.completed)
      .sort((a, b) => pendingOrderKey(a) - pendingOrderKey(b) || a.createdAt - b.createdAt)
    const done = filtered
      .filter((it) => it.completed)
      .sort((a, b) => completedOrderKey(a) - completedOrderKey(b) || a.createdAt - b.createdAt)
    return [...pending, ...done]
  }, [items, selectedDate])

  const dayItemsRef = useRef(dayItems)
  dayItemsRef.current = dayItems

  const completedCount = useMemo(() => dayItems.filter((it) => it.completed).length, [dayItems])

  // 各日期的历史完成与待办计数索引（供月历圆点标记与悬停提示）
  const dateStatsMap = useMemo(() => {
    const summary = new Map<string, { total: number; done: number }>()
    for (const it of items) {
      const entry = summary.get(it.activeDate) ?? { total: 0, done: 0 }
      entry.total += 1
      if (it.completed) entry.done += 1
      summary.set(it.activeDate, entry)
    }
    return summary
  }, [items])

  const handleAddTodo = useCallback(() => {
    const trimmed = newText.trim()
    if (!trimmed) return
    const targetDate = todayKeyRef.current
    const now = Date.now()
    setItems((prev) => {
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
      const next = [...prev, entry]
      return next
    })
    setSelectedDate(targetDate)
    setNewText('')
  }, [newText])

  const handleToggleComplete = useCallback((id: string) => {
    const currToday = todayKeyRef.current
    const now = Date.now()
    setItems((prev) => {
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
    })
  }, [])

  const handleDeleteTodo = useCallback((id: string) => {
    setItems((prev) => {
      const next = prev.filter((it) => it.id !== id)
      return next
    })
  }, [])

  const commitInlineEdit = useCallback(() => {
    if (!editingId) return
    const trimmed = editingText.trim()
    const targetId = editingId
    setEditingId(null)
    if (!trimmed) return
    setItems((prev) => {
      const next = prev.map((it) => (it.id === targetId ? { ...it, text: trimmed } : it))
      return next
    })
  }, [editingId, editingText])

  const toggleDateMenu = useCallback(() => {
    setTodoCtxMenu(null)
    if (dateMenuPos) {
      setDateMenuPos(null)
      return
    }
    const box = dateBtnRef.current?.getBoundingClientRect()
    if (!box) return
    const menuW = 236
    const estH = 266
    const x = Math.max(8, Math.min(box.left, window.innerWidth - menuW - 8))
    const y =
      box.bottom + 4 + estH > window.innerHeight - 8
        ? Math.max(8, box.top - estH - 4)
        : box.bottom + 4
    const { year, month } = parseYmFromDateKey(selectedDateRef.current)
    const todayYm = parseYmFromDateKey(todayKeyRef.current)
    setDateMenuPos({
      x,
      y,
      year,
      month,
      mode: 'day',
      yearPageEnd: Math.max(year, todayYm.year)
    })
  }, [dateMenuPos])

  // 按住待办上下拖动自由调整顺序（未完成组与已完成组内实时换位并同步更新序号，Esc 可撤销）
  const handleRowPointerDown = useCallback(
    (sourceItem: TodoItem, startEv: React.PointerEvent<HTMLDivElement>) => {
      if (startEv.button !== 0) return
      const targetEl = startEv.target as HTMLElement | null
      if (targetEl?.closest('button, input, textarea')) return
      if (editingId !== null) return

      const sameGroupCount = dayItemsRef.current.filter(
        (it) => it.completed === sourceItem.completed
      ).length
      if (sameGroupCount < 2) return

      const selfInitialEl = rowElsRef.current.get(sourceItem.id)
      if (!selfInitialEl) return
      const initialBox = selfInitialEl.getBoundingClientRect()

      const startX = startEv.clientX
      const startY = startEv.clientY
      const grabOffsetY = startY - initialBox.top
      const sourceId = sourceItem.id
      const sourceCompleted = sourceItem.completed
      const targetDate = selectedDateRef.current
      const snapshotBeforeDrag = itemsRef.current

      let dragging = false
      let rafId: number | null = null
      let latestX = startX
      let latestY = startY

      const reorderTowardY = (cy: number) => {
        const selfEl = rowElsRef.current.get(sourceId)
        if (selfEl) {
          const selfBox = selfEl.getBoundingClientRect()
          if (cy >= selfBox.top && cy <= selfBox.bottom) return
        }

        const groupItems = dayItemsRef.current.filter((it) => it.completed === sourceCompleted)
        const currIdx = groupItems.findIndex((it) => it.id === sourceId)
        if (currIdx === -1 || groupItems.length < 2) return

        let targetIdx = currIdx
        if (cy < (selfEl?.getBoundingClientRect().top ?? cy)) {
          for (let i = currIdx - 1; i >= 0; i--) {
            const box = rowElsRef.current.get(groupItems[i]!.id)?.getBoundingClientRect()
            if (!box) continue
            if (cy < box.top + box.height / 2) {
              targetIdx = i
            } else {
              break
            }
          }
        } else {
          for (let i = currIdx + 1; i < groupItems.length; i++) {
            const box = rowElsRef.current.get(groupItems[i]!.id)?.getBoundingClientRect()
            if (!box) continue
            if (cy > box.top + box.height / 2) {
              targetIdx = i
            } else {
              break
            }
          }
        }

        if (targetIdx === currIdx) return

        const reordered = [...groupItems]
        const [moved] = reordered.splice(currIdx, 1)
        if (!moved) return
        reordered.splice(targetIdx, 0, moved)

        const baseKey = Math.min(
          ...reordered.map((it) => (sourceCompleted ? completedOrderKey(it) : pendingOrderKey(it)))
        )
        const nextOrderById = new Map<string, number>()
        reordered.forEach((it, idx) => {
          nextOrderById.set(it.id, baseKey + idx * 1000)
        })

        // 同步更新浮标上的实时序号
        const doneOffset = sourceCompleted
          ? dayItemsRef.current.filter((it) => !it.completed).length
          : 0
        setDraggingTodo((prev) =>
          prev ? { ...prev, indexLabel: doneOffset + targetIdx + 1 } : prev
        )

        setItems((prev) =>
          prev.map((it) => {
            if (it.activeDate !== targetDate || it.completed !== sourceCompleted) return it
            const assigned = nextOrderById.get(it.id)
            if (assigned === undefined) return it
            return { ...it, sortOrder: assigned }
          })
        )
      }

      const tickDrag = () => {
        rafId = null
        if (!dragging) return

        let ghostY = latestY - grabOffsetY
        let didAutoScroll = false
        const scrollEl = listScrollRef.current
        if (scrollEl) {
          const listBox = scrollEl.getBoundingClientRect()
          ghostY = Math.max(
            listBox.top - 6,
            Math.min(ghostY, listBox.bottom - initialBox.height + 6)
          )
          // 靠近列表上下边缘时持续自动平滑滚屏
          const edgeZone = 26
          if (latestY < listBox.top + edgeZone && scrollEl.scrollTop > 0) {
            scrollEl.scrollTop -= Math.ceil((listBox.top + edgeZone - latestY) * 0.35)
            didAutoScroll = true
          } else if (
            latestY > listBox.bottom - edgeZone &&
            scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight
          ) {
            scrollEl.scrollTop += Math.ceil((latestY - (listBox.bottom - edgeZone)) * 0.35)
            didAutoScroll = true
          }
        }

        if (dragGhostRef.current) {
          dragGhostRef.current.style.transform = `translate3d(0, ${Math.round(ghostY)}px, 0)`
        }
        reorderTowardY(latestY)
        if (didAutoScroll && rafId === null) {
          rafId = requestAnimationFrame(tickDrag)
        }
      }

      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        dragCleanupRef.current = null
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
        setDraggingTodo(null)
      }
      dragCleanupRef.current = cleanup

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX
        latestY = ev.clientY
        if (!dragging && Math.hypot(latestX - startX, latestY - startY) > 4) {
          dragging = true
          setDateMenuPos(null)
          setTodoCtxMenu(null)
          window.getSelection()?.removeAllRanges()
          document.body.style.cursor = 'grabbing'
          document.body.style.userSelect = 'none'

          const currIdx = dayItemsRef.current.findIndex((it) => it.id === sourceId)
          const liveBox = rowElsRef.current.get(sourceId)?.getBoundingClientRect() ?? initialBox
          const rolledOver = sourceItem.createdDate < sourceItem.activeDate
          setDraggingTodo({
            id: sourceId,
            indexLabel: currIdx >= 0 ? currIdx + 1 : 1,
            text: sourceItem.text,
            completed: sourceItem.completed,
            rolledOverLabel: rolledOver
              ? carryoverBadgeLabel(sourceItem.createdDate, sourceItem.activeDate)
              : null,
            left: liveBox.left,
            width: liveBox.width,
            initialY: Math.round(latestY - grabOffsetY)
          })
        }
        if (!dragging) return
        if (rafId === null) {
          rafId = requestAnimationFrame(tickDrag)
        }
      }

      const onUp = () => {
        const wasDragging = dragging
        cleanup()
        if (wasDragging) {
          suppressRowClickUntilRef.current = Date.now() + 240
        }
      }

      const onCancel = () => {
        const wasDragging = dragging
        cleanup()
        if (wasDragging) {
          setItems(snapshotBeforeDrag)
        }
      }

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape' && dragging) {
          ev.preventDefault()
          ev.stopPropagation()
          suppressRowClickUntilRef.current = Date.now() + 240
          cleanup()
          setItems(snapshotBeforeDrag)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    },
    [editingId]
  )

  if (!ready) {
    return (
      <section data-sm-todo-zone="" className="h-full overflow-auto p-3 text-xs">
        {!readError ? (
          '正在读取待办…'
        ) : (
          <>
            <p role="alert" className="break-words">
              待办读取失败，已暂停保存。{readError}
            </p>
            <button className="mt-2 underline" onClick={() => setAttempt((n) => n + 1)}>
              重试读取待办
            </button>
            {items.length > 0 && (
              <>
                <p className="mt-3">上次缓存（只读）</p>
                <pre className="mt-1 whitespace-pre-wrap break-words select-text">
                  {items.map((it) => (it.completed ? '✓ ' : '□ ') + it.text).join('\n')}
                </pre>
              </>
            )}
          </>
        )}
      </section>
    )
  }

  return (
    <section
      data-sm-todo-zone=""
      className="flex h-full min-h-0 flex-col bg-[var(--sm-surface)] select-none"
    >
      {saveError && (
        <div role="alert" className="shrink-0 break-words bg-red-500/10 px-3 py-2 text-xs">
          待办暂未保存。{saveError}
          <button className="ml-2 underline" onClick={() => void flush().catch(() => {})}>
            重试
          </button>
        </div>
      )}
      {/* 1. 紧凑日期顶栏：按日期分界，支持前后翻日或一键切回今日 */}
      <div className="flex h-[32px] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-2">
        <div className="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            title="前一天"
            onClick={() => setSelectedDate((d) => shiftDateKey(d, -1))}
            className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>

          <button
            ref={dateBtnRef}
            type="button"
            title="切换查看日期"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={toggleDateMenu}
            className="inline-flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] font-medium text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover-strong)]"
          >
            <Calendar className="h-3 w-3 shrink-0 text-[var(--sm-muted)]" strokeWidth={1.85} />
            <span className="truncate">{formatDateHeaderLabel(selectedDate, todayKey)}</span>
          </button>

          <button
            type="button"
            title="后一天"
            disabled={selectedDate >= todayKey}
            onClick={() =>
              setSelectedDate((d) => {
                const next = shiftDateKey(d, 1)
                return next > todayKey ? todayKey : next
              })
            }
            className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)] disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>

          {!isToday && (
            <button
              type="button"
              onClick={() => setSelectedDate(todayKey)}
              className="ml-0.5 shrink-0 rounded-full border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-2 py-px text-[10.5px] font-medium text-[var(--sm-fg-subtle)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              回今日
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 pr-0.5">
          <button
            type="button"
            title="复制全部待办为 JSON。保留全部未完成项，已完成项按总数 5,000 条上限保留"
            className="rounded p-1 text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)]"
            onClick={() =>
              void api
                .copyText(JSON.stringify(items, null, 2))
                .then(() => onToast?.('info', '已复制全部待办记录'))
                .catch((e) => onToast?.('error', String(e)))
            }
          >
            <Copy className="h-3 w-3" />
          </button>
          {dayItems.length > 0 && (
            <span className="font-mono text-[10.5px] tabular-nums text-[var(--sm-muted)]">
              {completedCount}/{dayItems.length}
            </span>
          )}
        </div>
      </div>

      {/* 2. 今日快速添加输入框（回车直接入列并保持焦点连续添加，长文本自动换行增高） */}
      {isToday ? (
        <div className="flex shrink-0 items-start gap-2 border-b border-[var(--sm-border)] px-3 py-1.5">
          <Plus
            className="mt-[2px] h-3.5 w-3.5 shrink-0 text-[var(--sm-faint)]"
            strokeWidth={1.9}
          />
          <div className="grid max-h-[96px] min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-y-auto">
            <div
              aria-hidden="true"
              className="invisible col-start-1 row-start-1 text-xs leading-[18px] whitespace-pre-wrap break-words"
            >
              {newText ? (newText.endsWith('\n') ? `${newText}\u200b` : newText) : '\u200b'}
            </div>
            <textarea
              rows={1}
              value={newText}
              onChange={(e) => setNewText(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleAddTodo()
                } else if (e.key === 'Escape' && newText) {
                  e.stopPropagation()
                  setNewText('')
                }
              }}
              placeholder="添加今日待办…"
              className="col-start-1 row-start-1 h-full w-full resize-none overflow-hidden bg-transparent text-xs leading-[18px] break-words text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-faint)]"
            />
          </div>
          {newText.trim().length > 0 && (
            <button
              type="button"
              onClick={handleAddTodo}
              className="shrink-0 rounded bg-[var(--sm-inset)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--sm-fg-subtle)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              添加
            </button>
          )}
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--sm-border)] bg-[var(--sm-inset)]/60 px-3 py-1 text-[11px] text-[var(--sm-muted)]">
          <span>该日未完成项已自动顺延至今日</span>
          <button
            type="button"
            onClick={() => setSelectedDate(todayKey)}
            className="font-medium text-[var(--sm-fg-subtle)] hover:text-[var(--sm-fg)]"
          >
            去今日添加 →
          </button>
        </div>
      )}

      {/* 3. 待办清单：支持按住上下拖拽换位、点击文字修改、右侧圆圈点击完成 */}
      <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {dayItems.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 py-6 text-center text-[11.5px] text-[var(--sm-faint)]">
            {isToday ? '今日暂无待办' : '该日期无已完成记录'}
          </div>
        ) : (
          <div className="space-y-0.5">
            {dayItems.map((item, index) => {
              const isEditing = editingId === item.id
              const isDragged = draggingTodo?.id === item.id
              const rolledOver = item.createdDate < item.activeDate
              return (
                <div
                  key={item.id}
                  ref={(el) => {
                    if (el) rowElsRef.current.set(item.id, el)
                    else rowElsRef.current.delete(item.id)
                  }}
                  onPointerDown={(e) => handleRowPointerDown(item, e)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setDateMenuPos(null)
                    const menuW = 176
                    const estH = hasActiveTerminal ? 140 : 108
                    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8))
                    const y =
                      e.clientY + estH > window.innerHeight - 8
                        ? Math.max(8, e.clientY - estH)
                        : e.clientY
                    setTodoCtxMenu({ itemId: item.id, x, y })
                  }}
                  className={`group flex items-start justify-between gap-2 rounded-md px-2 py-1.5 transition-colors ${
                    isDragged
                      ? 'bg-[var(--sm-hover-strong)]/75 opacity-35 ring-1 ring-[var(--sm-border-strong)]'
                      : 'hover:bg-[var(--sm-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-1.5 pt-px">
                    <span
                      className={`shrink-0 cursor-grab font-mono text-[11px] leading-[18px] tabular-nums select-none active:cursor-grabbing ${
                        dayItems.length >= 10 ? 'w-[21px] text-right' : 'w-[14px]'
                      } ${item.completed ? 'text-[var(--sm-faint)]' : 'text-[var(--sm-muted)]'}`}
                    >
                      {index + 1}.
                    </span>

                    <div className={`min-w-0 flex-1 ${isEditing ? 'select-text' : 'select-none'}`}>
                      {isEditing ? (
                        <div className="-mx-1.5 -my-[3px] grid grid-cols-[minmax(0,1fr)]">
                          <div
                            aria-hidden="true"
                            className="invisible col-start-1 row-start-1 rounded border border-transparent px-[5px] py-[2px] text-xs leading-[18px] whitespace-pre-wrap break-words"
                          >
                            {editingText
                              ? editingText.endsWith('\n')
                                ? `${editingText}\u200b`
                                : editingText
                              : '\u200b'}
                          </div>
                          <textarea
                            ref={editInputRef}
                            rows={1}
                            value={editingText}
                            onChange={(e) => setEditingText(e.target.value)}
                            onBlur={commitInlineEdit}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return
                              if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault()
                                commitInlineEdit()
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                e.stopPropagation()
                                setEditingId(null)
                              }
                            }}
                            className="col-start-1 row-start-1 h-full w-full resize-none overflow-hidden rounded border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] px-[5px] py-[2px] text-xs leading-[18px] break-words text-[var(--sm-fg)] outline-none"
                          />
                        </div>
                      ) : (
                        <div
                          onDoubleClick={() => {
                            if (Date.now() < suppressRowClickUntilRef.current) return
                            setEditingId(item.id)
                            setEditingText(item.text)
                          }}
                          className={`text-xs leading-[18px] whitespace-pre-wrap break-words ${
                            item.completed
                              ? 'text-[var(--sm-faint)] line-through'
                              : 'text-[var(--sm-fg)]'
                          }`}
                        >
                          <span>{item.text}</span>
                          {rolledOver && (
                            <span
                              title={`创建于 ${item.createdDate}，未完成自动顺延`}
                              className={`ml-1.5 inline-block rounded px-1 py-px align-middle text-[10px] leading-tight no-underline ${
                                item.completed
                                  ? 'bg-[var(--sm-inset)] text-[var(--sm-faint)]'
                                  : 'bg-amber-500/12 text-amber-600/90 dark:text-amber-400/85'
                              }`}
                            >
                              {carryoverBadgeLabel(item.createdDate, item.activeDate)}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 右侧操作：悬停删除 + 最右侧圆圈点击完成 */}
                  <div className="mt-0.5 flex shrink-0 items-center gap-1.5 select-none">
                    <button
                      type="button"
                      title="删除此条"
                      onClick={() => handleDeleteTodo(item.id)}
                      className="flex h-4 w-4 items-center justify-center rounded text-[var(--sm-faint)] opacity-0 transition-all group-hover:opacity-100 hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
                    >
                      <X className="h-3 w-3" strokeWidth={1.85} />
                    </button>

                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={item.completed}
                      title={item.completed ? '已完成（点击取消完成）' : '点击标记完成'}
                      onClick={() => handleToggleComplete(item.id)}
                      className={`flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-full transition-all ${
                        item.completed
                          ? 'border border-emerald-500 bg-emerald-500 text-white shadow-2xs'
                          : 'border-[1.5px] border-[var(--sm-muted)]/60 hover:border-emerald-500 hover:bg-emerald-500/10'
                      }`}
                    >
                      {item.completed && <Check className="h-2.5 w-2.5" strokeWidth={2.8} />}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 月历日期选择浮层（支持年份、月份、具体日期三级快选，有记录的年/月/日带绿色圆点标记） */}
      {dateMenuPos &&
        (() => {
          const todayYm = parseYmFromDateKey(todayKey)
          const selectedYm = parseYmFromDateKey(selectedDate)
          const { mode, year, month, yearPageEnd } = dateMenuPos
          const showBackToday =
            selectedDate !== todayKey || year !== todayYm.year || month !== todayYm.month

          const monthsWithRecords = new Set<string>()
          const yearsWithRecords = new Set<number>()
          for (const [dKey, stat] of dateStatsMap) {
            if (stat.total > 0) {
              monthsWithRecords.add(dKey.slice(0, 7))
              const yNum = Number.parseInt(dKey.slice(0, 4), 10)
              if (Number.isFinite(yNum)) yearsWithRecords.add(yNum)
            }
          }

          const nextDisabled =
            mode === 'day'
              ? year > todayYm.year || (year === todayYm.year && month >= todayYm.month)
              : mode === 'month'
                ? year >= todayYm.year
                : yearPageEnd >= todayYm.year

          const prevTitle = mode === 'day' ? '上个月' : mode === 'month' ? '上一年' : '前 12 年'
          const nextTitle = mode === 'day' ? '下个月' : mode === 'month' ? '下一年' : '后 12 年'

          const handleStepPrev = () => {
            setDateMenuPos((prev) => {
              if (!prev) return null
              if (prev.mode === 'day') {
                return prev.month === 1
                  ? { ...prev, year: prev.year - 1, month: 12 }
                  : { ...prev, month: prev.month - 1 }
              }
              if (prev.mode === 'month') {
                return { ...prev, year: prev.year - 1 }
              }
              return { ...prev, yearPageEnd: prev.yearPageEnd - 12 }
            })
          }

          const handleStepNext = () => {
            setDateMenuPos((prev) => {
              if (!prev) return null
              if (prev.mode === 'day') {
                return prev.month === 12
                  ? { ...prev, year: prev.year + 1, month: 1 }
                  : { ...prev, month: prev.month + 1 }
              }
              if (prev.mode === 'month') {
                const nextYear = Math.min(todayYm.year, prev.year + 1)
                const nextMonth =
                  nextYear === todayYm.year && prev.month > todayYm.month
                    ? todayYm.month
                    : prev.month
                return { ...prev, year: nextYear, month: nextMonth }
              }
              return { ...prev, yearPageEnd: Math.min(todayYm.year, prev.yearPageEnd + 12) }
            })
          }

          const cells = mode === 'day' ? buildMonthGrid(year, month) : []
          const yearStart = yearPageEnd - 11
          const yearList =
            mode === 'year' ? Array.from({ length: 12 }, (_, idx) => yearStart + idx) : []

          return createPortal(
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${dateMenuPos.x}px`, top: `${dateMenuPos.y}px` }}
              className="fixed z-50 w-[236px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] p-2.5 text-xs text-[var(--sm-fg)] shadow-2xl select-none"
            >
              {/* 顶部导航栏：左翻页 + 可点击年份/月份按钮 + 回今日 + 右翻页 */}
              <div className="mb-2 flex items-center justify-between gap-1">
                <button
                  type="button"
                  title={prevTitle}
                  onClick={handleStepPrev}
                  className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
                >
                  <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.85} />
                </button>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    title="选择年份"
                    onClick={() =>
                      setDateMenuPos((prev) => {
                        if (!prev) return null
                        if (prev.mode === 'year') return { ...prev, mode: 'day' }
                        let pageEnd = todayYm.year
                        while (prev.year <= pageEnd - 12) pageEnd -= 12
                        return { ...prev, mode: 'year', yearPageEnd: pageEnd }
                      })
                    }
                    className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium tabular-nums transition-colors ${
                      mode === 'year'
                        ? 'bg-emerald-500/15 text-emerald-600 ring-1 ring-emerald-500/40 dark:text-emerald-400'
                        : 'bg-[var(--sm-inset)] text-[var(--sm-fg)] hover:bg-[var(--sm-hover-strong)]'
                    }`}
                  >
                    <span>{year}年</span>
                    <ChevronDown
                      className={`h-3 w-3 text-[var(--sm-muted)] transition-transform ${
                        mode === 'year' ? 'rotate-180 text-emerald-500' : ''
                      }`}
                      strokeWidth={1.85}
                    />
                  </button>

                  <button
                    type="button"
                    title="选择月份"
                    onClick={() =>
                      setDateMenuPos((prev) =>
                        prev ? { ...prev, mode: prev.mode === 'month' ? 'day' : 'month' } : null
                      )
                    }
                    className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium tabular-nums transition-colors ${
                      mode === 'month'
                        ? 'bg-emerald-500/15 text-emerald-600 ring-1 ring-emerald-500/40 dark:text-emerald-400'
                        : 'bg-[var(--sm-inset)] text-[var(--sm-fg)] hover:bg-[var(--sm-hover-strong)]'
                    }`}
                  >
                    <span>{month}月</span>
                    <ChevronDown
                      className={`h-3 w-3 text-[var(--sm-muted)] transition-transform ${
                        mode === 'month' ? 'rotate-180 text-emerald-500' : ''
                      }`}
                      strokeWidth={1.85}
                    />
                  </button>
                </div>

                <div className="flex items-center gap-0.5">
                  {showBackToday && (
                    <button
                      type="button"
                      title="回到今日"
                      onClick={() => {
                        setSelectedDate(todayKey)
                        setDateMenuPos(null)
                      }}
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-600 transition-colors hover:bg-emerald-500/12 dark:text-emerald-400"
                    >
                      今
                    </button>
                  )}
                  <button
                    type="button"
                    title={nextTitle}
                    disabled={nextDisabled}
                    onClick={handleStepNext}
                    className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)] disabled:pointer-events-none disabled:opacity-25"
                  >
                    <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.85} />
                  </button>
                </div>
              </div>

              {mode === 'year' ? (
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  {yearList.map((yItem) => {
                    const isFutureYear = yItem > todayYm.year
                    const isActiveYear = yItem === year
                    const isCurrentYear = yItem === todayYm.year
                    const hasRecord = yearsWithRecords.has(yItem)

                    return (
                      <button
                        key={yItem}
                        type="button"
                        disabled={isFutureYear}
                        onClick={() =>
                          setDateMenuPos((prev) => {
                            if (!prev) return null
                            const clampedMonth =
                              yItem === todayYm.year && prev.month > todayYm.month
                                ? todayYm.month
                                : prev.month
                            return {
                              ...prev,
                              year: yItem,
                              month: clampedMonth,
                              mode: 'month'
                            }
                          })
                        }
                        className={`relative flex h-9 items-center justify-center rounded-md font-mono text-[11.5px] tabular-nums transition-colors ${
                          isFutureYear
                            ? 'pointer-events-none text-[var(--sm-faint)] opacity-25'
                            : isActiveYear
                              ? 'bg-emerald-500 font-semibold text-white shadow-xs'
                              : isCurrentYear
                                ? 'font-semibold text-emerald-600 ring-1 ring-emerald-500/60 hover:bg-[var(--sm-hover-strong)] dark:text-emerald-400'
                                : 'text-[var(--sm-fg)] hover:bg-[var(--sm-hover-strong)]'
                        }`}
                      >
                        <span>{yItem}</span>
                        {hasRecord && (
                          <span
                            className={`absolute bottom-[3px] h-1 w-1 rounded-full ${
                              isActiveYear ? 'bg-white/95' : 'bg-emerald-500'
                            }`}
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : mode === 'month' ? (
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  {Array.from({ length: 12 }, (_, idx) => idx + 1).map((mItem) => {
                    const isFutureMonth =
                      year > todayYm.year || (year === todayYm.year && mItem > todayYm.month)
                    const isActiveMonth =
                      (year === selectedYm.year && mItem === selectedYm.month) || mItem === month
                    const isPrimarySelectedMonth =
                      year === selectedYm.year && mItem === selectedYm.month
                    const isCurrentMonth = year === todayYm.year && mItem === todayYm.month
                    const hasRecord = monthsWithRecords.has(`${year}-${pad2(mItem)}`)

                    return (
                      <button
                        key={mItem}
                        type="button"
                        disabled={isFutureMonth}
                        onClick={() =>
                          setDateMenuPos((prev) =>
                            prev ? { ...prev, month: mItem, mode: 'day' } : null
                          )
                        }
                        className={`relative flex h-9 items-center justify-center rounded-md text-[11.5px] tabular-nums transition-colors ${
                          isFutureMonth
                            ? 'pointer-events-none text-[var(--sm-faint)] opacity-25'
                            : isPrimarySelectedMonth || (year !== selectedYm.year && isActiveMonth)
                              ? 'bg-emerald-500 font-semibold text-white shadow-xs'
                              : isCurrentMonth
                                ? 'font-semibold text-emerald-600 ring-1 ring-emerald-500/60 hover:bg-[var(--sm-hover-strong)] dark:text-emerald-400'
                                : 'text-[var(--sm-fg)] hover:bg-[var(--sm-hover-strong)]'
                        }`}
                      >
                        <span>{mItem}月</span>
                        {hasRecord && (
                          <span
                            className={`absolute bottom-[3px] h-1 w-1 rounded-full ${
                              isPrimarySelectedMonth || (year !== selectedYm.year && isActiveMonth)
                                ? 'bg-white/95'
                                : 'bg-emerald-500'
                            }`}
                          />
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : (
                <>
                  <div className="mb-1 grid grid-cols-7 text-center text-[10px] text-[var(--sm-faint)]">
                    {CALENDAR_WEEKDAYS.map((wd) => (
                      <span key={wd}>{wd}</span>
                    ))}
                  </div>

                  <div className="grid grid-cols-7 gap-y-0.5 text-center">
                    {cells.map((cell) => {
                      const isFuture = cell.dateKey > todayKey
                      const isSelected = cell.dateKey === selectedDate
                      const isTodayCell = cell.dateKey === todayKey
                      const stat = dateStatsMap.get(cell.dateKey)
                      const hasRecord = Boolean(stat && stat.total > 0)
                      const tip = hasRecord
                        ? isTodayCell
                          ? `${cell.dateKey}（今日）：已完成 ${stat!.done}/${stat!.total}`
                          : `${cell.dateKey}：已完成 ${stat!.done} 项`
                        : cell.dateKey

                      return (
                        <button
                          key={cell.dateKey}
                          type="button"
                          disabled={isFuture}
                          title={tip}
                          onClick={() => {
                            setSelectedDate(cell.dateKey)
                            setDateMenuPos(null)
                          }}
                          className={`relative mx-auto flex h-7 w-7 items-center justify-center rounded-md font-mono text-[11px] tabular-nums transition-colors ${
                            isFuture
                              ? 'pointer-events-none text-[var(--sm-faint)] opacity-25'
                              : isSelected
                                ? 'bg-emerald-500 font-semibold text-white shadow-xs'
                                : isTodayCell
                                  ? 'font-semibold text-emerald-600 ring-1 ring-emerald-500/60 hover:bg-[var(--sm-hover-strong)] dark:text-emerald-400'
                                  : cell.inCurrentMonth
                                    ? 'text-[var(--sm-fg)] hover:bg-[var(--sm-hover-strong)]'
                                    : 'text-[var(--sm-muted)] opacity-60 hover:bg-[var(--sm-hover)] hover:opacity-100'
                          }`}
                        >
                          <span>{cell.day}</span>
                          {hasRecord && (
                            <span
                              className={`absolute bottom-[2px] h-1 w-1 rounded-full ${
                                isSelected ? 'bg-white/95' : 'bg-emerald-500'
                              }`}
                            />
                          )}
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
            </div>,
            document.body
          )
        })()}

      {/* 待办上下拖动时的跟随浮标卡片（锁定列宽，GPU translate3d 零延迟跟随） */}
      {draggingTodo &&
        createPortal(
          <div
            ref={dragGhostRef}
            style={{
              left: `${draggingTodo.left}px`,
              top: 0,
              width: `${draggingTodo.width}px`,
              transform: `translate3d(0, ${draggingTodo.initialY}px, 0)`,
              willChange: 'transform'
            }}
            className="pointer-events-none fixed z-50 flex items-start justify-between gap-2 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 px-2 py-1.5 shadow-lg backdrop-blur-xs select-none"
          >
            <div className="flex min-w-0 flex-1 items-start gap-1.5 pt-px">
              <span
                className={`shrink-0 font-mono text-[11px] leading-[18px] tabular-nums ${
                  dayItems.length >= 10 ? 'w-[21px] text-right' : 'w-[14px]'
                } ${draggingTodo.completed ? 'text-[var(--sm-faint)]' : 'text-[var(--sm-muted)]'}`}
              >
                {draggingTodo.indexLabel}.
              </span>
              <div
                className={`min-w-0 flex-1 text-xs leading-[18px] whitespace-pre-wrap break-words ${
                  draggingTodo.completed
                    ? 'text-[var(--sm-faint)] line-through'
                    : 'text-[var(--sm-fg)]'
                }`}
              >
                <span>{draggingTodo.text}</span>
                {draggingTodo.rolledOverLabel && (
                  <span
                    className={`ml-1.5 inline-block rounded px-1 py-px align-middle text-[10px] leading-tight no-underline ${
                      draggingTodo.completed
                        ? 'bg-[var(--sm-inset)] text-[var(--sm-faint)]'
                        : 'bg-amber-500/12 text-amber-600/90 dark:text-amber-400/85'
                    }`}
                  >
                    {draggingTodo.rolledOverLabel}
                  </span>
                )}
              </div>
            </div>
            <div className="mt-0.5 flex shrink-0 items-center">
              <span
                className={`flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-full ${
                  draggingTodo.completed
                    ? 'border border-emerald-500 bg-emerald-500 text-white'
                    : 'border-[1.5px] border-[var(--sm-muted)]/60'
                }`}
              >
                {draggingTodo.completed && <Check className="h-2.5 w-2.5" strokeWidth={2.8} />}
              </span>
            </div>
          </div>,
          document.body
        )}

      {/* 待办项右键快捷菜单（保持行内极简，按需一键发往右侧焦点终端或复制） */}
      {todoCtxMenu &&
        (() => {
          const ctxItem = items.find((it) => it.id === todoCtxMenu.itemId)
          if (!ctxItem) return null
          return createPortal(
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${todoCtxMenu.x}px`, top: `${todoCtxMenu.y}px` }}
              className="fixed z-50 w-[176px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl select-none"
            >
              {hasActiveTerminal && onSendToTerminal && (
                <button
                  type="button"
                  onClick={() => {
                    const txt = ctxItem.text
                    setTodoCtxMenu(null)
                    onSendToTerminal(txt)
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                >
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                  <span>发送到焦点终端</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const txt = ctxItem.text
                  setTodoCtxMenu(null)
                  void api.copyText(txt).then(() => onToast?.('info', '已复制待办内容'))
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
              >
                <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                <span>复制内容</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setTodoCtxMenu(null)
                  setEditingId(ctxItem.id)
                  setEditingText(ctxItem.text)
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
              >
                <Pencil className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                <span>编辑</span>
              </button>
              <div className="my-1 border-t border-[var(--sm-border)]" />
              <button
                type="button"
                onClick={() => {
                  const id = ctxItem.id
                  setTodoCtxMenu(null)
                  handleDeleteTodo(id)
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-500 transition-colors hover:bg-red-500/12 dark:text-red-400"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                <span>删除</span>
              </button>
            </div>,
            document.body
          )
        })()}
    </section>
  )
})
