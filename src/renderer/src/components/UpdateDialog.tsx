import { useCallback, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck
} from 'lucide-react'
import type {
  PreparedUpdateInfo,
  UpdateCheckResult,
  UpdateInstallKind,
  UpdateProgressEvent
} from '@shared/types'
import { api } from '../api'
import { Modal } from './Modal'

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function installModeBadge(kind?: UpdateInstallKind): string {
  switch (kind) {
    case 'windows-portable':
      return '便携版 · 原地无感替换重启'
    case 'windows-installer':
      return '安装版 · 自动校验并拉起安装'
    case 'macos-dmg':
      return 'macOS · 自动校验并打开 DMG'
    default:
      return '浏览器下载安装包'
  }
}

/** 快捷更新对话框：一键流式下载 + SHA-256 强制校验 + 忙碌终端保护 + 自动拉起升级 */
export function UpdateDialog({
  result,
  onClose,
  onSkipVersion,
  onOpenReleasePage,
  onSetForceExit
}: {
  result: UpdateCheckResult
  onClose: () => void
  onSkipVersion?: (version: string) => void
  onOpenReleasePage: (url: string) => void
  onSetForceExit: (allow: boolean) => void
}) {
  const targetVersion = result.latestVersion ?? ''
  const installKind = result.installKind ?? 'windows-installer'
  const supportsInAppUpdate = installKind !== 'browser-only' && targetVersion !== ''

  const [phase, setPhase] = useState<
    'idle' | 'downloading' | 'verifying' | 'confirm-busy' | 'applying' | 'dmg-opened' | 'error'
  >('idle')
  const [progress, setProgress] = useState<{
    downloaded: number
    total: number | null
    percent: number | null
  }>({ downloaded: 0, total: null, percent: 0 })
  const [prepared, setPrepared] = useState<PreparedUpdateInfo | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const executeApply = useCallback(
    async (ver: string, kind: UpdateInstallKind) => {
      setPhase('applying')
      if (kind !== 'macos-dmg') {
        onSetForceExit(true)
      }
      try {
        const res = await api.applyUpdate(ver)
        if (!res.exiting) {
          onSetForceExit(false)
          setPhase('dmg-opened')
        }
      } catch (err) {
        onSetForceExit(false)
        setPhase('error')
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [onSetForceExit]
  )

  const handleStartFastUpdate = useCallback(async () => {
    if (!supportsInAppUpdate) {
      if (result.releaseUrl) onOpenReleasePage(result.releaseUrl)
      return
    }
    setErrorMsg(null)
    setPhase('downloading')
    setProgress({ downloaded: 0, total: null, percent: 0 })

    try {
      const info = await api.prepareUpdate(targetVersion, (ev: UpdateProgressEvent) => {
        if (ev.stage === 'downloading') {
          setPhase('downloading')
          setProgress({
            downloaded: ev.downloadedBytes,
            total: ev.totalBytes,
            percent: ev.percent
          })
        } else if (ev.stage === 'verifying') {
          setPhase('verifying')
        }
      })
      setPrepared(info)

      // Windows 升级需要退出当前进程：若检测到仍有运行中的终端子进程，先在弹窗内提示确认，绝不突然强杀
      if (info.installKind !== 'macos-dmg') {
        try {
          const busy = await api.ptyHasAnyBusy()
          if (busy) {
            setPhase('confirm-busy')
            return
          }
        } catch {
          // proceed if inspection fails
        }
      }

      await executeApply(info.version, info.installKind)
    } catch (err) {
      setPhase('error')
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [supportsInAppUpdate, result.releaseUrl, onOpenReleasePage, targetVersion, executeApply])

  const isBusyWorking = phase === 'downloading' || phase === 'verifying' || phase === 'applying'

  return (
    <Modal
      title="发现新版本"
      onClose={() => {
        if (!isBusyWorking) onClose()
      }}
      width="w-[31rem]"
    >
      <div className="space-y-3.5 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm">
            <ArrowUpCircle className="h-4 w-4 text-emerald-500" />
            <span className="text-[var(--sm-muted)]">
              v{result.currentVersion} →{' '}
              <span className="font-semibold text-emerald-500">v{result.latestVersion}</span>
            </span>
          </div>
          <span className="rounded-full border border-[var(--sm-border)] bg-[var(--sm-inset)] px-2.5 py-0.5 text-[11px] text-[var(--sm-muted)]">
            {installModeBadge(installKind)}
          </span>
        </div>

        {result.notes && (
          <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--sm-border)] bg-[var(--sm-canvas)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--sm-fg-subtle)]">
            {result.notes}
          </div>
        )}

        {/* 下载与 SHA-256 校验实时进度条 */}
        {(phase === 'downloading' || phase === 'verifying' || phase === 'applying') && (
          <div className="space-y-2 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-inset)] p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-medium text-[var(--sm-fg)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
                {phase === 'verifying'
                  ? '正在校验 SHA-256 完整性指纹…'
                  : phase === 'applying'
                    ? '校验通过，正在保存工作区并启动更新…'
                    : '正在下载新版本安装包…'}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-[var(--sm-muted)]">
                {phase === 'downloading'
                  ? progress.total
                    ? `${formatBytesMb(progress.downloaded)} / ${formatBytesMb(progress.total)} (${progress.percent ?? 0}%)`
                    : formatBytesMb(progress.downloaded)
                  : '100%'}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--sm-border-strong)]">
              <div
                style={{
                  width: `${phase === 'downloading' ? Math.max(4, progress.percent ?? 15) : 100}%`
                }}
                className="h-full rounded-full bg-emerald-500 transition-[width] duration-150"
              />
            </div>
          </div>
        )}

        {/* Windows 活跃终端任务防误杀确认区 */}
        {phase === 'confirm-busy' && prepared && (
          <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-amber-600 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>安装包已下载并通过 SHA-256 校验，检测到仍有运行中的终端命令</span>
            </div>
            <p className="leading-relaxed text-[var(--sm-fg-subtle)]">
              立即重启更新将结束当前运行的子进程；您的分屏布局、目录及已绑定的 Claude / Codex /
              Gemini 会话快照将自动保存并在新版打开后继续恢复。
            </p>
          </div>
        )}

        {/* macOS DMG 已挂载完成引导 */}
        {phase === 'dmg-opened' && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="leading-relaxed">
              <div className="font-semibold">已通过 SHA-256 校验并在 Finder 中打开新版本 DMG</div>
              <div className="mt-0.5 opacity-90">
                请将新版 Session Manager 拖入「应用程序 (Applications)」覆盖后重新打开即可。
              </div>
            </div>
          </div>
        )}

        {/* 异常降级提示：随时可重试或一键切浏览器下载 */}
        {phase === 'error' && errorMsg && (
          <div className="space-y-1.5 rounded-lg border border-red-500/35 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-300">
            <div className="font-medium">内置下载遇到问题：{errorMsg}</div>
            <div className="opacity-85">您可以点击下方「重试」或直接通过系统浏览器前往发布页下载。</div>
          </div>
        )}

        {phase === 'idle' && supportsInAppUpdate && (
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--sm-muted)]">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span>
              自动匹配当前安装类型并校验官方 <code className="font-mono">SHA256SUMS.txt</code>，当前分屏与会话重启后自动恢复
            </span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sm-border)] px-5 py-3">
        <div className="flex items-center gap-2">
          {onSkipVersion && targetVersion && phase === 'idle' && (
            <button
              type="button"
              onClick={() => onSkipVersion(targetVersion)}
              className="rounded-lg px-2.5 py-1.5 text-xs text-[var(--sm-faint)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-muted)]"
            >
              跳过此版本
            </button>
          )}
          {result.releaseUrl && (
            <button
              type="button"
              onClick={() => result.releaseUrl && onOpenReleasePage(result.releaseUrl)}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
            >
              <ExternalLink className="h-3 w-3" />
              <span>发布页</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isBusyWorking}
            onClick={onClose}
            className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            {phase === 'dmg-opened' ? '完成' : '稍后'}
          </button>

          {phase === 'confirm-busy' && prepared ? (
            <button
              type="button"
              data-primary="true"
              onClick={() => void executeApply(prepared.version, prepared.installKind)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-500"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>保存快照并立即重启更新</span>
            </button>
          ) : phase !== 'dmg-opened' ? (
            <button
              type="button"
              data-primary="true"
              disabled={isBusyWorking}
              onClick={() => void handleStartFastUpdate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-55"
            >
              {isBusyWorking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>
                {phase === 'error'
                  ? '重试一键更新'
                  : isBusyWorking
                    ? '正在更新…'
                    : supportsInAppUpdate
                      ? '立即下载并更新'
                      : '前往下载'}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  )
}
