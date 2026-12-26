import { memo } from 'react'
import { User } from 'lucide-react'
import type { PreviewMessage, ProviderId } from '@shared/types'
import { formatTime, providerShortLabel } from '../../utils'
import { ProviderLogo } from '../ProviderLogo'
import { MarkdownContent } from '../MarkdownRenderer'

interface MessageTurnGroup {
  role: 'user' | 'assistant'
  ts: number | null
  steps: PreviewMessage[]
}

export function groupConsecutiveTurns(messages: PreviewMessage[]): MessageTurnGroup[] {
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

export const TurnGroupView = memo(function TurnGroupView({
  group,
  hit,
  providerId
}: {
  group: MessageTurnGroup
  hit?: PreviewMessage
  providerId: ProviderId
}) {
  if (group.role === 'user') {
    return (
      <div className="flex flex-col items-end space-y-2 pl-7">
        <div className="flex items-center gap-1.5 text-[11px]">
          {group.ts != null && (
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
            data-preview-hit={step === hit ? true : undefined}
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
        {endTs != null && (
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
              data-preview-hit={step === hit ? true : undefined}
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
