import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePreviewHistory } from './sessions/usePreviewHistory'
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
import { api, historyFile } from '../api'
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
  conflict,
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
  conflict?: { path: string; locate: () => void }
  isOpenInTerminal: boolean
  modalOpen?: boolean
  onClose: () => void
  onNavigate: (delta: -1 | 1) => void
  onOpenTerminal: (s: SessionMeta) => void
  onConvertToSplit: (s: SessionMeta, targetProvider: ProviderId) => void
}) {
  const history = usePreviewHistory(session, matchedKeyword)
  const { query: q, viewport: scrollRef, atTop, atBottom, first, last, earlier, later } = history
  const turnGroups = useMemo(
    () => groupConsecutiveTurns(history.messages ?? []),
    [history.messages]
  )
  const matches = usePreviewMatches(
    scrollRef,
    matchedKeyword,
    history.messages,
    history.remember,
    history.seek
  )
  const hit = matches.active
  const previousPageHit = first?.previousMatch != null && matches.index <= 0
  const nextPageHit = last?.nextMatch != null && matches.index >= matches.count - 1
  const canPrev = previousPageHit || matches.index > 0
  const canNext = nextPageHit || matches.index < matches.count - 1
  const moveHit = (delta: -1 | 1) => {
    if (delta === -1 && previousPageHit) return void history.load('previousMatch')
    if (delta === 1 && nextPageHit) return void history.load('nextMatch')
    if (delta < 0 ? canPrev : canNext) matches.move(delta)
  }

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
    if (first?.continuations?.includes(0)) parts.push('> 此预览从一条长消息的中间开始')
    for (const group of turnGroups) {
      parts.push(`### ${group.role === 'user' ? '我' : assistantLabel}`)
      parts.push(group.steps.map((s) => s.text).join('\n\n'))
    }
    try {
      if (last?.continuesAfter) parts.push('> 此预览的末条消息尚未加载完整')
      await api.copyText(`${parts.join('\n\n')}\n`)
      setCopiedAll(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopiedAll(false), 1500)
    } catch (e) {
      setExportNote('复制失败，' + String(e))
    }
  }, [session, turnGroups, first, last])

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
        !missing && !conflict &&
        e.key === 'Enter' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.repeat
      ) {
        e.preventDefault()
        onOpenTerminal(session)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [session, modalOpen, missing, conflict, onClose, onNavigate, onOpenTerminal])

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
              disabled={exporting}
              onClick={exportFull}
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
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

        {conflict && (
          <div className="mt-2 text-xs break-all text-[var(--sm-muted)]">
            同一会话 ID 已在另一份历史中打开。当前仅预览，可复制为独立会话。
            <div className="mt-1 truncate" title={conflict.path}>已打开 · {conflict.path}</div>
          </div>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={conflict ? conflict.locate : () => onOpenTerminal(session)}
            className={
              'inline-flex min-w-24 flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 ' +
              (missing
                ? 'border border-[var(--sm-border-strong)]'
                : 'bg-[var(--sm-action)] text-white')
            }
          >
            <Play className="h-3 w-3 shrink-0 fill-current" />
            <span className="truncate">
              {conflict ? '定位已打开项' : isOpenInTerminal ? '定位到该终端' : missing ? '仍尝试启动' : '在终端打开'}
            </span>
          </button>
          {conflict && (
            <button
              type="button"
              disabled={isConverting(session, session.providerId)}
              onClick={() => onConvertToSplit(session, session.providerId)}
              className="rounded-lg border border-[var(--sm-border-strong)] px-2.5 py-1.5 text-xs hover:bg-[var(--sm-hover)]"
            >
              {isConverting(session, session.providerId) ? '正在创建副本…' : '复制为独立会话'}
            </button>
          )}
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
                {(!canPrev && canNext) ? '已是第一处 · ' : (!canNext && canPrev) ? '已是最后一处 · ' : ''}
                {earlier || later ? '本页 ' : ''}
                {matches.index + 1} / {matches.count}
              </span>
            </>
          ) : (
            <span className="min-w-0 flex-1">当前页没有可高亮的匹配</span>
          )}
          {(matches.count > 1 || previousPageHit || nextPageHit) && (
            <>
              <button
                className="p-1 disabled:opacity-35"
                title="上一个匹配"
                disabled={!!history.busy || !canPrev}
                onClick={() => moveHit(-1)}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                className="p-1 disabled:opacity-35"
                title="下一个匹配"
                disabled={!!history.busy || !canNext}
                onClick={() => moveHit(1)}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      )}
      {first &&
        last &&
        first.total > 0 &&
        (earlier > 0 || later > 0 || first.split || first.recovered || history.blocks.length > 1) && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--sm-border)] px-4 py-1.5 text-[11px] text-[var(--sm-muted)]">
            <span className="tabular-nums" role="status">
              {first.start + 1}–{last.end} / {first.total} {first.split ? '段' : '条消息'}
              {first.split && ' · 长消息已分段'}
              {first.recovered && ' · 含压缩记录恢复的内容'}
            </span>
            {later > 0 ? (
              <button
                type="button"
                className="text-[var(--sm-accent)] hover:underline"
                disabled={!!history.busy}
                onClick={() => history.go('latest')}
              >
                回到最新 ↓
              </button>
            ) : (
              <span>{earlier ? '向上滚动查看更早消息' : '已全部加载'}</span>
            )}
          </div>
        )}
      {(exportNote || history.warning || history.error) && (
        <div role="status" className="shrink-0 px-4 py-1.5 text-xs text-[var(--sm-muted)]">
          {exportNote && <div>{exportNote}</div>}
          {(history.warning || history.error) && (
            <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{history.error || history.warning}</span>
              <button type="button" onClick={onRefresh} disabled={refreshing} className="underline">
                刷新
              </button>
            </div>
          )}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={history.onScroll}
          className="h-full space-y-5 overflow-y-auto px-3.5 pt-3.5 pb-16 [overflow-anchor:none]"
        >
          {earlier > 0 && (
            <button
              type="button"
              disabled={!!history.busy}
              onClick={() => void history.load('older')}
              className="mx-auto flex items-center gap-1 rounded-full bg-[var(--sm-hover)] px-3 py-1 text-xs text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)]"
            >
              {history.busy === 'older' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <ArrowUp className="h-3 w-3" />
              )}
              加载更早的消息 · {earlier}
            </button>
          )}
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
          {history.blocks.map((block) => (
            <div className="space-y-5" data-history-start={block.start} key={block.start}>
              {block.groups.map((group, idx) => (
                <TurnGroupView key={idx} group={group} providerId={session.providerId} />
              ))}
            </div>
          ))}
          {later > 0 && (
            <button
              type="button"
              disabled={!!history.busy}
              onClick={() => void history.load('newer')}
              className="mx-auto flex items-center gap-1 rounded-full bg-[var(--sm-hover)] px-3 py-1 text-xs text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)]"
            >
              {history.busy === 'newer' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <ArrowDown className="h-3 w-3" />
              )}
              加载后续消息 · {later}
            </button>
          )}
        </div>

        {/* 悬浮圆形 Scroll to Top / Scroll to Bottom 按钮组 */}
        {hasMessages && (
          <div className="pointer-events-none absolute right-3.5 bottom-3 z-20 flex flex-col gap-1.5">
            <button
              type="button"
              title="回到对话顶部"
              onClick={() => history.go('first')}
              className={`pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 text-[var(--sm-fg)] shadow-md backdrop-blur-xs transition-all hover:bg-[var(--sm-hover-strong)] ${
                atTop ? 'opacity-35' : 'opacity-100 hover:-translate-y-0.5'
              }`}
            >
              <ArrowUp className="h-4 w-4" strokeWidth={1.9} />
            </button>
            <button
              type="button"
              title="滚到最新消息"
              onClick={() => history.go('latest')}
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
          <button className="underline" onClick={() => onNavigate(1)}>
            不在当前列表 · 查看首项
          </button>
        ) : (
          <span>{outside ? '当前列表为空' : '↑ / ↓ 连续预览相邻会话'}</span>
        )}
        <span>Enter 恢复 · Esc 关闭</span>
      </footer>
    </aside>
  )
}
