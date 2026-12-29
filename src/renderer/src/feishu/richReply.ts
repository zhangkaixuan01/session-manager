import { columnWidths, fieldGroups, tableAt } from './replyTable'

type Span = { tag: 'text'; text: string; style?: ['bold'] }
type Part = Span | { tag: 'inline'; text: string }
type Paragraph =
  | Span[]
  | [{ tag: 'md'; text: string }]
  | [{ tag: 'code_block'; text: string; language?: string }]
export type RichPost = { zh_cn: { content: Paragraph[] } }

// A complete reply must also fit in the saved todo result.
export const SHORT_REPLY = 1800
const wireLimit = 28_000
const plain = (text: string): Span => ({ tag: 'text', text })
const bold = (text: string): Span => ({ tag: 'text', text, style: ['bold'] })
const visible = (parts: Part[]) => parts.map((p) => p.text).join('')

// Only consume matched markers. Keep recursive globs, escaped delimiters,
// powers and everything inside code literal.
function inline(body: string, heading = false) {
  const parts: Part[] = []
  const append = (value: string, strong = heading) => {
    if (!value) return
    const last = parts.at(-1)
    if (last?.tag === 'text' && !!last.style === strong) last.text += value
    else parts.push(strong ? bold(value) : plain(value))
  }
  let start = 0
  let ticks = ''
  for (const m of body.matchAll(/`+|\*\*((?:[^*`]|`[^`]+`)+)\*\*/g)) {
    if (m[0][0] === '`') {
      if (ticks) {
        if (ticks !== m[0]) continue
        const text = body.slice(start + ticks.length, m.index)
        if (text.trim()) parts.push({ tag: 'inline', text })
        else append(ticks + text + ticks)
        ticks = ''
      } else {
        if (body[m.index - 1] === '\\') continue
        append(body.slice(start, m.index))
        ticks = m[0]
        start = m.index
        continue
      }
    } else {
      if (ticks) continue
      const before = body[m.index - 1] ?? ''
      const after = body[m.index + m[0].length] ?? ''
      if (/[\\/*\w]/.test(before + after) || /^[\s\\/]|[\s\\/]$/.test(m[1])) continue
      append(body.slice(start, m.index))
      if (m[1].includes('`')) parts.push(...inline(m[1], true).parts)
      else append(m[1], true)
    }
    start = m.index + m[0].length
  }
  append(body.slice(start), !ticks && heading)
  return { parts, ticks }
}

// Never pass an arbitrary assistant paragraph to Feishu's Markdown parser.
// Generate only code spans and small tables. Links, mentions, image syntax,
// HTML and ambiguous delimiters fall back to literal native text spans.
function safeMarkdown(parts: Part[]) {
  let result = ''
  for (const part of parts) {
    const text = part.text
    if (/[<>\[\]@&\\|`\x00-\x1f]|:\/\/|www\./i.test(text)) return
    if (part.tag === 'inline') {
      if (text !== text.trim()) return
      result += '`' + text + '`'
    } else {
      if (/[*~]|(?:^|\W)_|_(?:$|\W)/.test(text)) return
      result += part.style && text.trim() ? text.replace(text.trim(), () => '**' + text.trim() + '**') : text
    }
  }
  if (/^\s*(?:#|[-+] |\d+[.)] )/.test(result)) return
  return result
}

function paragraph(parts: Part[]): Paragraph {
  if (parts.some((p) => p.tag === 'inline')) {
    const text = safeMarkdown(parts)
    if (text) return [{ tag: 'md', text }]
  }
  return parts.map((p) => (p.tag === 'inline' ? bold(p.text) : p))
}

function formatTable(table: NonNullable<ReturnType<typeof tableAt>>, compactTables: boolean) {
  const rows = [table.header, ...table.rows].map((row) =>
    row.map((cell) => inline(cell || '—').parts)
  )
  const values = rows.map((row) => row.map(visible))
  const [header, ...data] = values
  const widths = columnWidths(data)
  const groups = fieldGroups(header, widths)
  const lines: Part[][] = []
  // Repeating a long header for many tiny rows must not amplify the answer
  // past the transport limit. Keep the header once in that case.
  const compact = compactTables || header.join('').length * data.length > SHORT_REPLY
  if (compact) lines.push([bold(header.join(' · '))])
  data.forEach((row, i) => {
    if (compact) {
      lines.push([plain(row.join(' · '))])
      return
    }
    if (i) lines.push([plain(' ')])
    for (const group of groups) {
      const parts: Part[] = []
      for (const column of group) {
        if (parts.length) parts.push(plain(' · '))
        const label = header[column]
        if (column === 0) parts.push(bold(label + '　' + row[column]))
        else parts.push(plain(label + '　'), ...rows[i + 1][column])
      }
      lines.push(parts)
    }
  })
  const readable = lines.map((line) => visible(line).trimEnd())
  if (header.length <= 3 && columnWidths(values).reduce((sum, n) => sum + n + 3, 0) <= 32) {
    const cells = rows.map((row) => row.map(safeMarkdown))
    if (cells.every((row) => row.every(Boolean))) {
      cells.splice(1, 0, table.alignment)
      const text = cells.map((row) => '| ' + row.join(' | ') + ' |').join('\n')
      const content: Paragraph[] = [[{ tag: 'md', text }]]
      return { content, readable }
    }
  }
  return { content: lines.map(paragraph), readable }
}

const languages = new Map([
  ['js', 'javascript'], ['ts', 'typescript'], ['sh', 'shell'], ['py', 'python'],
  ['c++', 'cpp'], ['yml', 'yaml'], ['rs', 'rust']
])

function paragraphs(text: string, compactTables = false) {
  const content: Paragraph[] = []
  const readable: string[] = []
  const lines = text.split(/\r\n?|\n/)
  let styled = false
  let hasTable = false
  let ticks = ''
  const literal = (line: string) => {
    content.push([plain(line || ' ')])
    readable.push(line)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (ticks) {
      literal(line)
      if (Array.from(line.matchAll(/`+/g)).some((m) => m[0] === ticks)) ticks = ''
      continue
    }
    if (!line || /^(?: {4}|\t)/.test(line)) {
      literal(line)
      continue
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      const marker = fence[1]
      let end = i + 1
      while (end < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[end])
        if (close?.[1].startsWith(marker)) break
        end++
      }
      const code = lines.slice(i + 1, end).join('\n')
      const hint = fence[2].trim().toLowerCase()
      if (end === lines.length || !code.trim() || !/^[a-z0-9+#.-]*$/.test(hint)) {
        for (; i <= end && i < lines.length; i++) literal(lines[i])
        i--
      } else {
        const language = languages.get(hint) ?? hint
        const known = /^(python|c|cpp|go|java|kotlin|swift|php|ruby|rust|javascript|typescript|bash|shell|sql|json|xml|yaml|html|thrift)$/.test(language)
        content.push([{ tag: 'code_block', text: code, ...(known ? { language } : {}) }])
        readable.push(...lines.slice(i, end + 1))
        styled = true
        i = end
      }
      continue
    }

    const table = tableAt(lines, i)
    if (table) {
      const block = formatTable(table, compactTables)
      content.push(...block.content)
      readable.push(...block.readable)
      i += 1 + table.rows.length
      hasTable = true
      styled = true
      continue
    }

    const heading = /^( {0,3})#{1,6}[ \t](?=.*\S)/.exec(line)
    const body = heading
      ? heading[1] + line.slice(heading[0].length)
      : line
          .replace(/^( {0,3})[-*+] \[([ xX])\] (?=\S)/, (_, indent, mark) =>
            indent + (mark === ' ' ? '☐ ' : '☑ ')
          )
          .replace(/^( {0,3})[-*+] (?=\S)/, '$1• ')
    const parsed = inline(body, !!heading)
    ticks = parsed.ticks
    if (heading || line !== body || parsed.parts.some((p) => p.tag === 'inline' || p.style))
      styled = true
    content.push(paragraph(parsed.parts))
    readable.push(visible(parsed.parts))
  }
  return { content, styled, hasTable, readable: styled ? readable.join('\n') : text }
}

// Interactive cards remain plain_text. Never give a card parser the model's Markdown.
export function readableReply(text: string) {
  const result = paragraphs(text)
  if (!result.hasTable || Array.from(result.readable).length <= SHORT_REPLY) return result.readable
  // Avoid cutting off the last records when field names repeat. Show the
  // header once, or retain the original if even the compact form is longer.
  const compact = paragraphs(text, true).readable
  return Array.from(compact).length <= SHORT_REPLY ? compact : text
}

export function renderReply(source: string, text: string, destination = ''): {
  post?: RichPost
  fallback: string
} {
  if (!source.trim() || !text.trim() || source.length + text.length > wireLimit)
    return { fallback: text }
  const { content, styled, hasTable, readable } = paragraphs(text)
  if (!styled) return { fallback: text }
  // A rejected table must still be legible on a phone. Keep the original
  // plain fallback for other messages and never truncate a repeated header.
  const fallback = hasTable && source.length + readable.length + destination.length + 2 <= 5000
    ? readable
    : text
  content.unshift([bold(source)])
  if (destination) content.push([bold(destination)])
  const post = { zh_cn: { content } }
  // post.rs checks the content string after escaping it inside the request.
  if (new TextEncoder().encode(JSON.stringify(JSON.stringify(post))).length > wireLimit)
    return { fallback }
  return { post, fallback }
}
