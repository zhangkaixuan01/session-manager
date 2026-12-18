import { useEffect, useRef, type ReactNode } from 'react'

/** 模态框外壳：仅首次挂载时定焦（防止后台轮询重渲染抢焦点）、Esc 栈顶拦截、关闭后自动归还先前焦点 */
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
  const ref = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null
    const first = ref.current?.querySelector<HTMLElement>(
      'input:not([disabled]), textarea:not([disabled]), button[data-primary="true"]:not([disabled]), button:not([disabled])'
    )
    first?.focus()

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      requestAnimationFrame(() => {
        if (previousFocus && typeof previousFocus.focus === 'function') {
          previousFocus.focus()
        }
      })
    }
  }, [])

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={ref}
        className={`${width} max-w-[92vw] rounded-2xl border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] text-[var(--sm-fg)] shadow-2xl`}
      >
        <div className="border-b border-[var(--sm-border)] px-5 py-3.5 text-sm font-semibold">
          {title}
        </div>
        {children}
      </div>
    </div>
  )
}
