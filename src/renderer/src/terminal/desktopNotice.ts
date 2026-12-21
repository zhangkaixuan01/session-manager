import type { TerminalPaneModel } from '@shared/types'

export type NotifyKind = 'needs-input' | 'done'
export interface PendingNotice {
  paneId: string
  kind: NotifyKind
}
export interface DesktopNotice {
  paneId: string
  title: string
  body: string
}

const ENGINE_LABEL: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  shell: '终端'
}

export function attentionOf(p: TerminalPaneModel): NotifyKind | null {
  if (p.attention === 'needs-input') return 'needs-input'
  if (p.attention === 'done' || p.unreadDone) return 'done'
  return null
}

function baseName(dir: string): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? dir
}

function paneLabel(p: TerminalPaneModel): string {
  return p.customTitle?.trim() || baseName(p.cwd) || '终端'
}

/** 纯函数：把合并窗口内的一批提醒整理成一条系统通知 */
export function buildDesktopNotice(
  notices: PendingNotice[],
  panes: Record<string, TerminalPaneModel>
): DesktopNotice | null {
  const byPane = new Map<string, NotifyKind>()
  for (const n of notices) {
    const pane = panes[n.paneId]
    // 合并窗口内用户已处理（或窗格已关闭）的提醒直接丢弃
    if (!pane || attentionOf(pane) !== n.kind) continue
    if (byPane.get(n.paneId) === 'needs-input') continue
    byPane.set(n.paneId, n.kind)
  }
  if (byPane.size === 0) return null
  const entries = [...byPane.entries()]
  const needsInput = entries.filter(([, k]) => k === 'needs-input').map(([id]) => id)
  const done = entries.filter(([, k]) => k === 'done').map(([id]) => id)
  const target = needsInput[0] ?? done[0]
  if (entries.length === 1) {
    const pane = panes[target]
    const engine = ENGINE_LABEL[pane.agentKind] ?? '终端'
    return {
      paneId: target,
      title:
        byPane.get(target) === 'needs-input'
          ? `⏳ ${paneLabel(pane)} 等你确认`
          : `✅ ${paneLabel(pane)} 已完成`,
      body: `${engine} · ${baseName(pane.cwd)}`
    }
  }
  const names = (ids: string[]) => ids.map((id) => paneLabel(panes[id])).join('、')
  const parts: string[] = []
  if (needsInput.length > 0) parts.push(`待确认：${names(needsInput)}`)
  if (done.length > 0) parts.push(`已完成：${names(done)}`)
  return {
    paneId: target,
    title: `🔔 ${entries.length} 个终端需要处理`,
    body: parts.join('　')
  }
}
