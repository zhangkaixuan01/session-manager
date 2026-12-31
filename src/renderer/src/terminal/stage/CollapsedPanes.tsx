import { useLayoutEffect, useRef } from 'react'
import { ChevronDown, CircleStop, List, PanelsTopLeft, SquareTerminal } from 'lucide-react'
import type { TerminalPaneModel } from '@shared/types'
import { ProviderLogo } from '../../components/ProviderLogo'
import { TaskBadge } from '../../components/TaskBadge'
import { DrawerMenu } from '../../components/sessions/DrawerMenu'
import { useToolbarMenu } from '../../components/sessions/useToolbarMenu'
import { useFeishuNumber } from '../../feishu/paneInfo'
import { baseName, providerLabel } from '../../utils'

type Entry = { pane: TerminalPaneModel; ordinal?: number }
export const paneName = (pane: TerminalPaneModel) => pane.customTitle || baseName(pane.cwd) || '~'

export function CollapsedPane({
  entry: { pane, ordinal },
  display,
  onExpand
}: {
  entry: Entry
  display: 'tab' | 'compact' | 'menu'
  onExpand: (id: string) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const inMenu = display === 'menu'
  const number = useFeishuNumber(pane)
  const name = paneName(pane)
  const suffix = ordinal && !number ? '· ' + ordinal : ''
  const compactStatus = !inMenu && (display === 'compact' || !!number || !!suffix)
  const engine = pane.agentKind === 'shell' ? '终端' : providerLabel(pane.agentKind)
  const state =
    pane.attention ?? (pane.unreadDone ? 'done' : pane.status === 'working' ? 'working' : null)
  const title = ['展开窗格', number, suffix ? name + ' ' + suffix : name, engine, pane.cwd]
    .filter(Boolean)
    .join(' · ')

  useLayoutEffect(() => {
    if (!inMenu) button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [inMenu])

  return (
    <button
      ref={button}
      type="button"
      role={inMenu ? 'menuitem' : undefined}
      tabIndex={inMenu ? -1 : undefined}
      data-collapsed-pane={inMenu ? undefined : pane.id}
      title={title}
      aria-expanded={inMenu ? undefined : false}
      aria-controls={'terminal-' + pane.id}
      onClick={() => onExpand(pane.id)}
      className={inMenu
        ? 'sm-folded-item flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[13px]'
        : 'sm-folded flex h-[30px] items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors'}
    >
      <span className="sr-only">展开窗格</span>
      {pane.agentKind === 'shell' ? (
        <SquareTerminal size={14} className="shrink-0" />
      ) : (
        <ProviderLogo provider={pane.agentKind} decorative={inMenu} />
      )}
      {number && <span className="shrink-0 text-[11px] text-[var(--sm-muted)]">{number}</span>}
      <span className="min-w-0 flex-1 text-left">
        <span className={inMenu ? 'line-clamp-2 wrap-anywhere' : 'block truncate'}>{name}</span>
        {inMenu && (
          <span className="block truncate text-[11px] text-[var(--sm-muted)]">
            {engine} · {baseName(pane.cwd)}
          </span>
        )}
      </span>
      {suffix && <span className="shrink-0 text-[var(--sm-muted)]">{suffix}</span>}
      {state ? (
        <TaskBadge state={state} compact={compactStatus} />
      ) : pane.status === 'exited' ? (
        <span className="sm-badge" title="已退出" aria-label="已退出">
          {compactStatus ? <CircleStop size={12} /> : '已退出'}
        </span>
      ) : null}
    </button>
  )
}

export function CollapsedPaneMenu({
  entries,
  onExpand,
  onExpandAll
}: {
  entries: Entry[]
  onExpand: (id: string) => void
  onExpandAll: () => void
}) {
  const { anchor, trigger, position, toggle, dismiss } = useToolbarMenu(320, 408)
  const label = `查看已折叠会话（${entries.length}）`
  const restore = (id: string) => {
    dismiss()
    onExpand(id)
  }

  return (
    <div ref={anchor} className="shrink-0">
      <button
        type="button"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={!!position}
        aria-label={label}
        title={label}
        className="sm-tab-picker flex h-7 items-center justify-center gap-1 rounded-lg px-1.5 tabular-nums"
        onClick={toggle}
      >
        <List size={15} />
        <span>{entries.length}</span>
        <ChevronDown size={12} />
      </button>
      {position && (
        <DrawerMenu
          label="已折叠会话"
          position={position}
          trigger={trigger.current}
          width="w-80"
          onDismiss={dismiss}
        >
          <div className="px-2 py-1.5 text-[11px] font-medium text-[var(--sm-muted)]">
            已折叠会话 · {entries.length}
          </div>
          <div role="group" className="max-h-[min(54vh,320px)] overflow-y-auto overscroll-contain">
            {entries.map((entry) => (
              <CollapsedPane key={entry.pane.id} entry={entry} display="menu" onExpand={restore} />
            ))}
          </div>
          <div role="separator" className="mx-2 my-1 h-px bg-[var(--sm-border-strong)]" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="flex w-full items-center gap-2 py-1.5 hover:bg-[var(--sm-hover-strong)]"
            onClick={() => {
              dismiss()
              onExpandAll()
            }}
          >
            <PanelsTopLeft size={14} />
            全部展开
          </button>
        </DrawerMenu>
      )}
    </div>
  )
}
