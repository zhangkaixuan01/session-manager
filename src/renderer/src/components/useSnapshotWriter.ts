import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface SnapshotFlusher {
  flush: () => Promise<void>
  pending: () => boolean
}

/** null 表示还没读到可靠数据，禁止写入。同一时间只提交一份快照，退出时等待最新版本。 */
export function useSnapshotWriter<T>(
  snapshot: T | null,
  save: (value: T) => Promise<void>,
  delay: number
) {
  const latest = useRef(snapshot)
  const confirmed = useRef<T | null>(null)
  const running = useRef<Promise<void> | null>(null)
  const [error, setError] = useState<string | null>(null)
  useLayoutEffect(() => {
    latest.current = snapshot
  }, [snapshot])

  const pending = useCallback(
    () => !!running.current || (latest.current !== null && latest.current !== confirmed.current),
    []
  )
  const flush = useCallback(async () => {
    while (pending()) {
      if (!running.current && latest.current !== null) {
        const value = latest.current
        running.current = save(value)
          .then(() => {
            confirmed.current = value
            setError(null)
          })
          .catch((err) => {
            setError(String(err))
            throw err
          })
          .finally(() => {
            running.current = null
          })
      }
      await running.current
    }
  }, [pending, save])

  useEffect(() => {
    if (snapshot === null) return
    const timer = setTimeout(() => void flush().catch(() => {}), delay)
    return () => clearTimeout(timer)
  }, [snapshot, delay, flush])

  return { flush, pending, error }
}
