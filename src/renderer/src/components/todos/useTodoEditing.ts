import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TodoItem } from '@shared/types'
import { addDailyTodo, toggleDailyTodo, type MutateTodos } from './todoModel'

export function useTodoEditing({
  mutate,
  itemsRef
}: {
  mutate: MutateTodos
  itemsRef: React.RefObject<TodoItem[]>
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
  const storedDraft = useRef(newText)
  const composing = useRef(false)
  // Expose storage failures before an outstanding close/upgrade flush resumes.
  useLayoutEffect(() => {
    if (newText === storedDraft.current) {
      setDraftError('')
      return
    }
    try {
      if (newText) localStorage.setItem(draftKey, newText)
      else localStorage.removeItem(draftKey)
      storedDraft.current = newText
      setDraftError('')
    } catch {
      setDraftError(newText ? '待办输入草稿保存失败，请复制或提交后再退出' : '')
    }
  }, [newText])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [deleted, setDeleted] = useState<TodoItem[]>([])
  const lastDeleted = deleted.at(-1)
  useEffect(() => {
    if (!lastDeleted) return
    const timer = window.setTimeout(() => setDeleted([]), 8000)
    return () => window.clearTimeout(timer)
  }, [lastDeleted])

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
    mutate((items, day, now) => addDailyTodo(items, trimmed, day, now))
    setNewText('')
  }, [mutate, newText])

  const handleToggleComplete = useCallback((id: string) => {
    mutate((items, day, now) => toggleDailyTodo(items, id, day, now))
  }, [mutate])

  const handleDeleteTodo = useCallback((id: string) => {
    const item = itemsRef.current.find((it) => it.id === id)
    if (!item) return
    setDeleted((prev) => [...prev.slice(-19), item])
    mutate((items) => items.filter((it) => it.id !== id))
  }, [itemsRef, mutate])

  const undoDelete = useCallback(() => {
    if (!lastDeleted) return
    setDeleted((prev) => prev.slice(0, -1))
    mutate((items, day) => {
      if (items.some((it) => it.id === lastDeleted.id)) return items
      const restored =
        !lastDeleted.completed && lastDeleted.activeDate < day
          ? { ...lastDeleted, activeDate: day }
          : lastDeleted
      return [...items, restored]
    })
  }, [lastDeleted, mutate])

  const commitInlineEdit = useCallback(() => {
    if (!editingId) return
    const trimmed = editingText.trim()
    const targetId = editingId
    setEditingId(null)
    if (!trimmed) return
    mutate((prev) =>
      prev.map((it) => (it.id === targetId && it.text !== trimmed ? { ...it, text: trimmed } : it))
    )
  }, [editingId, editingText, mutate])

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
    lastDeleted,
    undoDelete,
    commitInlineEdit
  }
}
