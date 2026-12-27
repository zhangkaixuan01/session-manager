import { api } from '../../api'
import type { TerminalEvents } from './terminalActivity'

export function registerSessionDetection(
  { pane, activity, latestRef }: TerminalEvents,
  isRemote: () => boolean
) {
  let detecting = false
  // Auto-detect new sessions and finish resolving exact protocol identities
  // after the CLI creates its on-disk history.
  let lastDetection = 0
  const detectTimer = setInterval(() => {
    if (activity.disposed || activity.phase !== 'running' || detecting) return
    if (typeof document !== 'undefined' && document.hidden && !isRemote()) return
    const curr = latestRef.current.pane
    if (curr.status === 'exited' || curr.detectionPaused) return
    if (activity.agent && !activity.agent.sessionId) return
    if (curr.boundSessionId && (curr.boundSourcePath || !activity.agent)) return
    // Codex and Gemini use cwd/time matching. Before the first turn, the
    // only transcript may belong to another CLI. Claude can match by PID,
    // protocol sessions provide an exact ID and forks already have history.
    if (
      (curr.launchKind === 'codex' || curr.launchKind === 'gemini') &&
      !activity.agent &&
      !curr.forkSessionId &&
      activity.turnSeq === 0
    )
      return
    const now = Date.now()
    if (now - activity.lastActivityAt > 18_000 && now - curr.createdAt > 18_000) {
      if (!activity.agent?.sessionId || now - lastDetection < 15_000) return
    }

    lastDetection = now
    detecting = true
    const epoch = activity.bindingEpoch
    void api
      .ptyDetectSession(pane.id, latestRef.current.allClaimedSessionIds)
      .then((found) => {
        if (!activity.disposed && epoch === activity.bindingEpoch && found) {
          const live = latestRef.current.pane
          if (live.agentKind !== 'shell' && live.agentKind !== found.providerId) return
          if (activity.agent && activity.agent.sessionId !== found.sessionId) return
          latestRef.current.onSessionAutoDetected(pane.id, {
            ...found,
            incarnation: pane.incarnation
          })
        }
      })
      .catch(() => {})
      .finally(() => {
        detecting = false
      })
  }, 3000)
  return () => clearInterval(detectTimer)
}
