import { useLayoutEffect, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { TodoItem } from '@shared/types'
import {
  addDailyTodo,
  getLocalDateKey,
  rolloverUnfinishedTodos,
  toggleDailyTodo,
  type MutateTodos
} from '../components/todos/todoModel'

export interface TodoPort {
  read(): TodoItem[]
  isEditing(id: string): boolean
  change(
    action: 'add' | 'edit' | 'toggle',
    text: string,
    original?: TodoItem,
    expectedDay?: string
  ): Promise<TodoItem | undefined>
}

export function requireToday(day: string, today = getLocalDateKey()) {
  if (day !== today) throw Error('日期已变化，昨日待办只读。请刷新今日清单。')
}

export function sameTodo(a: TodoItem, b: TodoItem) {
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.createdAt === b.createdAt &&
    a.sortOrder === b.sortOrder &&
    a.completed === b.completed &&
    a.activeDate === b.activeDate &&
    a.completedAt === b.completedAt
  )
}

// Register with the very same writer and in-memory list used by the drawer.
// Never reopen todos.json independently or commit an in-progress local edit.
export function useRemoteTodos(
  port: RefObject<TodoPort | null> | undefined,
  model: {
    itemsRef: RefObject<TodoItem[]>
    mutate: MutateTodos
    ready: boolean
    editingId: string | null
    flush: () => Promise<void>
  }
) {
  useLayoutEffect(() => {
    if (!port || !model.ready) return
    const read = () => rolloverUnfinishedTodos(model.itemsRef.current, getLocalDateKey()).items
    port.current = {
      read,
      isEditing: (id) => model.editingId === id,
      async change(action, text, original, expectedDay) {
        if (
          original &&
          (model.editingId === original.id || !read().some((t) => sameTodo(t, original)))
        ) {
          throw Error('该待办正在编辑或已变化，请刷新清单。')
        }
        const now = Date.now()
        const day = getLocalDateKey(new Date(now))
        // Completed items do not roll over, so an exact row match alone
        // cannot authorize an old edit or undo after local midnight.
        if (original) requireToday(original.activeDate, day)
        if (expectedDay) requireToday(expectedDay, day)
        flushSync(() =>
          model.mutate((items) => {
            if (action === 'add') return addDailyTodo(items, text, day, now)
            if (!original || !items.some((t) => sameTodo(t, original))) return items
            if (action === 'toggle') return toggleDailyTodo(items, original.id, day, now)
            return items.map((t) => (t.id === original.id ? { ...t, text } : t))
          }, now)
        )
        // Capture this immutable row before awaiting the shared writer. Its
        // promise can also flush newer edits made on the computer.
        const saved = original && model.itemsRef.current.find((it) => it.id === original.id)
        if (original && (!saved || (action === 'toggle' && saved.completed === original.completed)))
          throw Error('该待办已变化，请刷新清单。')
        try {
          await model.flush()
        } catch {
          throw Error('本地写入失败，请先检查电脑上的清单，避免重复添加。')
        }
        return saved
      }
    }
    return () => {
      port.current = null
    }
  }, [port, model])
}
