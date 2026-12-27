import { useQuery } from '@tanstack/react-query'
import { api, isTauriRuntime } from '../../api'
import { useEffect, useState, type ReactNode } from 'react'
import { BACKUP_LAYOUT_KEY, STORAGE_LAYOUT_KEY, parseLayout, writeLayout, type PersistedWorkspaceSnapshot } from './workspaceStorage'

const emptyLayout: PersistedWorkspaceSnapshot = {
  version: 1, layout: null, panes: [], activePaneId: null, selectedDir: ''
}

function inspect() {
  try {
    return inspectStored()
  } catch {
    return { unavailable: true } as const
  }
}

function inspectStored() {
  const original = localStorage.getItem(STORAGE_LAYOUT_KEY)
  if (original === null) return isTauriRuntime() ? { missing: true } as const : null
  try {
    parseLayout(original)
    return null
  } catch {
    const backup = localStorage.getItem(BACKUP_LAYOUT_KEY)
    try {
      if (backup !== null) return { original, backup, count: parseLayout(backup).panes.length }
    } catch {
      // Do not resume panes from an invalid backup.
    }
    return { original, backup: null, count: 0 }
  }
}

// Do not mount the workspace (including automatic PTY launch and the snapshot writer)
// until the user has explicitly chosen a valid layout.
export function WorkspaceRecovery({ children }: { children: ReactNode }) {
  const [problem, setProblem] = useState(inspect)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [external, setExternal] = useState<string | null>(null)
  // The updater requires the app_info startup receipt even while the user is choosing a layout.
  const info = useQuery({
    queryKey: ['appInfo'],
    queryFn: () => api.appInfo(),
    enabled: !!problem,
    staleTime: Infinity
  })
  const missing = !!problem && 'missing' in problem
  useEffect(() => {
    if (!missing || !info.isSuccess) return
    // Recheck after native startup. Never auto-start a stale backup or
    // assume a previously initialized store is a first run.
    const next = inspect()
    if (!next || !('missing' in next)) setProblem(next)
    else if (!info.data.workspaceSaved) setProblem(null)
  }, [missing, info.isSuccess, info.data])
  if (!problem) return children

  if ('missing' in problem) {
    if (info.isPending || (info.isSuccess && !info.data.workspaceSaved))
      return <main role="status" className="p-6 text-sm">正在核对工作区…</main>
    const startEmpty = () => {
      const next = inspect()
      if (!next || !('missing' in next)) return setProblem(next)
      try {
        writeLayout(emptyLayout, null)
        setProblem(null)
      } catch (err) {
        setError('暂时无法建立空布局。' + String(err))
      }
    }
    return (
      <main className="grid h-full place-items-center bg-[var(--sm-canvas)] text-[var(--sm-fg)]">
        <section role="alert" className="max-w-md space-y-4 p-6 text-sm">
          <h1 className="font-semibold">暂未读到上次的工作区</h1>
          <p>已暂停自动启动和保存。请先重新读取，仍未恢复时退出并重新打开应用。确认已清除本地数据后，可从空布局开始。</p>
          {error && <p className="text-red-500">{error}</p>}
          <div className="flex gap-3">
            <button className="rounded border px-3 py-2" onClick={() => window.location.reload()}>重新读取工作区</button>
            <button className="rounded border px-3 py-2" onClick={startEmpty}>从空布局开始</button>
          </div>
        </section>
      </main>
    )
  }
  if ('unavailable' in problem) {
    return (
      <main className="grid h-full place-items-center bg-[var(--sm-canvas)] text-[var(--sm-fg)]">
        <section role="alert" className="max-w-md space-y-4 p-6 text-sm">
          <h1 className="font-semibold">本地存储暂不可用</h1>
          <p>自动启动与保存已暂停，原工作区未被覆盖。请检查存储权限和可用空间后重试。</p>
          <button className="rounded border px-3 py-2" onClick={() => setProblem(inspect())}>重新读取工作区</button>
        </section>
      </main>
    )
  }
  const recover = async (next: string | null, exportFirst = false) => {
    if (exporting) return
    setError('')
    try {
      if (exportFirst) {
        setExporting(true)
        const path = await api.pickSaveDocFile(null, 'session-manager-layout-backup.txt')
        if (!path) return
        // Always create a new file. Never overwrite an existing document to free storage.
        await api.writeDocFile({
          path, content: problem.original, hasBom: false, lineEnding: 'LF',
          expectedVersion: null, protectedPaths: [], exportOnly: true
        })
      }
      if (localStorage.getItem(STORAGE_LAYOUT_KEY) !== problem.original) {
        setProblem(inspect())
        return
      }
      if (!exportFirst)
        localStorage.setItem(STORAGE_LAYOUT_KEY + '-damaged-' + Date.now(), problem.original)
      localStorage.setItem(STORAGE_LAYOUT_KEY, next ?? JSON.stringify(emptyLayout))
      setProblem(null)
    } catch (err) {
      setError('无法备份或恢复布局，原布局已保留。' + String(err))
      setExternal(problem.original)
    } finally {
      setExporting(false)
    }
  }
  return (
    <main className="grid h-full place-items-center bg-[var(--sm-canvas)] text-[var(--sm-fg)]">
      <section
        role="alert"
        className="max-w-md space-y-4 rounded-xl border border-[var(--sm-border)] bg-[var(--sm-surface)] p-6 text-sm"
      >
        <h1 className="font-semibold">无法恢复上次的终端布局</h1>
        <p>
          布局损坏或版本不兼容，已暂停自动启动和保存。继续前会保留原布局副本。会话文件、文档和待办不受影响。
        </p>
        {error && <p className="text-red-500">{error}</p>}
        <div className="flex flex-wrap gap-3">
          {problem.backup && (
            <button
              className="rounded bg-[var(--sm-fg)] px-3 py-2 text-[var(--sm-surface)]"
              disabled={exporting} onClick={() => void recover(problem.backup)}
            >
              恢复上次有效布局（{problem.count} 个窗格）
            </button>
          )}
          <button
            className="rounded border border-[var(--sm-border-strong)] px-3 py-2"
            disabled={exporting} onClick={() => void recover(null)}
          >
            从空布局开始
          </button>
          {external === problem.original && (
            <button className="rounded border px-3 py-2" disabled={exporting}
              onClick={() => void recover(null, true)}>
              {exporting ? '备份中…' : '另存原布局副本并从空布局开始'}
            </button>
          )}
        </div>
      </section>
    </main>
  )
}
