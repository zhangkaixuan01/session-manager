import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import { api, isTauriRuntime } from '../../api'
import { useSnapshotWriter } from '../useSnapshotWriter'
import {
  TODOS_LOCAL_CACHE_KEY,
  getLocalDateKey,
  rolloverUnfinishedTodos,
  parseTodoRows,
  todosOnDay,
  type MutateTodos,
  loadCachedTodos
} from './todoModel'

export function useDailyTodos() {
  const [todayKey, setTodayKey] = useState<string>(() => getLocalDateKey())
  const [selectedDate, setSelectedDate] = useState<string>(() => getLocalDateKey())
  const [items, setItems] = useState<TodoItem[]>([])

  const itemsRef = useRef(items)
  itemsRef.current = items
  const todayKeyRef = useRef(todayKey)
  todayKeyRef.current = todayKey
  const selectedDateRef = useRef(selectedDate)
  selectedDateRef.current = selectedDate
  const [ready, setReady] = useState(false)
  const [readError, setReadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const savedItems = useRef<TodoItem[] | null>(null)

  // Sample one local date for each mutation, including changes made in Feishu.
  // A timer alone leaves an interval after midnight in which completion would
  // be archived on the previous day.
  const mutate = useCallback<MutateTodos>((change, now = Date.now()) => {
    const day = getLocalDateKey(new Date(now))
    const previous = todayKeyRef.current
    if (day !== previous) {
      todayKeyRef.current = day
      setTodayKey(day)
      setSelectedDate((selected) => (selected === previous ? day : selected))
    }
    setItems((rows) => change(rolloverUnfinishedTodos(rows, day).items, day, now))
  }, [])

  // 只有确实没有磁盘文件时才迁移缓存。成功读取的 [] 表示用户已清空列表。
  useEffect(() => {
    let cancelled = false
    setReadError(null)
    const load = isTauriRuntime() ? api.loadTodos() : Promise.resolve(null)
    void load
      .then((disk) => {
        if (cancelled) return
        const initial = disk === null ? loadCachedTodos('migrate') : parseTodoRows(disk)
        savedItems.current = disk === null && initial.length ? null : initial
        mutate((_, day) => rolloverUnfinishedTodos(initial, day).items)
        setReady(true)
      })
      .catch((err) => {
        if (cancelled) return
        setItems(loadCachedTodos('preview'))
        setReadError(String(err))
      })
    return () => {
      cancelled = true
    }
  }, [attempt, mutate])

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

  // 跨零点自动切日与未完成顺延（应用彻夜不关也能在 00:00 自动把昨日未完成顺延到新今日）
  useEffect(() => {
    const checkRollover = () => {
      if (getLocalDateKey() !== todayKeyRef.current) mutate((rows) => rows)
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
  }, [mutate])

  const isToday = selectedDate === todayKey

  // 当前所选日期下的待办（未完成排上方并按 sortOrder/创建时间升序，已完成沉底并按完成顺序升序）
  const dayItems = useMemo(() => todosOnDay(items, selectedDate), [items, selectedDate])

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
  // Clock/time-zone rollback can put existing entries beyond today's date.
  // Preserve their original dates and let the user reach only days with data.
  const futureDates = useMemo(
    () => [...dateStatsMap.keys()].filter((day) => day > todayKey).sort(),
    [dateStatsMap, todayKey]
  )
  return {
    todayKey,
    selectedDate,
    setSelectedDate,
    items,
    mutate,
    itemsRef,
    todayKeyRef,
    selectedDateRef,
    ready,
    readError,
    setAttempt,
    flush,
    pending,
    saveError,
    isToday,
    dayItems,
    completedCount,
    dateStatsMap,
    futureDates
  }
}
