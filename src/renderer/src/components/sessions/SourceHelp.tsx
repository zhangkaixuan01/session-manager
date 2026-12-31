import type { SessionDrawerProps } from './drawerTypes'
import { ProviderLogo } from '../ProviderLogo'
import { providerShortLabel } from '../../utils'

export function SourceHelp({ options }: { options: SessionDrawerProps }) {
  const { availability, onCreateTerminal, onRefresh, actions, providerFilter } = options
  return (
    <div className="w-full max-w-[300px] space-y-2 text-left">
      {(['claude', 'codex', 'gemini'] as const)
        .filter((id) => providerFilter === 'all' || id === providerFilter)
        .map((id) => (
          <div key={id} className="flex items-center gap-1.5 py-0.5">
            <ProviderLogo provider={id} decorative />
            <span className="flex-1 text-[var(--sm-fg)]">{providerShortLabel(id)}</span>
            {availability.detecting ? (
              '检测中…'
            ) : availability.installed[id] ? (
              <button className="rounded-md px-1.5 py-1 text-[var(--sm-accent)] hover:bg-[var(--sm-hover)]" onClick={() => onCreateTerminal(id)}>
                已检测到 · 新建
              </button>
            ) : (
              '未检测到 CLI'
            )}
          </div>
        ))}
      <details>
        <summary className="cursor-pointer">找不到会话或 CLI？</summary>
        <p className="mt-1 leading-relaxed">
          请先在对应 CLI 中完成一次对话，再刷新列表。若仍无记录，请确认当前系统用户、CLI
          的安装路径和会话保存目录。
        </p>
        <button className="mt-1 underline" onClick={onRefresh}>
          重新检测
        </button>
      </details>
      <button
        type="button"
        onClick={actions.onPickDirectory}
        className="w-full rounded-lg border border-[var(--sm-border)] bg-[var(--sm-control)] px-2.5 py-1.5 text-xs text-[var(--sm-fg)] hover:bg-[var(--sm-hover)]"
      >
        打开文件夹启动终端
      </button>
    </div>
  )
}
