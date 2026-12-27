import { useEffect, useState, type ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { Modal } from './Modal'

/** 确认弹窗：立即绑定 disabled 防连点，延迟 200ms 呈现加载动画（本地快速操作零闪烁），退路按钮保持静默 */
export function ConfirmDialog({
  title,
  children,
  confirmText,
  danger = false,
  busy = false,
  onClose,
  onConfirm
}: {
  title: string
  children: ReactNode
  confirmText: string
  danger?: boolean
  busy?: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  const [showSpinner, setShowSpinner] = useState(false)

  useEffect(() => {
    if (!busy) {
      setShowSpinner(false)
      return
    }
    const timer = setTimeout(() => setShowSpinner(true), 200)
    return () => clearTimeout(timer)
  }, [busy])

  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <div className="space-y-3 px-5 py-4">{children}</div>
      <div className="flex justify-end gap-2 border-t border-[var(--sm-border)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          data-primary="true"
          onClick={onConfirm}
          disabled={busy}
          className={`inline-flex min-w-24 items-center justify-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${
            danger ? 'bg-red-600 text-white' : 'bg-[var(--sm-fg)] text-[var(--sm-surface)]'
          }`}
        >
          {showSpinner && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{showSpinner ? '处理中…' : confirmText}</span>
        </button>
      </div>
    </Modal>
  )
}

export function DeleteConfirmDialog({
  checkPaths,
  checkReason,
  session,
  onClose,
  onConfirm,
  busy
}: {
  checkPaths?: string[]
  checkReason?: string
  session: { title: string | null; sessionId: string; sourcePath: string }
  onClose: () => void
  onConfirm: () => void
  busy?: boolean
}) {
  return (
    <ConfirmDialog
      title="移入回收站"
      confirmText={checkPaths ? '仍然移入回收站' : '移入回收站'}
      danger
      onClose={onClose}
      onConfirm={onConfirm}
      busy={busy}
    >
      <p className="text-sm leading-relaxed text-[var(--sm-fg)]">
        确定删除会话{' '}
        <span className="font-semibold">「{session.title ?? session.sessionId.slice(0, 12)}」</span>{' '}
        吗？
      </p>
      <p className="break-all rounded-lg border border-[var(--sm-border)] bg-[var(--sm-canvas)] px-3 py-2 font-mono text-[11px] text-[var(--sm-muted)]">
        {checkPaths
          ? checkPaths.map((p) => (
              <span key={p} className="block">
                {p}
              </span>
            ))
          : session.sourcePath}
      </p>
      <p className="text-xs leading-relaxed text-[var(--sm-muted)]">
        {checkPaths
          ? (checkReason ?? '请先核对以上路径，继续可能中断会话记录。')
          : '会话及同名关联文件将移入系统回收站。'}
      </p>
    </ConfirmDialog>
  )
}
