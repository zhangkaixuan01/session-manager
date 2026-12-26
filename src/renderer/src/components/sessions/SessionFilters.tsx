import { isImeComposing } from '../../utils'
import { ProviderLogo } from '../ProviderLogo'
import type { ProviderId } from '@shared/types'
import type { SessionDrawerProps } from './drawerTypes'
import { Clock, FolderTree, Loader2, RefreshCw, Search, X } from 'lucide-react'
import type { DrawerViewMode } from './drawerTypes'

function FilterTab({
  provider,
  active,
  compact,
  label,
  count,
  onClick
}: {
  provider?: ProviderId
  active: boolean
  compact?: boolean
  label: string
  count: number
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={label + ' · ' + count}
      aria-label={label + ' ' + count}
      className={`inline-flex items-center gap-1 rounded py-0.5 transition-colors ${
        compact ? 'px-1' : 'px-1.5'
      } ${
        active
          ? 'bg-[var(--sm-surface)] font-medium text-[var(--sm-fg)] shadow-2xs ring-1 ring-[var(--sm-border)]'
          : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]'
      }`}
    >
      {provider && <ProviderLogo provider={provider} size={13} decorative />}
      <span
        className={provider ? (compact ? 'hidden @[360px]:inline' : 'hidden @[284px]:inline') : ''}
      >
        {label}
      </span>
      <span
        className={
          'font-mono text-[10px] tabular-nums text-[var(--sm-faint)] ' +
          (provider && compact && count >= 1000 ? 'hidden @[264px]:inline' : '')
        }
      >
        {count}
      </span>
    </button>
  )
}

export function SessionFilters({
  searchField,
  onResults,
  viewMode,
  mod,
  allThreeProvidersVisible,
  switchView,
  options
}: {
  searchField: React.RefObject<HTMLInputElement | null>
  onResults: () => void
  viewMode: DrawerViewMode
  mod: '⌘' | 'Ctrl+'
  allThreeProvidersVisible: boolean
  switchView: (mode: DrawerViewMode) => void
  options: SessionDrawerProps
}) {
  const {
    counts,
    availability,
    refreshing,
    onRefresh,
    onOpenQuickPalette,
    providerFilter,
    onProviderFilterChange,
    keyword,
    onKeywordChange,
    searchingContents,
    searchNote
  } = options

  return (
    <div className="@container space-y-2 border-b border-[var(--sm-border)] px-2.5 pb-2.5">
      <div className="flex h-[28px] items-center gap-1.5 rounded-md border border-transparent bg-[var(--sm-inset)] px-2 transition-colors focus-within:border-[var(--sm-border-strong)] focus-within:bg-[var(--sm-surface)]">
        <Search className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" strokeWidth={1.75} />
        <input
          ref={searchField}
          value={keyword}
          onChange={(e) => onKeywordChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'ArrowDown' && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey) {
              e.preventDefault()
              e.stopPropagation()
              onResults()
            }
            if (e.key === 'Escape' && keyword !== '') {
              e.stopPropagation()
              onKeywordChange('')
            }
          }}
          placeholder="搜索标题、对话内容或目录…"
          className="min-w-0 flex-1 bg-transparent text-xs text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
        />
        {searchingContents && keyword.trim().length >= 2 && (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--sm-faint)]" />
        )}
        {keyword !== '' ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => onKeywordChange('')}
            className="text-[var(--sm-muted)] hover:text-[var(--sm-fg)]"
          >
            <X className="h-3 w-3" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onOpenQuickPalette}
            title={`打开全局命令与快速跳转面板 (${mod}K)`}
            className="shrink-0 rounded border border-[var(--sm-border)] bg-[var(--sm-surface)]/70 px-1 py-px font-mono text-[10px] text-[var(--sm-muted)] transition-colors hover:text-[var(--sm-fg)]"
          >
            {mod}K
          </button>
        )}
      </div>

      {keyword.trim().length === 1 && (
        <div className="text-[11px] text-[var(--sm-muted)]">再输入一个字即可搜索对话正文</div>
      )}
      {searchNote && keyword.trim().length >= 2 && (
        <div className="text-[11px] text-[var(--sm-muted)]">{searchNote}</div>
      )}
      <div className="flex items-center justify-between gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-0.5 text-[11.5px]">
          <FilterTab
            active={providerFilter === 'all'}
            compact={allThreeProvidersVisible}
            label="全部"
            count={counts.all}
            onClick={() => onProviderFilterChange('all')}
          />
          {availability.visible.claude && (
            <FilterTab
              active={providerFilter === 'claude'}
              compact={allThreeProvidersVisible}
              provider="claude"
              label="Claude"
              count={counts.claude}
              onClick={() => onProviderFilterChange('claude')}
            />
          )}
          {availability.visible.codex && (
            <FilterTab
              active={providerFilter === 'codex'}
              compact={allThreeProvidersVisible}
              provider="codex"
              label="Codex"
              count={counts.codex}
              onClick={() => onProviderFilterChange('codex')}
            />
          )}
          {availability.visible.gemini && (
            <FilterTab
              active={providerFilter === 'gemini'}
              compact={allThreeProvidersVisible}
              provider="gemini"
              label="Gemini"
              count={counts.gemini}
              onClick={() => onProviderFilterChange('gemini')}
            />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title="刷新会话列表"
            onClick={onRefresh}
            className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
            />
          </button>
          <button
            type="button"
            title={viewMode === 'grouped' ? '切换为最近活跃时间流' : '切换为按项目目录分组'}
            onClick={() => switchView(viewMode === 'grouped' ? 'timeline' : 'grouped')}
            className="rounded p-1 text-[var(--sm-muted)] transition-colors hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
          >
            {viewMode === 'grouped' ? (
              <Clock className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <FolderTree className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
