import { useEffect, useRef } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { TerminalPaneModel } from '@shared/types'
import { api } from '../../api'
import type { LivePaneRef, PaneRect } from './paneTypes'
import { DARK_XTERM_THEME, LIGHT_XTERM_THEME } from './xtermView'

export function useTerminalViewport({
  pane,
  rect,
  visible,
  isFocused,
  focusSeq,
  fontSize,
  useDarkSurface,
  cardRef,
  termRef,
  fitRef,
  lastPtySizeRef,
  resizeThrottleRef,
  renaming,
  searchOpen,
  hasValidRect,
  canBoot,
  latestRef
}: {
  pane: TerminalPaneModel
  rect: PaneRect | null
  visible: boolean
  isFocused: boolean
  focusSeq: number | null
  fontSize: number
  useDarkSurface: boolean
  cardRef: React.RefObject<HTMLDivElement | null>
  termRef: React.RefObject<Terminal | null>
  fitRef: React.RefObject<FitAddon | null>
  lastPtySizeRef: React.RefObject<{ cols: number; rows: number }>
  resizeThrottleRef: React.RefObject<{
    lastFitAt: number
    timer: ReturnType<typeof setTimeout> | null
  }>
  renaming: boolean
  searchOpen: boolean
  hasValidRect: boolean
  canBoot: boolean
  latestRef: LivePaneRef
}) {
  // Ctrl + 鼠标滚轮（macOS 同时支持 ⌘ + 滚轮）无级平滑调节终端字号，同时拦截 WebView 整页缩放与 xterm 误滚屏
  useEffect(() => {
    const cardEl = cardRef.current
    if (!cardEl) return
    let wheelAccum = 0
    const onWheel = (ev: WheelEvent) => {
      const mac = latestRef.current.isMac
      if (!(ev.ctrlKey || (mac && ev.metaKey))) {
        wheelAccum = 0
        return
      }
      ev.preventDefault()
      ev.stopPropagation()
      if (!latestRef.current.isFocused) {
        latestRef.current.onFocus(pane.id)
      }
      if (ev.deltaY === 0) return
      if (Math.abs(ev.deltaY) >= 40) {
        wheelAccum = 0
        latestRef.current.onAdjustFontSize(pane.id, ev.deltaY < 0 ? 1 : -1)
      } else {
        wheelAccum += ev.deltaY
        if (Math.abs(wheelAccum) >= 45) {
          const step = wheelAccum < 0 ? 1 : -1
          wheelAccum = 0
          latestRef.current.onAdjustFontSize(pane.id, step)
        }
      }
    }
    cardEl.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => cardEl.removeEventListener('wheel', onWheel, { capture: true })
  }, [])

  // xterm selects the appropriate atlas on font/theme changes. WebGL shares
  // it across matching terminals, so clearing it here would invalidate the
  // glyph positions cached by other panes without notifying their renderers.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontSize = fontSize
    term.options.theme = useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME
    try {
      fitRef.current?.fit()
      if (term.cols !== lastPtySizeRef.current.cols || term.rows !== lastPtySizeRef.current.rows) {
        lastPtySizeRef.current = { cols: term.cols, rows: term.rows }
        void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
      }
    } catch {
      // ignore transient resize error
    }
  }, [pane.id, useDarkSurface, fontSize])

  // Refit xterm whenever bounding rect or visibility changes (32ms throttled during continuous splitter drag; deduplicated cols/rows)
  const repaintOnShow = useRef(false)
  useEffect(() => {
    if (!visible) {
      repaintOnShow.current = true
      return
    }
    if (!rect || rect.width < 40 || rect.height < 40) return

    const applyFit = () => {
      resizeThrottleRef.current.lastFitAt = performance.now()
      const fit = fitRef.current
      const term = termRef.current
      if (!fit || !term) return
      try {
        fit.fit()
        // Restoring a hidden pane can leave cols/rows unchanged. Repaint
        // only its viewport even when fit() did not trigger a resize.
        if (repaintOnShow.current) {
          term.refresh(0, term.rows - 1)
          repaintOnShow.current = false
        }
        if (
          term.cols !== lastPtySizeRef.current.cols ||
          term.rows !== lastPtySizeRef.current.rows
        ) {
          lastPtySizeRef.current = { cols: term.cols, rows: term.rows }
          void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
        }
      } catch {
        // ignore transient layout resize error
      }
    }

    const elapsed = performance.now() - resizeThrottleRef.current.lastFitAt
    if (elapsed >= 32) {
      const id = requestAnimationFrame(applyFit)
      return () => cancelAnimationFrame(id)
    }
    if (resizeThrottleRef.current.timer) {
      clearTimeout(resizeThrottleRef.current.timer)
    }
    resizeThrottleRef.current.timer = setTimeout(
      () => {
        resizeThrottleRef.current.timer = null
        applyFit()
      },
      Math.max(8, 32 - elapsed)
    )
    return () => {
      if (resizeThrottleRef.current.timer) {
        clearTimeout(resizeThrottleRef.current.timer)
        resizeThrottleRef.current.timer = null
      }
    }
  }, [pane.id, rect?.width, rect?.height, visible])

  // PTY readiness is independent of keyboard focus. Cancel a queued request
  // if the user moves to another control before the next paint.
  const handled = useRef<number | null>(null)
  useEffect(() => {
    if (!canBoot || !hasValidRect || !isFocused || !visible || renaming || searchOpen) return
    const explicit = focusSeq != null && handled.current !== focusSeq
    handled.current = focusSeq
    const previous = document.activeElement
    if (!explicit && previous !== document.body && !cardRef.current?.contains(previous)) return
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === previous || document.activeElement === document.body)
        termRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [canBoot, hasValidRect, isFocused, visible, focusSeq, renaming, searchOpen, pane.incarnation])
}
