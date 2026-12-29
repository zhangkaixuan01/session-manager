import type { useTodoDrag } from './useTodoDrag'
import type { useTodoEditing } from './useTodoEditing'
import { createPortal } from 'react-dom'
import { Check, X } from 'lucide-react'
import type { TodoItem } from '@shared/types'
import { isImeComposing } from '../../utils'
import type { CalendarPosition } from './TodoCalendar'
import { carryoverBadgeLabel } from './todoModel'

export function TodoList({
  hasActiveTerminal,
  setDateMenuPos,
  setTodoCtxMenu,
  isToday,
  dayItems,
  drag,
  editing
}: {
  hasActiveTerminal: boolean
  setDateMenuPos: React.Dispatch<React.SetStateAction<CalendarPosition | null>>
  setTodoCtxMenu: React.Dispatch<
    React.SetStateAction<{ itemId: string; x: number; y: number } | null>
  >
  isToday: boolean
  dayItems: TodoItem[]
  drag: ReturnType<typeof useTodoDrag>
  editing: ReturnType<typeof useTodoEditing>
}) {
  const { draggingTodo, listScrollRef, rowElsRef, suppressRowClickUntilRef, handleRowPointerDown } =
    drag
  const {
    editingId,
    setEditingId,
    editingText,
    setEditingText,
    editInputRef,
    handleToggleComplete,
    handleDeleteTodo,
    commitInlineEdit
  } = editing

  return (
    <>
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
                    const menuW = 224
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
                            className="invisible col-start-1 row-start-1 rounded border border-transparent px-[5px] py-[2px] text-[12.5px] leading-[18px] whitespace-pre-wrap break-words"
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
                            className="col-start-1 row-start-1 h-full w-full resize-none overflow-hidden rounded border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] px-[5px] py-[2px] text-[12.5px] leading-[18px] break-words text-[var(--sm-fg)] outline-none"
                          />
                        </div>
                      ) : (
                        <div
                          onDoubleClick={() => {
                            if (Date.now() < suppressRowClickUntilRef.current) return
                            setEditingId(item.id)
                            setEditingText(item.text)
                          }}
                          className={`text-[12.5px] leading-[18px] whitespace-pre-wrap break-words ${
                            item.completed
                              ? 'text-[var(--sm-faint)] line-through'
                              : 'text-[var(--sm-fg)]'
                          }`}
                        >
                          <span>{item.text}</span>
                          {rolledOver && (
                            <span
                              title={`创建于 ${item.createdDate}，未完成自动顺延`}
                              className={`ml-1.5 inline-block rounded px-1 py-px align-middle text-[11px] leading-tight no-underline ${
                                item.completed
                                  ? 'bg-[var(--sm-inset)] text-[var(--sm-faint)]'
                                  : 'bg-[var(--sm-wait-bg)] text-[var(--sm-wait)]'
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
                      className="flex h-4 w-4 items-center justify-center rounded text-[var(--sm-faint)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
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
                          ? 'border border-[var(--sm-ok)] bg-[var(--sm-ok)] text-[var(--sm-surface)]'
                          : 'border-[1.5px] border-[var(--sm-muted)] hover:border-[var(--sm-ok)] hover:bg-emerald-500/10'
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
    </>
  )
}

export function TodoDragPreview({
  dayItems,
  drag
}: {
  dayItems: TodoItem[]
  drag: ReturnType<typeof useTodoDrag>
}) {
  const { draggingTodo, dragGhostRef } = drag

  return (
    <>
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
                className={`min-w-0 flex-1 text-[12.5px] leading-[18px] whitespace-pre-wrap break-words ${
                  draggingTodo.completed
                    ? 'text-[var(--sm-faint)] line-through'
                    : 'text-[var(--sm-fg)]'
                }`}
              >
                <span>{draggingTodo.text}</span>
                {draggingTodo.rolledOverLabel && (
                  <span
                    className={`ml-1.5 inline-block rounded px-1 py-px align-middle text-[11px] leading-tight no-underline ${
                      draggingTodo.completed
                        ? 'bg-[var(--sm-inset)] text-[var(--sm-faint)]'
                        : 'bg-[var(--sm-wait-bg)] text-[var(--sm-wait)]'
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
    </>
  )
}
