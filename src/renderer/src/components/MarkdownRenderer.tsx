import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { api } from '../api'

function CodeFence({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-sidebar)] text-[var(--sm-fg)]">
      <div
        data-preview-ignore=""
        className="flex items-center justify-between border-b border-[var(--sm-border)] px-2.5 py-1 text-[10px] text-[var(--sm-muted)]"
      >
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => {
            void api.copyText(code).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--sm-hover)] hover:text-[var(--sm-fg)]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[0.92em] leading-relaxed">{code}</pre>
    </div>
  )
}

/** 解码富文本/飞书/Notion 粘贴产生的 HTML 字符实体（&#x20;、&nbsp;、&lt; 等）与 Markdown 转义符 */
function decodeMarkdownProse(raw: string): string {
  return raw
    .replace(/\\\n/g, '\n')
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (full, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    })
    .replace(/&#([0-9]{1,7});/g, (full, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    })
    .replace(/&(nbsp|lt|gt|amp|quot|apos);/gi, (full, name: string) => {
      switch (name.toLowerCase()) {
        case 'nbsp':
          return ' '
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'amp':
          return '&'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default:
          return full
      }
    })
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let curr = ''
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      curr += '|'
      i++
    } else if (trimmed[i] === '|') {
      cells.push(curr.trim())
      curr = ''
    } else {
      curr += trimmed[i]
    }
  }
  cells.push(curr.trim())
  return cells
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim()
  if (!t.includes('|') || !t.includes('-')) return false
  const cells = splitTableCells(t)
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

export function MarkdownContent({ text }: { text: string }) {
  const normalized = text.replace(/\r\n/g, '\n')
  const segments: Array<
    { kind: 'prose'; content: string } | { kind: 'code'; lang: string; code: string }
  > = []

  // 支持 ``` / ```` 与 ~~~ 围栏，兼容带路径/参数的信息串（如 ```ts title="a.ts" / ```c#）、CRLF 与末尾未闭合围栏
  const lines = normalized.split('\n')
  let inFence: { char: '`' | '~'; len: number; lang: string; buf: string[] } | null = null
  let proseBuf: string[] = []

  const flushProse = () => {
    if (proseBuf.length > 0) {
      segments.push({ kind: 'prose', content: proseBuf.join('\n') })
      proseBuf = []
    }
  }

  for (const line of lines) {
    if (!inFence) {
      const backtickOpen = /^\s*(`{3,})([^`]*)$/.exec(line)
      const tildeOpen = !backtickOpen ? /^\s*(~{3,})(.*)$/.exec(line) : null
      const openMatch = backtickOpen ?? tildeOpen
      if (openMatch) {
        flushProse()
        const fence = openMatch[1]
        const rawInfo = (openMatch[2] ?? '').trim()
        const lang = rawInfo.split(/\s+/)[0] ?? ''
        inFence = {
          char: fence[0] as '`' | '~',
          len: fence.length,
          lang,
          buf: []
        }
        continue
      }
      proseBuf.push(line)
    } else {
      const closeRe = new RegExp(`^\\s*${inFence.char}{${inFence.len},}\\s*$`)
      if (closeRe.test(line)) {
        segments.push({ kind: 'code', lang: inFence.lang, code: inFence.buf.join('\n') })
        inFence = null
      } else {
        inFence.buf.push(line)
      }
    }
  }
  if (inFence) {
    segments.push({ kind: 'code', lang: inFence.lang, code: inFence.buf.join('\n') })
  }
  flushProse()

  return (
    <div className="space-y-1.5 break-words">
      {segments.map((seg, idx) =>
        seg.kind === 'code' ? (
          <CodeFence key={idx} lang={seg.lang} code={seg.code} />
        ) : (
          <ProseBlocks key={idx} content={seg.content} />
        )
      )}
    </div>
  )
}

function ProseBlocks({ content }: { content: string }) {
  const lines = content.replace(/\\\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (trimmed === '') {
      i++
      continue
    }

    // 1. 水平分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={key++} className="my-2 border-[var(--sm-border)]" />)
      i++
      continue
    }

    // 2. 标题 (# ~ ######)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const headingCls =
        level === 1
          ? 'mt-3 mb-1.5 border-b border-[var(--sm-border)]/70 pb-1 text-[1.18em] font-semibold tracking-[-0.01em]'
          : level === 2
            ? 'mt-2.5 mb-1 text-[1.08em] font-semibold tracking-[-0.01em]'
            : 'mt-1.5 mb-0.5 text-[1em] font-semibold'
      blocks.push(
        <div key={key++} className={headingCls}>
          {renderInline(headingMatch[2])}
        </div>
      )
      i++
      continue
    }

    // 3. GFM 表格
    if (rawLine.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableCells(rawLine)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableCells(lines[i]))
        i++
      }
      blocks.push(
        <div
          key={key++}
          className="my-2 overflow-x-auto rounded-lg border border-[var(--sm-border-strong)]"
        >
          <table className="w-full border-collapse text-left text-[0.92em]">
            <thead>
              <tr className="border-b border-[var(--sm-border-strong)] bg-[var(--sm-sidebar)]">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-2.5 py-1.5 font-semibold text-[var(--sm-fg)]">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--sm-border)]">
              {rows.map((r, ri) => (
                <tr key={ri} className="bg-[var(--sm-surface)]/60">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-1.5 align-top">
                      {renderInline(r[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    // 4. 引用块 (> ...)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote
          key={key++}
          className="my-1.5 border-l-2 border-[var(--sm-border-strong)] pl-2.5 text-[0.96em] text-[var(--sm-muted)]"
        >
          <div className="whitespace-pre-wrap">{renderInline(quoteLines.join('\n'))}</div>
        </blockquote>
      )
      continue
    }

    // 5. 无序 / 有序 / 任务列表
    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(rawLine)
    if (listMatch) {
      const items: Array<{ indent: number; marker: string; body: string }> = []
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[i])
        if (!m) break
        items.push({
          indent: Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2)),
          marker: m[2],
          body: m[3]
        })
        i++
      }
      blocks.push(
        <ul key={key++} className="my-1 space-y-1">
          {items.map((it, li) => {
            const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(it.body)
            const isOrdered = /^\d+\.$/.test(it.marker)
            return (
              <li
                key={li}
                style={it.indent > 0 ? { paddingLeft: `${it.indent * 14}px` } : undefined}
                className="flex items-start gap-1.5"
              >
                <span className="mt-[2px] shrink-0 select-none font-mono text-[0.88em] text-[var(--sm-muted)]">
                  {taskMatch
                    ? taskMatch[1].toLowerCase() === 'x'
                      ? '☑'
                      : '☐'
                    : isOrdered
                      ? it.marker
                      : '•'}
                </span>
                <span className="min-w-0 flex-1">
                  {renderInline(taskMatch ? taskMatch[2] : it.body)}
                </span>
              </li>
            )
          })}
        </ul>
      )
      continue
    }

    // 6. 普通文本段落（保留连续行内的换行，遇到特殊块或空行分段）
    const paraLines: string[] = [rawLine]
    i++
    while (i < lines.length) {
      const nextRaw = lines[i]
      const nextTrim = nextRaw.trim()
      if (
        nextTrim === '' ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrim) ||
        /^(#{1,6})\s+/.test(nextTrim) ||
        nextTrim.startsWith('>') ||
        /^(\s*)([-*+]|\d+\.)\s+/.test(nextRaw) ||
        (nextRaw.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break
      }
      paraLines.push(nextRaw)
      i++
    }
    blocks.push(
      <div key={key++} className="whitespace-pre-wrap">
        {renderInline(paraLines.join('\n'))}
      </div>
    )
  }

  return <>{blocks}</>
}

function renderInline(text: string, depth = 0): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const re =
    /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*(?!\s)([^\n]+?)(?<!\s)\*\*|~~(?!\s)([^\n]+?)(?<!\s)~~|(https?:\/\/[^\s<>"'`）)，。；：！？、】》」』]+)/g
  let last = 0
  let m: RegExpExecArray | null
  let key = 0

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(decodeMarkdownProse(text.slice(last, m.index)))
    }
    if (m[1] !== undefined) {
      // 行内代码原样保留，不解码转义字符
      nodes.push(
        <code
          key={key++}
          className="rounded border border-[var(--sm-border)] bg-[var(--sm-sidebar)]/90 px-1 py-px font-mono text-[0.88em] text-[var(--sm-fg)]"
        >
          {m[1]}
        </code>
      )
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const href = m[3]
      nodes.push(
        <a
          key={key++}
          href={href}
          title={href}
          onClick={(e) => {
            e.preventDefault()
            void api.openWebLink(href).catch(() => {})
          }}
          className="underline decoration-[var(--sm-muted)] underline-offset-2 hover:text-sky-600 dark:hover:text-sky-400"
        >
          {depth < 2 ? renderInline(m[2], depth + 1) : decodeMarkdownProse(m[2])}
        </a>
      )
    } else if (m[4] !== undefined) {
      nodes.push(
        <strong key={key++} className="font-semibold">
          {depth < 2 ? renderInline(m[4], depth + 1) : decodeMarkdownProse(m[4])}
        </strong>
      )
    } else if (m[5] !== undefined) {
      nodes.push(
        <del key={key++} className="opacity-70">
          {depth < 2 ? renderInline(m[5], depth + 1) : decodeMarkdownProse(m[5])}
        </del>
      )
    } else if (m[6] !== undefined) {
      const rawUrl = m[6]
      const cleanUrl = rawUrl.replace(/[.,;:!?]+$/, '')
      const trailingPunct = rawUrl.slice(cleanUrl.length)
      nodes.push(
        <a
          key={key++}
          href={cleanUrl}
          title={cleanUrl}
          onClick={(e) => {
            e.preventDefault()
            void api.openWebLink(cleanUrl).catch(() => {})
          }}
          className="break-all underline decoration-[var(--sm-muted)] underline-offset-2 hover:text-sky-600 dark:hover:text-sky-400"
        >
          {cleanUrl}
        </a>
      )
      if (trailingPunct) {
        nodes.push(trailingPunct)
      }
    }
    last = re.lastIndex
  }
  if (last < text.length) {
    nodes.push(decodeMarkdownProse(text.slice(last)))
  }
  return nodes
}
