// A table requires a header, a matching divider and complete data rows.
// A shell pipeline or a line of prose containing "|" on its own stays literal.
type Table = { header: string[]; rows: string[][]; alignment: string[] }

function splitCells(line: string) {
  if (!line.includes('|') || /^(?: {4}|\t)/.test(line)) return
  const input = line.trim()
  const cells: string[] = []
  let cell = ''
  let ticks = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\\' && input[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '`') {
      let end = i + 1
      while (input[end] === '`') end++
      const marker = input.slice(i, end)
      if (!ticks) ticks = marker
      else if (ticks === marker) ticks = ''
      cell += marker
      i = end - 1
    } else if (ch === '|' && !ticks) {
      if (i > 0) cells.push(cell.trim())
      cell = ''
    } else {
      cell += ch
    }
  }
  if (ticks) return
  if (cell) cells.push(cell.trim())
  return cells.length >= 2 ? cells : undefined
}

export function tableAt(lines: string[], index: number): Table | undefined {
  const divider = lines[index + 1]
  if (!divider?.includes('|') || !/^[ \t:|-]+$/.test(divider)) return
  const alignment = splitCells(divider)
  if (!alignment?.every((col) => /^:?-+:?$/.test(col))) return
  const header = splitCells(lines[index])
  if (!header?.every(Boolean) || header.length !== alignment.length) return
  const rows: string[][] = []
  for (let i = index + 2; i < lines.length; i++) {
    const cells = splitCells(lines[i])
    if (!cells || cells.length !== header.length) break
    rows.push(cells)
  }
  return rows.length ? { header, rows, alignment } : undefined
}

// Approximate the width in half-width characters. Leave room for the bubble
// gutters, cell padding and a larger system font on a phone.
function width(text: string) {
  let units = 0
  for (const c of text) units += c.charCodeAt(0) < 128 ? 1 : 2
  return units
}

export function columnWidths(table: string[][]) {
  const widths = table[0].map(() => 0)
  for (const row of table) {
    row.forEach((value, i) => {
      widths[i] = Math.max(widths[i], width(value))
    })
  }
  return widths
}

// Keep the identifying field on its own line. Pack adjacent short values
// together, without assuming any particular language or column names.
export function fieldGroups(header: string[], widths: number[]) {
  const groups: number[][] = [[0]]
  let used = 0
  for (let i = 1; i < widths.length; i++) {
    const size = width(header[i]) + 2 + widths[i]
    if (!used || used + 3 + size > 32) {
      groups.push([i])
      used = size
    } else {
      groups[groups.length - 1].push(i)
      used += 3 + size
    }
  }
  return groups
}
