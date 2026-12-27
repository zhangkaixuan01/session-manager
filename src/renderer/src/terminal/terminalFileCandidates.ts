export interface ExtractedPathCandidate {
  pathPart: string
  line?: number
  startIdx: number
  endIdx: number
}

const LEAD_PUNCT_RE = /^[\s"'`([{<«「『【（]+/
const TRAIL_PUNCT_RE = /[\s"'`)\]}>»」』】），。；：！？、,;.!?]+$/
const LINE_SUFFIX_RE = /^(.*?)(?::(\d{1,7})(?::\d{1,5})?|#L(\d{1,7})(?:-L?\d{1,7})?)$/i
const EXTERNAL_SUFFIX_RE = /^(?::\d{1,7}(?::\d{1,5})?|#L\d{1,7}(?:-L?\d{1,7})?)/i
const QUOTES = new Map([
  ['"', '"'],
  ["'", "'"],
  ['\x60', '\x60'],
  ['“', '”'],
  ['‘', '’']
])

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
    const explicitPrefix = /^(?:\.\.?[/\\]|~[/\\]|\/|[a-zA-Z]:[/\\]|file:\/\/\/)/.test(pathPart)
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
 * 严格跳过 `http(s)://` 链接，最终再交由后端 `resolve_doc_links` 校验磁盘上是否存在对应文件。
 */
export function extractFileLinkCandidates(text: string): ExtractedPathCandidate[] {
  if (!text) return []
  const out: ExtractedPathCandidate[] = []
  const tokenRe = /\S+/g
  let m: RegExpExecArray | null

  while ((m = tokenRe.exec(text)) !== null) {
    const rawToken = m[0]
    if (/^https?:\/\//i.test(rawToken) || /^mailto:/i.test(rawToken)) continue

    const opening = /(?:^|[([{<«「『【（:：=,，])(["'\x60“‘])/.exec(rawToken)
    const closing = opening && QUOTES.get(opening[1]!)
    let core: string
    let startIdx: number
    let endIdx: number
    if (closing) {
      startIdx = m.index + opening.index + opening[0].length
      const end = text.indexOf(closing, startIdx)
      // A wrapped or incomplete path is ambiguous. Never retry just its last word.
      if (end < 0) break
      const suffix = EXTERNAL_SUFFIX_RE.exec(text.slice(end + 1))?.[0] ?? ''
      core = text.slice(startIdx, end) + suffix
      tokenRe.lastIndex = end + 1 + suffix.length
      endIdx = suffix ? tokenRe.lastIndex : end
      if (suffix) startIdx--
    } else {
      const lead = LEAD_PUNCT_RE.exec(rawToken)?.[0].length ?? 0
      const afterLead = rawToken.slice(lead)
      const trail = TRAIL_PUNCT_RE.exec(afterLead)?.[0].length ?? 0
      core = afterLead.slice(0, afterLead.length - trail)
      startIdx = m.index + lead
      endIdx = startIdx + core.length
    }
    if (!core) continue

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

    if (!looksLikePlausibleFilePath(pathPart.trim())) continue
    out.push({ pathPart, line, startIdx, endIdx })
    if (out.length >= 20) break
  }

  return out
}
