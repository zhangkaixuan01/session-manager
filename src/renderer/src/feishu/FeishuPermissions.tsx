import { useState } from 'react'
import { FolderPlus } from 'lucide-react'
import { api } from '../api'
import type { Settings } from './bot'

export function FeishuPermissions({
  dirs,
  value,
  change
}: {
  dirs: string[]
  value: Settings
  change: (settings: Settings) => void
}) {
  const { projects, shareTodos, preview } = value
  const allowPrompts = value.allowPrompts ?? preview
  const inactive = !shareTodos && !projects.length
  // Keep deselected custom folders visible so the change can be undone.
  const [custom, setCustom] = useState(projects)
  const [error, setError] = useState('')
  const choices = [...new Set([...custom, ...dirs.filter(Boolean)])]
  const pick = async () => {
    try {
      setError('')
      const dir = await api.pickDirectory(dirs[0])
      if (!dir || projects.includes(dir)) return
      setCustom((current) => [...current, dir])
      change({ ...value, projects: [...projects, dir] })
    } catch {
      setError('未能打开目录选择器。')
    }
  }
  return (
    <>
      <section>
        <div className="mb-2 flex items-center justify-between font-medium">
          允许访问的项目
          <button
            type="button"
            className="inline-flex items-center gap-1 text-blue-500"
            onClick={() => void pick()}
          >
            <FolderPlus size={14} />
            选择目录
          </button>
        </div>
        {choices.length > 0 && (
          <div className="max-h-28 overflow-y-auto rounded-lg border border-[var(--sm-border)] p-2">
            {choices.map((dir) => (
              <label
                key={dir}
                className="flex items-center gap-2 rounded px-1.5 py-1.5 hover:bg-[var(--sm-hover)]"
              >
                <input
                  type="checkbox"
                  checked={projects.includes(dir)}
                  onChange={(e) =>
                    change({
                      ...value,
                      projects: e.target.checked
                        ? [...projects, dir]
                        : projects.filter((d) => d !== dir)
                    })
                  }
                />
                <span title={dir} className="truncate font-mono text-[11px]">
                  {dir}
                </span>
              </label>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-red-500">
            {error}
          </p>
        )}
        <p className="mt-2 leading-5 text-[var(--sm-muted)]">
          可在私聊查看勾选项目的会话、状态并派发任务。目录仅限制可选会话，CLI
          仍有本机文件访问权限。飞书发起的任务会回传执行状态。
        </p>
      </section>
      <div className="space-y-2.5">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            disabled={inactive}
            checked={!inactive && preview}
            onChange={(e) => change({ ...value, preview: e.target.checked, allowPrompts })}
          />
          回传飞书发起任务的 AI 回复正文
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            disabled={inactive}
            checked={!inactive && allowPrompts}
            onChange={(e) => change({ ...value, allowPrompts: e.target.checked })}
          />
          允许在飞书处理提问和单次授权请求
        </label>
        <p className="pl-5 text-[11px] leading-4 text-[var(--sm-muted)]">
          开启后可收到支持的问题和确认卡，可能包含命令或路径。关闭后请在本机处理。
        </p>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={shareTodos}
            onChange={(e) => change({ ...value, shareTodos: e.target.checked })}
          />
          允许查看和修改每日待办（跨项目）
        </label>
      </div>
    </>
  )
}
