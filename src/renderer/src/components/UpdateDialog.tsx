import { useCallback, useLayoutEffect, useRef, useState } from 'react'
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
import { SaveFailure, releaseExit, type Confirmation, type PrepareExit } from '../app/prepareExit'
import { api } from '../api'
import { Modal } from './Modal'

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function installModeBadge(kind?: UpdateInstallKind): string {
  switch (kind) {
    case 'windows-portable':
      return '便携版 · 原地替换并重启'
    case 'windows-installer':
      return '安装版 · 自动安装并重启'
    case 'macos-dmg':
      return 'macOS · 自动替换并重启'
    default:
      return '浏览器下载安装包'
  }
}

interface UpdateDialogProps {
  result: UpdateCheckResult
  onClose: () => void
  onSkipVersion?: (version: string) => void
  onOpenReleasePage: (url: string) => void
  prepareExit: PrepareExit
}

export function UpdateDialog(props: UpdateDialogProps) {
  // A newer offer can coexist with a locked download. Withdrawing the
  // offer instead retires the whole transaction, including busy prompts.
  if (!props.result.hasUpdate || !props.result.latestVersion)
    return (
      <Modal title="更新状态" onClose={props.onClose} width="w-[26rem]">
        <p className="p-5 text-sm">检查结果已更新，当前没有可用的新版本。</p>
      </Modal>
    )
  return <AvailableUpdateDialog {...props} />
}

function AvailableUpdateDialog({
  result: latest,
  onClose,
  onSkipVersion,
  onOpenReleasePage,
  prepareExit
}: UpdateDialogProps) {
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const [locked, setLocked] = useState<UpdateCheckResult | null>(null)
  const result = locked ?? latest
  const [ticket, setTicket] = useState<Confirmation>()
  const [failure, setFailure] = useState<'save' | 'install' | 'download' | 'inspect'>('download')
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
    async (ver: string, confirmed?: Confirmation) => {
      setPhase('applying')
      let sealed = false
      try {
        const next = await prepareExit(confirmed)
        if (!active.current) {
          // A successful prepare returns null and leaves the native gate sealed.
          if (!next) await releaseExit()
          return
        }
        if (next) {
          setTicket(next)
          setPhase('confirm-busy')
          return
        }
        sealed = true
        const res = await api.applyUpdate(ver)
        if (!res.exiting) {
          await releaseExit()
          setPhase('dmg-opened')
        }
      } catch (err) {
        if (sealed) {
          await releaseExit().catch(() => {})
          setPrepared(null)
          setLocked(null)
        }
        setFailure(sealed ? 'install' : err instanceof SaveFailure ? 'save' : 'inspect')
        setPhase('error')
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [prepareExit]
  )

  const handleStartFastUpdate = useCallback(async () => {
    if (!supportsInAppUpdate) {
      if (result.releaseUrl) onOpenReleasePage(result.releaseUrl)
      return
    }
    setErrorMsg(null)
    if (prepared) return executeApply(prepared.version)
    setLocked(result)
    setFailure('download')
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
      if (!active.current) return
      setPrepared(info)

      await executeApply(info.version)
    } catch (err) {
      setLocked(null)
      setPhase('error')
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [supportsInAppUpdate, result, prepared, onOpenReleasePage, targetVersion, executeApply])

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

        {result.trial && (
          <p className="text-sm">当前是固定签名试用版。正式安装包不包含试用版钥匙串组件，请沿用原试用版构建方式更新。</p>
        )}
        {locked && latest.hasUpdate && latest.latestVersion !== targetVersion && (
          <p className="text-sm">发现更新的 v{latest.latestVersion}。本次仍使用 v{targetVersion}，关闭后重新打开可切换版本。</p>
        )}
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
                    ? '校验通过，正在保存工作区，即将退出安装并自动重启…'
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
              <span>安装包已校验。{ticket?.changed && '终端有新活动，请重新确认。'}{ticket?.reason}</span>
            </div>
            <p className="leading-relaxed text-[var(--sm-fg-subtle)]">
              立即重启更新将结束当前运行的子进程。您的分屏布局、目录及已绑定的 Claude / Codex /
              Gemini 会话快照将自动保存并在新版打开后继续恢复。
            </p>
          </div>
        )}

        {/* macOS DMG 已挂载完成引导 */}
        {phase === 'dmg-opened' && (
          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="leading-relaxed">
              <div className="font-semibold">
                当前安装位置无法自动覆盖，已在 Finder 中打开新版本 DMG
              </div>
              <div className="mt-0.5 opacity-90">
                请将新版 Session Manager 拖入「应用程序 (Applications)」覆盖后重新打开即可。
              </div>
            </div>
          </div>
        )}

        {/* 异常降级提示：随时可重试或一键切浏览器下载 */}
        {phase === 'error' && errorMsg && (
          <div className="space-y-1.5 rounded-lg border border-red-500/35 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-300">
            <div className="font-medium">
              {{ save: '工作区保存失败', inspect: '终端状态检查失败', download: '下载或校验失败', install: '安装失败' }[failure]} · {errorMsg}
            </div>
            <div className="opacity-85">
              {prepared ? '安装包已校验。请先检查工作区，重试时会重新保存并核对终端。' : '请重试或从发布页查看安装说明。'}
            </div>
          </div>
        )}

        {phase === 'idle' && supportsInAppUpdate && (
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--sm-muted)]">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span>
              下载并校验官方 <code className="font-mono">SHA256SUMS.txt</code>{' '}
              后自动安装、重启，当前分屏与会话重启后自动恢复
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
              onClick={() => void executeApply(prepared.version, ticket)}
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
                      ? '更新并重启'
                      : result.trial ? '查看版本说明' : '前往下载'}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  )
}
