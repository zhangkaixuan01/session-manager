import { useLayoutEffect, useRef, useState } from 'react'
import type { SessionMeta, TerminalPaneModel } from '@shared/types'
import type { TerminalWorkspace } from './useTerminalWorkspace'
import { filterSessions, providerShortLabel, providerToLaunchKind, sessionKey } from '../utils'
import { ProviderLogo } from '../components/ProviderLogo'
import { paneInfo, publishPaneInfo, useProjectShared } from '../feishu/paneInfo'

export function BindingDialog({
  pane,
  sessions,
  workspace,
  onClose
}: {
  pane: TerminalPaneModel
  sessions: SessionMeta[]
  workspace: TerminalWorkspace
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const shared = useProjectShared(pane.cwd)
  const [query, setQuery] = useState('')
  const [choice, choose] = useState<string>('')
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const [limit, setLimit] = useState(50)
  const candidates = filterSessions(sessions, query).filter(
    (s) => pane.agentKind === 'shell' || pane.agentKind === s.providerId
  )
  const matches = candidates.slice(0, limit)
  const taken = (s: SessionMeta) => {
    const owner = workspace.boundSessionIds.get(sessionKey(s))
    return !!owner && owner !== pane.id
  }
  const selected = matches.find((s) => s.sourcePath === choice && !taken(s))
  const apply = (session: SessionMeta | null) => {
    if (session && taken(session)) return
    const foreign = paneInfo(pane)?.binding === 'foreign'
    if (
      pane.boundSessionId !== session?.sessionId ||
      pane.boundSourcePath !== session?.sourcePath
    ) {
      publishPaneInfo(pane, {
        binding: session && session.projectDir !== pane.cwd ? 'foreign' : 'manual',
        selected: false
      })
    }
    workspace.updatePaneMeta(pane.id, {
      ...(session
        ? {
            agentKind: session.providerId,
            launchKind: providerToLaunchKind(session.providerId),
            customTitle: session.editableTitle ?? session.title
          }
        : foreign
          ? { customTitle: null }
          : {}),
      boundProviderId: session?.providerId ?? null,
      boundSessionId: session?.sessionId ?? null,
      boundSourcePath: session?.sourcePath ?? null,
      detectionPaused: !session
    })
    onClose()
  }
  return (
    <dialog
      ref={ref}
      onCancel={onClose}
      aria-label="管理会话关联"
      className="m-auto max-h-[92vh] w-[480px] overflow-y-auto rounded-xl border border-[var(--sm-border)] bg-[var(--sm-surface)] p-4 text-xs text-[var(--sm-fg)] shadow-xl backdrop:bg-black/35"
    >
      <h2 className="mb-2 text-sm font-semibold">管理会话关联 · {pane.customTitle || pane.cwd}</h2>
      <p className="mb-2 break-all text-[var(--sm-muted)]">
        {pane.boundSessionId
          ? '当前关联 ' + pane.boundSessionId
          : pane.detectionPaused
            ? '本次运行已暂停自动识别'
            : '正在自动识别'}
        。当前进程继续运行，请核对 CLI 中的会话 ID。
      </p>
      <div className="mb-2 break-all rounded bg-[var(--sm-inset)] p-2">
        <div>当前目录 · {pane.cwd}</div>
        <div>
          下次续接及 F2 同步历史 · {(selected?.sessionId ?? pane.boundSessionId) || '无关联'}
        </div>
        {selected && (
          <div>
            目标项目 · {selected.projectDir || '未知'}
            {selected.projectDir && selected.projectDir !== pane.cwd ? '（与当前目录不同）' : ''}
          </div>
        )}
        <div className="text-[var(--sm-muted)]">F2 时可切换为仅改窗格名。</div>
        {shared && (
          <div className="text-amber-600 dark:text-amber-400">
            换绑后暂停飞书收发。仅在同一项目内核对关联后可恢复。
          </div>
        )}
      </div>
      <input
        className="w-full rounded bg-[var(--sm-inset)] px-2 py-2"
        placeholder="按标题、目录或会话 ID 查找"
        value={query}
        onChange={(e) => {
          setLimit(50)
          setQuery(e.target.value)
          choose('')
        }}
      />
      <div className="my-2 max-h-[40vh] overflow-y-auto">
        {!matches.length && <p className="p-3">没有可关联的历史会话</p>}
        {matches.map((s) => (
          <button
            key={s.sourcePath}
            disabled={taken(s)}
            aria-pressed={choice === s.sourcePath}
            onClick={() => choose(s.sourcePath)}
            className="flex w-full items-center gap-2 rounded p-2 text-left hover:bg-[var(--sm-hover)] disabled:opacity-50 aria-pressed:bg-[var(--sm-hover-strong)]"
          >
            <ProviderLogo provider={s.providerId} />
            <span className="min-w-0">
              <span className="block truncate">
                {providerShortLabel(s.providerId)} · {s.title}{' '}
                {taken(s) ? '（已在其他窗格打开）' : ''}
              </span>
              <span className="block truncate text-[var(--sm-muted)]">
                {s.sessionId} · {s.projectDir}
              </span>
            </span>
          </button>
        ))}
        {candidates.length > limit && (
          <button
            type="button"
            className="w-full p-2 underline"
            onClick={() => setLimit(limit + 50)}
          >
            已显示 {limit} / {candidates.length}，显示更多
          </button>
        )}
      </div>
      <div className="flex items-center justify-end gap-3">
        {pane.boundSessionId && (
          <button className="mr-auto underline" onClick={() => apply(null)}>
            解除关联并暂停识别
          </button>
        )}
        {pane.detectionPaused && (
          <button
            className="mr-auto underline"
            onClick={() => {
              workspace.updatePaneMeta(pane.id, { detectionPaused: false })
              onClose()
            }}
          >
            恢复自动识别
          </button>
        )}
        <button onClick={onClose}>取消</button>
        <button
          disabled={!selected || selected.sourcePath === pane.boundSourcePath}
          className="rounded bg-[var(--sm-fg)] px-3 py-1.5 text-[var(--sm-surface)] disabled:opacity-50"
          onClick={() => selected && apply(selected)}
        >
          确认关联
        </button>
      </div>
    </dialog>
  )
}
