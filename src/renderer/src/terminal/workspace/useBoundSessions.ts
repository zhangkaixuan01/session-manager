import { sessionKey } from '../../utils'
import { useMemo, useRef } from 'react'
import type { BoundSessionLiveState, TerminalPaneModel } from '@shared/types'

export function useBoundSessions({ panes }: { panes: Record<string, TerminalPaneModel> }) {
  const prevBoundIdsRef = useRef<Map<string, string>>(new Map())
  const boundSessionIds = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId && p.boundProviderId && p.status !== 'exited') {
        map.set(sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId }), p.id)
      }
    }
    const prev = prevBoundIdsRef.current
    if (prev.size === map.size) {
      let same = true
      for (const [k, v] of map) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevBoundIdsRef.current = map
    return map
  }, [panes])

  const prevBoundStatesRef = useRef<Map<string, BoundSessionLiveState>>(new Map())
  const boundSessionStates = useMemo(() => {
    const map = new Map<string, BoundSessionLiveState>()
    for (const p of Object.values(panes)) {
      if (p.boundSessionId && p.boundProviderId && p.status !== 'exited') {
        map.set(sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId }), {
          paneId: p.id,
          boundSourcePath: p.boundSourcePath,
          cwd: p.cwd,
          collapsed: p.collapsed,
          status: p.status,
          attention: p.attention ?? (p.unreadDone ? 'done' : null)
        })
      }
    }
    const prev = prevBoundStatesRef.current
    if (prev.size === map.size) {
      let same = true
      for (const [k, nextVal] of map) {
        const prevVal = prev.get(k)
        if (
          !prevVal ||
          prevVal.boundSourcePath !== nextVal.boundSourcePath ||
          prevVal.cwd !== nextVal.cwd ||
          prevVal.paneId !== nextVal.paneId ||
          prevVal.collapsed !== nextVal.collapsed ||
          prevVal.status !== nextVal.status ||
          prevVal.attention !== nextVal.attention
        ) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    prevBoundStatesRef.current = map
    return map
  }, [panes])
  return { boundSessionIds, boundSessionStates }
}
