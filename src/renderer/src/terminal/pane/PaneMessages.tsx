import type { TerminalPaneCardProps } from './paneTypes'
import type { PaneControls } from './usePaneControls'
import { RotateCcw } from 'lucide-react'

export function PaneMessages({
  options,
  controls
}: {
  options: TerminalPaneCardProps
  controls: PaneControls
}) {
  const { pane, useDarkSurface, onRestartPane, onCloseConfirmed } = options
  const { busyCloseChildren, setBusyCloseChildren, restoreTerminalFocus } = controls

  return (
    <>
      {/* 智能防误关内联确认条（仅当检测到活跃子进程时出现，空闲终端 0 弹窗秒关） */}
      {busyCloseChildren !== null && (
        <div
          className={`flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
            useDarkSurface
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
              : 'border-amber-500/30 bg-amber-50 text-amber-900'
          }`}
        >
          <span className="truncate">
            {busyCloseChildren.length
              ? '正在运行 ' + busyCloseChildren.slice(0, 2).join(', ')
              : '无法确认终端运行状态'}
            ，确定终止并关闭？
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setBusyCloseChildren(null)
                restoreTerminalFocus()
              }}
              className="rounded px-2 py-0.5 text-xs opacity-75 hover:opacity-100"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                setBusyCloseChildren(null)
                onCloseConfirmed(pane.id)
              }}
              className="rounded bg-red-600 px-2.5 py-0.5 text-xs font-medium text-white hover:bg-red-500"
            >
              强制关闭
            </button>
          </div>
        </div>
      )}

      {/* 终端进程已退出时的内联复活条：按 Enter 或点一下即可原地重启，不丢分屏布局和命名 */}
      {pane.status === 'exited' && busyCloseChildren === null && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)]/80 px-3 py-1.5 text-xs text-[var(--sm-muted)]">
          <span className="truncate">终端进程已结束</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onRestartPane(pane.id)}
              className="inline-flex items-center gap-1 rounded bg-[var(--sm-fg)] px-2.5 py-0.5 text-xs font-medium text-[var(--sm-surface)] transition-opacity hover:opacity-90"
            >
              <RotateCcw className="h-3 w-3" />
              <span>重新启动 (Enter)</span>
            </button>
            <button
              type="button"
              onClick={() => onCloseConfirmed(pane.id)}
              className="rounded px-2 py-0.5 text-xs hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              关闭
            </button>
          </div>
        </div>
      )}
    </>
  )
}
