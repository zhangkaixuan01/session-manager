import type { ILink, Terminal } from '@xterm/xterm'
import { api, isTauriRuntime } from '../api'
import { extractFileLinkCandidates } from './terminalFileCandidates'

export { extractFileLinkCandidates, type ExtractedPathCandidate } from './terminalFileCandidates'

interface CacheEntry {
  resolved: string | null
  expiresAt: number
}

const CACHE_TTL_MS = 5_000
const MAX_CACHE_ENTRIES = 128
const linkResolveCache = new Map<string, CacheEntry>()

async function resolveVerifiedPaths(
  cwd: string,
  pathParts: string[]
): Promise<Map<string, string | null>> {
  const now = Date.now()
  const result = new Map<string, string | null>()
  const missing: string[] = []

  for (const part of pathParts) {
    const key = `${cwd}\0${part}`
    const hit = linkResolveCache.get(key)
    if (hit && hit.expiresAt > now) {
      result.set(part, hit.resolved)
    } else if (!missing.includes(part)) {
      missing.push(part)
    }
  }

  if (missing.length > 0 && isTauriRuntime()) {
    try {
      const resolvedList = await api.resolveDocLinks(cwd, missing)
      const expiresAt = Date.now() + CACHE_TTL_MS
      if (linkResolveCache.size > MAX_CACHE_ENTRIES) {
        linkResolveCache.clear()
      }
      for (let i = 0; i < missing.length; i++) {
        const part = missing[i]!
        const val = resolvedList[i] ?? null
        linkResolveCache.set(`${cwd}\0${part}`, { resolved: val, expiresAt })
        result.set(part, val)
      }
    } catch {
      for (const part of missing) result.set(part, null)
    }
  }

  return result
}

interface CellCoord {
  /** 1-based xterm 列坐标 */
  x: number
  /** 1-based xterm 缓冲区行坐标 */
  y: number
  /** 单元格显示列宽（ASCII 为 1，中日韩宽字符/Emoji 为 2） */
  width: number
}

/**
 * 拼接当前悬停缓冲区行及其前后软折行（最多向上 2 行、向下 2 行），
 * 并建立「每个 UTF-16 字符偏移 → 精确终端网格坐标 (x, y)」映射，彻底消除中文宽字符后的下划线错位。
 */
function buildLogicalLineMap(
  term: Terminal,
  bufferLineNumber: number
): { text: string; coords: CellCoord[] } | null {
  const buf = term.buffer.active
  const targetZero = bufferLineNumber - 1
  if (targetZero < 0 || targetZero >= buf.length) return null

  let startZero = targetZero
  for (let step = 0; step < 2 && startZero > 0; step++) {
    const curr = buf.getLine(startZero)
    if (curr?.isWrapped) startZero -= 1
    else break
  }

  let endZero = targetZero
  for (let step = 0; step < 2 && endZero + 1 < buf.length; step++) {
    const next = buf.getLine(endZero + 1)
    if (next?.isWrapped) endZero += 1
    else break
  }

  const reusableCell = buf.getNullCell()
  let text = ''
  const coords: CellCoord[] = []

  for (let rowZero = startZero; rowZero <= endZero; rowZero++) {
    const line = buf.getLine(rowZero)
    if (!line) continue
    const rowOneBased = rowZero + 1
    let lineText = ''
    const lineCoords: CellCoord[] = []

    for (let col = 0; col < line.length; col++) {
      const cell = line.getCell(col, reusableCell)
      if (!cell) continue
      const w = cell.getWidth()
      if (w === 0) continue // 宽字符占用的右半格占位单元
      const chars = cell.getChars() || ' '
      for (let ci = 0; ci < chars.length; ci++) {
        lineText += chars[ci]
        lineCoords.push({ x: col + 1, y: rowOneBased, width: w })
      }
    }

    // 若非折行末尾，裁掉行尾空白填充，防止误拼接下一行（折行连接处需保留真实满行字符）
    if (rowZero === endZero) {
      const trimmedLen = lineText.replace(/\s+$/, '').length
      lineText = lineText.slice(0, trimmedLen)
      lineCoords.length = trimmedLen
    }

    text += lineText
    coords.push(...lineCoords)
  }

  return text ? { text, coords } : null
}

/**
 * 为终端注册本地文件路径 Ctrl+点击（macOS ⌘+点击）链接提供器。
 * 只有磁盘真实存在的纯文本文件才会出现下划线并响应 Ctrl+点击，普通左键点击完全不干扰选区。
 */
export function registerTerminalFileLinks(
  term: Terminal,
  options: {
    getCwd: () => string
    isMac: () => boolean
    onOpenDoc: (filePath: string, line?: number) => void
  }
): { dispose: () => void } {
  return term.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const logical = buildLogicalLineMap(term, bufferLineNumber)
      if (!logical) {
        callback(undefined)
        return
      }
      const candidates = extractFileLinkCandidates(logical.text)
      if (candidates.length === 0) {
        callback(undefined)
        return
      }

      // 仅保留与当前悬停物理行有交集的候选，避免折行段重复挂载
      const relevant = candidates.filter((c) => {
        const s = logical.coords[c.startIdx]
        const e = logical.coords[c.endIdx - 1]
        if (!s || !e) return false
        return s.y <= bufferLineNumber && e.y >= bufferLineNumber
      })
      if (relevant.length === 0) {
        callback(undefined)
        return
      }

      const cwd = options.getCwd()
      const uniqueParts = [...new Set(relevant.map((c) => c.pathPart))]

      void resolveVerifiedPaths(cwd, uniqueParts).then((verified) => {
        const links: ILink[] = []
        for (const item of relevant) {
          const fullPath = verified.get(item.pathPart)
          if (!fullPath) continue
          const startCoord = logical.coords[item.startIdx]
          const endCoord = logical.coords[item.endIdx - 1]
          if (!startCoord || !endCoord) continue

          links.push({
            text: logical.text.slice(item.startIdx, item.endIdx),
            range: {
              start: { x: startCoord.x, y: startCoord.y },
              end: {
                x: endCoord.x + Math.max(1, endCoord.width) - 1,
                y: endCoord.y
              }
            },
            decorations: {
              pointerCursor: true,
              underline: true
            },
            activate(event) {
              const modHeld = options.isMac() ? event.metaKey : event.ctrlKey
              if (!modHeld || cwd !== options.getCwd()) return
              options.onOpenDoc(fullPath, item.line)
            }
          })
        }
        callback(links.length > 0 ? links : undefined)
      })
    }
  })
}
