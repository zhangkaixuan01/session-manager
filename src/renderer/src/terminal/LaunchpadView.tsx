import { useState } from 'react'
import { ArrowUpRight, FolderOpen, GitBranch, MessagesSquare, SquareTerminal } from 'lucide-react'
import type { ProviderAvailability, PtyLaunchKind } from '@shared/types'
import { ProviderLogo } from '../components/ProviderLogo'
import { isImeComposing } from '../utils'
import { directoryLabels } from '../components/paletteLabels'
import { LinkLaunch } from '../feishu/LinkLaunch'
import { useProjectShared } from '../feishu/paneInfo'

export function LaunchpadView({
  allCollapsed,
  selectedDir,
  recentDirs,
  availability,
  isMac,
  onPickDirectory,
  onSelectRecentDir,
  onLaunch
}: {
  allCollapsed: boolean
  selectedDir: string
  recentDirs: string[]
  availability: ProviderAvailability
  isMac: boolean
  onPickDirectory: () => void
  onSelectRecentDir: (dir: string) => void
  onLaunch: (kind: PtyLaunchKind, worktreeName?: string, linkedDir?: string) => void
}) {
  const [useWorktree, setUseWorktree] = useState(false)
  const [worktreeName, setWorktreeName] = useState('')
  const [showLink, setShowLink] = useState(false)
  const shared = useProjectShared(selectedDir)
  const dirLabels = directoryLabels([...recentDirs, selectedDir])
  const mod = isMac ? '⌘' : 'Ctrl+'
  const { installed } = availability
  const anyCliInstalled = installed.claude || installed.codex || installed.gemini

  return (
    <div className="sm-launchpad @container flex flex-col items-center overflow-auto select-none">
      <div className="my-auto w-full max-w-[520px] space-y-5">
        {/* 极简工作目录头 */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--sm-fg)]">
                新建终端会话
              </h1>
              <p className="mt-0.5 text-xs text-[var(--sm-muted)]">
                {allCollapsed
                  ? '所有窗格已折叠。点顶部标签展开，或在这里新建会话。'
                  : '选择启动环境，或双击侧栏里的会话继续对话。'}
              </p>
            </div>
            <button
              type="button"
              onClick={onPickDirectory}
              title={selectedDir || '默认用户主目录 (~)'}
              className="inline-flex max-w-[min(100%,154px)] shrink-0 items-center gap-1.5 rounded-full border border-[var(--sm-border)] bg-[var(--sm-control)] px-2.5 py-1.5 text-xs text-[var(--sm-fg)] transition-colors hover:bg-[var(--sm-hover-strong)]"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--sm-muted)]" />
              <span className="truncate font-mono text-[11.5px]">
                {dirLabels.get(selectedDir) || '~'}
              </span>
              <span className="text-[11px] text-[var(--sm-muted)]">切换</span>
            </button>
          </div>

          {recentDirs.length > 1 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="mr-1 text-[11px] text-[var(--sm-faint)]">最近</span>
              {recentDirs.slice(0, 5).map((dir) => {
                const active = isMac
                  ? dir === selectedDir
                  : dir.toLowerCase() === selectedDir.toLowerCase()
                return (
                  <button
                    key={dir}
                    type="button"
                    title={dir}
                    onClick={() => onSelectRecentDir(dir)}
                    className={`max-w-40 truncate rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                      active
                        ? 'bg-[var(--sm-hover-strong)] font-medium text-[var(--sm-fg)]'
                        : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]'
                    }`}
                  >
                    {dirLabels.get(dir)}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* 克制单色系工作台动作列表（告别高饱和营销色块） */}
        <div className="divide-y divide-[var(--sm-border)] overflow-hidden rounded-[14px] border border-[var(--sm-border)] bg-[var(--sm-inset)]">
          {/* PowerShell / 原生 Shell */}
          <button
            type="button"
            onClick={() => onLaunch('shell')}
            className="group flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--sm-hover)]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--sm-control)] shadow-sm text-[var(--sm-fg-subtle)]">
                <SquareTerminal className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--sm-fg)]">
                  {isMac ? '终端 (Login Shell)' : 'PowerShell'}
                </div>
                <div className="mt-0.5 text-xs text-[var(--sm-muted)]">
                  打开本地命令行，支持分屏和粘贴截图。
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="hidden font-mono text-[11px] text-[var(--sm-faint)] @[420px]:inline">
                {isMac ? 'zsh -l' : 'pwsh'}
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--sm-faint)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--sm-fg)]" />
            </div>
          </button>

          {/* Claude Code（按需自适应展示） */}
          {installed.claude && (
            <div className="transition-colors hover:bg-[var(--sm-hover)]">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <button
                  type="button"
                  onClick={() =>
                    onLaunch(
                      useWorktree ? 'claude-worktree' : 'claude',
                      useWorktree ? worktreeName : undefined
                    )
                  }
                  className="group flex min-w-0 flex-1 basis-44 items-center gap-3 text-left"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--sm-control)] shadow-sm">
                    <ProviderLogo provider="claude" size={18} decorative />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-[var(--sm-fg)]">
                        Claude Code
                      </span>
                      <span className="hidden font-mono text-[11px] text-[var(--sm-faint)] @[420px]:inline">
                        {useWorktree ? 'claude -w' : 'claude'}
                      </span>
                    </div>
                    <div className="mt-0.5 text-xs text-[var(--sm-muted)]">
                      {useWorktree
                        ? '使用原生 Git Worktree 隔离分支启动会话'
                        : '在当前目录开始对话，自动关联历史记录。'}
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setUseWorktree((v) => !v)}
                    title="切换 Claude Code 原生 -w (--worktree) 隔离启动"
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] transition-colors ${
                      useWorktree
                        ? 'border-[#c66a4b]/40 bg-[#c66a4b]/10 font-medium text-[#c66a4b]'
                        : 'border-[var(--sm-border)] text-[var(--sm-muted)] hover:border-[var(--sm-border-strong)] hover:text-[var(--sm-fg)]'
                    }`}
                  >
                    <GitBranch className="h-3 w-3" />
                    <span>Worktree</span>
                  </button>
                </div>
              </div>

              {useWorktree && (
                <div className="px-4 pb-3 pl-14">
                  <input
                    value={worktreeName}
                    onChange={(e) => setWorktreeName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        onLaunch('claude-worktree', worktreeName)
                      }
                    }}
                    placeholder="可选 worktree 分支名称（回车直接启动）"
                    className="w-full rounded border border-[var(--sm-border-strong)] bg-[var(--sm-sidebar)] px-2.5 py-1 font-mono text-xs text-[var(--sm-fg)] outline-none focus:border-[var(--sm-fg-subtle)]"
                  />
                </div>
              )}
            </div>
          )}

          {/* Codex（按需自适应展示） */}
          {installed.codex && (
            <button
              type="button"
              onClick={() => onLaunch('codex')}
              className="group flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--sm-hover)]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--sm-control)] shadow-sm">
                  <ProviderLogo provider="codex" size={18} decorative />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--sm-fg)]">Codex</div>
                  <div className="mt-0.5 text-xs text-[var(--sm-muted)]">
                    在当前目录启动 Codex，可转为其他 CLI 会话。
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden font-mono text-[11px] text-[var(--sm-faint)] @[420px]:inline">codex</span>
                <ArrowUpRight className="h-3.5 w-3.5 text-[var(--sm-faint)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--sm-fg)]" />
              </div>
            </button>
          )}

          {/* Gemini CLI（按需自适应展示） */}
          {installed.gemini && (
            <button
              type="button"
              onClick={() => onLaunch('gemini')}
              className="group flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--sm-hover)]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--sm-control)] shadow-sm">
                  <ProviderLogo provider="gemini" size={18} decorative />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--sm-fg)]">Gemini CLI</div>
                  <div className="mt-0.5 text-xs text-[var(--sm-muted)]">
                    在当前目录启动 Gemini CLI，可转为其他 CLI 会话。
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden font-mono text-[11px] text-[var(--sm-faint)] @[420px]:inline">gemini</span>
                <ArrowUpRight className="h-3.5 w-3.5 text-[var(--sm-faint)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--sm-fg)]" />
              </div>
            </button>
          )}

          {shared && (installed.codex || installed.gemini) && (
            <button
              type="button"
              onClick={() => setShowLink(true)}
              className="group flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--sm-hover)]"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-[var(--sm-control)] shadow-sm">
                <MessagesSquare size={16} className="text-blue-500" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-[var(--sm-fg)]">
                  飞书联动会话
                </span>
                <span className="block truncate text-[11.5px] text-[var(--sm-muted)]">
                  查看可用的审批类型，选择原生终端或联动模式
                </span>
              </span>
              <ArrowUpRight
                size={14}
                className="text-[var(--sm-faint)] group-hover:text-[var(--sm-fg)]"
              />
            </button>
          )}
          {showLink && (
            <LinkLaunch
              cwd={selectedDir}
              availability={availability}
              onClose={() => setShowLink(false)}
              onLaunch={(kind, linkedDir) => onLaunch(kind, undefined, linkedDir)}
            />
          )}
          {!anyCliInstalled && !availability.detecting && (
            <div className="px-4 py-2.5 text-[11.5px] text-[var(--sm-muted)]">
              尚未检测到本机安装的 Claude Code / Codex / Gemini
              CLI；可先打开上方终端安装，随后点击左侧刷新按钮即可自动识别。
            </div>
          )}
        </div>

        {/* 极简快捷键注脚 */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--sm-faint)]">
          <span>拖动会话到窗格边缘即可分屏</span>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span>快速切换</span>
              <kbd className="rounded border border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-1.5 py-px font-mono text-[10px] text-[var(--sm-muted)]">
                {mod}K
              </kbd>
            </span>
            <span className="inline-flex items-center gap-1">
              <span>侧栏</span>
              <kbd className="rounded border border-[var(--sm-border)] bg-[var(--sm-sidebar)] px-1.5 py-px font-mono text-[10px] text-[var(--sm-muted)]">
                {mod}B
              </kbd>
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
