import { TITLE_LIMIT, titleBytes, conversionTargetsFor, isImeComposing } from '../../utils'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ProviderAvailability, TerminalPaneModel } from '@shared/types'
import { api } from '../../api'

export function usePaneControls({
  pane,
  canZoom,
  hasScatteredProjects,
  fontSize,
  availability,
  onCloseConfirmed,
  onRenamePane,
  onToast,
  focusInput,
  canSessionForkOrConvert,
  showInlineClose,
  showInlineSplitActions
}: {
  pane: TerminalPaneModel
  canZoom: boolean
  hasScatteredProjects: boolean
  fontSize: number
  availability: ProviderAvailability
  onCloseConfirmed: (paneId: string) => void
  onRenamePane: (pane: TerminalPaneModel, nextTitle: string | null, localOnly?: boolean) => void
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void
  focusInput: () => void
  canSessionForkOrConvert: boolean
  showInlineClose: boolean
  showInlineSplitActions: boolean
}) {
  const [renaming, setRenaming] = useState(false)
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const gitRefreshRef = useRef<() => void>(() => {})
  const [localOnly, setLocalOnly] = useState(false)
  const [renameTarget, setRenameTarget] = useState<TerminalPaneModel | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const skipBlurSubmitRef = useRef(false)
  const suppressTitleClickUntilRef = useRef(0)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const openContextMenu = (e: React.MouseEvent) => {
    if ((e.target as Element).closest('input, textarea:not(.xterm-helper-textarea)')) return
    e.preventDefault()
    setMoreMenuPos(null)
    setCtxMenu({
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 212 - 8)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 264 - 8))
    })
  }
  const [busyCloseChildren, setBusyCloseChildren] = useState<string[] | null>(null)
  const moreBtnRef = useRef<HTMLDivElement | null>(null)
  const moreMenuElRef = useRef<HTMLDivElement | null>(null)
  const ctxMenuElRef = useRef<HTMLDivElement | null>(null)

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

  const restoreTerminalFocus = useCallback(() => {
    const previous = document.activeElement
    requestAnimationFrame(() => {
      // A second rename or a search can open before this paint. Blurring
      // that new field would silently submit and close it.
      if (renameInputRef.current || searchInputRef.current) return
      if (document.activeElement === document.body || document.activeElement === previous)
        focusInput()
    })
  }, [focusInput])

  const startInlineRename = useCallback(() => {
    if (Date.now() < suppressTitleClickUntilRef.current) return
    skipBlurSubmitRef.current = false
    setLocalOnly(false)
    setRenameTarget(pane)
    setRenameDraft(pane.customTitle ?? '')
    setRenaming(true)
    setCtxMenu(null)
    setMoreMenuPos(null)
  }, [pane])

  useLayoutEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [renaming])

  useLayoutEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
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

  // Register before paint so even an immediate Escape stays out of the PTY.
  useLayoutEffect(() => {
    if (!moreMenuPos && !ctxMenu) return
    const closeImmediate = () => {
      setMoreMenuPos(null)
      setCtxMenu(null)
    }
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
      closeImmediate()
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || isImeComposing(ev)) return
      if (document.querySelector('dialog[open]')) return
      ev.preventDefault()
      ev.stopPropagation()
      closeImmediate()
      restoreTerminalFocus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', closeImmediate)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', closeImmediate)
    }
  }, [moreMenuPos, ctxMenu, restoreTerminalFocus])

  const submitRename = useCallback(
    (refocus = true) => {
      const trimmed = renameDraft.trim()
      if (titleBytes(trimmed) > TITLE_LIMIT) {
        onToast('error', '标题超过 512 字节，请缩短后再保存')
        return
      }
      setRenaming(false)
      const target = renameTarget ?? pane
      if (!localOnly && target.boundSourcePath !== pane.boundSourcePath) {
        onToast('error', '关联已改变，请核对后重新命名')
        return
      }
      onRenamePane(target, trimmed === '' ? null : trimmed, localOnly)
      if (refocus) restoreTerminalFocus()
    },
    [onToast, pane, renameDraft, onRenamePane, restoreTerminalFocus, renameTarget, localOnly]
  )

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
        166 +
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

  return {
    renaming,
    setRenaming,
    gitBranch,
    gitRefreshRef,
    renameDraft,
    renameTarget,
    localOnly,
    setLocalOnly,
    setRenameDraft,
    renameInputRef,
    skipBlurSubmitRef,
    suppressTitleClickUntilRef,
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchInputRef,
    moreMenuPos,
    setMoreMenuPos,
    ctxMenu,
    openContextMenu,
    setCtxMenu,
    busyCloseChildren,
    setBusyCloseChildren,
    moreBtnRef,
    moreMenuElRef,
    ctxMenuElRef,
    requestClosePane,
    restoreTerminalFocus,
    startInlineRename,
    submitRename,
    toggleMoreMenu
  }
}

export type PaneControls = ReturnType<typeof usePaneControls>
