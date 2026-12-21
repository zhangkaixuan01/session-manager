import { useEffect, useRef } from 'react'
import type { TerminalPaneModel } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { attentionOf, buildDesktopNotice, type NotifyKind, type PendingNotice } from './desktopNotice'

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

/** 同一窗格同类提醒的最短间隔，防止 CLI 反复进出状态时刷屏 */
const PER_PANE_COOLDOWN_MS = 8_000
/** 短时间内多个窗格的提醒合并为一条 */
const COALESCE_MS = 1_200

/**
 * 「注意力雷达」系统通知：窗格进入「待确认」或「已完成」时弹出系统通知（窗口前台 / 后台均通知；
 * 正在查看的焦点窗格本身不会进入提醒状态，因此不会打扰）。点击通知 → 聚焦窗口并定位、闪烁该窗格。
 */
export function useDesktopNotifications(
  panes: Record<string, TerminalPaneModel>,
  enabled: boolean,
  focusPane: (paneId: string, withFlash?: boolean) => void
): void {
  const prevRef = useRef<Map<string, NotifyKind | null> | null>(null)
  const pendingRef = useRef<PendingNotice[]>([])
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSentRef = useRef(new Map<string, number>())
  const panesRef = useRef(panes)
  panesRef.current = panes
  const focusRef = useRef(focusPane)
  focusRef.current = focusPane

  useEffect(() => {
    const prev = prevRef.current
    const next = new Map<string, NotifyKind | null>()
    for (const [id, pane] of Object.entries(panes)) {
      const kind = attentionOf(pane)
      next.set(id, kind)
      // 首次挂载（冷启动恢复）只建立基线，不补发历史提醒
      if (!prev || !enabled || !kind || prev.get(id) === kind) continue
      const key = `${id}:${kind}`
      const now = Date.now()
      if (now - (lastSentRef.current.get(key) ?? 0) < PER_PANE_COOLDOWN_MS) continue
      lastSentRef.current.set(key, now)
      pendingRef.current.push({ paneId: id, kind })
    }
    prevRef.current = next
    for (const key of lastSentRef.current.keys()) {
      if (!next.has(key.slice(0, key.lastIndexOf(':')))) lastSentRef.current.delete(key)
    }
    if (pendingRef.current.length === 0 || timerRef.current) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const batch = pendingRef.current
      pendingRef.current = []
      const notice = buildDesktopNotice(batch, panesRef.current)
      if (notice && isTauriRuntime()) void api.notifyDesktop(notice).catch(() => {})
    }, COALESCE_MS)
  }, [panes, enabled])

  // 关闭开关时丢弃尚未发出的合并批次；卸载时清理定时器
  useEffect(() => {
    if (enabled) return
    pendingRef.current = []
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [enabled])
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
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
