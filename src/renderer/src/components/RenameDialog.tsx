import { useEffect, useState } from 'react'
import type { SessionMeta } from '@shared/types'
import { isImeComposing, TITLE_LIMIT, titleBytes } from '../utils'
import { Modal } from './Modal'

/** 重命名对话框：预填当前生效标题，中文输入法 IME 安全回车提交 */
export function RenameDialog({
  session,
  running,
  onClose,
  onSubmit
}: {
  session: SessionMeta
  running: boolean
  onClose: () => void
  onSubmit: (title: string) => void
}) {
  const [title, setTitle] = useState(session.title ?? '')

  useEffect(() => {
    setTitle(session.title ?? '')
  }, [session.sessionId])

  const submit = () => {
    if (title.trim() === '' || titleBytes(title) > TITLE_LIMIT) return
    onSubmit(title.trim())
  }

  return (
    <Modal title="重命名会话" onClose={onClose}>
      <div className="space-y-4 px-5 py-4">
        {running && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-500 dark:text-amber-300">
            该会话正在运行，CLI 退出时可能写入新内容；如被覆盖可结束后再次修改。
          </div>
        )}
        <div className="space-y-1.5">
          <label className="text-xs text-[var(--sm-muted)]">
            会话标题 · {titleBytes(title)} / {TITLE_LIMIT} 字节
          </label>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeComposing(e)) {
                e.preventDefault()
                submit()
              }
            }}
            aria-invalid={titleBytes(title) > TITLE_LIMIT}
            placeholder="输入会话标题"
            className="w-full rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-canvas)] px-3 py-2 text-sm text-[var(--sm-fg)] outline-none focus:border-sky-500/60 focus:ring-1 focus:ring-sky-500/30"
          />
        </div>
        <div
          className="truncate font-mono text-[11px] text-[var(--sm-muted)]"
          title={session.sourcePath}
        >
          {session.sourcePath}
        </div>
      </div>
      <div className="flex justify-end gap-2 border-t border-[var(--sm-border)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
        >
          取消
        </button>
        <button
          type="button"
          data-primary="true"
          onClick={submit}
          disabled={title.trim() === '' || titleBytes(title) > TITLE_LIMIT}
          className="rounded-lg bg-[var(--sm-fg)] px-4 py-1.5 text-xs font-medium text-[var(--sm-surface)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          保存名称
        </button>
      </div>
    </Modal>
  )
}
