import { useEffect, useRef, useState } from 'react'
import { clampMenuCoords } from './drawerPosition'

export function useToolbarMenu(width: number, height: number) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const dismiss = () => setPosition(null)
  const toggle = () => {
    const rect = trigger.current?.getBoundingClientRect()
    if (rect) setPosition(position ? null : clampMenuCoords(rect, width, height, false))
  }

  useEffect(() => {
    if (!position) return
    const outside = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) dismiss()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('focusin', outside, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('focusin', outside, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [position])

  return { position, anchor, trigger, toggle, dismiss }
}
