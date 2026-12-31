import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { api } from '../../api'
import { getWindowsPty, subscribeWindowsPty } from '../terminalRuntime'
import { installImeAnchor } from '../terminalImeAnchor'
import { registerTerminalFileLinks } from '../terminalFileLinks'
import type { LivePaneRef } from './paneTypes'
import { lightAgentPalette } from './terminalColors'

export const DARK_XTERM_THEME = {
  background: '#15161a',
  foreground: '#e7e9ef',
  cursor: '#ececef',
  cursorAccent: '#15161a',
  selectionBackground: 'rgba(130, 150, 190, 0.26)',
  black: '#181a20',
  red: '#f07178',
  green: '#3fb984',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#4fd6be',
  white: '#c8cad0',
  brightBlack: '#8c91a0',
  brightRed: '#ff8b92',
  brightGreen: '#5de4a8',
  brightYellow: '#f0c674',
  brightBlue: '#9abdf5',
  brightMagenta: '#c7a9ff',
  brightCyan: '#73daca',
  brightWhite: '#ffffff'
}

export const LIGHT_XTERM_THEME = {
  background: '#ffffff',
  foreground: '#18181b',
  cursor: '#18181b',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(24, 24, 27, 0.14)',
  black: '#18181b',
  red: '#be2e3b',
  green: '#0f766e',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#6d28d9',
  cyan: '#0e7490',
  white: '#52525b',
  brightBlack: '#71717a',
  brightRed: '#be2e3b',
  brightGreen: '#0d6b63',
  brightYellow: '#854d0e',
  brightBlue: '#1e40af',
  brightMagenta: '#5b21b6',
  brightCyan: '#0e7490',
  brightWhite: '#09090b'
}

const LIGHT_AGENT_THEME = { ...LIGHT_XTERM_THEME, extendedAnsi: lightAgentPalette }

export function terminalTheme(dark: boolean, agent: boolean) {
  return dark ? DARK_XTERM_THEME : agent ? LIGHT_AGENT_THEME : LIGHT_XTERM_THEME
}

const FONT_FAMILY =
  '"Cascadia Code", "JetBrains Mono", "Cascadia Mono", "SF Mono", Menlo, Monaco, "PingFang SC", "思源黑体", "Microsoft YaHei UI", "微软雅黑", Consolas, monospace'

// In a very small split the native CLI can stop drawing its editor entirely.
// Keep a scrollable grid inside the existing pane for remote-controlled TUIs.
// xterm and the PTY must always use the same dimensions.
class PaneFitAddon extends FitAddon {
  constructor(private minCols: number, private minRows: number) {
    super()
  }

  override proposeDimensions() {
    const size = super.proposeDimensions()
    if (!size) return undefined
    return { cols: Math.max(this.minCols, size.cols), rows: Math.max(this.minRows, size.rows) }
  }
}

export function mountXterm(
  container: HTMLDivElement,
  fontSize: number,
  useDarkSurface: boolean,
  latestRef: LivePaneRef,
  remoteEditor: boolean
) {
  const agent = latestRef.current.pane.launchKind !== 'shell'
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    cursorStyle: 'bar',
    cursorInactiveStyle: 'outline',
    customGlyphs: true,
    fontFamily: FONT_FAMILY,
    fontSize,
    fontWeight: '400',
    fontWeightBold: '600',
    lineHeight: 1.32,
    scrollback: 3500,
    macOptionIsMeta: true,
    theme: terminalTheme(useDarkSurface, agent),
    minimumContrastRatio: agent ? 5 : 1,
    windowsPty: getWindowsPty()
  })
  const unsubscribeWindowsPty = subscribeWindowsPty((next) => {
    term.options.windowsPty = next ?? {}
  })

  const fitAddon = remoteEditor
    ? new PaneFitAddon(latestRef.current.pane.launchKind === 'gemini' ? 42 : 30, 10)
    : new PaneFitAddon(10, 2)
  const searchAddon = new SearchAddon()
  const unicodeAddon = new Unicode11Addon()
  const linksAddon = new WebLinksAddon((event, uri) => {
    if ((latestRef.current.isMac ? event.metaKey : event.ctrlKey) && /^https?:\/\//i.test(uri)) {
      void api.openWebLink(uri).catch(() => {})
    }
  })

  term.loadAddon(fitAddon)
  term.loadAddon(searchAddon)
  term.loadAddon(unicodeAddon)
  term.loadAddon(linksAddon)
  term.unicode.activeVersion = '11'

  term.open(container)
  const disposeImeAnchor = installImeAnchor(term)
  const fileLinksSub = registerTerminalFileLinks(term, {
    getCwd: () => latestRef.current.pane.cwd,
    isMac: () => latestRef.current.isMac,
    onOpenDoc: (filePath, line) => {
      latestRef.current.onOpenDocPath?.(filePath, line)
    }
  })
  // 右键只用于打开菜单：不把右键按下 / 抬起交给 xterm 的鼠标上报。
  // 否则 ConPTY 开启鼠标模式时，右键事件会被 conhost 当作「快速编辑右键粘贴」处理。
  const blockRightButton = (ev: MouseEvent) => {
    if (ev.button === 2) ev.stopPropagation()
  }
  container.addEventListener('mousedown', blockRightButton, true)
  container.addEventListener('mouseup', blockRightButton, true)

  let webglAddon: WebglAddon | null = null
  let webglLossSub: { dispose: () => void } | null = null
  try {
    const addon = new WebglAddon()
    webglLossSub = addon.onContextLoss(() => {
      webglLossSub?.dispose()
      webglLossSub = null
      addon.dispose()
      if (webglAddon === addon) webglAddon = null
    })
    term.loadAddon(addon)
    webglAddon = addon
  } catch {
    // Fallback cleanly to built-in canvas renderer if WebGL2 is unavailable
  }
  return {
    term,
    fitAddon,
    searchAddon,
    detach() {
      disposeImeAnchor()
      fileLinksSub.dispose()
      container.removeEventListener('mousedown', blockRightButton, true)
      container.removeEventListener('mouseup', blockRightButton, true)
      unsubscribeWindowsPty()
    },
    dispose() {
      // 显式释放 WebGL2 硬件上下文与 4K 字形纹理图集显存，防止多次开关分屏后 GPU 显存滞留等待 GC
      webglLossSub?.dispose()
      webglLossSub = null
      if (webglAddon) {
        try {
          const canvases = container.querySelectorAll('canvas')
          for (const c of canvases) {
            const gl = c.getContext('webgl2')
            gl?.getExtension('WEBGL_lose_context')?.loseContext()
          }
        } catch {
          // ignore
        }
        try {
          webglAddon.dispose()
        } catch {
          // ignore
        }
        webglAddon = null
      }
      term.dispose()
      container.textContent = ''
    }
  }
}
