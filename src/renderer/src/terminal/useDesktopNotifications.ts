import { useEffect, useRef } from 'react'
import type { TerminalPaneModel } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { buildDesktopNotice, collectTurnNotices, type PendingNotice } from './desktopNotice'

const DESKTOP_NOTIFY_KEY = 'sm-desktop-notify-v1'

export function loadDesktopNotifyEnabled(): boolean {
  try {
    return localStorage.getItem(DESKTOP_NOTIFY_KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveDesktopNotifyEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? 'on' : 'off')
  } catch {
    // ignore quota / privacy mode
  }
}

/** 短时间内多个窗格的提醒合并为一条 */
const COALESCE_MS = 1_200

/**
 * 「注意力雷达」系统通知：按用户交互轮次（`turnSeq`）严格去重，每轮任务的「待确认」或「已完成」
 * 最多只通知一次（窗口前台 / 后台均通知；正在查看的焦点窗格本身不进入提醒态）。
 * 点击通知 → 聚焦窗口并定位、闪烁该窗格。
 */
export function useDesktopNotifications(
  panes: Record<string, TerminalPaneModel>,
  enabled: boolean,
  focusPane: (paneId: string, withFlash?: boolean) => void,
  remoteDelivery: (notice: PendingNotice) => Promise<boolean> | undefined
): void {
  const initializedRef = useRef(false)
  const notifiedKeysRef = useRef(new Set<string>())
  const epoch = useRef(0)
  const pendingRef = useRef<PendingNotice[]>([])
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const panesRef = useRef(panes)
  panesRef.current = panes
  const focusRef = useRef(focusPane)
  focusRef.current = focusPane

  useEffect(() => {
    const fresh = collectTurnNotices(panes, notifiedKeysRef.current, initializedRef.current)
    initializedRef.current = true
    if (!enabled || fresh.length === 0) return
    const generation = epoch.current
    const enqueue = (item: PendingNotice) => {
      if (generation !== epoch.current) return
      pendingRef.current.push(item)
      if (timerRef.current) return
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const batch = pendingRef.current
        pendingRef.current = []
        const notice = buildDesktopNotice(batch, panesRef.current)
        if (notice && isTauriRuntime()) void api.notifyDesktop(notice).catch(() => {})
      }, COALESCE_MS)
    }
    // Never make unrelated local alerts wait behind a remote delivery.
    for (const item of fresh) {
      const delivery = remoteDelivery(item)
      if (!delivery) enqueue(item)
      else
        void delivery.then((delivered) => {
          if (!delivered) enqueue(item)
        })
    }
  }, [panes, enabled, remoteDelivery])

  // Disabling desktop alerts or unmounting invalidates deferred fallbacks too.
  useEffect(
    () => () => {
      epoch.current++
      pendingRef.current = []
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = null
    },
    [enabled]
  )

  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let disposed = false
    void api
      .onNotificationActivated((paneId) => {
        if (panesRef.current[paneId]) focusRef.current(paneId, true)
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])
}
