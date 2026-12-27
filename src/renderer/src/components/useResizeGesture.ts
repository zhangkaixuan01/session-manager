import { useCallback, useEffect, useRef } from 'react'

// Only the pointer that started resizing may commit it. Preview updates can
// wait for a frame, but a release always uses its own coordinates.
export function useResizeGesture(scope: string | boolean) {
  const cancel = useRef<(() => void) | null>(null)
  useEffect(() => () => cancel.current?.(), [scope])

  return useCallback(
    (
      event: React.PointerEvent<HTMLDivElement>,
      preview: (event: PointerEvent) => void,
      finish: (event: PointerEvent | null) => void
    ) => {
      if (event.button !== 0 || cancel.current) return
      event.preventDefault()
      event.stopPropagation()
      const { currentTarget: handle, pointerId } = event
      if (event.isTrusted) handle.setPointerCapture(pointerId)
      const controller = new AbortController()
      const { signal } = controller
      let frame: number | null = null
      let latest: PointerEvent
      const end = (release: PointerEvent | null) => {
        controller.abort()
        cancel.current = null
        if (frame !== null) cancelAnimationFrame(frame)
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
        finish(release)
      }
      const abort = () => end(null)
      cancel.current = abort
      const cancelPointer = (ev: PointerEvent) => {
        if (ev.pointerId === pointerId) abort()
      }
      window.addEventListener(
        'pointermove',
        (ev) => {
          if (ev.pointerId !== pointerId) return
          latest = ev
          if (frame !== null) return
          frame = requestAnimationFrame(() => {
            frame = null
            preview(latest)
          })
        },
        { signal }
      )
      window.addEventListener(
        'pointerup',
        (ev) => {
          if (ev.pointerId === pointerId) end(ev)
        },
        { signal }
      )
      handle.addEventListener('lostpointercapture', cancelPointer, { signal })
      window.addEventListener('pointercancel', cancelPointer, { signal })
      window.addEventListener('blur', abort, { signal })
      window.addEventListener(
        'keydown',
        (ev) => {
          if (ev.key !== 'Escape') return
          ev.preventDefault()
          ev.stopPropagation()
          abort()
        },
        { capture: true, signal }
      )
      return true
    },
    []
  )
}
