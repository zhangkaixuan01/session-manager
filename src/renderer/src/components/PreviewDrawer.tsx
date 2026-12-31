import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Check,
  Copy,
  Download,
  Loader2,
  Play,
  TriangleAlert,
  X
} from 'lucide-react'
import type { ProviderAvailability, ProviderId, SessionMeta } from '@shared/types'
import { api, historyFile, previewKey } from '../api'
import { baseName, conversionTargetsFor, formatTime, providerShortLabel } from '../utils'
import { ProviderLogo } from './ProviderLogo'

import { usePreviewMatches } from './sessions/usePreviewMatches'
import { TurnGroupView, groupConsecutiveTurns } from './sessions/PreviewTurns'

/** 无黑遮罩悬浮对话检视面板：自动定位最新对话，支持完整 GFM Markdown 渲染、连续回合聚合与一键置顶/置底 */
export function PreviewDrawer({
  session,
  matchedKeyword,
  outside,
  isConverting,
  onRefresh,
  refreshing,
  availability,
  isOpenInTerminal,
  modalOpen = false,
  onClose,
  onNavigate,
  onOpenTerminal,
  onConvertToSplit
}: {
  session: SessionMeta | null
  matchedKeyword?: string
  outside: 'other' | 'empty' | null
  isConverting: (s: SessionMeta, target: ProviderId) => boolean
  onRefresh: () => void
  refreshing: boolean
  availability: ProviderAvailability
  isOpenInTerminal: boolean
  modalOpen?: boolean
  onClose: () => void
  onNavigate: (delta: -1 | 1) => void
  onOpenTerminal: (s: SessionMeta) => void
  onConvertToSplit: (s: SessionMeta, targetProvider: ProviderId) => void
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const [atTop, setAtTop] = useState(true)
  const [atBottom, setAtBottom] = useState(true)

  const q = useQuery({
    queryKey: previewKey(session),
    queryFn: () =>
      api.previewSession(historyFile(session!)),
    enabled: session !== null,
    staleTime: 30 * 1000,
    gcTime: 45 * 1000
  })

  const turnGroups = useMemo(
    () => groupConsecutiveTurns(q.data?.messages ?? []),
    [q.data?.messages]
  )

  const matches = usePreviewMatches(scrollRef, matchedKeyword, q.data?.messages)
  const hit = matches.active

  const [exporting, setExporting] = useState(false)
  const [exportNote, setExportNote] = useState('')
  const [copiedAll, setCopiedAll] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])
  useEffect(() => {
    setCopiedAll(false)
    setExportNote('')
  }, [session?.sourcePath])

  const copyConversationMarkdown = useCallback(async () => {
    if (!session || turnGroups.length === 0) return
    const assistantLabel = providerShortLabel(session.providerId)
    const meta = [
      providerShortLabel(session.providerId),
      session.projectDir ?? null,
      formatTime(session.lastActiveAt ?? session.createdAt)
    ]
      .filter(Boolean)
      .join(' · ')
    const parts = [`# ${session.title ?? session.sessionId}`, `> ${meta}`]
    for (const group of turnGroups) {
      parts.push(`### ${group.role === 'user' ? '我' : assistantLabel}`)
      parts.push(group.steps.map((s) => s.text.trim()).join('\n\n'))
    }
    try {
      await api.copyText(`${parts.join('\n\n')}\n`)
      setCopiedAll(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopiedAll(false), 1500)
    } catch (e) {
      setExportNote('复制失败，' + String(e))
    }
  }, [session, turnGroups])

  const syncScrollEdgeState = useCallback(() => {
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = scrollRef.current
      if (!el) return
      const nextTop = el.scrollTop <= 24
      const nextBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
      setAtTop((prev) => (prev === nextTop ? prev : nextTop))
      setAtBottom((prev) => (prev === nextBottom ? prev : nextBottom))
    })
  }, [])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }, [])

  const scrollAnchor = useRef<{ bottom: boolean; top: number } | null>(null)
  // App 按历史文件标识挂载抽屉。先恢复同一文件的阅读位置，
  // 新关键词或主动切换匹配项时再由 usePreviewMatches 定位。
  useLayoutEffect(() => {
    if (!q.data || !scrollRef.current) return
    const el = scrollRef.current
    const anchor = scrollAnchor.current
    el.scrollTop = !anchor || (anchor.bottom && !matchedKeyword) ? el.scrollHeight : anchor.top
    syncScrollEdgeState()
  }, [matchedKeyword, q.data, syncScrollEdgeState])

  const scrollToTop = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    if (el.scrollTop > 1800) {
      el.scrollTop = 1400
    }
    el.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
    if (maxTop - el.scrollTop > 1800) {
      el.scrollTop = maxTop - 1400
    }
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  const missing =
    !!session &&
    !isOpenInTerminal &&
    !availability.detecting &&
    !availability.installed[session.providerId]

  // 键盘连览：↑/↓ 秒切相邻会话，Enter 直接开启终端，Esc 收起面板（严格隔离顶层弹窗与右侧终端舞台焦点）
  useEffect(() => {
    if (!session || modalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          Boolean(target.closest('[data-terminal-stage], [role="menu"], dialog')))
      ) {
        return
      }
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      } else if (target?.closest('a[href], button, summary, [role="button"], [role="link"]')) {
        // Leave activation and navigation to the focused control.
        return
      } else if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        onNavigate(1)
      } else if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        onNavigate(-1)
      } else if (
        !missing &&
        e.key === 'Enter' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.repeat
      ) {
        e.preventDefault()
        onOpenTerminal(session)
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [session, modalOpen, missing, onClose, onNavigate, onOpenTerminal])

  if (session === null) return null

  const convertTargets = conversionTargetsFor(session.providerId, availability)
  const exportFull = async () => {
    if (exporting) return
    setExporting(true)
    setExportNote('')
    try {
      const count = await api.exportSession(historyFile(session))
      if (count != null) setExportNote('已导出 ' + count + ' 条消息')
    } catch (e) {
      setExportNote(String(e))
    } finally {
      setExporting(false)
    }
  }
  const hasMessages = turnGroups.length > 0

  return (
    <aside className="z-30 flex h-full w-[27rem] max-w-[46vw] min-w-[300px] flex-col border-r border-[var(--sm-border)] bg-[var(--sm-surface)]">
      {/* 检视卡顶栏 */}
      <header className="max-h-[52%] shrink-0 overflow-auto border-b border-[var(--sm-border)] bg-[var(--sm-heading)] px-3.5 py-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <ProviderLogo provider={session.providerId} />
              <span
                className="truncate text-[13px] font-semibold text-[var(--sm-fg)]"
                title={session.title ?? undefined}
              >
                {session.title ?? '(无标题)'}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--sm-muted)]">
              {session.projectDir && (
                <>
                  <span className="max-w-36 truncate font-mono" title={session.projectDir}>
                    {baseName(session.projectDir)}
                  </span>
                  <span>·</span>
                </>
              )}
              <span className="font-mono" title={session.sessionId}>
                {session.sessionId.slice(0, 8)}
              </span>
              <span>·</span>
              <span className="shrink-0">
                {formatTime(session.lastActiveAt ?? session.createdAt)}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              title="导出完整对话为 Markdown"
              className="rounded p-1 hover:bg-[var(--sm-hover)]"
              disabled={exporting} onClick={exportFull}
            >
              {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            </button>
            <button
              type="button"
              title={copiedAll ? '已复制' : '复制当前预览为 Markdown'}
              disabled={!hasMessages}
              onClick={() => void copyConversationMarkdown()}
              className="rounded-md p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copiedAll ? (
                <Check className="h-4 w-4 text-emerald-500" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              title="关闭预览 (Esc)"
              onClick={onClose}
              className="rounded-md p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 1-Click 直达终端动作条 */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onOpenTerminal(session)
              onClose()
            }}
            className={
              'inline-flex min-w-24 flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 ' +
              (missing
                ? 'border border-[var(--sm-border-strong)]'
                : 'bg-[var(--sm-action)] text-white')
            }
          >
            <Play className="h-3 w-3 shrink-0 fill-current" />
            <span className="truncate">
              {isOpenInTerminal ? '定位到该终端' : missing ? '仍尝试启动' : '在终端打开'}
            </span>
          </button>
          {convertTargets.map((tp) => (
            <button
              key={tp}
              disabled={isConverting(session, tp)}
              type="button"
              title={`转换为 ${providerShortLabel(tp)} 会话并分屏打开`}
              onClick={() => {
                onConvertToSplit(session, tp)
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-control)] px-2.5 py-1.5 text-xs whitespace-nowrap text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover)]"
            >
              <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" />
              <span>
                {isConverting(session, tp) ? '正在创建副本…' : '转 ' + providerShortLabel(tp)}
              </span>
            </button>
          ))}
        </div>
        {missing && (
          <div className="mt-2 text-xs text-[var(--sm-muted)]">
            未检测到 {providerShortLabel(session.providerId)}{' '}
            CLI。可继续预览和导出，请检查安装路径。
            <div className="mt-1 flex gap-3 text-[var(--sm-fg)]">
              <button className="underline" disabled={refreshing} onClick={onRefresh}>
                {refreshing ? '检测中…' : '重新检测'}
              </button>
              <button className="underline" disabled={exporting} onClick={exportFull}>
                导出完整对话
              </button>
            </div>
          </div>
        )}
        {convertTargets.some((tp) => !availability.installed[tp]) && (
          <p className="mt-1 text-xs text-[var(--sm-muted)]">
            目标 CLI 未检测到。可以创建副本，启动可能需要安装并登录。
          </p>
        )}
      </header>

      {/* 对话内容流 + 右下角悬浮置顶 / 置底圆钮 */}
      {matchedKeyword && q.data && (
        <div
          className="flex items-center gap-2 border-b border-[var(--sm-border)] px-4 py-1.5 text-xs"
          role="status"
        >
          {hit ? (
            <>
              <span className="min-w-0 flex-1 truncate">
                命中 · {hit.line.text.slice(Math.max(0, hit.start - 10), hit.start)}
                <mark>{hit.line.text.slice(hit.start, hit.end)}</mark>
                {hit.line.text.slice(hit.end, hit.end + 26)}
              </span>
              <span className="tabular-nums">
                {matches.index + 1} / {matches.count}
              </span>
              {matches.count > 1 && (
                <>
                  <button className="p-1" title="上一个匹配" onClick={() => matches.move(-1)}>
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button className="p-1" title="下一个匹配" onClick={() => matches.move(1)}>
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </>
          ) : (
            '命中未在当前预览中显示，可导出完整对话后查找'
          )}
        </div>
      )}
      {(exportNote || q.data?.warning || q.data?.truncated) && (
        <div role="status" className="px-4 py-1 text-xs text-[var(--sm-muted)]">
          {exportNote && <div>{exportNote}</div>}
          {q.data?.warning && <div>{q.data.warning}</div>}
          {q.data?.truncated && <div>预览最多显示 500 条、1 MiB。复制仅包含当前预览，可导出完整对话。</div>}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            if (q.data)
              scrollAnchor.current = {
                top: el.scrollTop,
                bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 20
              }
            syncScrollEdgeState()
          }}
          className="h-full space-y-5 overflow-y-auto px-3.5 pt-3.5 pb-16"
        >
          {q.isLoading && (
            <div className="flex items-center justify-center gap-2 p-8 text-xs text-[var(--sm-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" /> 正在读取最近对话…
            </div>
          )}
          {q.isError && (
            <div className="flex items-center justify-center gap-2 p-8 text-xs text-red-400">
              <TriangleAlert className="h-4 w-4" /> 读取失败：{String(q.error)}
            </div>
          )}
          {!hasMessages && !q.isLoading && !q.isError && (
            <div className="p-8 text-center text-xs text-[var(--sm-muted)]">没有可显示的消息</div>
          )}
          {turnGroups.map((group, idx) => (
            <TurnGroupView key={idx} group={group} providerId={session.providerId} />
          ))}
        </div>

        {/* 悬浮圆形 Scroll to Top / Scroll to Bottom 按钮组 */}
        {hasMessages && (
          <div className="pointer-events-none absolute right-3.5 bottom-3 z-20 flex flex-col gap-1.5">
            <button
              type="button"
              title="回到对话顶部"
              onClick={scrollToTop}
              className={`pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 text-[var(--sm-fg)] shadow-md backdrop-blur-xs transition-all hover:bg-[var(--sm-hover-strong)] ${
                atTop ? 'opacity-35' : 'opacity-100 hover:-translate-y-0.5'
              }`}
            >
              <ArrowUp className="h-4 w-4" strokeWidth={1.9} />
            </button>
            <button
              type="button"
              title="滚到最新消息"
              onClick={scrollToBottom}
              className={`pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 text-[var(--sm-fg)] shadow-md backdrop-blur-xs transition-all hover:bg-[var(--sm-hover-strong)] ${
                atBottom ? 'opacity-35' : 'opacity-100 hover:translate-y-0.5'
              }`}
            >
              <ArrowDown className="h-4 w-4" strokeWidth={1.9} />
            </button>
          </div>
        )}
      </div>

      {/* 底部键盘引导栏（shrink-0 防止贴底裁切） */}
      <footer className="flex shrink-0 items-center justify-between border-t border-[var(--sm-border)] px-3.5 py-1.5 text-[11px] text-[var(--sm-muted)]">
        {outside === 'other' ? (
          <button className="underline" onClick={() => onNavigate(1)}>不在当前列表 · 查看首项</button>
        ) : <span>{outside ? '当前列表为空' : '↑ / ↓ 连续预览相邻会话'}</span>}
        <span>Enter 恢复 · Esc 关闭</span>
      </footer>
    </aside>
  )
}
