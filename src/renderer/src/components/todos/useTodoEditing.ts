import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import { pendingOrderKey, completedOrderKey, mintTodoId } from './todoModel'

export function useTodoEditing({
  setSelectedDate,
  setItems,
  todayKeyRef
}: {
  setSelectedDate: React.Dispatch<React.SetStateAction<string>>
  setItems: React.Dispatch<React.SetStateAction<TodoItem[]>>
  todayKeyRef: React.RefObject<string>
}) {
  const draftKey = 'sm-new-todo-draft-v1'
  const [newText, setNewText] = useState(() => {
    try {
      return localStorage.getItem(draftKey) ?? ''
    } catch {
      return ''
    }
  })
  const [draftError, setDraftError] = useState('')
  const composing = useRef(false)
  useEffect(() => {
    try {
      if (newText) localStorage.setItem(draftKey, newText)
      else localStorage.removeItem(draftKey)
      setDraftError('')
    } catch {
      setDraftError(newText ? '待办输入草稿保存失败，请复制或提交后再退出' : '')
    }
  }, [newText])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')

  const editInputRef = useRef<HTMLTextAreaElement | null>(null)

  // Set the initial caret before the field is interactive. Deferring this to
  // requestAnimationFrame can collapse a selection made immediately after double-click.
  useLayoutEffect(() => {
    const el = editInputRef.current
    if (!editingId || !el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editingId])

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

  return {
    newText,
    draftError,
    composing,
    setNewText,
    editingId,
    setEditingId,
    editingText,
    setEditingText,
    editInputRef,
    handleAddTodo,
    handleToggleComplete,
    handleDeleteTodo,
    commitInlineEdit
  }
}
