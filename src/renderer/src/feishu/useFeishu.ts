import { Channel, invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PendingNotice } from '../terminal/desktopNotice'
import { randomKey } from './cards'
import { Bot, type BotEvent, type Settings, type WorkspaceData } from './bot'
import type { Outbound } from './layout'
import { shareProjects } from './terminal'
import type { TodoPort } from './todos'

// Only UI preferences belong in WebView storage. The actual profile
// (including the authorized user) stays in the native credential store.
const startupKey = 'sm-feishu-connect-v1'
const confirmKey = 'sm-feishu-confirm-v1'
function readConfirmation() {
  try {
    return localStorage.getItem(confirmKey) === 'on'
  } catch {
    return true
  }
}
function startupMode() {
  try {
    const value = localStorage.getItem(startupKey)
    return value === 'auto' || value === 'paused' ? value : null
  } catch {
    return null
  }
}
function setMode(mode: 'auto' | 'paused' | null) {
  try {
    if (mode) localStorage.setItem(startupKey, mode)
    else localStorage.removeItem(startupKey)
    return true
  } catch {
    return false
  }
}

interface Status {
  phase: 'off' | 'connecting' | 'online' | 'paired' | 'retry'
  code?: string
  problem?: string
  settings?: Settings
  saved?: boolean
  busy?: 'read' | 'write' | 'disconnect'
  storageError?: string
  reactionError?: string
  received?: Partial<Record<'button' | 'menu', string>>
}

function connectionLabel(status: Status) {
  if (status.storageError) return '配置异常'
  if (status.problem) return '连接异常'
  if (status.phase === 'paired') return '已配对'
  if (status.phase !== 'off') return '连接中'
  return status.saved ? '已暂停' : null
}

export function useFeishu(workspace: WorkspaceData) {
  const [open, setOpen] = useState(false)
  const [startup] = useState(startupMode)
  const [confirmSend, setConfirmSend] = useState(readConfirmation)
  const confirmRef = useRef(confirmSend)
  function changeConfirmation(enabled: boolean) {
    try {
      localStorage.setItem(confirmKey, enabled ? 'on' : 'off')
    } catch {
      setStatus((s) => ({ ...s, storageError: '无法保存确认偏好，本次设置仅在当前窗口生效。' }))
    }
    confirmRef.current = enabled
    setConfirmSend(enabled)
  }
  const [restoring, setRestoring] = useState(startup === 'auto')
  const [status, setStatus] = useState<Status>(() =>
    startup === 'auto'
      ? { phase: 'connecting', saved: true, busy: 'read' }
      : { phase: 'off', saved: startup === 'paused' }
  )
  const port = useRef<TodoPort | null>(null)
  const latest = useRef(workspace)
  useLayoutEffect(() => {
    latest.current = workspace
  })
  const active = useRef<string | null>(null)
  const paired = useRef(false)
  const controller = useRef<Bot | null>(null)
  const remoteDelivery = useCallback(
    (notice: PendingNotice) => controller.current?.remoteDelivery(notice),
    []
  )
  const check = () => {
    const bot = controller.current
    if (paired.current)
      void bot?.check().catch((err) => {
        if (controller.current === bot) setStatus((s) => ({ ...s, problem: String(err) }))
      })
  }
  useEffect(check, [workspace.workspace.panes])
  useEffect(() => {
    if (status.phase !== 'paired') return
    const timer = setInterval(check, 1500)
    return () => clearInterval(timer)
  }, [status.phase])

  function clear() {
    active.current = null
    paired.current = false
    controller.current?.dispose()
    controller.current?.connectionChanged(false)
    controller.current = null
    shareProjects(new Set())
  }

  useEffect(() => {
    let disposed = false
    // Let StrictMode's initial mount/cleanup finish before opening a socket.
    if (startup === 'auto')
      queueMicrotask(() => {
        if (!disposed)
          void restore().finally(() => {
            if (!disposed) setRestoring(false)
          })
      })
    return () => {
      disposed = true
      if (active.current) {
        clear()
        void invoke('feishu_disconnect', { forget: false }).catch(() => {})
      }
    }
  }, [])

  async function disconnect(forget = false) {
    if (status.busy) return
    clear()
    const paused = !status.saved || setMode('paused')
    setStatus({ phase: 'off', saved: status.saved, busy: 'disconnect' })
    try {
      await invoke('feishu_disconnect', { forget })
      if (forget) setMode(null)
      setStatus({
        phase: 'off',
        saved: status.saved && !forget,
        storageError:
          !forget && !paused ? '无法保存暂停状态，下次启动可能仍会自动连接。' : undefined
      })
    } catch (err) {
      setStatus({ phase: 'off', saved: status.saved, storageError: String(err) })
    }
  }

  async function remember() {
    const link = active.current
    if (!link || !paired.current) return
    if (!setMode('paused')) {
      setStatus((s) => ({ ...s, storageError: '无法保存启动偏好，本次连接仍然有效。' }))
      return
    }
    setStatus((s) => ({ ...s, busy: 'write', storageError: undefined }))
    try {
      await invoke('feishu_remember', { link })
      const auto = setMode('auto')
      if (active.current === link)
        setStatus((s) => ({
          ...s,
          saved: true,
          busy: undefined,
          storageError: auto ? undefined : '配置已保存，但未能开启自动连接。'
        }))
    } catch (err) {
      setMode(null)
      if (active.current === link)
        setStatus((s) => ({
          ...s,
          busy: undefined,
          storageError: String(err) + ' 本次连接仍然有效。'
        }))
    }
  }

  function attach(link: string, settings: Settings, restored: boolean, saveOnPair: boolean) {
    const live = () => active.current === link
    const authorize = () => {
      paired.current = true
      shareProjects(new Set(settings.projects))
      if (settings.shareTodos) latest.current.mountForTodos()
    }
    if (restored) authorize()
    let sent = Promise.resolve()
    const send = (payload: Outbound, update?: string) => {
      const task = sent.then(async () => {
        if (!live()) return
        await invoke('feishu_send', { link, ...payload, update: update ?? null })
        if (live())
          setStatus((s) => (s.problem && s.phase === 'paired' ? { ...s, problem: undefined } : s))
      })
      sent = task.catch(() => {})
      return task
    }
    const bot = new Bot(
      link,
      settings,
      () => latest.current,
      () => port.current,
      live,
      send,
      () => confirmRef.current,
      async (receipt, status) => {
        if (!live()) return
        let reactionError: string | undefined
        try {
          await invoke('feishu_react', { link, receipt, status })
        } catch (e) {
          reactionError = String(e)
        }
        if (live())
          setStatus((s) => (s.reactionError === reactionError ? s : { ...s, reactionError }))
      }
    )
    controller.current = bot
    let pending = Promise.resolve()
    return (event: BotEvent) => {
      if (!live()) return
      if (event.kind === 'retry') {
        bot.connectionChanged(false)
        setStatus((s) => ({ ...s, phase: 'retry', code: undefined, problem: event.text }))
        return
      }
      if (event.kind === 'online') {
        bot.connectionChanged(true)
        setStatus((s) => ({
          ...s,
          phase: paired.current ? 'paired' : 'online',
          problem: undefined,
          code: event.text
        }))
        return
      }
      if (event.kind === 'paired') {
        bot.connectionChanged(true)
        authorize()
        setStatus((s) => ({ ...s, phase: 'paired', code: undefined }))
        if (saveOnPair) void remember()
      }
      if (!paired.current) return
      if (event.kind === 'menu' || event.kind === 'button') {
        const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        setStatus((s) => ({ ...s, received: { ...s.received, [event.kind]: time } }))
      }
      pending = pending
        .then(() => (live() ? bot.handle(event) : undefined))
        .catch((err) => {
          if (live()) setStatus((s) => ({ ...s, problem: String(err) }))
        })
    }
  }

  async function restore() {
    if (active.current) return
    const link = randomKey()
    active.current = link
    setStatus({ phase: 'connecting', saved: true, busy: 'read' })
    // The socket may come online before the command returns the permissions.
    const early: BotEvent[] = []
    const channel = new Channel<BotEvent>((event) => early.push(event))
    try {
      const settings = await invoke<Settings>('feishu_restore', { link, onEvent: channel })
      if (active.current !== link) return
      const auto = startupMode() === 'auto' || setMode('auto')
      setStatus({
        phase: 'connecting',
        settings,
        saved: true,
        storageError: auto ? undefined : '未能开启自动连接。'
      })
      const receive = attach(link, settings, true, false)
      channel.onmessage = receive
      early.forEach(receive)
    } catch (err) {
      if (active.current !== link) return
      clear()
      setStatus({ phase: 'off', saved: true, storageError: String(err) })
    }
  }

  async function connect(appId: string, secret: string, settings: Settings, saveOnPair: boolean) {
    if (active.current) return
    const link = randomKey()
    active.current = link
    setStatus({ phase: 'connecting', settings })
    const channel = new Channel<BotEvent>(attach(link, settings, false, saveOnPair))
    try {
      await invoke('feishu_connect', { link, appId, secret, settings, onEvent: channel })
    } catch (err) {
      if (active.current === link) {
        clear()
        setStatus({ phase: 'off', problem: String(err) })
      }
    }
  }
  return {
    open,
    setOpen,
    port,
    status,
    label: connectionLabel(status),
    restoring,
    confirmSend,
    remoteDelivery,
    changeConfirmation,
    skipWait: () => setRestoring(false),
    connect,
    disconnect,
    restore,
    remember
  }
}
export type FeishuState = ReturnType<typeof useFeishu>
