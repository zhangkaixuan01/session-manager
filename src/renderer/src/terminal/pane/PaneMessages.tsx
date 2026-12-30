import type { TerminalPaneCardProps } from './paneTypes'
import type { PaneControls } from './usePaneControls'
import { providerShortLabel } from '../../utils'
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

  const copy = pane.conversion
  const duplicate = copy && copy.source === copy.target
  const associated =
    copy && pane.boundSessionId === copy.sessionId && pane.boundProviderId === copy.target
  return (
    <>
      {copy && (
        <details className="max-h-[40%] shrink-0 overflow-auto border-b border-[var(--sm-border)] bg-[var(--sm-inset)] px-2.5 py-1.5 text-[11px]">
          <summary className="cursor-pointer truncate" aria-live="polite">
            {providerShortLabel(copy.target)} 副本已创建 ·{' '}
            {!associated
              ? '已解除关联，可续接'
              : pane.status === 'exited'
                ? '终端已停止，可重试'
                : pane.shellLabel
                  ? duplicate ? '终端已启动' : '终端已启动，待核对接力'
                  : '终端启动中'}
            {copy.warnings.length > 0 && (
              <strong className="ml-1 text-amber-700 dark:text-amber-300">
                提示 {copy.warnings.length}
              </strong>
            )}
          </summary>
          <div className="space-y-1 break-all pt-1 select-text">
            <p>
              {!duplicate && providerShortLabel(copy.source) + ' → '}{providerShortLabel(copy.target)} ·{' '}
              {copy.sessionId}
            </p>
            <p>
              {duplicate ? '已复制保存的对话，原会话保持独立。' : '已复制可转换的对话。请在目标 CLI 中核对上下文。'}
              {associated && '重新启动将续接此副本。'}
            </p>
            {copy.warnings.map((text, i) => (
              <p className="text-amber-700 dark:text-amber-300" key={i}>
                {text}
              </p>
            ))}
            {!associated && (
              <button
                className="mr-2 underline"
                onClick={() => options.onConversionAction(pane, 'resume')}
              >
                续接已有副本
              </button>
            )}
            <button
              className="underline"
              onClick={() => options.onConversionAction(pane, 'dismiss')}
            >
              关闭摘要
            </button>
          </div>
        </details>
      )}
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
          <span className="truncate">
            {pane.historyDeleted ? '会话已删除，可从系统回收站恢复' : '终端进程已结束'}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {!pane.historyDeleted && (
              <button
                type="button"
                onClick={() => onRestartPane(pane.id)}
                className="inline-flex items-center gap-1 rounded bg-[var(--sm-fg)] px-2.5 py-0.5 text-xs font-medium text-[var(--sm-surface)] transition-opacity hover:opacity-90"
              >
                <RotateCcw className="h-3 w-3" />
                <span>重新启动 (Enter)</span>
              </button>
            )}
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
