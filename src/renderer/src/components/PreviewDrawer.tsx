import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  User,
  X
} from 'lucide-react'
import type { PreviewMessage, ProviderAvailability, ProviderId, SessionMeta } from '@shared/types'
import { api } from '../api'
import { baseName, conversionTargetsFor, formatTime, providerShortLabel } from '../utils'
import { MarkdownContent } from './MarkdownRenderer'
import { ProviderLogo } from './ProviderLogo'

interface MessageTurnGroup {
  role: 'user' | 'assistant'
  ts: number | null
  steps: PreviewMessage[]
}

function groupConsecutiveTurns(messages: PreviewMessage[]): MessageTurnGroup[] {
  const groups: MessageTurnGroup[] = []
  for (const m of messages) {
    const prev = groups[groups.length - 1]
    if (prev && prev.role === m.role) {
      prev.steps.push(m)
    } else {
      groups.push({ role: m.role, ts: m.ts, steps: [m] })
    }
  }
  return groups
}

/** 无黑遮罩悬浮对话检视面板：自动定位最新对话，支持完整 GFM Markdown 渲染、连续回合聚合与一键置顶/置底 */
export function PreviewDrawer({
  session,
  availability,
  isOpenInTerminal,
  modalOpen = false,
  onClose,
  onNavigate,
  onOpenTerminal,
  onConvertToSplit
}: {
  session: SessionMeta | null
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
    queryKey: ['preview', session?.providerId, session?.sourcePath, session?.lastActiveAt],
    queryFn: () =>
      api.previewSession({ providerId: session!.providerId, sourcePath: session!.sourcePath }),
    enabled: session !== null,
    staleTime: 30 * 1000,
    gcTime: 45 * 1000
  })

  const turnGroups = useMemo(
    () => groupConsecutiveTurns(q.data?.messages ?? []),
    [q.data?.messages]
  )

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
    }
  }, [])

  const viewed = useRef<string | null>(null)
  const scrollAnchor = useRef({ bottom: true, top: 0 })
  // 同一文件刷新正文时保留正在阅读的位置。
  useEffect(() => {
    if (!q.data || !scrollRef.current) return
    const el = scrollRef.current
    requestAnimationFrame(() => {
      el.scrollTop =
        viewed.current !== session?.sourcePath || scrollAnchor.current.bottom
          ? el.scrollHeight
          : scrollAnchor.current.top
      viewed.current = session?.sourcePath ?? null
      syncScrollEdgeState()
    })
  }, [session?.sourcePath, q.data, syncScrollEdgeState])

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

  // 键盘连览：↑/↓ 秒切相邻会话，Enter 直接开启终端，Esc 收起面板（严格隔离顶层弹窗与右侧终端舞台焦点）
  useEffect(() => {
    if (!session || modalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          Boolean(target.closest('[data-terminal-stage], [role="menu"]')))
      ) {
        return
      }
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      } else if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        onNavigate(1)
      } else if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        onNavigate(-1)
      } else if (
        e.key === 'Enter' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !(target && target.tagName === 'BUTTON')
      ) {
        e.preventDefault()
        onOpenTerminal(session)
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [session, modalOpen, onClose, onNavigate, onOpenTerminal])

  if (session === null) return null

  const convertTargets = conversionTargetsFor(session.providerId, availability)
  const hasMessages = turnGroups.length > 0

  return (
    <aside className="z-30 flex h-full w-[27rem] max-w-[46vw] shrink-0 flex-col border-r border-[var(--sm-border)] bg-[var(--sm-surface)]">
      {/* 检视卡顶栏 */}
      <header className="shrink-0 border-b border-[var(--sm-border)] px-3.5 py-2.5">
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
              onClick={async () => {
                try {
                  const count = await api.exportSession({
                    providerId: session.providerId,
                    sourcePath: session.sourcePath
                  })
                  if (count != null) setExportNote(`已导出 ${count} 条消息`)
                } catch (e) {
                  setExportNote(String(e))
                }
              }}
            >
              <Download className="h-4 w-4" />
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
        <div className="mt-2.5 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onOpenTerminal(session)
              onClose()
            }}
            className="inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md bg-[var(--sm-fg)] px-2.5 py-1.5 text-xs font-medium text-[var(--sm-surface)] transition-opacity hover:opacity-90"
          >
            <Play className="h-3 w-3 shrink-0 fill-current" />
            <span className="truncate">{isOpenInTerminal ? '定位到该终端' : '在终端打开'}</span>
          </button>
          {convertTargets.map((tp) => (
            <button
              key={tp}
              type="button"
              title={`转换为 ${providerShortLabel(tp)} 会话并分屏打开`}
              onClick={() => {
                onConvertToSplit(session, tp)
                onClose()
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] px-2.5 py-1.5 text-xs whitespace-nowrap text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover)]"
            >
              <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" />
              <span>转 {providerShortLabel(tp)}</span>
            </button>
          ))}
        </div>
      </header>

      {/* 对话内容流 + 右下角悬浮置顶 / 置底圆钮 */}
      {(exportNote || q.data?.warning || q.data?.truncated) && (
        <div role="status" className="px-4 py-1 text-xs text-[var(--sm-muted)]">
          {exportNote ||
            q.data?.warning ||
            '预览最多显示 500 条、1 MiB。复制仅包含当前预览，可导出完整对话。'}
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
        <span>↑ / ↓ 连续预览相邻会话</span>
        <span>Enter 恢复 · Esc 关闭</span>
      </footer>
    </aside>
  )
}

const TurnGroupView = memo(function TurnGroupView({
  group,
  providerId
}: {
  group: MessageTurnGroup
  providerId: ProviderId
}) {
  if (group.role === 'user') {
    return (
      <div className="flex flex-col items-end space-y-2 pl-7">
        <div className="flex items-center gap-1.5 text-[11px]">
          {group.ts !== null && (
            <span className="font-mono text-[10px] tabular-nums text-[var(--sm-faint)]">
              {formatTime(group.ts)}
            </span>
          )}
          <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 font-semibold text-sky-700 dark:bg-sky-400/15 dark:text-sky-300">
            <User className="h-2.5 w-2.5" strokeWidth={2.2} />
            <span>我</span>
          </span>
        </div>

        {group.steps.map((step, i) => (
          <div
            key={i}
            className="max-w-full rounded-2xl rounded-tr-sm border border-sky-500/20 bg-[#eef4fb] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[#141821] dark:border-sky-400/22 dark:bg-[#192334] dark:text-[#eef2ff]"
          >
            <MarkdownContent text={step.text} />
          </div>
        ))}
      </div>
    )
  }

  const endTs = group.steps[group.steps.length - 1]?.ts ?? group.ts

  return (
    <div className="flex flex-col items-start pr-3">
      {/* AI 身份头：同一轮多步工具执行仅在顶部展示一次徽章，杜绝刷屏式重复徽章 */}
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px]">
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold ${
            providerId === 'claude'
              ? 'bg-[#c66a4b]/14 text-[#b85636] dark:bg-[#c66a4b]/18 dark:text-[#e58e71]'
              : providerId === 'codex'
                ? 'bg-[#1d8f6e]/14 text-[#147458] dark:bg-[#1d8f6e]/18 dark:text-[#4bc49f]'
                : 'bg-[#3b82f6]/14 text-[#1d4ed8] dark:bg-[#3b82f6]/18 dark:text-[#7aa2f7]'
          }`}
        >
          <ProviderLogo provider={providerId} size={12} decorative />
          <span>{providerShortLabel(providerId)}</span>
        </span>
        {endTs !== null && (
          <span className="font-mono text-[10px] tabular-nums text-[var(--sm-faint)]">
            {formatTime(endTs)}
          </span>
        )}
        {group.steps.length > 1 && (
          <span className="rounded bg-[var(--sm-inset)] px-1.5 py-px text-[10px] text-[var(--sm-muted)]">
            {group.steps.length} 步进展
          </span>
        )}
      </div>

      {/* 连续 AI 步骤沿统一左侧导引线顺次排布 */}
      <div
        className={`w-full space-y-2.5 border-l-2 pl-3 text-[12.5px] leading-relaxed text-[var(--sm-fg)] ${
          providerId === 'claude'
            ? 'border-[#c66a4b]/35 dark:border-[#c66a4b]/40'
            : providerId === 'codex'
              ? 'border-[#1d8f6e]/35 dark:border-[#1d8f6e]/40'
              : 'border-[#3b82f6]/35 dark:border-[#3b82f6]/40'
        }`}
      >
        {group.steps.map((step, i) => {
          const isFinalStep = i === group.steps.length - 1
          const isIntermediateCommentary = group.steps.length > 1 && !isFinalStep
          return (
            <div
              key={i}
              className={
                isIntermediateCommentary
                  ? 'border-b border-[var(--sm-border)]/50 pb-2 text-[12px] text-[var(--sm-fg-subtle)]'
                  : ''
              }
            >
              <MarkdownContent text={step.text} />
            </div>
          )
        })}
      </div>
    </div>
  )
})
