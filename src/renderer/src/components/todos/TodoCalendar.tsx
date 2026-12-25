import { createPortal } from 'react-dom'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { pad2, CALENDAR_WEEKDAYS, parseYmFromDateKey, buildMonthGrid } from './todoModel'

export interface CalendarPosition {
  x: number
  y: number
  year: number
  month: number
  mode: 'day' | 'month' | 'year'
  yearPageEnd: number
}
export function TodoCalendar({
  todayKey,
  selectedDate,
  setSelectedDate,
  dateMenuPos,
  setDateMenuPos,
  dateStatsMap
}: {
  todayKey: string
  selectedDate: string
  setSelectedDate: React.Dispatch<React.SetStateAction<string>>
  dateMenuPos: CalendarPosition | null
  setDateMenuPos: React.Dispatch<React.SetStateAction<CalendarPosition | null>>
  dateStatsMap: Map<string, { total: number; done: number }>
}) {
  if (!dateMenuPos) return null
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
          nextYear === todayYm.year && prev.month > todayYm.month ? todayYm.month : prev.month
        return { ...prev, year: nextYear, month: nextMonth }
      }
      return { ...prev, yearPageEnd: Math.min(todayYm.year, prev.yearPageEnd + 12) }
    })
  }

  const cells = mode === 'day' ? buildMonthGrid(year, month) : []
  const yearStart = yearPageEnd - 11
  const yearList = mode === 'year' ? Array.from({ length: 12 }, (_, idx) => yearStart + idx) : []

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
            const isPrimarySelectedMonth = year === selectedYm.year && mItem === selectedYm.month
            const isCurrentMonth = year === todayYm.year && mItem === todayYm.month
            const hasRecord = monthsWithRecords.has(`${year}-${pad2(mItem)}`)

            return (
              <button
                key={mItem}
                type="button"
                disabled={isFutureMonth}
                onClick={() =>
                  setDateMenuPos((prev) => (prev ? { ...prev, month: mItem, mode: 'day' } : null))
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
}
