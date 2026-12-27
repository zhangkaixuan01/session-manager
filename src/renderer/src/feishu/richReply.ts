type Span = { tag: 'text'; text: string; style?: ['bold'] }
export type RichPost = { zh_cn: { content: Span[][] } }

const wireLimit = 28_000
const plain = (text: string): Span => ({ tag: 'text', text })
const bold = (text: string): Span => ({ tag: 'text', text, style: ['bold'] })

// Recognize just two visual hints in the answer. Every span remains literal
// text, including URLs, mentions, HTML and any unsupported markup.
function paragraphs(text: string): Span[][] | undefined {
  const content: Span[][] = []
  let styled = false
  let fence = ''
  let ticks = ''
  for (const line of text.split(/\r\n?|\n/)) {
    // Feishu rejects empty paragraphs and empty text spans.
    if (!line) {
      content.push([plain(' ')])
      continue
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence || (!ticks && marker)) {
      if (marker && !fence) fence = marker[1]
      else if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = ''
      content.push([plain(line)])
      continue
    }
    if (!ticks && /^(?: {4}|\t)/.test(line)) {
      content.push([plain(line)])
      continue
    }
    const heading = !ticks && /^( {0,3})#{1,6}[ \t](?=.*\S)/.exec(line)
    const body = heading ? heading[1] + line.slice(heading[0].length) : line
    const spans: Span[] = []
    const append = (value: string, strong = false) => {
      if (!value) return
      const last = spans.at(-1)
      if (last && !!last.style === strong) last.text += value
      else spans.push(strong ? bold(value) : plain(value))
    }
    let start = 0
    // Keep recursive globs, escapes and adjacent powers literal. Removing
    // stars in a path or a command could change what a copied answer does.
    const markup = /`+|\*\*([^*`]+)\*\*/g
    for (const m of body.matchAll(markup)) {
      if (m[0][0] === '`') {
        append(body.slice(start, m.index), !!heading && !ticks)
        append(m[0])
        if (!ticks) ticks = m[0]
        else if (ticks === m[0]) ticks = ''
      } else {
        if (ticks) continue
        const before = body[m.index - 1] ?? ''
        const after = body[m.index + m[0].length] ?? ''
        if (/[\\/*\w]/.test(before + after) || /^[\s\\/]|[\s\\/]$/.test(m[1])) continue
        append(body.slice(start, m.index), !!heading)
        append(m[1], true)
        styled = true
      }
      start = m.index + m[0].length
    }
    append(body.slice(start), !!heading && !ticks)
    if (heading) styled = true
    content.push(spans)
  }
  return styled ? content : undefined
}

// Interactive cards use plain_text. Never send model-generated Markdown
// through a card parser, even when opening a result a second time.
export function readableReply(text: string) {
  const parts = paragraphs(text)
  return parts ? parts.map((line) => line.map((span) => span.text).join('')).join('\n') : text
}

export function richReply(source: string, text: string, destination = ''): RichPost | undefined {
  if (!source.trim() || !text.trim() || source.length + text.length > wireLimit) return
  const content = paragraphs(text)
  if (!content) return
  content.unshift([bold(source)])
  if (destination) content.push([bold(destination)])
  const post = { zh_cn: { content } }
  // post.rs checks the content string after escaping it inside the request.
  if (new TextEncoder().encode(JSON.stringify(JSON.stringify(post))).length > wireLimit) return
  return post
}
