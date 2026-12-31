import { AgentSession } from '../../feishu/agentSession'
import { agentOnly, registerTarget } from '../../feishu/terminal'
import { useEffect, useRef, useState } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import type { TerminalPaneModel } from '@shared/types'
import { api } from '../../api'
import { appendVisibleOutputTail } from '../agentStatus'
import { activeInputPrompt } from '../nativePrompt'
import { registerPanePaster } from '../terminalRuntime'
import type { LivePaneRef } from './paneTypes'
import { TerminalActivity } from './terminalActivity'
import { mountXterm } from './xtermView'
import { createAgentColors } from './terminalColors'
import { registerSessionDetection } from './sessionDetection'
import { registerTerminalSignals } from './terminalSignals'
import { registerTerminalInput } from './terminalInput'

const pendingPtyKills = new Map<string, ReturnType<typeof setTimeout>>()

interface LocalDraft {
  paneId: string
  provider: TerminalPaneModel['launchKind']
  cwd: string
  sessionId?: string
  text: string
}

export function useTerminalSession({
  pane,
  fontSize,
  useDarkSurface,
  hostRef,
  termRef,
  fitRef,
  searchRef,
  lastPtySizeRef,
  resizeThrottleRef,
  gitRefreshRef,
  setSearchOpen,
  canBoot,
  latestRef,
  handleSmartPaste,
  handleCopySelection
}: {
  pane: TerminalPaneModel
  fontSize: number
  useDarkSurface: boolean
  hostRef: React.RefObject<HTMLDivElement | null>
  termRef: React.RefObject<Terminal | null>
  fitRef: React.RefObject<FitAddon | null>
  searchRef: React.RefObject<SearchAddon | null>
  lastPtySizeRef: React.RefObject<{ cols: number; rows: number }>
  resizeThrottleRef: React.RefObject<{
    lastFitAt: number
    timer: ReturnType<typeof setTimeout> | null
  }>
  gitRefreshRef: React.RefObject<() => void>
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>
  canBoot: boolean
  latestRef: LivePaneRef
  handleSmartPaste: () => Promise<void>
  handleCopySelection: () => Promise<boolean>
}) {
  const [agent, setAgent] = useState<AgentSession>()
  // Only carry drafts across process restarts in this mounted pane. Never
  // include them in a layout snapshot, bot payload or a different session.
  const held = useRef<LocalDraft | undefined>(undefined)
  const [detachedDraft, setDetachedDraft] = useState<string>()
  const [starting, setStarting] = useState(true)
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

    setStarting(true)
    const activity = new TerminalActivity(latestRef)

    let unregisterRemote: (() => void) | undefined

    let bootTimer: ReturnType<typeof setTimeout> | null = null
    let raf = 0
    // Hidden WKWebViews may suspend animation frames. An authorized pane
    // must boot and process its terminal output even if Feishu is frontmost.
    const remoteBoot = agentOnly(pane)
    const scheduleFlush = (fn: () => void) => remoteBoot ? window.setTimeout(fn, 16) : requestAnimationFrame(fn)
    const cancelFlush = remoteBoot ? (id: number) => window.clearTimeout(id) : (id: number) => cancelAnimationFrame(id)
    let writeFlushRaf: number | null = null
    let pendingWriteBuf = ''
    // Only adapt display writes, after chunking. Prompt detection and
    // activity tracking still consume the original PTY stream.
    const display = pane.launchKind === 'shell' ? (text: string) => text : createAgentColors()
    lastPtySizeRef.current = { cols: 0, rows: 0 }

    const MAX_FRAME_WRITE_CHARS = 131_072 // 128K chars per 16ms frame keeps UI 60/120fps responsive under multi-MB floods
    // TUI（Claude / Gemini 等）每次按键会重绘整块输入区，回显常达数 KB；无排队时直接写入，省掉一帧等待。
    // xterm 自身的 WriteBuffer 会按时间片解析大块数据，只有排队时才走动画帧合并。
    const DIRECT_WRITE_MAX_CHARS = 32_768
    // A paste can race a large modal redraw queued behind other writes.
    // The last xterm callback acknowledges all preceding chunks in order.
    let outputRevision = 0
    const writeFinalChunk = (text: string) => {
      if (!remoteBoot) return term.write(display(text))
      const revision = outputRevision
      term.write(display(text), () => {
        if (revision === outputRevision) activity.outputPending = false
      })
    }
    const flushPendingWrites = () => {
      writeFlushRaf = null
      if (activity.disposed || !pendingWriteBuf) return
      if (pendingWriteBuf.length <= MAX_FRAME_WRITE_CHARS) {
        const chunk = pendingWriteBuf
        pendingWriteBuf = ''
        writeFinalChunk(chunk)
      } else {
        const slice = pendingWriteBuf.slice(0, MAX_FRAME_WRITE_CHARS)
        pendingWriteBuf = pendingWriteBuf.slice(MAX_FRAME_WRITE_CHARS)
        term.write(display(slice))
        writeFlushRaf = scheduleFlush(flushPendingWrites)
      }
    }

    const view = mountXterm(container, fontSize, useDarkSurface, latestRef, remoteBoot && !pane.preferStructured)
    const { term, fitAddon, searchAddon } = view
    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon
    const unregisterPaster = registerPanePaster(pane.id, (text) => term.paste(text))

    const events = { term, pane, latestRef, activity }
    const draft = held.current
    if (remoteBoot && pane.preferStructured) {
      const restore =
        draft &&
        draft.paneId === pane.id &&
        draft.provider === pane.launchKind &&
        draft.cwd === pane.cwd &&
        draft.sessionId &&
        draft.sessionId === pane.boundSessionId
      activity.agent = new AgentSession(events, restore ? draft.text : '')
      if (restore) held.current = undefined
      term.write('\x1b[?25l')
    }
    setDetachedDraft(held.current?.text)
    setAgent(activity.agent)
    const signals = registerTerminalSignals(events, gitRefreshRef)
    const input = registerTerminalInput(events, {
      syncLiveCwd: signals.syncLiveCwd,
      handleCopySelection,
      handleSmartPaste,
      setSearchOpen
    })
    const bootPty = () => {
      if (activity.disposed || activity.spawned) return
      try {
        fitAddon.fit()
      } catch {
        // Container may still be measuring; fallback dimensions apply
      }
      const cols = Math.max(20, term.cols || 90)
      const rows = Math.max(6, term.rows || 26)
      activity.spawned = true
      activity.bootedAt = Date.now()
      const currentPane = latestRef.current.pane
      void api
        .ptySpawn(
          {
            paneId: pane.id,
            structured: !!activity.agent,
            agentOnly: remoteBoot && agentOnly(currentPane),
            cwd: currentPane.cwd || null,
            launchKind: currentPane.launchKind,
            resumeSessionId: currentPane.boundSessionId,
            forkSessionId: currentPane.incarnation === 1 && !currentPane.boundSessionId ? currentPane.forkSessionId : undefined,
            worktreeName: currentPane.worktreeName,
            cols,
            rows
          },
          (ev) => {
            if (activity.disposed || activity.phase === 'exited') return
            if (ev.type === 'agent') {
              activity.agent?.receive(ev.event)
            } else if (ev.type === 'inputError') {
              // Keep the process and its output for inspection, but never
              // submit, retry, or infer completion from a disconnected writer.
              activity.phase = 'failed'
              activity.clearTurnTimers()
              activity.fallbackTurnArmed = false
              unregisterRemote?.()
              latestRef.current.onToast('error', ev.message)
              const live = latestRef.current.pane
              if ((live.settledDoneTurnSeq ?? 0) < activity.turnSeq) {
                latestRef.current.onStatusChange(pane.id, 'idle', null, false, 'error', activity.turnSeq)
              }
              term.writeln('\r\n\x1b[31m' + ev.message + '\x1b[0m')
            } else if (ev.type === 'output') {
              activity.lastActivityAt = Date.now()
              const chunkStr = ev.text
              if (!chunkStr) return
              if (remoteBoot) {
                outputRevision++
                activity.outputPending = true
              }
              // 快慢分流：按键回显 / TUI 局部重绘（无排队且 ≤32K）0ms 直写；海量日志流按动画帧合并节流防主线程卡顿
              if (
                writeFlushRaf === null &&
                pendingWriteBuf.length === 0 &&
                chunkStr.length <= DIRECT_WRITE_MAX_CHARS
              ) {
                writeFinalChunk(chunkStr)
              } else {
                pendingWriteBuf += chunkStr
                if (writeFlushRaf === null) {
                  writeFlushRaf = scheduleFlush(flushPendingWrites)
                }
              }
              if (activity.phase === 'failed') return
              activity.recentOutputTail = appendVisibleOutputTail(
                activity.recentOutputTail,
                chunkStr
              )

              const currPane = latestRef.current.pane
              const outputTurn = activity.turnSeq
              // 交互式权限询问雷达：仅在当前轮次仍在进行（或刚结束 2s 内）且尚未触发过待确认时检测，避免空闲重绘反复运行
              if (activity.promptCheckTimer) clearTimeout(activity.promptCheckTimer)
              const withinTurnWindow =
                activity.turnSeq > 0 &&
                (currPane.settledNeedsInputTurnSeq ?? 0) < activity.turnSeq &&
                ((currPane.settledDoneTurnSeq ?? 0) < activity.turnSeq ||
                  (activity.doneSettledAt > 0 && Date.now() - activity.doneSettledAt <= 2_000))
              if (
                currPane.agentKind !== 'shell' &&
                !activity.programStatusOwned &&
                !activity.atShellPrompt &&
                withinTurnWindow
              ) {
                activity.promptCheckTimer = setTimeout(() => {
                  activity.promptCheckTimer = null
                  if (
                    !activity.disposed &&
                    activity.phase === 'running' &&
                    activity.turnSeq === outputTurn &&
                    !activity.programStatusOwned &&
                    !activity.atShellPrompt &&
                    activeInputPrompt(term, activity.recentOutputTail)
                  ) {
                    // Menu redraws after arrow keys are not a resumed task.
                    activity.fallbackTurnArmed = false
                    latestRef.current.onStatusChange(
                      pane.id,
                      latestRef.current.pane.status,
                      null,
                      true,
                      undefined,
                      activity.turnSeq
                    )
                  }
                }, 900)
              }

              // 输出突增回退追踪（仅当 CLI 无 OSC 7501 / 标题动画，且用户确已回车提交新一轮任务时生效；失焦/缩放 TUI 重绘不误触发）
              if (
                !activity.oscOwnedStatus &&
                !activity.programStatusOwned &&
                !activity.atShellPrompt &&
                currPane.agentKind !== 'shell' &&
                activity.fallbackTurnArmed
              ) {
                if (chunkStr.length > 20) {
                  latestRef.current.onStatusChange(
                    pane.id,
                    'working',
                    null,
                    false,
                    undefined,
                    activity.turnSeq
                  )
                }
                if (activity.outputIdleTimer) clearTimeout(activity.outputIdleTimer)
                activity.outputIdleTimer = setTimeout(() => {
                  activity.outputIdleTimer = null
                  if (
                    !activity.disposed &&
                    activity.phase === 'running' &&
                    activity.turnSeq === outputTurn &&
                    !activity.oscOwnedStatus &&
                    !activity.programStatusOwned
                  ) {
                    activity.fallbackTurnArmed = false
                    const needsInput = activeInputPrompt(term, activity.recentOutputTail)
                    if (!needsInput && activity.turnSeq > 0 && activity.doneSettledAt === 0) {
                      activity.doneSettledAt = Date.now()
                    }
                    latestRef.current.onStatusChange(
                      pane.id,
                      'idle',
                      null,
                      needsInput,
                      needsInput ? undefined : 'quiet',
                      activity.turnSeq
                    )
                  }
                }, 2200)
              }
            } else if (ev.type === 'exit') {
              activity.releaseProgramStatus()
              activity.clearTurnTimers()
              activity.fallbackTurnArmed = false
              if (writeFlushRaf !== null) {
                cancelFlush(writeFlushRaf)
                writeFlushRaf = null
              }
              if (pendingWriteBuf) {
                term.write(display(pendingWriteBuf))
                pendingWriteBuf = ''
              }
              activity.phase = 'exited'
              activity.bindingEpoch++
              latestRef.current.onStatusChange(
                pane.id,
                'exited',
                null,
                false,
                undefined,
                activity.turnSeq
              )
              term.writeln('\r\n\x1b[90m[终端进程已结束 — 按 Enter 键可原地重新启动]\x1b[0m')
            }
          }
        )
        .then((res) => {
          if (activity.disposed || activity.phase !== 'starting') return
          activity.phase = 'running'
          // A resize before registration is a no-op in the PTY backend.
          // Start from the actual launch size, then apply any intervening fit.
          lastPtySizeRef.current = { cols, rows }
          if (res.remoteGeneration) {
            activity.agent?.attach(res.remoteGeneration)
            unregisterRemote = registerTarget(events, res.remoteGeneration, res.remotePrompts)
          }
          latestRef.current.onSpawnMeta(pane.id, {
            structured: !!activity.agent,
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
              void api.ptyResize(pane.id, term.cols, term.rows).catch(() => {})
            }
          } catch {
            // ignore
          }
        })
        .catch((err) => {
          if (!activity.disposed) {
            activity.phase = 'failed'
            latestRef.current.onStatusChange(
              pane.id,
              'exited',
              null,
              false,
              undefined,
              activity.turnSeq
            )
            term.writeln(`\r\n\x1b[31m启动终端失败：${String(err)}\x1b[0m`)
          }
        })
        .finally(() => {
          if (!activity.disposed) setStarting(false)
        })
    }

    const bootDelay =
      !latestRef.current.isFocused && (pane.bootDelayMs ?? 0) > 0 ? (pane.bootDelayMs ?? 0) : 0
    if (remoteBoot) {
      bootTimer = setTimeout(bootPty, bootDelay)
    } else if (bootDelay > 0) {
      bootTimer = setTimeout(() => {
        bootTimer = null
        raf = requestAnimationFrame(bootPty)
      }, bootDelay)
    } else {
      raf = requestAnimationFrame(bootPty)
    }

    const stopDetection = registerSessionDetection(events, () => !!unregisterRemote)

    return () => {
      const text = activity.agent?.snapshot().draft
      if (text) {
        held.current = {
          paneId: pane.id,
          provider: pane.launchKind,
          cwd: pane.cwd,
          sessionId: activity.agent?.sessionId ?? pane.boundSessionId ?? undefined,
          text
        }
      }
      activity.dispose()
      if (bootTimer) clearTimeout(bootTimer)
      if (raf) cancelAnimationFrame(raf)

      if (writeFlushRaf !== null) cancelFlush(writeFlushRaf)
      pendingWriteBuf = ''
      if (resizeThrottleRef.current.timer) {
        clearTimeout(resizeThrottleRef.current.timer)
        resizeThrottleRef.current.timer = null
      }
      stopDetection()
      view.detach()
      unregisterRemote?.()
      unregisterPaster()
      signals.dispose()
      input.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
      view.dispose()
      if (activity.spawned) {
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
  return {
    starting,
    agent,
    detachedDraft,
    discardDetached: () => {
      held.current = undefined
      setDetachedDraft(undefined)
    }
  }
}
