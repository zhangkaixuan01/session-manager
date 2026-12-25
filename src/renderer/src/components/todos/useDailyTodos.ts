import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import { api, isTauriRuntime } from '../../api'
import { useSnapshotWriter, type SnapshotFlusher } from '../useSnapshotWriter'
import {
  TODOS_LOCAL_CACHE_KEY,
  getLocalDateKey,
  rolloverUnfinishedTodos,
  isValidTodoItem,
  normalizeTodoItem,
  pendingOrderKey,
  completedOrderKey,
  loadCachedTodos
} from './todoModel'

export function useDailyTodos({
  flushRef
}: {
  flushRef: React.MutableRefObject<SnapshotFlusher | null> | undefined
}) {
  const [todayKey, setTodayKey] = useState<string>(() => getLocalDateKey())
  const [selectedDate, setSelectedDate] = useState<string>(() => getLocalDateKey())
  const [items, setItems] = useState<TodoItem[]>(() => loadCachedTodos(getLocalDateKey()))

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
  return {
    todayKey,
    selectedDate,
    setSelectedDate,
    items,
    setItems,
    itemsRef,
    todayKeyRef,
    selectedDateRef,
    ready,
    readError,
    setAttempt,
    flush,
    saveError,
    isToday,
    dayItems,
    completedCount,
    dateStatsMap
  }
}
