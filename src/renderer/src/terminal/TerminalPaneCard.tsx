import { cleanDirectory, TITLE_LIMIT, titleBytes } from '../utils'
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
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Columns2,
  Eraser,
  GitBranch,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Rows2,
  Search,
  SquareTerminal,
  X
} from 'lucide-react'
import type {
  PaneAgentKind,
  PaneRuntimeStatus,
  PaneStatusSignal,
  ProviderAvailability,
  ProviderId,
  PtyLaunchKind,
  SplitDirection,
  SplitDropZone,
  TerminalPaneModel
} from '@shared/types'
import { api } from '../api'
import { ProviderLogo } from '../components/ProviderLogo'
import {
  baseName,
  conversionTargetsFor,
  formatPastedPath,
  isImeComposing,
  providerDotClass,
  providerLabel,
  providerShortLabel
} from '../utils'
import {
  appendVisibleOutputTail,
  classifyOsc9,
  classifyTerminalTitle,
  detectNeedsInputPrompt,
  isAutomaticTerminalReply,
  isPassiveMouseReport,
  isRightButtonMouseReport,
  isUserTurnSubmit,
  notificationNeedsInput,
  parseOsc777Notify,
  parseProgramStatus
} from './agentStatus'
import { getWindowsPty, registerPanePaster, subscribeWindowsPty } from './terminalRuntime'
import { installImeAnchor } from './terminalImeAnchor'
import { registerTerminalFileLinks } from './terminalFileLinks'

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
  hasScatteredProjects: boolean
  isFlashing: boolean
  focusSeq: number | null
  fontSize: number
  useDarkSurface: boolean
  isMac: boolean
  externalDropActive: boolean
  sessionDropZone: SplitDropZone | null
  dropIsSwap?: boolean
  isDraggingSelf?: boolean
  allClaimedSessionIds: string[]
  availability: ProviderAvailability
  onFocus: (paneId: string) => void
  onStartHeaderDrag?: (paneId: string, e: React.PointerEvent) => void
  onFocusDirection: (dir: 'left' | 'right' | 'up' | 'down') => void
  onJumpAttention: () => void
  onAdjustFontSize: (paneId: string, delta: number | 'reset') => void
  onRestartPane: (paneId: string) => void
  onCwdChanged: (paneId: string, nextCwd: string) => void
  onSplit: (targetPaneId: string, direction: SplitDirection, launchKind: PtyLaunchKind) => void
  onToggleZoom: (paneId: string) => void
  onEqualize: () => void
  onGroupByProject: () => void
  onCloseConfirmed: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null) => void
  onConvertCrossEngine: (
    pane: TerminalPaneModel,
    direction: SplitDirection,
    targetProvider: ProviderId
  ) => void
  onSessionAutoDetected: (
    paneId: string,
    detected: {
      incarnation: number
      providerId: ProviderId
      sessionId: string
      sourcePath: string
      title: string | null
    }
  ) => void
  onSpawnMeta: (
    paneId: string,
    meta: { cwd: string; shellLabel: string; cwdFallback: boolean }
  ) => void
  onStatusChange: (
    paneId: string,
    status: PaneRuntimeStatus,
    detectedAgent?: PaneAgentKind | null,
    needsInputHint?: boolean,
    signal?: PaneStatusSignal,
    turnSeq?: number
  ) => void
  onOpenQuickPalette: () => void
  onToggleSidebar: () => void
  onOpenDocPath?: (filePath: string, line?: number) => void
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

export const TerminalPaneCard = memo(function TerminalPaneCard({
  pane,
  rect,
  visible,
  isFocused,
  isZoomed,
  canZoom,
  hasScatteredProjects,
  isFlashing,
  focusSeq,
  fontSize,
  useDarkSurface,
  isMac,
  externalDropActive,
  sessionDropZone,
  dropIsSwap = false,
  isDraggingSelf = false,
  allClaimedSessionIds,
  availability,
  onFocus,
  onStartHeaderDrag,
  onFocusDirection,
  onJumpAttention,
  onAdjustFontSize,
  onRestartPane,
  onCwdChanged,
  onSplit,
  onToggleZoom,
  onEqualize,
  onGroupByProject,
  onCloseConfirmed,
  onRenamePane,
  onConvertCrossEngine,
  onSessionAutoDetected,
  onSpawnMeta,
  onStatusChange,
  onOpenQuickPalette,
  onToggleSidebar,
  onOpenDocPath,
  onToast
}: TerminalPaneCardProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const lastPtySizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 })
  const resizeThrottleRef = useRef<{
    lastFitAt: number
    timer: ReturnType<typeof setTimeout> | null
  }>({ lastFitAt: 0, timer: null })

  const [renaming, setRenaming] = useState(false)
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const gitRefreshRef = useRef<() => void>(() => {})
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const skipBlurSubmitRef = useRef(false)
  const suppressTitleClickUntilRef = useRef(0)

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
      setBusyCloseChildren([])
      return
    }
    onCloseConfirmed(pane.id)
  }, [pane.id, onCloseConfirmed])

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
    onFocusDirection,
    onJumpAttention,
    onAdjustFontSize,
    onRestartPane,
    onCwdChanged,
    requestClosePane,
    onSplit,
    onToggleZoom,
    onOpenQuickPalette,
    onToggleSidebar,
    onOpenDocPath,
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
    onFocusDirection,
    onJumpAttention,
    onAdjustFontSize,
    onRestartPane,
    onCwdChanged,
    requestClosePane,
    onSplit,
    onToggleZoom,
    onOpenQuickPalette,
    onToggleSidebar,
    onOpenDocPath,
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
    if (Date.now() < suppressTitleClickUntilRef.current) return
    skipBlurSubmitRef.current = false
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

  // 当前 Git 分支：纯读 .git/HEAD，目录变化时立即刷新，每次 Shell 提示符出现时去抖刷新（覆盖 git checkout）
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cwd = pane.cwd
    const fetchBranch = () => {
      if (!cwd) {
        setGitBranch(null)
        return
      }
      void api
        .resolveGitBranch(cwd)
        .then((branch) => {
          if (!cancelled) setGitBranch((prev) => (prev === branch ? prev : branch))
        })
        .catch(() => {})
    }
    fetchBranch()
    gitRefreshRef.current = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(fetchBranch, 600)
    }
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      gitRefreshRef.current = () => {}
    }
  }, [pane.cwd])

  const handleSmartPaste = useCallback(async () => {
    const text = await api.readClipboardText()
    if (text) {
      termRef.current?.paste(text)
      return
    }
    try {
      const savedImg = await api.saveClipboardImage()
      if (savedImg) {
        const formatted = formatPastedPath(savedImg, latestRef.current.isMac)
        // 走 xterm 括号粘贴：Claude Code / Codex 会把括号内的图片路径识别为 [Image #N] 附件
        if (termRef.current) {
          termRef.current.paste(formatted)
          termRef.current.paste(' ')
        } else {
          await api.ptyWrite(latestRef.current.pane.id, `${formatted} `)
        }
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
    let phase: 'starting' | 'running' | 'exited' | 'failed' = 'starting'
    let spawned = false
    let bindingEpoch = 0
    let detecting = false
    let oscOwnedStatus = false
    let outputIdleTimer: ReturnType<typeof setTimeout> | null = null
    let promptCheckTimer: ReturnType<typeof setTimeout> | null = null
    let titleRestTimer: ReturnType<typeof setTimeout> | null = null
    let macCwdTimer: ReturnType<typeof setTimeout> | null = null
    let bootTimer: ReturnType<typeof setTimeout> | null = null
    let raf = 0
    let writeFlushRaf: number | null = null
    let pendingWriteBuf = ''
    let lastActivityAt = Date.now()
    let lastUserInputAt = 0
    let lastUserKeyAt = 0
    let lastTurnArmedAt = 0
    let doneSettledAt = 0
    let turnSeq = 0
    let fallbackTurnArmed = false
    let atShellPrompt =
      latestRef.current.pane.agentKind === 'shell' && !latestRef.current.pane.boundSessionId
    let bootedAt = 0
    /**
     * CLI 通过 OSC 7501 直接报告状态时，标题动画与输出静默推断全部让位（不再设 90s 过期，
     * 防止 Codex 空闲 90s 后退回输出推断导致失焦/缩放重绘误报重复完成通知）。
     * 仅在 `clear`、外层 Shell 提示符（OSC 9;9 / OSC 7）、进程退出或其他引擎 OSC 标题接管时释放。
     */
    let programStatusOwned = false
    let programStatusAgent: PaneAgentKind | null = null
    const programStatusOwns = () => programStatusOwned
    const releaseProgramStatus = () => {
      programStatusOwned = false
      programStatusAgent = null
    }
    let recentOutputTail = ''
    const advanceTurn = (now = Date.now(), armFallback = false) => {
      turnSeq += 1
      lastTurnArmedAt = now
      doneSettledAt = 0
      recentOutputTail = ''
      if (promptCheckTimer) {
        clearTimeout(promptCheckTimer)
        promptCheckTimer = null
      }
      if (titleRestTimer) {
        clearTimeout(titleRestTimer)
        titleRestTimer = null
      }
      if (armFallback) fallbackTurnArmed = true
    }
    const maybeArmTurnOnProtocolWork = () => {
      const curr = latestRef.current.pane
      const settledAll =
        turnSeq === 0 ||
        (curr.settledDoneTurnSeq ?? 0) >= turnSeq ||
        (curr.settledNeedsInputTurnSeq ?? 0) >= turnSeq
      const now = Date.now()
      if (settledAll && lastUserKeyAt > lastTurnArmedAt && now - lastUserKeyAt < 4_000) {
        advanceTurn(now, false)
      }
    }
    lastPtySizeRef.current = { cols: 0, rows: 0 }

    const MAX_FRAME_WRITE_CHARS = 131_072 // 128K chars per 16ms frame keeps UI 60/120fps responsive under multi-MB floods
    // TUI（Claude / Gemini 等）每次按键会重绘整块输入区，回显常达数 KB；无排队时直接写入，省掉一帧等待。
    // xterm 自身的 WriteBuffer 会按时间片解析大块数据，只有排队时才走动画帧合并。
    const DIRECT_WRITE_MAX_CHARS = 32_768
    const flushPendingWrites = () => {
      writeFlushRaf = null
      if (disposed || !pendingWriteBuf) return
      if (pendingWriteBuf.length <= MAX_FRAME_WRITE_CHARS) {
        const chunk = pendingWriteBuf
        pendingWriteBuf = ''
        term.write(chunk)
      } else {
        const slice = pendingWriteBuf.slice(0, MAX_FRAME_WRITE_CHARS)
        pendingWriteBuf = pendingWriteBuf.slice(MAX_FRAME_WRITE_CHARS)
        term.write(slice)
        writeFlushRaf = requestAnimationFrame(flushPendingWrites)
      }
    }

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
      theme: useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME,
      windowsPty: getWindowsPty()
    })
    const unsubscribeWindowsPty = subscribeWindowsPty((next) => {
      term.options.windowsPty = next ?? {}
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

    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon
    const unregisterPaster = registerPanePaster(pane.id, (text) => term.paste(text))

    const syncLiveCwd = (rawDir: string) => {
      const cleaned = cleanDirectory(rawDir)
      if (!cleaned || cleaned === latestRef.current.pane.cwd) return
      void api.ptySyncCwd(pane.id, cleaned).catch(() => {})
      latestRef.current.onCwdChanged(pane.id, cleaned)
    }

    /** CLI 原生通知信号（OSC 9 / OSC 777 / BEL）→ 注意力雷达；纯 Shell 窗格与 OSC 7501 接管时忽略 */
    const handleNativeNotification = (message: string) => {
      const curr = latestRef.current.pane
      if (disposed || programStatusOwns() || atShellPrompt) return
      if (curr.agentKind === 'shell' && !curr.boundSessionId) return
      if (outputIdleTimer) {
        clearTimeout(outputIdleTimer)
        outputIdleTimer = null
      }
      const needsInput = notificationNeedsInput(message, recentOutputTail)
      if (!needsInput && turnSeq > 0 && doneSettledAt === 0) {
        doneSettledAt = Date.now()
      }
      latestRef.current.onStatusChange(
        pane.id,
        'idle',
        null,
        needsInput,
        needsInput ? undefined : 'done',
        turnSeq
      )
    }

    const handleOuterShellPrompt = (dir: string) => {
      syncLiveCwd(dir)
      const epoch = ++bindingEpoch
      const current = latestRef.current.pane
      if (current.agentKind === 'shell' && !current.boundSessionId) {
        resetShell()
        return
      }
      // An agent may publish its own OSC 7 cwd. It is still bound while its process is alive.
      void api
        .ptyInspect(pane.id)
        .then((info) => {
          if (!disposed && epoch === bindingEpoch && info.alive && !info.hasRunningChildren)
            resetShell()
        })
        .catch(() => {})
    }
    const resetShell = () => {
      releaseProgramStatus()
      oscOwnedStatus = false
      atShellPrompt = true
      fallbackTurnArmed = false
      if (outputIdleTimer) {
        clearTimeout(outputIdleTimer)
        outputIdleTimer = null
      }
      if (promptCheckTimer) {
        clearTimeout(promptCheckTimer)
        promptCheckTimer = null
      }
      if (titleRestTimer) {
        clearTimeout(titleRestTimer)
        titleRestTimer = null
      }
      bindingEpoch++
      const curr = latestRef.current.pane
      if (
        curr.status !== 'exited' &&
        (curr.agentKind !== 'shell' ||
          curr.boundSessionId ||
          curr.status === 'working' ||
          curr.attention)
      ) {
        latestRef.current.onStatusChange(pane.id, 'idle', null, false, 'shell', turnSeq)
      }
      gitRefreshRef.current()
    }

    // Windows Terminal OSC 9;9;<cwd> 实时目录跟踪；其余 OSC 9;<文本> 是 CLI 发出的桌面通知
    const osc9Sub = term.parser.registerOscHandler(9, (data) => {
      const parsed = classifyOsc9(data)
      if (!parsed) return false
      if (parsed.kind === 'cwd') {
        // 外层 Shell 提示符出现 → 前台 CLI 已退出，释放所有协议接管并复位运行态
        handleOuterShellPrompt(parsed.dir)
      } else if (parsed.kind === 'notify') {
        handleNativeNotification(parsed.message)
      }
      return true
    })

    // OSC 777;notify;<title>;<body>（rxvt / Ghostty 系桌面通知）
    const osc777Sub = term.parser.registerOscHandler(777, (data) => {
      const message = parseOsc777Notify(data)
      if (message === null) return false
      handleNativeNotification(message)
      return true
    })

    // OSC 7501 Program Status Protocol：Codex 0.163+ 等 CLI 直接报告自身状态。
    // 只被动解析，不回应 `?` 探针：回应后 Claude 会停止在标题里输出状态符号。
    const osc7501Sub = term.parser.registerOscHandler(7501, (data) => {
      const report = parseProgramStatus(data)
      if (!report) return true
      if (report.state === 'clear') {
        releaseProgramStatus()
        return true
      }
      programStatusOwned = true
      atShellPrompt = false
      if (report.agent) programStatusAgent = report.agent
      fallbackTurnArmed = false
      if (outputIdleTimer) {
        clearTimeout(outputIdleTimer)
        outputIdleTimer = null
      }
      if (promptCheckTimer) {
        clearTimeout(promptCheckTimer)
        promptCheckTimer = null
      }
      if (titleRestTimer) {
        clearTimeout(titleRestTimer)
        titleRestTimer = null
      }
      const agent = report.agent ?? null
      if (report.state === 'working') {
        maybeArmTurnOnProtocolWork()
        latestRef.current.onStatusChange(pane.id, 'working', agent, false, undefined, turnSeq)
      } else if (report.state === 'blocked') {
        latestRef.current.onStatusChange(pane.id, 'idle', agent, true, undefined, turnSeq)
      } else if (report.state === 'done' || report.state === 'error') {
        if (turnSeq > 0 && doneSettledAt === 0) doneSettledAt = Date.now()
        latestRef.current.onStatusChange(pane.id, 'idle', agent, false, report.state, turnSeq)
      } else {
        if (turnSeq > 0 && doneSettledAt === 0 && latestRef.current.pane.status === 'working') {
          doneSettledAt = Date.now()
        }
        latestRef.current.onStatusChange(pane.id, 'idle', agent, false, undefined, turnSeq)
      }
      return true
    })

    // BEL：CLI 等待审批或结束一轮时的响铃。启动 800ms 内、用户按键后 250ms 内的响铃
    // （退格到头、Tab 补全失败等本地 Shell 响铃）一律忽略。
    const bellSub = term.onBell(() => {
      const now = Date.now()
      if (!spawned || now - bootedAt < 800 || now - lastUserInputAt < 250) return
      handleNativeNotification('')
    })

    // Unix / macOS OSC 7;file://host/path 实时目录跟踪
    const osc7Sub = term.parser.registerOscHandler(7, (data) => {
      try {
        const u = new URL(data.trim())
        if (u.protocol === 'file:') {
          let p = decodeURIComponent(u.pathname)
          if (!latestRef.current.isMac && /^\/[a-zA-Z]:/.test(p)) {
            p = p.slice(1).replace(/\//g, '\\')
          }
          if (p) {
            handleOuterShellPrompt(p)
          }
          return true
        }
      } catch {
        // ignore malformed OSC 7
      }
      return false
    })

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true
      const mac = latestRef.current.isMac
      const cmdOrCtrl = mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey

      // 已退出的终端按 Enter 原地复活重启，无需关窗格重建
      if (
        latestRef.current.pane.status === 'exited' &&
        ev.key === 'Enter' &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        !ev.shiftKey
      ) {
        ev.preventDefault()
        latestRef.current.onRestartPane(pane.id)
        return false
      }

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
      // 恢复刚关闭的窗格 / 开关左侧离线文档栏：交给窗口级快捷键处理，不写入 PTY
      if (cmdOrCtrl && ev.shiftKey && !ev.altKey && (ev.code === 'KeyT' || ev.code === 'KeyB')) {
        return false
      }
      // 关闭当前窗格：Windows Ctrl+Shift+W / macOS Cmd+W
      if (
        (mac && ev.metaKey && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && ev.code === 'KeyW') ||
        (!mac && ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyW')
      ) {
        ev.preventDefault()
        void latestRef.current.requestClosePane()
        return false
      }
      // 纯键盘方向切换相邻分屏焦点：Alt + 方向键（macOS 同时兼容 Cmd+Option+方向键）
      if (
        ev.altKey &&
        !ev.ctrlKey &&
        !ev.shiftKey &&
        (!ev.metaKey || mac) &&
        (ev.key === 'ArrowLeft' ||
          ev.key === 'ArrowRight' ||
          ev.key === 'ArrowUp' ||
          ev.key === 'ArrowDown')
      ) {
        ev.preventDefault()
        const dirMap = {
          ArrowLeft: 'left',
          ArrowRight: 'right',
          ArrowUp: 'up',
          ArrowDown: 'down'
        } as const
        latestRef.current.onFocusDirection(dirMap[ev.key])
        return false
      }
      // 一键跳转到待确认 / 已完成的后台窗格：Alt+U（macOS Cmd+Shift+U 或 Option+U）
      if (
        (!mac && ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyU') ||
        (mac && ((ev.metaKey && ev.shiftKey) || (ev.altKey && !ev.metaKey)) && ev.code === 'KeyU')
      ) {
        ev.preventDefault()
        latestRef.current.onJumpAttention()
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
      if (phase !== 'running' || disposed) return
      // 兜底：丢弃仍可能漏过来的右键鼠标上报（右键只用于菜单，不写入 PTY）
      if (isRightButtonMouseReport(input)) return
      const activeUserAction = !isAutomaticTerminalReply(input) && !isPassiveMouseReport(input)
      if (activeUserAction) {
        const now = Date.now()
        lastActivityAt = now
        lastUserInputAt = now
        lastUserKeyAt = now
        const curr = latestRef.current.pane
        const wasNeedsInput =
          curr.attention === 'needs-input' ||
          (turnSeq > 0 && (curr.settledNeedsInputTurnSeq ?? 0) >= turnSeq)
        let submitted = false
        if (isUserTurnSubmit(input, wasNeedsInput)) {
          if (atShellPrompt) {
            // 外层 Shell 提示符下的首条回车（无论是普通 Shell 命令还是启动 claude/codex 交互界面）不记作一轮 Agent 任务
            atShellPrompt = false
          } else {
            advanceTurn(now, true)
            submitted = true
          }
        }
        if (curr.attention || curr.unreadDone || submitted) {
          latestRef.current.onStatusChange(
            pane.id,
            curr.status,
            null,
            false,
            curr.attention || curr.unreadDone ? 'ack' : undefined,
            turnSeq
          )
        }
      }
      void api.ptyWrite(pane.id, input).catch((err) => {
        if (!disposed) latestRef.current.onToast('error', String(err))
      })
      if (
        latestRef.current.isMac &&
        latestRef.current.pane.agentKind === 'shell' &&
        (input.includes('\r') || input.includes('\n'))
      ) {
        if (macCwdTimer) clearTimeout(macCwdTimer)
        macCwdTimer = setTimeout(() => {
          macCwdTimer = null
          if (disposed) return
          void api
            .ptyPollCwd(pane.id)
            .then((liveDir) => {
              if (!disposed && liveDir) syncLiveCwd(liveDir)
            })
            .catch(() => {})
        }, 120)
      }
    })

    const titleSub = term.onTitleChange((oscTitle) => {
      if (disposed) return
      const { status, detectedAgent, forceNeedsInput } = classifyTerminalTitle(oscTitle)
      if (
        programStatusOwned &&
        status !== null &&
        detectedAgent &&
        programStatusAgent &&
        detectedAgent !== programStatusAgent
      ) {
        releaseProgramStatus()
      }
      if (status !== null && !programStatusOwns()) {
        oscOwnedStatus = true
        atShellPrompt = false
        fallbackTurnArmed = false
        if (outputIdleTimer) {
          clearTimeout(outputIdleTimer)
          outputIdleTimer = null
        }
        if (titleRestTimer) {
          clearTimeout(titleRestTimer)
          titleRestTimer = null
        }
        if (status === 'working') {
          maybeArmTurnOnProtocolWork()
          latestRef.current.onStatusChange(
            pane.id,
            'working',
            detectedAgent,
            false,
            undefined,
            turnSeq
          )
        } else {
          const needsInput = Boolean(forceNeedsInput) || detectNeedsInputPrompt(recentOutputTail)
          if (
            !needsInput &&
            turnSeq > 0 &&
            doneSettledAt === 0 &&
            latestRef.current.pane.status === 'working'
          ) {
            doneSettledAt = Date.now()
          }
          latestRef.current.onStatusChange(
            pane.id,
            'idle',
            detectedAgent,
            needsInput,
            undefined,
            turnSeq
          )
        }
      } else {
        if (detectedAgent) {
          latestRef.current.onStatusChange(
            pane.id,
            latestRef.current.pane.status,
            detectedAgent,
            false,
            undefined,
            turnSeq
          )
        }
        // Codex 等在转圈结束后会把标题恢复成纯目录名或 `Codex`（无 ✳/◇ 空闲符号）：
        // 若 1.5s 内未收到下一帧 80ms 转圈标题，则确认本轮已结束并结算为空闲。
        if (
          oscOwnedStatus &&
          !programStatusOwns() &&
          !atShellPrompt &&
          latestRef.current.pane.status === 'working'
        ) {
          if (titleRestTimer) clearTimeout(titleRestTimer)
          titleRestTimer = setTimeout(() => {
            titleRestTimer = null
            if (
              disposed ||
              programStatusOwns() ||
              atShellPrompt ||
              latestRef.current.pane.status !== 'working'
            ) {
              return
            }
            const needsInput = detectNeedsInputPrompt(recentOutputTail)
            if (!needsInput && turnSeq > 0 && doneSettledAt === 0) {
              doneSettledAt = Date.now()
            }
            latestRef.current.onStatusChange(pane.id, 'idle', null, needsInput, undefined, turnSeq)
          }, 1500)
        }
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
      lastPtySizeRef.current = { cols, rows }
      spawned = true
      bootedAt = Date.now()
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
            if (disposed || phase === 'exited') return
            if (ev.type === 'output') {
              lastActivityAt = Date.now()
              const chunkStr = ev.text
              if (!chunkStr) return
              // 快慢分流：按键回显 / TUI 局部重绘（无排队且 ≤32K）0ms 直写；海量日志流按动画帧合并节流防主线程卡顿
              if (
                writeFlushRaf === null &&
                pendingWriteBuf.length === 0 &&
                chunkStr.length <= DIRECT_WRITE_MAX_CHARS
              ) {
                term.write(chunkStr)
              } else {
                pendingWriteBuf += chunkStr
                if (writeFlushRaf === null) {
                  writeFlushRaf = requestAnimationFrame(flushPendingWrites)
                }
              }
              recentOutputTail = appendVisibleOutputTail(recentOutputTail, chunkStr)

              const currPane = latestRef.current.pane
              // 交互式权限询问雷达：仅在当前轮次仍在进行（或刚结束 2s 内）且尚未触发过待确认时检测，避免空闲重绘反复运行
              if (promptCheckTimer) clearTimeout(promptCheckTimer)
              const withinTurnWindow =
                turnSeq > 0 &&
                (currPane.settledNeedsInputTurnSeq ?? 0) < turnSeq &&
                ((currPane.settledDoneTurnSeq ?? 0) < turnSeq ||
                  (doneSettledAt > 0 && Date.now() - doneSettledAt <= 2_000))
              if (
                currPane.agentKind !== 'shell' &&
                !programStatusOwns() &&
                !atShellPrompt &&
                withinTurnWindow
              ) {
                promptCheckTimer = setTimeout(() => {
                  if (!disposed && !atShellPrompt && detectNeedsInputPrompt(recentOutputTail)) {
                    latestRef.current.onStatusChange(
                      pane.id,
                      latestRef.current.pane.status,
                      null,
                      true,
                      undefined,
                      turnSeq
                    )
                  }
                }, 900)
              }

              // 输出突增回退追踪（仅当 CLI 无 OSC 7501 / 标题动画，且用户确已回车提交新一轮任务时生效；失焦/缩放 TUI 重绘不误触发）
              if (
                !oscOwnedStatus &&
                !programStatusOwns() &&
                !atShellPrompt &&
                currPane.agentKind !== 'shell' &&
                fallbackTurnArmed
              ) {
                if (chunkStr.length > 20) {
                  latestRef.current.onStatusChange(
                    pane.id,
                    'working',
                    null,
                    false,
                    undefined,
                    turnSeq
                  )
                }
                if (outputIdleTimer) clearTimeout(outputIdleTimer)
                outputIdleTimer = setTimeout(() => {
                  if (!disposed && !oscOwnedStatus && !programStatusOwns()) {
                    fallbackTurnArmed = false
                    const needsInput = detectNeedsInputPrompt(recentOutputTail)
                    if (!needsInput && turnSeq > 0 && doneSettledAt === 0) {
                      doneSettledAt = Date.now()
                    }
                    latestRef.current.onStatusChange(
                      pane.id,
                      'idle',
                      null,
                      needsInput,
                      undefined,
                      turnSeq
                    )
                  }
                }, 2200)
              }
            } else if (ev.type === 'exit') {
              releaseProgramStatus()
              fallbackTurnArmed = false
              if (writeFlushRaf !== null) {
                cancelAnimationFrame(writeFlushRaf)
                writeFlushRaf = null
              }
              if (pendingWriteBuf) {
                term.write(pendingWriteBuf)
                pendingWriteBuf = ''
              }
              phase = 'exited'
              bindingEpoch++
              latestRef.current.onStatusChange(pane.id, 'exited', null, false, undefined, turnSeq)
              term.writeln('\r\n\x1b[90m[终端进程已结束 — 按 Enter 键可原地重新启动]\x1b[0m')
            }
          }
        )
        .then((res) => {
          if (disposed || phase !== 'starting') return
          phase = 'running'
          latestRef.current.onSpawnMeta(pane.id, {
            cwd: res.effectiveCwd,
            shellLabel: res.shellLabel,
            cwdFallback: res.cwdFallback
          })
          // Sync post-mount fit if dimensions settled after first frame
          try {
            fitAddon.fit()
            if (
              term.cols !== lastPtySizeRef.current.cols ||
              term.rows !== lastPtySizeRef.current.rows
            ) {
              lastPtySizeRef.current = { cols: term.cols, rows: term.rows }
              void api.ptyResize(pane.id, term.cols, term.rows)
            }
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
            phase = 'failed'
            latestRef.current.onStatusChange(pane.id, 'exited', null, false, undefined, turnSeq)
            if (latestRef.current.isFocused) term.focus()
            term.writeln(`\r\n\x1b[31m启动终端失败：${String(err)}\x1b[0m`)
          }
        })
    }

    const bootDelay =
      !latestRef.current.isFocused && (pane.bootDelayMs ?? 0) > 0 ? (pane.bootDelayMs ?? 0) : 0
    if (bootDelay > 0) {
      bootTimer = setTimeout(() => {
        bootTimer = null
        raf = requestAnimationFrame(bootPty)
      }, bootDelay)
    } else {
      raf = requestAnimationFrame(bootPty)
    }

    // Auto-detect newly started Claude / Codex sessionId in unbound panes
    const detectTimer = setInterval(() => {
      if (disposed || phase !== 'running' || detecting) return
      if (typeof document !== 'undefined' && document.hidden) return
      const curr = latestRef.current.pane
      if (curr.status === 'exited' || curr.boundSessionId) return
      if (Date.now() - lastActivityAt > 18_000 && Date.now() - curr.createdAt > 18_000) return

      detecting = true
      const epoch = bindingEpoch
      void api
        .ptyDetectSession(pane.id, latestRef.current.allClaimedSessionIds)
        .then((found) => {
          if (!disposed && epoch === bindingEpoch && found) {
            const live = latestRef.current.pane
            if (live.agentKind !== 'shell' && live.agentKind !== found.providerId) return
            latestRef.current.onSessionAutoDetected(pane.id, {
              ...found,
              incarnation: pane.incarnation
            })
          }
        })
        .catch(() => {})
        .finally(() => {
          detecting = false
        })
    }, 3000)

    return () => {
      disposed = true
      if (bootTimer) clearTimeout(bootTimer)
      if (raf) cancelAnimationFrame(raf)
      if (macCwdTimer) clearTimeout(macCwdTimer)
      if (writeFlushRaf !== null) cancelAnimationFrame(writeFlushRaf)
      pendingWriteBuf = ''
      if (resizeThrottleRef.current.timer) {
        clearTimeout(resizeThrottleRef.current.timer)
        resizeThrottleRef.current.timer = null
      }
      clearInterval(detectTimer)
      disposeImeAnchor()
      fileLinksSub.dispose()
      container.removeEventListener('mousedown', blockRightButton, true)
      container.removeEventListener('mouseup', blockRightButton, true)
      unsubscribeWindowsPty()
      unregisterPaster()
      if (outputIdleTimer) clearTimeout(outputIdleTimer)
      if (promptCheckTimer) clearTimeout(promptCheckTimer)
      if (titleRestTimer) clearTimeout(titleRestTimer)
      osc9Sub.dispose()
      osc7Sub.dispose()
      osc777Sub.dispose()
      osc7501Sub.dispose()
      bellSub.dispose()
      dataSub.dispose()
      titleSub.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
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

  // Ctrl + 鼠标滚轮（macOS 同时支持 ⌘ + 滚轮）无级平滑调节终端字号，同时拦截 WebView 整页缩放与 xterm 误滚屏
  useEffect(() => {
    const cardEl = cardRef.current
    if (!cardEl) return
    let wheelAccum = 0
    const onWheel = (ev: WheelEvent) => {
      const mac = latestRef.current.isMac
      if (!(ev.ctrlKey || (mac && ev.metaKey))) {
        wheelAccum = 0
        return
      }
      ev.preventDefault()
      ev.stopPropagation()
      if (!latestRef.current.isFocused) {
        latestRef.current.onFocus(pane.id)
      }
      if (ev.deltaY === 0) return
      if (Math.abs(ev.deltaY) >= 40) {
        wheelAccum = 0
        latestRef.current.onAdjustFontSize(pane.id, ev.deltaY < 0 ? 1 : -1)
      } else {
        wheelAccum += ev.deltaY
        if (Math.abs(wheelAccum) >= 45) {
          const step = wheelAccum < 0 ? 1 : -1
          wheelAccum = 0
          latestRef.current.onAdjustFontSize(pane.id, step)
        }
      }
    }
    cardEl.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => cardEl.removeEventListener('wheel', onWheel, { capture: true })
  }, [])

  // Dynamic xterm theme & fontSize sync without restarting terminal
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontFamily = FONT_FAMILY
    term.options.fontSize = fontSize
    term.options.lineHeight = 1.32
    term.options.theme = useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME
    term.clearTextureAtlas()
    try {
      fitRef.current?.fit()
      if (term.cols !== lastPtySizeRef.current.cols || term.rows !== lastPtySizeRef.current.rows) {
        lastPtySizeRef.current = { cols: term.cols, rows: term.rows }
        void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
      }
    } catch {
      // ignore transient resize error
    }
  }, [pane.id, useDarkSurface, fontSize])

  // Refit xterm whenever bounding rect or visibility changes (32ms throttled during continuous splitter drag; deduplicated cols/rows)
  useEffect(() => {
    if (!visible) {
      termRef.current?.clearTextureAtlas()
      return
    }
    if (!rect || rect.width < 40 || rect.height < 40) return

    const applyFit = () => {
      resizeThrottleRef.current.lastFitAt = performance.now()
      const fit = fitRef.current
      const term = termRef.current
      if (!fit || !term) return
      try {
        fit.fit()
        if (
          term.cols !== lastPtySizeRef.current.cols ||
          term.rows !== lastPtySizeRef.current.rows
        ) {
          lastPtySizeRef.current = { cols: term.cols, rows: term.rows }
          void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
        }
      } catch {
        // ignore transient layout resize error
      }
    }

    const elapsed = performance.now() - resizeThrottleRef.current.lastFitAt
    if (elapsed >= 32) {
      const id = requestAnimationFrame(applyFit)
      return () => cancelAnimationFrame(id)
    }
    if (resizeThrottleRef.current.timer) {
      clearTimeout(resizeThrottleRef.current.timer)
    }
    resizeThrottleRef.current.timer = setTimeout(
      () => {
        resizeThrottleRef.current.timer = null
        applyFit()
      },
      Math.max(8, 32 - elapsed)
    )
    return () => {
      if (resizeThrottleRef.current.timer) {
        clearTimeout(resizeThrottleRef.current.timer)
        resizeThrottleRef.current.timer = null
      }
    }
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

  const submitRename = useCallback(() => {
    const trimmed = renameDraft.trim()
    if (titleBytes(trimmed) > TITLE_LIMIT) {
      latestRef.current.onToast('error', '标题超过 512 字节，请缩短后再保存')
      return
    }
    setRenaming(false)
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

  const accentBar =
    pane.agentKind === 'shell' ? 'bg-[var(--sm-fg)]/60' : providerDotClass(pane.agentKind)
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
      const convertRowCount =
        canSessionForkOrConvert && pane.boundProviderId
          ? conversionTargetsFor(pane.boundProviderId, availability).length
          : 0
      const estH =
        104 +
        (!showInlineSplitActions ? 98 : 0) +
        (pane.customTitle ? 30 : 0) +
        (convertRowCount > 0 ? 10 + convertRowCount * 30 : 0) +
        (canZoom ? 30 + (hasScatteredProjects ? 30 : 0) : 0) +
        (fontSize !== 13.5 ? 30 : 0) +
        (!showInlineClose ? 38 : 0)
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
      ref={cardRef}
      data-pane-card-id={pane.id}
      onPointerDownCapture={(e) => {
        if (!isFocused || pane.attention || pane.unreadDone) {
          onFocus(pane.id)
          if (!isFocused) return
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
        <div
          className={`pointer-events-none absolute inset-x-1.5 top-0 z-20 h-[2px] rounded-b-full ${accentBar}`}
        />
      )}

      {/* 30px 高辨识度窗格任务标题栏（支持按住微拖 >6px 互换或重排分屏位置，原地单击照常改名） */}
      <div
        onPointerDown={(e) => {
          if (e.button !== 0 || !canZoom || isZoomed || renaming || !onStartHeaderDrag) return
          const target = e.target as HTMLElement | null
          if (target?.closest('[data-no-pane-drag], input')) return
          const sx = e.clientX
          const sy = e.clientY
          const watchMove = (mv: PointerEvent) => {
            if (Math.hypot(mv.clientX - sx, mv.clientY - sy) > 6) {
              suppressTitleClickUntilRef.current = Date.now() + 260
              window.removeEventListener('pointermove', watchMove)
            }
          }
          const clearWatch = () => {
            window.removeEventListener('pointermove', watchMove)
            window.removeEventListener('pointerup', clearWatch)
            window.removeEventListener('pointercancel', clearWatch)
          }
          window.addEventListener('pointermove', watchMove)
          window.addEventListener('pointerup', clearWatch)
          window.addEventListener('pointercancel', clearWatch)
          onStartHeaderDrag(pane.id, e)
        }}
        className={`relative flex h-[30px] shrink-0 select-none items-center gap-1.5 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)]/55 text-[12.5px] ${
          paneWidth < 180 ? 'px-2' : 'px-3'
        } ${canZoom && !isZoomed && !renaming ? 'cursor-grab active:cursor-grabbing' : ''} ${
          isDraggingSelf ? 'opacity-50' : ''
        }`}
      >
        {/* 终端 / Agent 类型图标（超窄屏 <135px 自动让位给任务标题） */}
        {showLeadIcon && (
          <span
            className={`flex shrink-0 items-center ${pane.status === 'working' ? 'animate-pulse' : ''}`}
            title={
              pane.agentKind === 'shell'
                ? pane.cwd
                : `${providerLabel(pane.agentKind)} · ${pane.cwd}`
            }
          >
            {pane.agentKind === 'shell' ? (
              <SquareTerminal
                size={14}
                strokeWidth={1.85}
                className={isFocused ? 'text-[var(--sm-fg)]' : 'text-[var(--sm-muted)]'}
              />
            ) : (
              <ProviderLogo provider={pane.agentKind} size={16} />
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
                  skipBlurSubmitRef.current = true
                  submitRename()
                } else if (e.key === 'Escape') {
                  skipBlurSubmitRef.current = true
                  setRenaming(false)
                  restoreTerminalFocus()
                }
              }}
              onBlur={() => {
                if (skipBlurSubmitRef.current) {
                  skipBlurSubmitRef.current = false
                  return
                }
                submitRename()
              }}
              aria-invalid={titleBytes(renameDraft) > TITLE_LIMIT}
              title={titleBytes(renameDraft) + ' / ' + TITLE_LIMIT + ' 字节'}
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

          {gitBranch && !renaming && paneWidth >= (pane.customTitle ? 390 : 280) && (
            <span
              title={`Git 分支：${gitBranch}`}
              className="inline-flex max-w-[120px] shrink-0 items-center gap-0.5 font-mono text-[10.5px] text-[var(--sm-muted)]"
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0 opacity-75" />
              <span className="truncate">{gitBranch}</span>
            </span>
          )}

          {/* 多开并发注意力雷达徽章：区分「待确认」(amber 呼吸) 与「已完成」(emerald) */}
          {!isFocused && pane.attention === 'needs-input' ? (
            <span
              title="该终端正在等待你的确认或输入"
              className="inline-flex shrink-0 animate-pulse items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300"
            >
              <Bell className="h-2.5 w-2.5" />
              {paneWidth >= 210 && <span>待确认</span>}
            </span>
          ) : !isFocused && pane.attention === 'error' ? (
            <span className="shrink-0 text-xs text-red-500">失败</span>
          ) : (
            !isFocused &&
            (pane.attention === 'done' || pane.unreadDone) && (
              <span
                title="后台任务已完成"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-300"
              >
                <CheckCircle2 className="h-2.5 w-2.5" />
                {paneWidth >= 230 && <span>已完成</span>}
              </span>
            )
          )}
        </div>

        {/* 右侧工具组：窗格变窄时自动将拆分/放大/关闭逐级折叠进 ···，绝不挤压标题 */}
        <div
          data-no-pane-drag=""
          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
            isFocused || moreMenuOpen ? 'opacity-100' : 'opacity-0 group-hover/pane:opacity-100'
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
            {busyCloseChildren.length
              ? '正在运行 ' + busyCloseChildren.slice(0, 2).join(', ')
              : '无法确认终端运行状态'}
            ，确定终止并关闭？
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

      {/* 终端进程已退出时的内联复活条：按 Enter 或点一下即可原地重启，不丢分屏布局和命名 */}
      {pane.status === 'exited' && busyCloseChildren === null && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--sm-border)] bg-[var(--sm-sidebar)]/80 px-3 py-1.5 text-xs text-[var(--sm-muted)]">
          <span className="truncate">终端进程已结束</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onRestartPane(pane.id)}
              className="inline-flex items-center gap-1 rounded bg-[var(--sm-fg)] px-2.5 py-0.5 text-xs font-medium text-[var(--sm-surface)] transition-opacity hover:opacity-90"
            >
              <RotateCcw className="h-3 w-3" />
              <span>重新启动 (Enter)</span>
            </button>
            <button
              type="button"
              onClick={() => onCloseConfirmed(pane.id)}
              className="rounded px-2 py-0.5 text-xs hover:bg-[var(--sm-hover-strong)] hover:text-[var(--sm-fg)]"
            >
              关闭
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
          const estH = 204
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
          <div
            ref={hostRef}
            className="sm-xterm-host h-full w-full"
            style={
              {
                '--sm-term-bg': (useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME).background,
                '--sm-term-fg': (useDarkSurface ? DARK_XTERM_THEME : LIGHT_XTERM_THEME).foreground
              } as React.CSSProperties
            }
          />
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
              {canSessionForkOrConvert &&
                pane.boundProviderId &&
                (() => {
                  const targets = conversionTargetsFor(pane.boundProviderId, availability)
                  if (targets.length === 0) return null
                  return (
                    <>
                      <div className="my-1 border-t border-[var(--sm-border)]" />
                      {targets.map((tp) => (
                        <MenuRow
                          key={tp}
                          icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                          label={`转为 ${providerShortLabel(tp)} 打开`}
                          onClick={() => {
                            setMoreMenuPos(null)
                            onConvertCrossEngine(pane, 'horizontal', tp)
                          }}
                        />
                      ))}
                    </>
                  )
                })()}
              <div className="my-1 border-t border-[var(--sm-border)]" />
              {canZoom && (
                <>
                  {hasScatteredProjects && (
                    <MenuRow
                      label="按项目归拢所有窗格"
                      onClick={() => {
                        setMoreMenuPos(null)
                        onGroupByProject()
                        restoreTerminalFocus()
                      }}
                    />
                  )}
                  <MenuRow
                    label="均分所有窗格比例"
                    onClick={() => {
                      setMoreMenuPos(null)
                      onEqualize()
                      restoreTerminalFocus()
                    }}
                  />
                </>
              )}
              {fontSize !== 13.5 && (
                <MenuRow
                  label={`重置此窗格字号 (${fontSize}px)`}
                  onClick={() => {
                    setMoreMenuPos(null)
                    onAdjustFontSize(pane.id, 'reset')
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
                icon={<Columns2 className="h-3.5 w-3.5" />}
                label="向右拆分终端"
                shortcut={isMac ? '⌘D' : 'Alt+Shift+D'}
                onClick={() => {
                  setCtxMenu(null)
                  onSplit(pane.id, 'horizontal', 'shell')
                }}
              />
              <MenuRow
                icon={<Rows2 className="h-3.5 w-3.5" />}
                label="向下拆分终端"
                shortcut={isMac ? '⌘⇧D' : 'Alt+Shift+E'}
                onClick={() => {
                  setCtxMenu(null)
                  onSplit(pane.id, 'vertical', 'shell')
                }}
              />
              <div className="my-1 border-t border-[var(--sm-border)]" />
              <MenuRow
                icon={<Search className="h-3.5 w-3.5" />}
                label="终端内搜索"
                shortcut={`${mod}F`}
                onClick={() => {
                  setCtxMenu(null)
                  setSearchOpen(true)
                }}
              />
              <MenuRow
                icon={<Eraser className="h-3.5 w-3.5" />}
                label="清空终端屏幕"
                onClick={() => {
                  setCtxMenu(null)
                  termRef.current?.clear()
                  restoreTerminalFocus()
                }}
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

        {/* 会话拖入分屏 / 窗格拖拽重排与中心对调预览热区 */}
        {sessionDropZone && (
          <div className="pointer-events-none absolute inset-1.5 z-20">
            <div
              className={`absolute flex items-center justify-center rounded-lg border-2 transition-all duration-75 ${
                dropIsSwap
                  ? 'inset-0 border-amber-400/80 bg-amber-500/12'
                  : 'border-sky-400/80 bg-sky-500/20'
              } ${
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
            >
              {dropIsSwap && (
                <span className="rounded-md border border-amber-400/50 bg-[#12161f]/90 px-3 py-1 text-xs font-medium text-amber-200 shadow-lg">
                  松手与此窗格互换位置
                </span>
              )}
            </div>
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
