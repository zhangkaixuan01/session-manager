import type { IBufferCell, IDisposable, Terminal } from '@xterm/xterm'

/**
 * 中文输入法组合框 / 候选窗定位修正。
 *
 * xterm 把隐藏 textarea 与 `.composition-view` 放在「终端真实光标」处，系统 IME 候选窗也跟着它走。
 * Claude Code、Gemini CLI 这类 Ink TUI 会用 DECTCEM 隐藏真实光标，并在输入框里画一个反色「假光标」，
 * 真实光标则停在最后一次局部重绘的位置（如「Compacting…」转圈行），于是拼音和候选词叠到了上方。
 *
 * 仅在真实光标被隐藏时介入：在可视区自底向上寻找宽度为一格的反色单元（假光标），
 * 找不到再退回到 `❯ ` / `> ` / `› ` 提示行的内容末尾；仍找不到则保持 xterm 默认行为。
 * 普通 Shell（PSReadLine）与 Codex（ratatui 会显示真实光标）不受影响。
 */

export interface ImeAnchor {
  row: number
  column: number
}

/** 与 xterm IBuffer 对齐的最小只读接口，便于脱离 DOM 单测 */
export interface AnchorCell {
  isInverse(): number
  getWidth(): number
  getChars(): string
}
export interface AnchorLine {
  readonly length: number
  getCell(x: number, cell?: AnchorCell): AnchorCell | undefined
}
export interface AnchorBuffer {
  readonly baseY: number
  readonly viewportY: number
  getLine(y: number): AnchorLine | undefined
}

const PROMPT_MARKERS = new Set(['❯', '>', '›'])
const BOX_CHARS = new Set(['│', '┃', '║', '|'])

/** 在一行里找「恰好一格宽」的反色单元，返回最右侧那个的列号 */
function findFakeCursorColumn(line: AnchorLine, cols: number, scratch?: AnchorCell): number | null {
  const max = Math.min(line.length, cols)
  let found: number | null = null
  let runStart = -1
  let runCells = 0
  for (let x = 0; x <= max; x++) {
    const cell = x < max ? line.getCell(x, scratch) : undefined
    // 宽字符的后半格宽度为 0，归属前一个单元，不打断反色区间
    if (cell && cell.getWidth() === 0) continue
    const inverse = !!cell && cell.isInverse() !== 0
    if (inverse) {
      if (runStart < 0) {
        runStart = x
        runCells = 0
      }
      runCells++
      continue
    }
    if (runStart >= 0 && runCells === 1) found = runStart
    runStart = -1
    runCells = 0
  }
  return found
}

/** `❯ text` / `> text` / `│ > text`：返回提示内容末尾列；不是提示行返回 null */
function findPromptEndColumn(line: AnchorLine, cols: number, scratch?: AnchorCell): number | null {
  const max = Math.min(line.length, cols)
  let x = 0
  // 跳过行首空白与输入框边框
  while (x < max) {
    const ch = line.getCell(x, scratch)?.getChars() || ' '
    if (ch === ' ' || BOX_CHARS.has(ch)) x++
    else break
  }
  if (x >= max - 1) return null
  const marker = line.getCell(x, scratch)
  if (!marker || !PROMPT_MARKERS.has(marker.getChars())) return null
  const afterMarker = x + Math.max(marker.getWidth(), 1)
  const next = afterMarker < max ? line.getCell(afterMarker, scratch)?.getChars() || ' ' : ' '
  if (next !== ' ') return null
  const contentStart = afterMarker + 1
  let end = contentStart
  for (let c = max - 1; c >= contentStart; c--) {
    const cell = line.getCell(c, scratch)
    if (!cell || cell.getWidth() === 0) continue
    const ch = cell.getChars() || ' '
    if (ch === ' ' || BOX_CHARS.has(ch)) continue
    end = c + Math.max(cell.getWidth(), 1)
    break
  }
  return Math.min(end, cols - 1)
}

/** 纯函数：在当前可视区里为隐藏光标的 TUI 推断真实输入位置 */
export function resolveTuiImeAnchor(
  buffer: AnchorBuffer,
  rows: number,
  cols: number,
  scratch?: AnchorCell
): ImeAnchor | null {
  // 用户向上翻看历史时不介入
  if (buffer.viewportY !== buffer.baseY || rows <= 0 || cols <= 0) return null
  for (let row = rows - 1; row >= 0; row--) {
    const line = buffer.getLine(buffer.baseY + row)
    if (!line) continue
    const column = findFakeCursorColumn(line, cols, scratch)
    if (column !== null) return { row, column }
  }
  for (let row = rows - 1; row >= 0; row--) {
    const line = buffer.getLine(buffer.baseY + row)
    if (!line) continue
    const column = findPromptEndColumn(line, cols, scratch)
    if (column !== null) return { row, column }
  }
  return null
}

/** 挂到 xterm 实例上；返回清理函数。必须在 term.open() 之后调用 */
export function installImeAnchor(term: Terminal): () => void {
  const element = term.element
  const textarea = term.textarea
  const screen = element?.querySelector<HTMLElement>('.xterm-screen') ?? null
  const compositionView = element?.querySelector<HTMLElement>('.composition-view') ?? null
  if (!element || !textarea || !screen) return () => {}

  // xterm 公开 API 不暴露 DECTCEM，自行跟踪（处理器返回 false，不影响 xterm 自身处理）
  let cursorHidden = false
  const trackMode = (params: (number | number[])[], visible: boolean): boolean => {
    if (params.some((p) => p === 25)) cursorHidden = !visible
    return false
  }
  const subs: IDisposable[] = [
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (p) => trackMode(p, true)),
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (p) => trackMode(p, false)),
    // RIS（ESC c）与 DECSTR（CSI ! p）都会恢复光标可见
    term.parser.registerEscHandler({ final: 'c' }, () => {
      cursorHidden = false
      return false
    }),
    term.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      cursorHidden = false
      return false
    })
  ]

  let scratch: IBufferCell | undefined
  let composing = false
  let deferred: number | null = null
  let renderSub: IDisposable | null = null

  const setStyle = (el: HTMLElement, prop: 'left' | 'top', value: string) => {
    if (el.style[prop] !== value) el.style[prop] = value
  }

  const apply = (): boolean => {
    if (!cursorHidden || !textarea.isConnected) return false
    const cols = term.cols
    const rows = term.rows
    scratch ??= term.buffer.active.getNullCell()
    const anchor = resolveTuiImeAnchor(term.buffer.active, rows, cols, scratch)
    if (!anchor) return false
    // .xterm-screen 宽高恰为 cols × cellWidth / rows × cellHeight（CSS 像素）
    const cellWidth = screen.clientWidth / cols
    const cellHeight = screen.clientHeight / rows
    if (!(cellWidth > 0) || !(cellHeight > 0)) return false
    const top = `${anchor.row * cellHeight}px`
    const left = `${anchor.column * cellWidth}px`
    setStyle(textarea, 'top', top)
    setStyle(textarea, 'left', left)
    if (composing && compositionView) {
      setStyle(compositionView, 'top', top)
      setStyle(compositionView, 'left', left)
    }
    return true
  }

  /** xterm 会在 setTimeout(0) 里把位置重置回真实光标，排在它之后再修正一次 */
  const applySoon = () => {
    if (!apply()) return
    if (deferred !== null) window.clearTimeout(deferred)
    deferred = window.setTimeout(() => {
      deferred = null
      apply()
    }, 0)
  }

  const stopFollowing = () => {
    renderSub?.dispose()
    renderSub = null
    if (deferred !== null) {
      window.clearTimeout(deferred)
      deferred = null
    }
  }

  const onCompositionStart = () => {
    composing = true
    applySoon()
    // 组合期间 TUI 每次重绘（如转圈动画）都会被 xterm 拉回真实光标，跟随渲染持续修正
    renderSub ??= term.onRender(() => {
      if (composing) applySoon()
    })
  }
  const onCompositionUpdate = () => {
    if (composing) applySoon()
  }
  const onCompositionEnd = () => {
    composing = false
    stopFollowing()
  }
  // 输入法首个按键（keyCode 229）先于 compositionstart：提前把 textarea 挪到输入框，候选窗首帧即在正确位置
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.keyCode === 229 && !composing) apply()
  }

  textarea.addEventListener('keydown', onKeyDown, true)
  textarea.addEventListener('compositionstart', onCompositionStart)
  textarea.addEventListener('compositionupdate', onCompositionUpdate)
  textarea.addEventListener('compositionend', onCompositionEnd)

  return () => {
    textarea.removeEventListener('keydown', onKeyDown, true)
    textarea.removeEventListener('compositionstart', onCompositionStart)
    textarea.removeEventListener('compositionupdate', onCompositionUpdate)
    textarea.removeEventListener('compositionend', onCompositionEnd)
    stopFollowing()
    for (const s of subs) s.dispose()
  }
}
