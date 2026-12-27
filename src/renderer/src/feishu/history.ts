import type { ProviderId, SessionMeta, TerminalPaneModel as Pane } from '@shared/types'
import { baseName, sessionKey } from '../utils'
import { requiresBindingReview } from './paneInfo'

const imageStart = /请查看本机图片「(?:[a-zA-Z]:)?[\\/]/
const imageEnd = '」。如果无法读取，请说明原因，不要猜测图片内容。'

// Native CLIs can use the first input as a title, even after a reconnect
// when we no longer have the attachment path. Clean before search or clipping.
export function sharedSessionTitle(raw: string) {
  const start = raw.search(imageStart)
  let title = raw
  if (start >= 0) {
    const end = raw.indexOf(imageEnd, start)
    // A clipped title may end in the middle of a directory name.
    const after = end < 0 ? '' : raw.slice(end + imageEnd.length)
    title = (raw.slice(0, start) + ' ' + after).trim()
    if (!title || imageStart.test(title)) return '图片任务'
  }
  if (/(?:^|[\\/])sm-feishu-[a-z0-9]{24}\.(?:png|jpg)\b/i.test(title)) return '图片任务'
  return title.replace(/\s+/g, ' ').trim()
}

// Disclose only the directory components needed to distinguish shared projects.
export function projectLabel(cwd: string, projects: readonly string[]): string {
  const path = (dir: string) => dir.replace(/[/\\]+/g, '/').replace(/\/$/, '')
  const current = path(cwd)
  const others = projects.map(path).filter((p) => p !== current)
  const parts = current.split('/')
  for (let i = parts.length - 1; i >= 0; i--) {
    const label = parts.slice(i).join('/')
    if (label && !others.some((p) => p === label || p.endsWith('/' + label))) return label
  }
  return baseName(cwd)
}

export interface HistoryItem {
  session: SessionMeta
  cwd: string
  project: string
  title: string
  pane?: Pane
}

export function recentSessions(
  sessions: readonly SessionMeta[],
  panes: Record<string, Pane>,
  projects: readonly string[],
  installed: readonly ProviderId[],
  pinned: ReadonlySet<string>,
  query: string,
  includeOpen: boolean
): HistoryItem[] {
  const labels = new Map(projects.map((dir) => [dir, projectLabel(dir, projects)]))
  const owners = new Map<string, Pane>()
  for (const pane of Object.values(panes)) {
    const { boundProviderId: providerId, boundSessionId: sessionId } = pane
    if (pane.status !== 'exited' && providerId && sessionId)
      owners.set(sessionKey({ providerId, sessionId }), pane)
  }
  const words = query
    .toLowerCase()
    .replace(/\b(claude code|gemini cli)\b/g, (s) => s.split(' ')[0])
    .split(/\s+/)
    .filter(Boolean)
  const results: HistoryItem[] = []
  for (const session of sessions) {
    const { projectDir: cwd, providerId } = session
    if (!cwd || !labels.has(cwd) || session.archived) continue
    const pane = owners.get(sessionKey(session))
    if (pane) {
      if (
        !includeOpen ||
        pane.cwd !== cwd ||
        (pane.boundSourcePath && pane.boundSourcePath !== session.sourcePath) ||
        pane.agentKind !== providerId ||
        requiresBindingReview(pane)
      )
        continue
    } else if (session.running || session.possiblyRunning || !installed.includes(providerId)) continue
    const project = labels.get(cwd)!
    const savedTitle = sharedSessionTitle(session.title ?? '')
    const title =
      (pane?.customTitle && sharedSessionTitle(pane.customTitle)) || savedTitle || baseName(cwd)
    if (words.length) {
      const text = [project, title, savedTitle, providerId].join(' ').toLowerCase()
      if (
        !words.every((w) =>
          ['claude', 'codex', 'gemini'].includes(w) ? w === providerId : text.includes(w)
        )
      )
        continue
    }
    results.push({ session, cwd, project, title, pane })
  }
  return results.sort(
    (a, b) =>
      Number(pinned.has(b.cwd)) - Number(pinned.has(a.cwd)) ||
      (b.session.lastActiveAt ?? b.session.createdAt ?? 0) -
        (a.session.lastActiveAt ?? a.session.createdAt ?? 0)
  )
}
