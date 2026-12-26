import { useQuery } from '@tanstack/react-query'
import { api } from '../../api'
import { useState, type ReactNode } from 'react'
import { BACKUP_LAYOUT_KEY, STORAGE_LAYOUT_KEY, parseLayout } from './workspaceStorage'

function inspect() {
  const original = localStorage.getItem(STORAGE_LAYOUT_KEY)
  if (original === null) return null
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
  // The updater requires the app_info startup receipt even while the user is choosing a layout.
  useQuery({
    queryKey: ['appInfo'],
    queryFn: () => api.appInfo(),
    enabled: !!problem,
    staleTime: Infinity
  })
  if (!problem) return children

  const recover = (next: string | null) => {
    try {
      if (localStorage.getItem(STORAGE_LAYOUT_KEY) !== problem.original) {
        setProblem(inspect())
        return
      }
      localStorage.setItem(STORAGE_LAYOUT_KEY + '-damaged-' + Date.now(), problem.original)
      if (next === null) localStorage.removeItem(STORAGE_LAYOUT_KEY)
      else localStorage.setItem(STORAGE_LAYOUT_KEY, next)
      setProblem(null)
    } catch (err) {
      setError('无法备份原布局，请检查存储空间。' + String(err))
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
        <div className="flex gap-3">
          {problem.backup && (
            <button
              className="rounded bg-[var(--sm-fg)] px-3 py-2 text-[var(--sm-surface)]"
              onClick={() => recover(problem.backup)}
            >
              恢复上次有效布局（{problem.count} 个窗格）
            </button>
          )}
          <button
            className="rounded border border-[var(--sm-border-strong)] px-3 py-2"
            onClick={() => recover(null)}
          >
            从空布局开始
          </button>
        </div>
      </section>
    </main>
  )
}
