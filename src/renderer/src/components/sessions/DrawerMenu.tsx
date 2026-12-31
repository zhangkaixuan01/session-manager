import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { isImeComposing } from '../../utils'

/** A portaled menu owns keyboard navigation and returns focus to its opener
 * before a modal captures the previous focus target. */
export function DrawerMenu({
  label,
  trigger,
  position,
  width,
  onDismiss,
  children
}: {
  label: string
  trigger: HTMLElement | null | undefined
  position: { x: number; y: number }
  width: 'w-44' | 'w-52' | 'w-56' | 'w-80'
  onDismiss: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current!
    menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    return () => {
      if (
        trigger?.isConnected &&
        (menu.contains(document.activeElement) || document.activeElement === document.body)
      )
        trigger.focus({ preventScroll: true })
    }
  }, [trigger])

  return (
    <div
      role="menu"
      aria-label={label}
      ref={ref}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.stopPropagation()
          if (e.key === 'Escape') e.preventDefault()
          onDismiss()
          return
        }
        if (e.metaKey || e.ctrlKey || e.altKey) return
        const buttons = Array.from(
          e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')
        )
        const current = buttons.findIndex((b) => b === document.activeElement)
        const count = buttons.length
        let next: number
        switch (e.key) {
          case 'ArrowDown':
            next = (current + 1) % count
            break
          case 'ArrowUp':
            next = (current + count - 1) % count
            break
          case 'Home':
            next = 0
            break
          case 'End':
            next = count - 1
            break
          default:
            return
        }
        e.preventDefault()
        e.stopPropagation()
        buttons[next]?.focus()
      }}
      style={{ left: position.x, top: position.y, maxHeight: `calc(100vh - ${position.y + 8}px)` }}
      className={`sm-menu fixed z-50 ${width} overflow-y-auto rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-xl`}
    >
      {children}
    </div>
  )
}
