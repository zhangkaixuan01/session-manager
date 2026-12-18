import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import {
  ArrowRightLeft,
  Bell,
  ChevronDown,
  ChevronUp,
  Columns2,
  Eraser,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pencil,
  Rows2,
  Search,
  Sparkles,
  SquareTerminal,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PtyLaunchKind,
  SplitDirection,
  SplitDropZone,
  TerminalPaneModel
} from '@shared/types'
import { api } from '../api'
import { baseName, escapeShellPath, isImeComposing } from '../utils'
import { classifyTerminalTitle } from './agentStatus'

export interface PaneRect {
  left: number
  top: number
  width: number
  height: number
}

export interface TerminalPaneCardProps {
  pane: TerminalPaneModel
  rect: PaneRect | null
  visible: boolean
  isFocused: boolean
  isZoomed: boolean
  canZoom: boolean
  isFlashing: boolean
  focusSeq: number | null
  useDarkSurface: boolean
  isMac: boolean
  externalDropActive: boolean
  sessionDropZone: SplitDropZone | null
  allClaimedSessionIds: string[]
  onFocus: (paneId: string) => void
  onSplit: (
    targetPaneId: string,
    direction: SplitDirection,
    launchKind: PtyLaunchKind
  ) => void
  onToggleZoom: (paneId: string) => void
  onEqualize: () => void
  onCloseConfirmed: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null) => void
  onConvertCrossEngine: (pane: TerminalPaneModel, direction: SplitDirection) => void
  onSessionAutoDetected: (
    paneId: string,
    detected: { providerId: 'claude' | 'codex'; sessionId: string; sourcePath: string }
  ) => void
  onSpawnMeta: (paneId: string, meta: { cwd: string; shellLabel: string; cwdFallback: boolean }) => void
  onStatusChange: (
    paneId: string,
    status: PaneRuntimeStatus,
    detectedAgent?: PaneAgentKind | null
  ) => void
  onOpenQuickPalette: () => void
  onToggleSidebar: () => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
}

const DARK_XTERM_THEME = {
  background: '#0d0e11',
  foreground: '#dfe3ec',
  cursor: '#ececef',
  cursorAccent: '#0d0e11',
  selectionBackground: 'rgba(130, 150, 190, 0.26)',
  black: '#181a20',
  red: '#f07178',
  green: '#3fb984',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#4fd6be',
  white: '#c8cad0',
  brightBlack: '#5c6170',
  brightRed: '#ff8b92',
  brightGreen: '#5de4a8',
  brightYellow: '#f0c674',
  brightBlue: '#9abdf5',
  brightMagenta: '#c7a9ff',
  brightCyan: '#73daca',
  brightWhite: '#ffffff'
}

const LIGHT_XTERM_THEME = {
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

const FONT_FAMILY =
  '"Cascadia Code", "JetBrains Mono", "Cascadia Mono", "SF Mono", Menlo, Monaco, "PingFang SC", "思源黑体", "Microsoft YaHei UI", "微软雅黑", Consolas, monospace'

const pendingPtyKills = new Map<string, ReturnType<typeof setTimeout>>()

function accentForAgent(kind: TerminalPaneModel['agentKind']): {
  bar: string
  icon: string
} {
  if (kind === 'claude') {
    return {
      bar: 'bg-[#c66a4b]',
      icon: 'text-[#c66a4b]'
    }
  }
  if (kind === 'codex') {
    return {
      bar: 'bg-[#1d8f6e]',
      icon: 'text-[#1d8f6e]'
    }
  }
  return {
    bar: 'bg-[var(--sm-fg)]/60',
    icon: 'text-[var(--sm-muted)]'
  }
}

export const TerminalPaneCard = memo(function TerminalPaneCard({
  pane,
  rect,
  visible,
  isFocused,
  isZoomed,
  canZoom,
  isFlashing,
  focusSeq,
  useDarkSurface,
  isMac,
  externalDropActive,
  sessionDropZone,
  allClaimedSessionIds,
  onFocus,
  onSplit,
  onToggleZoom,
  onEqualize,
  onCloseConfirmed,
  onRenamePane,
  onConvertCrossEngine,
  onSessionAutoDetected,
  onSpawnMeta,
  onStatusChange,
  onOpenQuickPalette,
  onToggleSidebar,
  onToast
}: TerminalPaneCardProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)

  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const [busyCloseChildren, setBusyCloseChildren] = useState<string[] | null>(null)
  const moreBtnRef = useRef<HTMLDivElement | null>(null)
  const moreMenuElRef = useRef<HTMLDivElement | null>(null)
  const ctxMenuElRef = useRef<HTMLDivElement | null>(null)

  const hasValidRect = Boolean(rect && rect.width >= 20 && rect.height >= 20)
  const bootedLayoutRef = useRef(false)
  if (hasValidRect) {
    bootedLayoutRef.current = true
  }
  const canBoot = bootedLayoutRef.current

  // Stable refs for callbacks inside xterm event listeners
  const latestRef = useRef({
    pane,
    isMac,
    isFocused,
    visible,
    renaming,
    searchOpen,
    allClaimedSessionIds,
    onFocus,
    onSplit,
    onToggleZoom,
    onOpenQuickPalette,
    onToggleSidebar,
    onStatusChange,
    onSpawnMeta,
    onSessionAutoDetected,
    onToast
  })
  latestRef.current = {
    pane,
    isMac,
    isFocused,
    visible,
    renaming,
    searchOpen,
    allClaimedSessionIds,
    onFocus,
    onSplit,
    onToggleZoom,
    onOpenQuickPalette,
    onToggleSidebar,
    onStatusChange,
    onSpawnMeta,
    onSessionAutoDetected,
    onToast
  }

  const restoreTerminalFocus = useCallback(() => {
    requestAnimationFrame(() => {
      termRef.current?.focus()
    })
  }, [])

  const startInlineRename = useCallback(() => {
    setRenameDraft(latestRef.current.pane.customTitle ?? '')
    setRenaming(true)
    setCtxMenu(null)
    setMoreMenuPos(null)
  }, [])

  useEffect(() => {
    if (renaming) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus()
        renameInputRef.current?.select()
      })
    }
  }, [renaming])

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      })
    }
  }, [searchOpen])

  const handleSmartPaste = useCallback(async () => {
    const text = await api.readClipboardText()
    if (text) {
      termRef.current?.paste(text)
      return
    }
    try {
      const savedImg = await api.saveClipboardImage()
      if (savedImg) {
        const escaped = escapeShellPath(savedImg, latestRef.current.isMac)
        await api.ptyWrite(latestRef.current.pane.id, `${escaped} `)
        latestRef.current.onToast('info', '已将剪贴板截图保存并粘贴路径到终端')
      }
    } catch (err) {
      latestRef.current.onToast('error', `粘贴截图失败：${String(err)}`)
    }
  }, [])

  const handleCopySelection = useCallback(async (): Promise<boolean> => {
    const term = termRef.current
    if (!term || !term.hasSelection()) return false
    const selected = term.getSelection()
    if (!selected) return false
    await api.copyText(selected)
    term.clearSelection()
    return true
  }, [])

  // Mount xterm.js + spawn PTY once real slot dimensions are latched (re-runs only on pane.id / pane.incarnation)
  useEffect(() => {
    if (!canBoot) return
    const container = hostRef.current
    if (!container) return

    const pendingKill = pendingPtyKills.get(pane.id)
    if (pendingKill !== undefined) {
      clearTimeout(pendingKill)
      pendingPtyKills.delete(pane.id)
    }

    let disposed = false
    let spawned = false
    let oscOwnedStatus = false
    let outputIdleTimer: ReturnType<typeof setTimeout> | null = null
    let lastOutputAt = 0

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: 'bar',
      cursorInactiveStyle: 'outline',
      customGlyphs: true,
      fontFamily: FONT_FAMILY,
      fontSize: 13.5,
      fontWeight: '400',
      fontWeightBold: '600',
      lineHeight: 1.32,
      scrollback: 8000,
      macOptionIsMeta: true,
      theme: useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME
    })

    const fitAddon = new FitAddon()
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

    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        webgl.dispose()
      })
      term.loadAddon(webgl)
    } catch {
      // Fallback cleanly to built-in canvas renderer if WebGL2 is unavailable
    }

    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true
      const mac = latestRef.current.isMac
      const cmdOrCtrl = mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey

      if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyK') {
        ev.preventDefault()
        latestRef.current.onOpenQuickPalette()
        return false
      }
      if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyB') {
        ev.preventDefault()
        latestRef.current.onToggleSidebar()
        return false
      }
      if (cmdOrCtrl && !ev.shiftKey && !ev.altKey && ev.code === 'KeyF') {
        ev.preventDefault()
        setSearchOpen(true)
        return false
      }
      if (ev.key === 'F2' || (mac && ev.metaKey && ev.shiftKey && ev.code === 'KeyR')) {
        ev.preventDefault()
        startInlineRename()
        return false
      }
      // Split Right: Cmd+D on Mac, Alt+Shift+D or Ctrl+Shift+D on Windows
      if (
        (mac && ev.metaKey && !ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
        (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyD')
      ) {
        ev.preventDefault()
        latestRef.current.onSplit(latestRef.current.pane.id, 'horizontal', 'shell')
        return false
      }
      // Split Down: Cmd+Shift+D on Mac, Alt+Shift+E or Ctrl+Shift+E on Windows
      if (
        (mac && ev.metaKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyD') ||
        (!mac && (ev.altKey || ev.ctrlKey) && ev.shiftKey && ev.code === 'KeyE')
      ) {
        ev.preventDefault()
        latestRef.current.onSplit(latestRef.current.pane.id, 'vertical', 'shell')
        return false
      }
      // Maximize / Restore
      if (
        (mac && ev.metaKey && ev.shiftKey && ev.key === 'Enter') ||
        (!mac && ev.altKey && ev.shiftKey && ev.code === 'KeyZ')
      ) {
        ev.preventDefault()
        latestRef.current.onToggleZoom(latestRef.current.pane.id)
        return false
      }
      // Copy handling
      if (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyC') {
        if (term.hasSelection()) {
          ev.preventDefault()
          void handleCopySelection()
          return false
        }
        return true
      }
      if (!mac && ev.ctrlKey && !ev.altKey && ev.code === 'KeyC') {
        if (ev.shiftKey || term.hasSelection()) {
          ev.preventDefault()
          void handleCopySelection()
          return false
        }
        return true // Send \x03 SIGINT when nothing is selected
      }
      // Smart Paste (Text + Screenshot Image)
      if (
        (mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyV') ||
        (!mac && ev.ctrlKey && !ev.altKey && ev.code === 'KeyV')
      ) {
        ev.preventDefault()
        void handleSmartPaste()
        return false
      }
      return true
    })

    const dataSub = term.onData((input) => {
      if (!spawned || disposed) return
      void api.ptyWrite(pane.id, input).catch(() => {})
    })

    const titleSub = term.onTitleChange((oscTitle) => {
      if (disposed) return
      const { status, detectedAgent } = classifyTerminalTitle(oscTitle)
      if (status !== null) {
        oscOwnedStatus = true
        if (outputIdleTimer) {
          clearTimeout(outputIdleTimer)
          outputIdleTimer = null
        }
        latestRef.current.onStatusChange(pane.id, status, detectedAgent)
      } else if (detectedAgent) {
        latestRef.current.onStatusChange(pane.id, latestRef.current.pane.status, detectedAgent)
      }
    })

    const bootPty = () => {
      if (disposed || spawned) return
      try {
        fitAddon.fit()
      } catch {
        // Container may still be measuring; fallback dimensions apply
      }
      if (
        latestRef.current.isFocused &&
        latestRef.current.visible &&
        !latestRef.current.renaming &&
        !latestRef.current.searchOpen
      ) {
        term.focus()
      }
      const cols = Math.max(20, term.cols || 90)
      const rows = Math.max(6, term.rows || 26)
      spawned = true
      const currentPane = latestRef.current.pane
      void api
        .ptySpawn(
          {
            paneId: pane.id,
            cwd: currentPane.cwd || null,
            launchKind: currentPane.launchKind,
            resumeSessionId: currentPane.boundSessionId,
            worktreeName: currentPane.worktreeName,
            cols,
            rows
          },
          (ev) => {
            if (disposed) return
            if (ev.type === 'output') {
              lastOutputAt = Date.now()
              term.write(new Uint8Array(ev.data))
              // Output-burst fallback activity tracker when CLI does not emit OSC spinner titles
              if (!oscOwnedStatus && latestRef.current.pane.agentKind !== 'shell') {
                if (ev.data.length > 24) {
                  latestRef.current.onStatusChange(pane.id, 'working', null)
                }
                if (outputIdleTimer) clearTimeout(outputIdleTimer)
                outputIdleTimer = setTimeout(() => {
                  if (!disposed && !oscOwnedStatus) {
                    latestRef.current.onStatusChange(pane.id, 'idle', null)
                  }
                }, 2400)
              }
            } else if (ev.type === 'exit') {
              latestRef.current.onStatusChange(pane.id, 'exited', null)
              term.writeln('\r\n\x1b[90m[终端进程已结束]\x1b[0m')
            }
          }
        )
        .then((res) => {
          if (disposed) return
          latestRef.current.onSpawnMeta(pane.id, {
            cwd: res.effectiveCwd,
            shellLabel: res.shellLabel,
            cwdFallback: res.cwdFallback
          })
          // Sync post-mount fit if dimensions settled after first frame
          try {
            fitAddon.fit()
            void api.ptyResize(pane.id, term.cols, term.rows)
          } catch {
            // ignore
          }
          if (
            latestRef.current.isFocused &&
            latestRef.current.visible &&
            !latestRef.current.renaming &&
            !latestRef.current.searchOpen
          ) {
            term.focus()
          }
        })
        .catch((err) => {
          if (!disposed) {
            term.writeln(`\r\n\x1b[31m启动终端失败：${String(err)}\x1b[0m`)
          }
        })
    }

    const raf = requestAnimationFrame(bootPty)

    // Auto-detect newly started Claude / Codex sessionId in unbound panes (even if started later in an existing PowerShell pane)
    const detectTimer = setInterval(() => {
      if (disposed || !spawned) return
      const curr = latestRef.current.pane
      if (curr.boundSessionId || curr.status === 'exited') return
      if (Date.now() - lastOutputAt > 25_000 && Date.now() - curr.createdAt > 25_000) return
      void api
        .ptyDetectSession(pane.id, latestRef.current.allClaimedSessionIds)
        .then((found) => {
          if (!disposed && found) {
            latestRef.current.onSessionAutoDetected(pane.id, found)
          }
        })
        .catch(() => {})
    }, 3000)

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      clearInterval(detectTimer)
      if (outputIdleTimer) clearTimeout(outputIdleTimer)
      dataSub.dispose()
      titleSub.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
      term.dispose()
      if (spawned) {
        const killTimer = setTimeout(() => {
          pendingPtyKills.delete(pane.id)
          void api.ptyKill(pane.id).catch(() => {})
        }, 80)
        pendingPtyKills.set(pane.id, killTimer)
      }
    }
    // Note: useDarkSurface is synced dynamically in the separate effect below so theme changes never restart PTY!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canBoot, pane.id, pane.incarnation])

  // Dynamic xterm theme & typography sync without restarting terminal
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontFamily = FONT_FAMILY
    term.options.fontSize = 13.5
    term.options.lineHeight = 1.32
    term.options.theme = useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME
    term.clearTextureAtlas()
    try {
      fitRef.current?.fit()
    } catch {
      // ignore transient resize error
    }
  }, [useDarkSurface])

  // Refit xterm whenever bounding rect or visibility changes
  useEffect(() => {
    if (!visible || !rect || rect.width < 40 || rect.height < 40) return
    const id = requestAnimationFrame(() => {
      const fit = fitRef.current
      const term = termRef.current
      if (!fit || !term) return
      try {
        fit.fit()
        void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
      } catch {
        // ignore transient layout resize error
      }
    })
    return () => cancelAnimationFrame(id)
  }, [pane.id, rect?.width, rect?.height, visible])

  // Respond to explicit focus requests
  useEffect(() => {
    if (canBoot && hasValidRect && isFocused && visible && !renaming && !searchOpen) {
      requestAnimationFrame(() => {
        termRef.current?.focus()
      })
    }
  }, [canBoot, hasValidRect, isFocused, visible, focusSeq, renaming, searchOpen])

  // Dismiss portal menus on outside pointerdown or window resize
  useEffect(() => {
    if (!moreMenuPos && !ctxMenu) return
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null
      if (
        target &&
        (moreMenuElRef.current?.contains(target) ||
          ctxMenuElRef.current?.contains(target) ||
          moreBtnRef.current?.contains(target))
      ) {
        return
      }
      setMoreMenuPos(null)
      setCtxMenu(null)
    }
    const closeImmediate = () => {
      setMoreMenuPos(null)
      setCtxMenu(null)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', closeImmediate)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', closeImmediate)
    }
  }, [moreMenuPos, ctxMenu])

  const requestClosePane = useCallback(async () => {
    setCtxMenu(null)
    setMoreMenuPos(null)
    try {
      const info = await api.ptyInspect(pane.id)
      if (info.alive && info.hasRunningChildren) {
        setBusyCloseChildren(info.childNames)
        return
      }
    } catch {
      // fallback to immediate close if inspection unavailable
    }
    onCloseConfirmed(pane.id)
  }, [pane.id, onCloseConfirmed])

  const submitRename = useCallback(() => {
    setRenaming(false)
    const trimmed = renameDraft.trim()
    onRenamePane(pane, trimmed === '' ? null : trimmed)
    restoreTerminalFocus()
  }, [pane, renameDraft, onRenamePane, restoreTerminalFocus])

  const runSearch = useCallback((forward: boolean, query: string) => {
    const addon = searchRef.current
    if (!addon || !query) return
    if (forward) {
      addon.findNext(query, { incremental: true })
    } else {
      addon.findPrevious(query)
    }
  }, [])

  const accent = accentForAgent(pane.agentKind)
  const dirShort = pane.cwd ? baseName(pane.cwd) : '~'
  const mod = isMac ? '⌘' : 'Ctrl+'
  const canSessionForkOrConvert = Boolean(
    pane.boundSessionId && pane.boundProviderId && pane.boundSourcePath
  )
  const paneWidth = rect?.width ?? 0
  const showLeadIcon = paneWidth >= 135
  const showInlineClose = paneWidth >= 185
  const showRenameHint = paneWidth >= 235
  const showInlineSplitActions = paneWidth >= 295
  const showDirSuffix = paneWidth >= 345
  const moreMenuOpen = moreMenuPos !== null

  const toggleMoreMenu = (anchorEl: HTMLElement) => {
    setCtxMenu(null)
    setMoreMenuPos((curr) => {
      if (curr) return null
      const box = anchorEl.getBoundingClientRect()
      const menuW = 212
      const estH = showInlineSplitActions ? 210 : 300
      const x = Math.max(8, Math.min(box.right - menuW, window.innerWidth - menuW - 8))
      const y =
        box.bottom + 6 + estH > window.innerHeight
          ? Math.max(8, box.top - estH - 4)
          : box.bottom + 4
      return { x, y }
    })
  }

  return (
    <div
      data-pane-card-id={pane.id}
      onPointerDownCapture={(e) => {
        if (!isFocused) {
          onFocus(pane.id)
          return
        }
        const target = e.target as HTMLElement | null
        if (
          !renaming &&
          !searchOpen &&
          target &&
          !target.closest('button, input, textarea, a, [role="menu"]') &&
          !e.currentTarget.contains(document.activeElement)
        ) {
          requestAnimationFrame(() => {
            termRef.current?.focus()
          })
        }
      }}
      style={
        rect
          ? {
              left: `${rect.left}px`,
              top: `${rect.top}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              visibility: visible && hasValidRect ? 'visible' : 'hidden',
              pointerEvents: visible && hasValidRect ? 'auto' : 'none'
            }
          : {
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              visibility: 'hidden',
              pointerEvents: 'none'
            }
      }
      className={`group/pane absolute flex flex-col overflow-hidden bg-[var(--sm-surface)] text-[var(--sm-fg)] ${
        isFlashing
          ? 'ring-1 ring-inset ring-amber-500/70'
          : externalDropActive
            ? 'ring-1 ring-inset ring-[var(--sm-fg)]/40'
            : ''
      }`}
    >
      {/* 多分屏激活态顶部 2px 焦点指示线（单屏不画多余线条） */}
      {canZoom && isFocused && (
        <div className={`pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] ${accent.bar}`} />
      )}

      {/* 30px 高辨识度窗格任务标题栏（窄屏优先保护标题宽度，操作自动收纳进 ··· 且菜单全局浮层永不裁切） */}
      <div
        className={`relative flex h-[30px] shrink-0 select-none items-center gap-1.5 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)]/55 text-[12.5px] ${
          paneWidth < 180 ? 'px-2' : 'px-3'
        }`}
      >
        {/* 终端 / Agent 类型图标（超窄屏 <135px 自动让位给任务标题） */}
        {showLeadIcon && (
          <span
            className={`flex shrink-0 items-center ${
              pane.agentKind === 'shell'
                ? isFocused
                  ? 'text-[var(--sm-fg)]'
                  : 'text-[var(--sm-muted)]'
                : accent.icon
            } ${pane.status === 'working' ? 'animate-pulse' : ''}`}
            title={pane.cwd}
          >
            {pane.agentKind === 'claude' ? (
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.85} />
            ) : pane.agentKind === 'codex' ? (
              <TerminalIcon className="h-3.5 w-3.5" strokeWidth={1.85} />
            ) : (
              <SquareTerminal className="h-3.5 w-3.5" strokeWidth={1.85} />
            )}
          </span>
        )}

        {/* 会话命名区：始终占据最高优先级弹性宽度，确保窄分屏也能看清任务名 */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {renaming ? (
            <input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter' && !isImeComposing(e)) {
                  submitRename()
                } else if (e.key === 'Escape') {
                  setRenaming(false)
                  restoreTerminalFocus()
                }
              }}
              onBlur={submitRename}
              maxLength={160}
              placeholder="输入任务/会话名称…"
              className="h-[22px] w-full max-w-52 min-w-0 rounded border border-[var(--sm-border-strong)] bg-[var(--sm-surface)] px-1.5 text-xs font-medium text-[var(--sm-fg)] outline-none"
            />
          ) : pane.customTitle ? (
            <>
              <button
                type="button"
                onClick={startInlineRename}
                title={`${pane.customTitle} · ${pane.cwd}（点击修改名称 / F2）`}
                className={`min-w-0 truncate font-semibold tracking-[-0.01em] hover:underline ${
                  isFocused ? 'text-[var(--sm-fg)]' : 'text-[var(--sm-fg)]/88'
                }`}
              >
                {pane.customTitle}
              </button>
              {showDirSuffix && (
                <span
                  className="shrink-0 truncate font-mono text-[11px] text-[var(--sm-muted)]"
                  title={pane.cwd}
                >
                  · {dirShort}
                </span>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={startInlineRename}
              title={`目录：${pane.cwd}\n点击为该任务命名 (F2)`}
              className={`flex min-w-0 items-center gap-1.5 truncate transition-colors hover:text-[var(--sm-fg)] ${
                isFocused
                  ? 'font-semibold text-[var(--sm-fg)]'
                  : 'font-medium text-[var(--sm-fg-subtle)]'
              }`}
            >
              <span className="truncate">{dirShort}</span>
              {showRenameHint && (
                <span className="hidden shrink-0 items-center gap-0.5 text-[11px] font-normal text-[var(--sm-muted)] group-hover/pane:inline-flex">
                  <Pencil className="h-2.5 w-2.5" />
                  <span>命名</span>
                </span>
              )}
            </button>
          )}

          {/* 后台完成未读提醒胶囊 */}
          {pane.unreadDone && !isFocused && (
            <span
              title="后台任务已完成"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
            >
              <Bell className="h-2.5 w-2.5" />
              {paneWidth >= 240 && <span>已完成</span>}
            </span>
          )}
        </div>

        {/* 右侧工具组：窗格变窄时自动将拆分/放大/关闭逐级折叠进 ···，绝不挤压标题 */}
        <div
          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
            isFocused || moreMenuOpen
              ? 'opacity-100'
              : 'opacity-0 group-hover/pane:opacity-100'
          }`}
        >
          {showInlineSplitActions && (
            <>
              <PaneIconBtn
                dark={useDarkSurface}
                title={`向右拆分终端 (${isMac ? '⌘D' : 'Alt+Shift+D'})`}
                onClick={() => onSplit(pane.id, 'horizontal', 'shell')}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </PaneIconBtn>

              <PaneIconBtn
                dark={useDarkSurface}
                title={`向下拆分终端 (${isMac ? '⌘⇧D' : 'Alt+Shift+E'})`}
                onClick={() => onSplit(pane.id, 'vertical', 'shell')}
              >
                <Rows2 className="h-3.5 w-3.5" />
              </PaneIconBtn>

              {(canZoom || isZoomed) && (
                <PaneIconBtn
                  dark={useDarkSurface}
                  title={
                    isZoomed
                      ? `还原分屏网格 (${isMac ? '⌘⇧Enter' : 'Alt+Shift+Z'})`
                      : `临时最大化当前窗格 (${isMac ? '⌘⇧Enter' : 'Alt+Shift+Z'})`
                  }
                  onClick={() => onToggleZoom(pane.id)}
                >
                  {isZoomed ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                </PaneIconBtn>
              )}
            </>
          )}

          {/* 更多动作触发器（菜单通过 Portal 挂载到 body，突破窄窗格 overflow-hidden 限制） */}
          <div ref={moreBtnRef} onPointerDown={(e) => e.stopPropagation()}>
            <PaneIconBtn
              dark={useDarkSurface}
              title="更多终端与会话操作"
              onClick={() => {
                if (moreBtnRef.current) toggleMoreMenu(moreBtnRef.current)
              }}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </PaneIconBtn>
          </div>

          {showInlineClose && (
            <PaneIconBtn
              dark={useDarkSurface}
              danger
              title="关闭窗格"
              onClick={() => void requestClosePane()}
            >
              <X className="h-3.5 w-3.5" />
            </PaneIconBtn>
          )}
        </div>
      </div>

      {/* 智能防误关内联确认条（仅当检测到活跃子进程时出现，空闲终端 0 弹窗秒关） */}
      {busyCloseChildren !== null && (
        <div
          className={`flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
            useDarkSurface
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
              : 'border-amber-500/30 bg-amber-50 text-amber-900'
          }`}
        >
          <span className="truncate">
            正在运行 <strong className="font-mono">{busyCloseChildren.slice(0, 2).join(', ')}</strong>，确定终止并关闭？
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setBusyCloseChildren(null)
                restoreTerminalFocus()
              }}
              className="rounded px-2 py-0.5 text-xs opacity-75 hover:opacity-100"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                setBusyCloseChildren(null)
                onCloseConfirmed(pane.id)
              }}
              className="rounded bg-red-600 px-2.5 py-0.5 text-xs font-medium text-white hover:bg-red-500"
            >
              强制关闭
            </button>
          </div>
        </div>
      )}

      {/* 终端主体 + 浮层区 */}
      <div
        className="relative min-h-0 flex-1"
        onMouseDown={(e) => {
          if (!searchOpen && !ctxMenu && e.button === 0 && e.target === e.currentTarget) {
            e.preventDefault()
            termRef.current?.focus()
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          setMoreMenuPos(null)
          const menuW = 212
          const estH = 260
          setCtxMenu({
            x: Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8)),
            y: Math.max(8, Math.min(e.clientY, window.innerHeight - estH - 8))
          })
        }}
      >
        <div
          className="h-full w-full px-3 py-2"
          onMouseDown={(e) => {
            if (!searchOpen && !ctxMenu && e.button === 0 && e.target === e.currentTarget) {
              e.preventDefault()
              termRef.current?.focus()
            }
          }}
        >
          <div ref={hostRef} className="sm-xterm-host h-full w-full" />
        </div>

        {/* 迷你终端搜索框 (Ctrl+F / ⌘F) */}
        {searchOpen && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute top-2 right-2 left-2 z-20 ml-auto flex max-w-64 items-center gap-1 rounded-md border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)]/95 px-2 py-1 text-[var(--sm-fg)] shadow-lg backdrop-blur-xs"
          >
            <Search className="h-3.5 w-3.5 shrink-0 opacity-60" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                runSearch(true, e.target.value)
              }}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Enter') {
                  runSearch(!e.shiftKey, searchQuery)
                } else if (e.key === 'Escape') {
                  setSearchOpen(false)
                  restoreTerminalFocus()
                }
              }}
              placeholder="查找终端输出…"
              className="min-w-0 flex-1 bg-transparent text-xs outline-none"
            />
            <button
              type="button"
              title="上一个 (Shift+Enter)"
              onClick={() => runSearch(false, searchQuery)}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="下一个 (Enter)"
              onClick={() => runSearch(true, searchQuery)}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="关闭搜索 (Esc)"
              onClick={() => {
                setSearchOpen(false)
                restoreTerminalFocus()
              }}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 顶栏 ··· 菜单与右键菜单均通过 Portal 渲染在视口顶层，突破窄分屏 overflow-hidden 遮挡 */}
        {moreMenuPos &&
          createPortal(
            <div
              ref={moreMenuElRef}
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${moreMenuPos.x}px`, top: `${moreMenuPos.y}px` }}
              className="fixed z-50 w-[212px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
            >
              {/* 窄窗格自动收纳进来的拆分与最大化操作 */}
              {!showInlineSplitActions && (
                <>
                  <MenuRow
                    icon={<Columns2 className="h-3.5 w-3.5" />}
                    label="向右拆分终端"
                    shortcut={isMac ? '⌘D' : 'Alt+Shift+D'}
                    onClick={() => {
                      setMoreMenuPos(null)
                      onSplit(pane.id, 'horizontal', 'shell')
                    }}
                  />
                  <MenuRow
                    icon={<Rows2 className="h-3.5 w-3.5" />}
                    label="向下拆分终端"
                    shortcut={isMac ? '⌘⇧D' : 'Alt+Shift+E'}
                    onClick={() => {
                      setMoreMenuPos(null)
                      onSplit(pane.id, 'vertical', 'shell')
                    }}
                  />
                  {(canZoom || isZoomed) && (
                    <MenuRow
                      icon={
                        isZoomed ? (
                          <Minimize2 className="h-3.5 w-3.5" />
                        ) : (
                          <Maximize2 className="h-3.5 w-3.5" />
                        )
                      }
                      label={isZoomed ? '还原分屏网格' : '最大化当前窗格'}
                      onClick={() => {
                        setMoreMenuPos(null)
                        onToggleZoom(pane.id)
                      }}
                    />
                  )}
                  <div className="my-1 border-t border-[var(--sm-border)]" />
                </>
              )}

              <MenuRow
                icon={<Pencil className="h-3.5 w-3.5" />}
                label="重命名会话"
                shortcut="F2"
                onClick={startInlineRename}
              />
              {pane.customTitle && (
                <MenuRow
                  label="清除自定义名称"
                  onClick={() => {
                    setMoreMenuPos(null)
                    onRenamePane(pane, null)
                    restoreTerminalFocus()
                  }}
                />
              )}
              <MenuRow
                icon={<Search className="h-3.5 w-3.5" />}
                label="终端内搜索"
                shortcut={`${mod}F`}
                onClick={() => {
                  setMoreMenuPos(null)
                  setSearchOpen(true)
                }}
              />
              {canSessionForkOrConvert && (
                <>
                  <div className="my-1 border-t border-[var(--sm-border)]" />
                  <MenuRow
                    icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                    label={`转为 ${pane.boundProviderId === 'claude' ? 'Codex' : 'Claude'} 打开`}
                    onClick={() => {
                      setMoreMenuPos(null)
                      onConvertCrossEngine(pane, 'horizontal')
                    }}
                  />
                </>
              )}
              <div className="my-1 border-t border-[var(--sm-border)]" />
              {canZoom && (
                <MenuRow
                  label="均分所有窗格比例"
                  onClick={() => {
                    setMoreMenuPos(null)
                    onEqualize()
                    restoreTerminalFocus()
                  }}
                />
              )}
              <MenuRow
                icon={<Eraser className="h-3.5 w-3.5" />}
                label="清空终端屏幕"
                onClick={() => {
                  setMoreMenuPos(null)
                  termRef.current?.clear()
                  restoreTerminalFocus()
                }}
              />
              {!showInlineClose && (
                <>
                  <div className="my-1 border-t border-[var(--sm-border)]" />
                  <MenuRow
                    danger
                    icon={<X className="h-3.5 w-3.5" />}
                    label="关闭终端窗格"
                    onClick={() => void requestClosePane()}
                  />
                </>
              )}
            </div>,
            document.body
          )}

        {ctxMenu &&
          createPortal(
            <div
              ref={ctxMenuElRef}
              onPointerDown={(e) => e.stopPropagation()}
              style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
              className="fixed z-50 w-[212px] rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-surface-elevated)] py-1 text-xs text-[var(--sm-fg)] shadow-2xl"
            >
              <MenuRow
                label="复制选中内容"
                shortcut={`${mod}C`}
                onClick={() => {
                  setCtxMenu(null)
                  void handleCopySelection().finally(restoreTerminalFocus)
                }}
              />
              <MenuRow
                label="粘贴（支持剪贴板截图）"
                shortcut={`${mod}V`}
                onClick={() => {
                  setCtxMenu(null)
                  void handleSmartPaste().finally(restoreTerminalFocus)
                }}
              />
              <div className="my-1 border-t border-[var(--sm-border)]" />
              <MenuRow
                label="向右拆分终端"
                shortcut={isMac ? '⌘D' : 'Alt+Shift+D'}
                onClick={() => {
                  setCtxMenu(null)
                  onSplit(pane.id, 'horizontal', 'shell')
                }}
              />
              <MenuRow
                label="向下拆分终端"
                shortcut={isMac ? '⌘⇧D' : 'Alt+Shift+E'}
                onClick={() => {
                  setCtxMenu(null)
                  onSplit(pane.id, 'vertical', 'shell')
                }}
              />
              <MenuRow label="重命名此窗格会话" shortcut="F2" onClick={startInlineRename} />
              {canSessionForkOrConvert && (
                <>
                  <div className="my-1 border-t border-[var(--sm-border)]" />
                  <MenuRow
                    label={`转为 ${pane.boundProviderId === 'claude' ? 'Codex' : 'Claude'} 打开`}
                    onClick={() => {
                      setCtxMenu(null)
                      onConvertCrossEngine(pane, 'horizontal')
                    }}
                  />
                </>
              )}
              <div className="my-1 border-t border-[var(--sm-border)]" />
              <MenuRow
                label="清空屏幕"
                onClick={() => {
                  setCtxMenu(null)
                  termRef.current?.clear()
                  restoreTerminalFocus()
                }}
              />
              <MenuRow
                danger
                label="关闭终端窗格"
                onClick={() => void requestClosePane()}
              />
            </div>,
            document.body
          )}

        {/* 外部文件拖入视觉高亮遮罩 */}
        {externalDropActive && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-sky-500/10 backdrop-blur-[1px]">
            <div className="rounded-lg border border-sky-400/60 bg-[#12161f]/90 px-3 py-1.5 text-xs font-medium text-sky-200 shadow-lg">
              松手将文件路径插入终端
            </div>
          </div>
        )}

        {/* 左侧历史会话拖入分屏方位预览热区 */}
        {sessionDropZone && (
          <div className="pointer-events-none absolute inset-1.5 z-20">
            <div
              className={`absolute rounded-lg border-2 border-sky-400/80 bg-sky-500/20 transition-all duration-75 ${
                sessionDropZone === 'left'
                  ? 'inset-y-0 left-0 w-1/2'
                  : sessionDropZone === 'right'
                    ? 'inset-y-0 right-0 w-1/2'
                    : sessionDropZone === 'top'
                      ? 'inset-x-0 top-0 h-1/2'
                      : sessionDropZone === 'bottom'
                        ? 'inset-x-0 bottom-0 h-1/2'
                        : 'inset-0'
              }`}
            />
          </div>
        )}
      </div>
    </div>
  )
})

function PaneIconBtn({
  title,
  danger,
  onClick,
  children
}: {
  title: string
  dark?: boolean
  danger?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={`rounded p-1 transition-colors ${
        danger
          ? 'text-[var(--sm-muted)] hover:bg-red-500/12 hover:text-red-500'
          : 'text-[var(--sm-muted)] hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]'
      }`}
    >
      {children}
    </button>
  )
}

function MenuRow({
  icon,
  label,
  shortcut,
  danger,
  onClick
}: {
  icon?: React.ReactNode
  label: string
  shortcut?: string
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors ${
        danger
          ? 'text-red-500 hover:bg-red-500/15 dark:text-red-400'
          : 'hover:bg-[var(--sm-hover-strong)]'
      }`}
    >
      <span className="flex items-center gap-2 truncate">
        {icon && <span className="opacity-70">{icon}</span>}
        <span className="truncate">{label}</span>
      </span>
      {shortcut && <span className="shrink-0 font-mono text-[10px] opacity-50">{shortcut}</span>}
    </button>
  )
}
