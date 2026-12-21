import type { ILink, Terminal } from '@xterm/xterm'
import { api, isTauriRuntime } from '../api'

export interface ExtractedPathCandidate {
  pathPart: string
  line?: number
  startIdx: number
  endIdx: number
}

const LEAD_PUNCT_RE = /^[\s"'`([{<«「『【（]+/
const TRAIL_PUNCT_RE = /[\s"'`)\]}>»」』】），。；：！？、,;.!?]+$/
const LINE_SUFFIX_RE = /^(.*?)(?::(\d{1,7})(?::\d{1,5})?|#L(\d{1,7})(?:-L?\d{1,7})?)$/i

function looksLikePlausibleFilePath(pathPart: string): boolean {
  if (!pathPart || pathPart.length < 2 || pathPart.length > 420) return false
  // 排除网页/协议链接与邮箱
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathPart) && !/^file:\/\/\//i.test(pathPart)) return false
  if (/^[^/\\]+@[^/\\]+\.[^/\\]+$/.test(pathPart)) return false
  // 排除纯版本号 / IP 地址 / 纯数字小数（如 v0.5.2、127.0.0.1、3.14s）
  if (/^v?\d+(?:\.\d+)+[a-z]{0,3}$/i.test(pathPart)) return false
  // 排除常见命令行短开关或 y/n
  if (/^(?:y\/n|yes\/no|true\/false|on\/off)$/i.test(pathPart)) return false
  if (pathPart.startsWith('-')) return false

  const hasSep = pathPart.includes('/') || pathPart.includes('\\')
  if (hasSep) {
    // 含路径分隔符时，至少有一段非空文件名且不能以分隔符结尾（目录不作为文档打开）
    if (pathPart.endsWith('/') || pathPart.endsWith('\\')) return false
    const base = pathPart.split(/[/\\]/).pop() ?? ''
    if (!base || base === '.' || base === '..') return false
    // 排除 MIME 类型 / 纯两段无扩展名的常规词（除非段名含点号或以 ./ ../ ~/ 盘符 / 开头）
    const explicitPrefix =
      /^(?:\.\.?[/\\]|~[/\\]|\/|[a-zA-Z]:[/\\]|file:\/\/\/)/.test(pathPart)
    if (!explicitPrefix && !base.includes('.')) return false
    return true
  }

  // 独立文件名（无目录分隔符）：必须具备明确的扩展名或标准无扩展文档名
  if (/^(?:dockerfile|makefile|justfile|procfile|license|readme)$/i.test(pathPart)) {
    return true
  }
  if (pathPart.startsWith('.env')) return true
  const dot = pathPart.lastIndexOf('.')
  if (dot <= 0 || dot === pathPart.length - 1) return false
  const ext = pathPart.slice(dot + 1)
  return /^[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(ext)
}

/**
 * 从单段终端逻辑行文本中提取疑似文件路径候选及 `:line` / `#L123` 行号。
 * 严格跳过 `http(s)://` 链接，最终再交由后端 `resolve_doc_links` 做真实磁盘文件校验，确保 0 误判。
 */
export function extractFileLinkCandidates(text: string): ExtractedPathCandidate[] {
  if (!text) return []
  const out: ExtractedPathCandidate[] = []
  const tokenRe = /\S+/g
  let m: RegExpExecArray | null

  while ((m = tokenRe.exec(text)) !== null) {
    const rawToken = m[0]
    if (/^https?:\/\//i.test(rawToken) || /^mailto:/i.test(rawToken)) continue

    const lead = LEAD_PUNCT_RE.exec(rawToken)?.[0].length ?? 0
    const afterLead = rawToken.slice(lead)
    const trail = TRAIL_PUNCT_RE.exec(afterLead)?.[0].length ?? 0
    const core = afterLead.slice(0, afterLead.length - trail)
    if (!core) continue

    const startIdx = m.index + lead
    const endIdx = startIdx + core.length

    let pathPart = core
    let line: number | undefined
    const lineMatch = LINE_SUFFIX_RE.exec(core)
    if (lineMatch && lineMatch[1]) {
      // 注意保留 Windows 盘符 `D:\foo`（避免把 `D:12` 误拆）
      const candidateStem = lineMatch[1]
      if (candidateStem.length >= 2 && !/^[a-zA-Z]$/.test(candidateStem)) {
        pathPart = candidateStem
        const rawLine = lineMatch[2] ?? lineMatch[3]
        if (rawLine) {
          const parsed = Number.parseInt(rawLine, 10)
          if (Number.isFinite(parsed) && parsed > 0) line = parsed
        }
      }
    }

    if (!looksLikePlausibleFilePath(pathPart)) continue
    out.push({ pathPart, line, startIdx, endIdx })
    if (out.length >= 20) break
  }

  return out
}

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
 * 为终端注册「零误判本地文件路径 Ctrl+点击（macOS ⌘+点击）」链接提供器：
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
              if (!modHeld) return
              options.onOpenDoc(fullPath, item.line)
            }
          })
        }
        callback(links.length > 0 ? links : undefined)
      })
    }
  })
}
