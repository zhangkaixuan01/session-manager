import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'

export function Modal({
  title,
  onClose,
  children,
  width = 'w-[28rem]'
}: {
  title: string
  onClose: () => void
  children: ReactNode
  width?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const label = useId()
  useLayoutEffect(() => {
    const dialog = ref.current!
    const previous = document.activeElement
    dialog.showModal()
    const focusable = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'input:enabled, textarea:enabled, button:enabled, a[href], select:enabled, [tabindex="0"]'
        )
      ).filter((el) => el.getClientRects().length)
    const elements = focusable()
    ;(elements.find((el) => el.matches('input,textarea')) ?? elements[0])?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !dialog.contains(document.activeElement)) return
      const items = focusable()
      const index = items.findIndex((el) => el === document.activeElement)
      event.preventDefault()
      if (items.length)
        items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus()
    }
    dialog.addEventListener('keydown', onKey)
    return () => {
      dialog.removeEventListener('keydown', onKey)
      dialog.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  return (
    <dialog
      ref={ref}
      aria-modal="true"
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className={`m-auto ${width} max-w-[92vw] rounded-2xl border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] text-[var(--sm-fg)] shadow-2xl backdrop:bg-black/55 backdrop:backdrop-blur-[2px]`}
    >
      <div>
        <div
          id={label}
          className="border-b border-[var(--sm-border)] px-5 py-3.5 text-sm font-semibold"
        >
          {title}
        </div>
        {children}
      </div>
    </dialog>
  )
}
