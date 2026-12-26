import { useLayoutEffect, useState } from 'react'

type Chunk = { node: Text; start: number }
type Line = { chunks: Chunk[]; text: string }
type Match = { line: Line; start: number; end: number }

// Map offsets in rendered text back to the original nodes. Keep Markdown links,
// inline formatting, code copy handlers and React's ownership of the DOM intact.
function collectMatches(view: HTMLElement, keyword: string) {
  const matches: Match[] = []
  const pattern = new RegExp(keyword.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'), 'giu')
  for (const message of view.querySelectorAll<HTMLElement>('[data-preview-message]')) {
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
    const lines = new Map<Element, Line>()
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      const parent = node.parentElement!
      if (!node.length || parent.closest('button,[data-preview-ignore]')) continue
      const block = parent.closest('div,pre,p,th,td,li,h1,h2,h3,h4,h5,h6') || message
      const line = lines.get(block) ?? { chunks: [], text: '' }
      line.chunks.push({ node, start: line.text.length })
      line.text += node.data
      lines.set(block, line)
    }
    for (const line of lines.values()) {
      for (const result of line.text.matchAll(pattern)) {
        const start = result.index
        matches.push({ line, start, end: start + result[0].length })
      }
    }
  }
  return matches
}

function rangeFor({ line, start, end }: Match) {
  const first = line.chunks.findLast((chunk) => chunk.start <= start)!
  const last = line.chunks.findLast((chunk) => chunk.start < end)!
  const range = document.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}

export function usePreviewMatches(
  viewport: React.RefObject<HTMLDivElement | null>,
  keyword: string | undefined,
  messages: unknown
) {
  const [hits, setHits] = useState<Match[]>([])
  const [index, setIndex] = useState(0)
  useLayoutEffect(() => {
    const el = viewport.current
    const next = el && keyword && messages ? collectMatches(el, keyword) : []
    setHits(next)
    setIndex(Math.max(0, next.length - 1))
  }, [keyword, messages, viewport])
  const active = hits[index]
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el || !active || !el.contains(active.line.chunks[0].node)) return
    const range = rangeFor(active)
    const message =
      range.startContainer.parentElement!.closest<HTMLElement>('[data-preview-message]')!
    message.dataset.previewHit = 'true'
    const supported = typeof Highlight !== 'undefined' && CSS.highlights
    if (supported) CSS.highlights.set('preview-match', new Highlight(range))
    else message.style.outline = '2px solid #e4a236'
    const box = range.getBoundingClientRect()
    el.scrollTop += box.top - el.getBoundingClientRect().top - el.clientHeight * 0.35
    const pre = range.startContainer.parentElement!.closest('pre')
    if (pre) pre.scrollLeft += box.left - pre.getBoundingClientRect().left - 16
    return () => {
      if (supported) CSS.highlights.delete('preview-match')
      else message.style.outline = ''
      delete message.dataset.previewHit
    }
  }, [active, viewport])
  return {
    active,
    index,
    count: hits.length,
    move: (delta: number) =>
      setIndex((i) => (hits.length ? (i + delta + hits.length) % hits.length : 0))
  }
}
