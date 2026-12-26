import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import { addDailyTodo, toggleDailyTodo } from './todoModel'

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
    setItems((prev) => addDailyTodo(prev, trimmed, targetDate, now))
    setSelectedDate(targetDate)
    setNewText('')
  }, [newText])

  const handleToggleComplete = useCallback((id: string) => {
    const currToday = todayKeyRef.current
    const now = Date.now()
    setItems((prev) => toggleDailyTodo(prev, id, currToday, now))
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
