import { ArrowUpCircle, ExternalLink } from 'lucide-react'
import type { UpdateCheckResult } from '@shared/types'
import { Modal } from './Modal'

/** 发现新版本：显示版本号 + 更新说明，跳转 GitHub Release 下载 */
export function UpdateDialog({
  result,
  onClose,
  onDownload
}: {
  result: UpdateCheckResult
  onClose: () => void
  onDownload: (url: string) => void
}) {
  return (
    <Modal title="发现新版本" onClose={onClose} width="w-[30rem]">
      <div className="space-y-3 px-5 py-4">
        <div className="flex items-center gap-2 text-sm">
          <ArrowUpCircle className="h-4 w-4 text-emerald-500" />
          <span className="text-[var(--sm-muted)]">
            v{result.currentVersion} →{' '}
            <span className="font-semibold text-emerald-500">v{result.latestVersion}</span>
          </span>
        </div>
        {result.notes && (
          <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--sm-border)] bg-[var(--sm-canvas)] px-3 py-2 text-xs leading-relaxed text-[var(--sm-muted)]">
            {result.notes}
          </div>
        )}
        <p className="text-xs leading-relaxed text-[var(--sm-muted)]">
          前往 GitHub Release 下载新版本安装包，下载后直接覆盖安装即可。
        </p>
      </div>
      <div className="flex justify-end gap-2 border-t border-[var(--sm-border)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--sm-muted)] hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
        >
          稍后
        </button>
        <button
          type="button"
          data-primary="true"
          onClick={() => result.releaseUrl && onDownload(result.releaseUrl)}
          className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          前往下载
        </button>
      </div>
    </Modal>
  )
}
