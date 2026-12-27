import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isImeComposing } from '../../utils'
import type { DocTab } from '../docWorkspace'

/**
 * 优先走浏览器原生可撤销编辑通道插入/替换文本，确保 Tab / Shift+Tab 缩进后仍可按 Ctrl+Z 逐步撤销；
 * 若当前运行环境不支持 execCommand('insertText')，平滑回退到受控状态更新。
 */
function replaceTextareaRangeUndoable(
  ta: HTMLTextAreaElement,
  replaceStart: number,
  replaceEnd: number,
  insertStr: string,
  nextSelStart: number,
  nextSelEnd: number,
  fallbackUpdate: (nextValue: string) => void
): void {
  ta.focus()
  ta.setSelectionRange(replaceStart, replaceEnd)
  let ok = false
  try {
    ok = document.execCommand('insertText', false, insertStr)
  } catch {
    ok = false
  }
  if (!ok) {
    const val = ta.value
    const nextValue = `${val.slice(0, replaceStart)}${insertStr}${val.slice(replaceEnd)}`
    fallbackUpdate(nextValue)
    requestAnimationFrame(() => {
      ta.setSelectionRange(nextSelStart, nextSelEnd)
    })
    return
  }
  ta.setSelectionRange(nextSelStart, nextSelEnd)
}

export function useEditorShortcuts({
  visible,
  isMac,
  fontSize,
  setTabs,
  setActiveTabId,
  searchOpen,
  setSearchOpen,
  docZoneRef,
  pointerInsideRef,
  tabsRef,
  activeTabIdRef,
  activeTab,
  activeTabRef,
  getActiveTextarea,
  focusTabEditor,
  createUntitledTab,
  saveTab,
  requestCloseTab
}: {
  visible: boolean
  isMac: boolean
  fontSize: number
  setTabs: React.Dispatch<React.SetStateAction<DocTab[]>>
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>
  searchOpen: boolean
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>
  docZoneRef: React.RefObject<HTMLDivElement | null>
  pointerInsideRef: React.RefObject<boolean>
  tabsRef: React.RefObject<DocTab[]>
  activeTabIdRef: React.RefObject<string>
  activeTab: DocTab | null
  activeTabRef: React.RefObject<DocTab | null>
  getActiveTextarea: () => HTMLTextAreaElement | null
  focusTabEditor: (domKey: string, jumpToLine?: number) => void
  createUntitledTab: () => void
  saveTab: (
    id?: string,
    action?: 'save' | 'close' | 'copy' | 'recreate' | 'overwrite'
  ) => Promise<void>
  requestCloseTab: (tabId: string) => void
}) {
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)

  const searchInputRef = useRef<HTMLInputElement | null>(null)

  // 页内查找匹配偏移
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const text = activeTab?.draftContent ?? ''
    if (!q || !text) return []
    const lower = text.toLowerCase()
    const hits: number[] = []
    let pos = 0
    while (hits.length < 500) {
      const idx = lower.indexOf(q, pos)
      if (idx === -1) break
      hits.push(idx)
      pos = idx + Math.max(1, q.length)
    }
    return hits
  }, [searchQuery, activeTab?.draftContent])

  useEffect(() => {
    setSearchIndex(0)
  }, [searchQuery, activeTab?.id])

  const revealMatchAt = useCallback(
    (idx: number) => {
      const start = searchMatches[idx]
      const len = searchQuery.trim().length
      const ta = getActiveTextarea()
      if (ta && start !== undefined && len > 0) {
        ta.setSelectionRange(start, start + len)
        const beforeLines = ta.value.slice(0, start).split('\n').length
        const linePx = fontSize * 1.62
        const targetY = Math.max(0, (beforeLines - 1) * linePx)
        if (targetY < ta.scrollTop + 24 || targetY > ta.scrollTop + ta.clientHeight - 48) {
          ta.scrollTop = Math.max(0, targetY - ta.clientHeight * 0.35)
        }
      }
    },
    [searchMatches, searchQuery, fontSize, getActiveTextarea]
  )

  useEffect(() => {
    if (!searchOpen || searchMatches.length === 0) return
    const clamped = Math.min(searchIndex, searchMatches.length - 1)
    revealMatchAt(clamped)
  }, [searchOpen, searchIndex, searchMatches.length, revealMatchAt])

  const jumpToMatch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return
      const nextIdx = (searchIndex + delta + searchMatches.length) % searchMatches.length
      setSearchIndex(nextIdx)
      revealMatchAt(nextIdx)
    },
    [searchMatches.length, searchIndex, revealMatchAt]
  )

  const openFindBar = useCallback(() => {
    if (!activeTabRef.current) return
    let picked = ''
    const ta = getActiveTextarea()
    if (ta && ta.selectionEnd > ta.selectionStart) {
      picked = ta.value.slice(ta.selectionStart, ta.selectionEnd)
    }
    const cleanPicked = picked.trim()
    if (cleanPicked && cleanPicked.length <= 80 && !cleanPicked.includes('\n')) {
      setSearchQuery(cleanPicked)
    }
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [getActiveTextarea])

  const closeFindBar = useCallback(() => {
    setSearchOpen(false)
    requestAnimationFrame(() => {
      getActiveTextarea()?.focus()
    })
  }, [getActiveTextarea])

  // 键盘监听：严格限定在上方文档编辑区（绝不误伤下方待办输入框与右侧终端）
  useEffect(() => {
    if (!visible) return
    const hasStrictDomFocus = (): boolean => {
      const activeEl = document.activeElement
      return Boolean(docZoneRef.current && activeEl && docZoneRef.current.contains(activeEl))
    }
    const ownsPanelFocus = (): boolean => {
      if (hasStrictDomFocus()) return true
      const focus = document.activeElement
      return (
        pointerInsideRef.current &&
        (!focus || focus === document.body || focus === document.documentElement)
      )
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if ((!e.ctrlKey && !e.metaKey) || e.defaultPrevented || isImeComposing(e)) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return
      // Ctrl+Tab / Ctrl+Shift+Tab 循环切换已开文档标签（仅焦点严格在文档栏内生效）
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab') {
        const currTabs = tabsRef.current
        if (currTabs.length > 1 && hasStrictDomFocus()) {
          e.preventDefault()
          e.stopPropagation()
          const currIdx = currTabs.findIndex((t) => t.id === activeTabIdRef.current)
          const base = currIdx >= 0 ? currIdx : 0
          const nextIdx = (base + (e.shiftKey ? -1 : 1) + currTabs.length) % currTabs.length
          const nextTab = currTabs[nextIdx]
          if (nextTab) {
            setActiveTabId(nextTab.id)
            focusTabEditor(nextTab.domKey)
          }
        }
        return
      }

      const cmdOrCtrl = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!cmdOrCtrl || e.altKey || e.shiftKey) return

      // Ctrl+W / ⌘W 关闭当前文档标签：必须焦点严格在文档栏内，防止鼠标悬停文档栏但人在终端打字时误关标签！
      if (e.code === 'KeyW') {
        const curr = activeTabRef.current
        if (!curr || !hasStrictDomFocus()) return
        e.preventDefault()
        e.stopPropagation()
        requestCloseTab(curr.id)
        return
      }

      if (e.code === 'KeyN') {
        if (!ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        createUntitledTab()
        return
      }

      if (e.code === 'KeyF') {
        if (!activeTabRef.current || !ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        openFindBar()
        return
      }

      if (e.code === 'KeyS') {
        if (!activeTabRef.current || !ownsPanelFocus()) return
        e.preventDefault()
        e.stopPropagation()
        void saveTab()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible, isMac, createUntitledTab, focusTabEditor, openFindBar, requestCloseTab, saveTab])

  // 编辑器 Tab / Shift+Tab 2 空格缩进与多行反缩进（走原生可撤销文本替换，完整保留 Ctrl+Z 撤销栈）
  const handleEditorKeyDown = useCallback(
    (tab: DocTab, e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(e)) return
      if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return
      if (tab.readOnly) return
      e.preventDefault()
      const ta = e.currentTarget
      const val = ta.value
      const start = ta.selectionStart
      const end = ta.selectionEnd

      if (!e.shiftKey && start === end) {
        replaceTextareaRangeUndoable(ta, start, end, '  ', start + 2, start + 2, (nextVal) =>
          setTabs((prev) =>
            prev.map((t) => (t.id === tab.id ? { ...t, draftContent: nextVal } : t))
          )
        )
        return
      }

      // The selection is [start, end). A newline at end - 1 belongs to
      // the selected line, not to the line whose first character is at end.
      const lineStart = start === 0 ? 0 : val.lastIndexOf('\n', start - 1) + 1
      const lineEndIdx = val.indexOf('\n', end > start ? end - 1 : end)
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx
      const block = val.slice(lineStart, blockEnd)
      const lines = block.split('\n')

      let deltaFirst = 0
      let deltaTotal = 0
      const transformed = lines.map((line, idx) => {
        if (e.shiftKey) {
          const removed = line.startsWith('  ')
            ? 2
            : line.startsWith('\t') || line.startsWith(' ')
              ? 1
              : 0
          if (idx === 0) deltaFirst = -removed
          deltaTotal -= removed
          return line.slice(removed)
        }
        if (idx === 0) deltaFirst = 2
        deltaTotal += 2
        return `  ${line}`
      })
      const joined = transformed.join('\n')
      const nextSelStart = Math.max(lineStart, start + deltaFirst)
      const nextSelEnd = Math.max(nextSelStart, end + deltaTotal)
      replaceTextareaRangeUndoable(
        ta,
        lineStart,
        blockEnd,
        joined,
        nextSelStart,
        nextSelEnd,
        (nextVal) =>
          setTabs((prev) =>
            prev.map((t) => (t.id === tab.id ? { ...t, draftContent: nextVal } : t))
          )
      )
    },
    []
  )

  return {
    searchQuery,
    setSearchQuery,
    searchIndex,
    searchInputRef,
    searchMatches,
    jumpToMatch,
    closeFindBar,
    handleEditorKeyDown
  }
}
