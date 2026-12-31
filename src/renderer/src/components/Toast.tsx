import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, Info } from 'lucide-react'

export interface ToastItem {
  id: number
  kind: 'success' | 'error' | 'info'
  text: string
  action?: { label: string; run: () => void }
}

let nextId = 1

export function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>())

  const dismiss = useCallback((id: number) => {
    setToasts((ts) => ts.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const push = useCallback(
    (kind: ToastItem['kind'], text: string, action?: ToastItem['action']) => {
      const id = nextId++
      setToasts((ts) => [...ts.slice(-3), { id, kind, text, action }])
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), action ? 12000 : kind === 'error' ? 5500 : 2800)
      )
    },
    [dismiss]
  )

  useEffect(() => {
    const map = timers.current
    return () => {
      for (const timer of map.values()) clearTimeout(timer)
      map.clear()
    }
  }, [])

  return { toasts, push, dismiss }
}

const ICONS = {
  success: CheckCircle2,
  error: AlertCircle,
  info: Info
}

const ICON_CLS = {
  success: 'text-[var(--sm-ok)]',
  error: 'text-[var(--sm-error)]',
  info: 'text-[var(--sm-accent)]'
}

export function ToastStack({
  toasts,
  dismiss
}: {
  toasts: ToastItem[]
  dismiss: (id: number) => void
}) {
  if (toasts.length === 0) return null
  return (
    <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
      {toasts.map((t) => {
        const Icon = ICONS[t.kind]
        return (
          <div
            key={t.id}
            role="status"
            className="pointer-events-auto flex max-w-md items-center gap-2 rounded-2xl border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 px-3.5 py-2 text-left text-xs text-[var(--sm-fg)] shadow-md backdrop-blur"
          >
            <Icon className={`h-3.5 w-3.5 shrink-0 ${ICON_CLS[t.kind]}`} />
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="min-w-0 break-all text-left leading-snug"
              title={t.text}
            >
              {t.text}
            </button>
            {t.action && (
              <button
                type="button"
                className="shrink-0 text-[var(--sm-accent)] underline underline-offset-2"
                onClick={() => {
                  dismiss(t.id)
                  t.action?.run()
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export type PushToast = ReturnType<typeof useToasts>['push']
