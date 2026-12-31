import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, historyFile, previewKey } from '../../api'
import type { PreviewResult, SessionMeta } from '@shared/types'
import { groupConsecutiveTurns } from './PreviewTurns'

type Direction = 'older' | 'newer' | 'first' | 'latest' | 'previousMatch' | 'nextMatch'
type HistoryWindow = { base: PreviewResult; pages: PreviewResult[]; direction: Direction }
type Anchor = { top: number; bottom: boolean; start?: number; offset?: number; keyword?: string }

const maxPages = 3

// Each page is its own stable DOM block. Evict the far edge when the fourth
// arrives and restore the position of a block that stayed in the viewport.
export function usePreviewHistory(session: SessionMeta | null, keyword?: string) {
  const viewport = useRef<HTMLDivElement>(null)
  const anchor = useRef<Anchor | null>(null)
  const lastTop = useRef(0)
  const pending = useRef(0)
  const generation = useRef(0)
  const [window, setWindow] = useState<HistoryWindow>()
  const [busy, setBusy] = useState<Direction>()
  const [error, setError] = useState('')
  const [edges, setEdges] = useState({ top: false, bottom: true })

  const query = useQuery({
    queryKey: [...previewKey(session), keyword],
    queryFn: () => {
      const position = anchor.current
      const resume =
        position && !position.bottom && position.keyword === keyword ? position.start : undefined
      return api.previewSession(historyFile(session!), { keyword, resume })
    },
    enabled: session !== null,
    // Opening the drawer must check disk even between two list polls.
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false
  })
  const base = query.data
  const jump = window?.base === base ? window?.direction : undefined
  const pages = useMemo(
    () => (!base ? [] : window?.base === base ? window.pages : [base]),
    [base, window]
  )
  const blocks = useMemo(
    () =>
      pages.map((p) => ({
        start: p.page?.start ?? 0,
        groups: groupConsecutiveTurns(p.messages)
      })),
    [pages]
  )
  const messages = useMemo(() => base && pages.flatMap((page) => page.messages), [base, pages])
  const first = pages[0]?.page
  const last = pages.at(-1)?.page
  const earlier = first?.start ?? 0
  const later = last ? last.total - last.end : 0

  const remember = (el: HTMLDivElement) => {
    const top = el.scrollTop
    const bottom = el.scrollHeight - top - el.clientHeight <= 20
    const next = { top: top <= 20, bottom }
    setEdges((old) => (old.top === next.top && old.bottom === next.bottom ? old : next))
    lastTop.current = top
    const position: Anchor = { top, bottom: bottom && !later, keyword }
    if (first) {
      const y = el.getBoundingClientRect().top
      for (const block of el.querySelectorAll<HTMLElement>('[data-history-start]')) {
        const box = block.getBoundingClientRect()
        if (box.bottom > y) {
          position.start = Number(block.dataset.historyStart)
          position.offset = box.top - y
          break
        }
      }
    }
    anchor.current = position
  }

  useLayoutEffect(() => {
    pending.current = 0
    setBusy(undefined)
    setError('')
    setWindow(undefined)
    return () => {
      generation.current++
    }
  }, [base, keyword, query.dataUpdatedAt])

  useLayoutEffect(() => {
    const el = viewport.current
    if (!base || !el) return
    const position = anchor.current
    if (jump === 'first') el.scrollTop = 0
    else if (jump === 'latest' || !position || (position.bottom && !keyword && !jump)) {
      el.scrollTop = el.scrollHeight
    } else {
      const block = el.querySelector<HTMLElement>(`[data-history-start="${position.start}"]`)
      if (block && position.offset != null) {
        el.scrollTop +=
          block.getBoundingClientRect().top - el.getBoundingClientRect().top - position.offset
      } else el.scrollTop = position.top
    }
    remember(el)
  }, [pages, keyword])

  const load = async (direction: Direction) => {
    if (!session || !base || !first || !last || pending.current) return
    const token = ++generation.current
    pending.current = token
    setBusy(direction)
    setError('')
    try {
      const cursor =
        direction === 'previousMatch' && first.previousMatch != null
          ? { before: first.previousMatch + 1, revision: first.revision }
          : direction === 'nextMatch' && last.nextMatch != null
            ? { after: last.nextMatch, revision: last.revision }
            : direction === 'older'
              ? { before: first.start, revision: first.revision }
              : direction === 'newer'
                ? { after: last.end, revision: last.revision }
                : direction === 'first'
                  ? { after: 0 }
                  : { latest: true }
      const page = await api.previewSession(historyFile(session), { ...cursor, keyword })
      if (generation.current !== token) return
      if (
        !page.page ||
        (direction === 'older' && page.page.end !== first.start) ||
        (direction === 'newer' && page.page.start !== last.end)
      ) {
        throw new Error('历史记录已变化，请刷新后继续翻阅')
      }
      if (viewport.current) remember(viewport.current)
      const next =
        direction === 'older'
          ? [page, ...pages].slice(0, maxPages)
          : direction === 'newer'
            ? [...pages, page].slice(-maxPages)
            : [page]
      setWindow({ base, pages: next, direction })
    } catch (e) {
      if (generation.current === token) setError(String(e))
    } finally {
      if (generation.current === token) {
        pending.current = 0
        setBusy(undefined)
      }
    }
  }

  const onScroll = () => {
    const el = viewport.current
    if (!el || !base) return
    const delta = el.scrollTop - lastTop.current
    remember(el)
    if (error || busy || pending.current || !delta) return
    if (delta < 0 && earlier && el.scrollTop <= 48) void load('older')
    if (delta > 0 && later && el.scrollHeight - el.scrollTop - el.clientHeight <= 48)
      void load('newer')
  }

  const go = (direction: 'first' | 'latest') => {
    const el = viewport.current
    if (!el) return
    if (direction === 'first' ? earlier : later) return void load(direction)
    el.scrollTo({ top: direction === 'first' ? 0 : el.scrollHeight, behavior: 'smooth' })
  }

  return {
    query,
    viewport,
    messages,
    blocks,
    first,
    last,
    earlier,
    later,
    error,
    busy,
    seek:
      jump === 'previousMatch'
        ? ('last' as const)
        : jump === 'nextMatch'
          ? ('first' as const)
          : undefined,
    warning: pages.find((p) => p.warning)?.warning,
    atTop: edges.top && !earlier,
    atBottom: edges.bottom && !later,
    onScroll,
    go,
    load,
    remember
  }
}
