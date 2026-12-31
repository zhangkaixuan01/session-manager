import { isImeComposing } from '../../utils'
import { ProviderLogo } from '../ProviderLogo'
import type { ProviderId } from '@shared/types'
import type { SessionDrawerProps } from './drawerTypes'
import { Clock, FolderTree, Loader2, PanelLeft, RefreshCw, Search, X } from 'lucide-react'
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
      className="min-w-0"
    >
      {provider && <ProviderLogo provider={provider} size={14} decorative />}
      <span className={provider ? (compact ? 'hidden @[400px]:inline' : 'hidden @[320px]:inline') : ''}>
        {label}
      </span>
      <span className="truncate tabular-nums">{count}</span>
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
    <div className="@container shrink-0 px-[11px] pb-1">
      <div className="flex h-[45px] items-center gap-0.5">
        <button
          type="button"
          title={`收起会话栏 (${mod}B)`}
          aria-expanded={true}
          onClick={options.onToggleCollapse}
          className="sm-tool mr-auto"
        >
          <PanelLeft size={18} />
        </button>
        <button
          type="button"
          title="刷新会话列表"
          onClick={onRefresh}
          className="sm-tool"
        >
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
        </button>
        <button
          type="button"
          title={viewMode === 'grouped' ? '切换为最近活跃时间流' : '切换为按项目目录分组'}
          onClick={() => switchView(viewMode === 'grouped' ? 'timeline' : 'grouped')}
          className="sm-tool"
        >
          {viewMode === 'grouped' ? <Clock size={16} /> : <FolderTree size={16} />}
        </button>
      </div>
      <div className="sm-field sm-lookup">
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
          aria-label="搜索会话"
          placeholder="搜索标题、对话内容或目录…"
          className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--sm-fg)] outline-none placeholder:text-[var(--sm-muted)]"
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
            className="shrink-0 rounded px-0.5 py-1 text-[11px] text-[var(--sm-muted)] hover:text-[var(--sm-fg)]"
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
      <div className="sm-segmented" role="group" aria-label="按 CLI 筛选">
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
    </div>
  )
}
