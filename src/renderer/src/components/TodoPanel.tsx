import { memo, useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Copy,
  Pencil,
  Plus,
  Terminal,
  Trash2
} from 'lucide-react'
import { useRemoteTodos, type TodoPort } from '../feishu/todos'
import { api } from '../api'
import type { TerminalPaneModel } from '@shared/types'
import { useFeishuNumber } from '../feishu/paneInfo'
import { baseName, isImeComposing, providerLabel } from '../utils'
import type { SnapshotFlusher } from './useSnapshotWriter'
import { type CalendarPosition, TodoCalendar } from './todos/TodoCalendar'
import { shiftDateKey, formatDateHeaderLabel, parseYmFromDateKey } from './todos/todoModel'
import { useDailyTodos } from './todos/useDailyTodos'
import { useTodoEditing } from './todos/useTodoEditing'
import { useTodoDrag } from './todos/useTodoDrag'
import { TodoList, TodoDragPreview } from './todos/TodoList'

export const TodoPanel = memo(function TodoPanel({
  remoteTodos,
  flushRef,
  activePane,
  onSendToTerminal,
  onToast
}: {
  remoteTodos?: MutableRefObject<TodoPort | null>
  flushRef?: MutableRefObject<SnapshotFlusher | null>
  activePane?: TerminalPaneModel
  onSendToTerminal?: (text: string) => void
  onToast?: (kind: 'success' | 'error' | 'info', text: string) => void
}) {
  const {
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
    add,
    recoveryError,
    saveError,
    isToday,
    dayItems,
    completedCount,
    dateStatsMap,
    futureDates
  } = useDailyTodos()

  const [dateMenuPos, setDateMenuPos] = useState<CalendarPosition | null>(null)

  const [todoCtxMenu, setTodoCtxMenu] = useState<{
    itemId: string
    x: number
    y: number
  } | null>(null)

  const targetNumber = useFeishuNumber(todoCtxMenu ? activePane : undefined)
  const targetName = activePane && (activePane.customTitle || baseName(activePane.cwd) || '~')
  // A menu opened for the previous process must not write to a replacement.
  useEffect(() => setTodoCtxMenu(null), [activePane?.id, activePane?.incarnation])

  const dateBtnRef = useRef<HTMLButtonElement | null>(null)

  const editing = useTodoEditing({ mutate, add, itemsRef })
  const {
    newText,
    setNewText,
    editingId,
    setEditingId,
    setEditingText,
    handleAddTodo,
    handleDeleteTodo
  } = editing

  useRemoteTodos(remoteTodos, { itemsRef, mutate, ready, editingId, flush })

  // A native close request can arrive before the focused field receives blur.
  // Commit through React before asking the snapshot writer for its latest value.
  const editor = useRef(editing)
  editor.current = editing
  useEffect(() => {
    if (!flushRef) return
    flushRef.current = {
      pending: () => {
        const current = editor.current
        return pending() || !!current.editingId || !!current.draftError || current.composing.current
      },
      flush: async () => {
        const current = editor.current
        if (current.composing.current) throw new Error('请先完成待办输入法选字')
        if (current.editingId) flushSync(current.commitInlineEdit)
        if (current.draftError) throw new Error(current.draftError)
        await flush()
      }
    }
    return () => {
      flushRef.current = null
    }
  }, [flushRef, pending, flush])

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

  const drag = useTodoDrag({
    mutate,
    editingId,
    setDateMenuPos,
    setTodoCtxMenu,
    selectedDateRef,
    dayItems
  })
  const lastDay = futureDates.at(-1) ?? todayKey
  const nextDay =
    selectedDate < todayKey
      ? shiftDateKey(selectedDate, 1)
      : futureDates.find((day) => day > selectedDate)
  const previousDay =
    selectedDate > todayKey
      ? (futureDates.findLast((day) => day < selectedDate) ?? todayKey)
      : shiftDateKey(selectedDate, -1)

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
      onCompositionStart={() => {
        editing.composing.current = true
      }}
      onCompositionEnd={() => {
        editing.composing.current = false
      }}
      onBlur={() => {
        editing.composing.current = false
      }}
      className="flex h-full min-h-0 flex-col bg-[var(--sm-surface)] select-none"
    >
      {(editing.draftError || recoveryError) && (
        <div role="alert" className="px-2 py-1 text-xs text-red-500">
          {editing.draftError || '待办恢复缓存不可用，请等待文件保存完成'}
        </div>
      )}
      {saveError && (
        <div role="alert" className="shrink-0 break-words bg-red-500/10 px-3 py-2 text-xs">
          待办暂未保存。{saveError}
          <button className="ml-2 underline" onClick={() => void flush().catch(() => {})}>
            重试
          </button>
        </div>
      )}
      {/* 1. 紧凑日期顶栏：按日期分界，支持前后翻日或一键切回今日 */}
      <div className="flex h-[37px] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--sm-border)] bg-[var(--sm-heading)] px-2">
        <div className="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            title="前一天"
            onClick={() => setSelectedDate(previousDay)}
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
            <Calendar className="h-3.5 w-3.5 shrink-0 text-[var(--sm-accent)]" strokeWidth={1.85} />
            <span className="truncate">{formatDateHeaderLabel(selectedDate, todayKey)}</span>
          </button>

          <button
            type="button"
            title="后一天"
            disabled={!nextDay}
            onClick={() => nextDay && setSelectedDate(nextDay)}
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

      {isToday && futureDates.length > 0 && (
        <button
          type="button"
          className="shrink-0 border-b border-[var(--sm-border)] px-3 py-1 text-left text-[11px] text-[var(--sm-fg-subtle)] hover:underline"
          onClick={() => setSelectedDate(futureDates[0])}
        >
          有日期晚于今天的记录，查看 {futureDates[0]} →
        </button>
      )}

      {/* 2. 今日快速添加输入框（回车直接入列并保持焦点连续添加，长文本自动换行增高） */}
      {isToday ? (
        <div className="sm-todo-input flex shrink-0 items-start gap-2 border-b border-[var(--sm-border)] px-3 py-1.5">
          <Plus
            className="mt-[2px] h-3.5 w-3.5 shrink-0 text-[var(--sm-accent)]"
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
          <span>
            {selectedDate > todayKey
              ? '日期晚于今天，勾选或恢复将移到今日'
              : '该日未完成项已自动顺延至今日'}
          </span>
          <button
            type="button"
            onClick={() => setSelectedDate(todayKey)}
            className="font-medium text-[var(--sm-fg-subtle)] hover:text-[var(--sm-fg)]"
          >
            去今日添加 →
          </button>
        </div>
      )}

      <TodoList
        hasActiveTerminal={!!activePane}
        setDateMenuPos={setDateMenuPos}
        setTodoCtxMenu={setTodoCtxMenu}
        isToday={isToday}
        dayItems={drag.visibleItems}
        drag={drag}
        editing={editing}
      />

      {editing.lastDeleted && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-3 py-1 text-[11px]"
        >
          <span className="truncate">已删除 · {editing.lastDeleted.text}</span>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-1 font-medium underline hover:bg-[var(--sm-hover-strong)]"
            onClick={editing.undoDelete}
          >
            撤销删除
          </button>
        </div>
      )}

      <TodoCalendar
        todayKey={todayKey}
        lastDay={lastDay}
        selectedDate={selectedDate}
        setSelectedDate={setSelectedDate}
        dateMenuPos={dateMenuPos}
        setDateMenuPos={setDateMenuPos}
        dateStatsMap={dateStatsMap}
      />

      <TodoDragPreview dayItems={dayItems} drag={drag} />

      {/* 待办项右键快捷菜单（保持行内极简，按需一键发往右侧焦点终端或复制） */}
      {todoCtxMenu &&
        (() => {
          const ctxItem = items.find((it) => it.id === todoCtxMenu.itemId)
          if (!ctxItem) return null
          return createPortal(
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${todoCtxMenu.x}px`, top: `${todoCtxMenu.y}px` }}
              className="fixed z-50 w-[224px] max-w-[calc(100vw-16px)] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl select-none"
            >
              {activePane && onSendToTerminal && (
                <button
                  type="button"
                  onClick={() => {
                    const txt = ctxItem.text
                    setTodoCtxMenu(null)
                    onSendToTerminal(txt)
                  }}
                  title={`填入 ${targetName} · ${activePane.agentKind === 'shell' ? '终端' : providerLabel(activePane.agentKind)} · ${activePane.cwd}`}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                >
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
                  <span className="shrink-0">填入{targetNumber ? ' ' + targetNumber : ''}</span>
                  <span className="truncate font-medium text-[var(--sm-accent)]">{targetName}</span>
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
