import { Channel, invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PendingNotice } from '../terminal/desktopNotice'
import { randomKey } from './cards'
import { ConnectionChecks, type CheckResult } from './connectionChecks'
import { clearRecovery } from './recovery'
import { Bot, type BotEvent, type Settings, type WorkspaceData } from './bot'
import type { Send, Delivery } from './delivery'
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
    return value === 'auto' || value === 'paused' || value === 'blocked' ? value : null
  } catch {
    return null
  }
}
function setMode(mode: ReturnType<typeof startupMode>) {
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
  codeExpiresAt?: number
  problem?: string
  settings?: Settings
  saved?: boolean
  busy?: 'read' | 'write' | 'disconnect' | 'reconfigure'
  storageError?: string
  checks?: CheckResult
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
  const [blocked, setBlocked] = useState(startup === 'blocked')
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
  const diagnostics = useRef<ConnectionChecks | null>(null)
  const remoteDelivery = useCallback(
    (notice: PendingNotice) => controller.current?.remoteDelivery(notice),
    []
  )
  const check = () => {
    const bot = controller.current
    if (paired.current && bot?.isBusy())
      void bot.check().catch((err) => {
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
    diagnostics.current = null
    shareProjects(new Set(), false)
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
    if (forget) clearRecovery()
    const paused = !status.saved || setMode('paused')
    setStatus({ phase: 'off', saved: status.saved, busy: 'disconnect' })
    try {
      await invoke('feishu_disconnect', { forget })
      if (forget) {
        setMode(null)
        setBlocked(false)
      }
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
    // While the write is pending, a previous profile may still contain grants
    // the owner has revoked. Neither manual nor automatic restore is safe yet.
    if (startupMode() !== 'blocked' && !setMode(null)) {
      setStatus((s) => ({ ...s, storageError: '无法保存启动偏好，本次连接仍然有效。' }))
      return
    }
    setStatus((s) => ({ ...s, busy: 'write', storageError: undefined }))
    try {
      const key = await invoke<string>('feishu_remember', { link })
      if (active.current !== link) return
      if (key) controller.current?.recover(key)
      const auto = setMode('auto')
      if (!auto) setMode('paused')
      setBlocked(false)
      setStatus((s) => ({
        ...s,
        saved: true,
        busy: undefined,
        storageError: auto ? undefined : '配置已保存，但未能开启自动连接。'
      }))
    } catch (err) {
      if (active.current === link)
        setStatus((s) => ({
          ...s,
          busy: undefined,
          saved: false,
          storageError: String(err) + ' 本次连接仍然有效。自动恢复已关闭，请重试保存。'
        }))
    }
  }

  function attach(link: string, settings: Settings, restored: boolean, saveOnPair: boolean) {
    const live = () => active.current === link
    const checks = new ConnectionChecks(link, live, (result) => {
      setStatus((s) => ({ ...s, checks: result }))
    })
    diagnostics.current = checks
    const authorize = () => {
      paired.current = true
      shareProjects(new Set(settings.projects), settings.allowPrompts ?? settings.preview)
      if (settings.shareTodos) latest.current.mountForTodos()
    }
    if (restored) {
      authorize()
      checks.restored()
    }
    const send: Send = async (payload, update, uuid, valid) => {
      if (!live() || (valid && !valid())) return { status: 'skipped' }
      const response = await invoke<Delivery | Delivery['status'] | undefined>('feishu_send', {
        link,
        ...payload,
        update: update ?? null,
        uuid: uuid ?? null
      })
      if (live())
        setStatus((s) => (s.problem && s.phase === 'paired' ? { ...s, problem: undefined } : s))
      return typeof response === 'string' ? { status: response } : response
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
        if (live()) checks.reacted(reactionError)
        if (reactionError) throw Error(reactionError)
      }
    )
    controller.current = bot
    return (event: BotEvent) => {
      if (!live()) return
      if (event.kind === 'retry') {
        bot.connectionChanged(false)
        setStatus((s) => ({
          ...s,
          phase: 'retry',
          code: undefined,
          codeExpiresAt: undefined,
          problem: event.text
        }))
        return
      }
      if (event.kind === 'online') {
        checks.receive(event)
        bot.connectionChanged(true)
        const online = !paired.current
        const deadline = event.expiresAt ?? Date.now() + 600_000
        setStatus((s) => ({
          ...s,
          phase: online ? 'online' : 'paired',
          problem: undefined,
          code: online ? event.text : undefined,
          codeExpiresAt: online ? deadline : undefined
        }))
        return
      }
      if (event.kind === 'paired') {
        bot.connectionChanged(true)
        authorize()
        setStatus((s) => ({ ...s, phase: 'paired', code: undefined, codeExpiresAt: undefined }))
        if (saveOnPair) void remember()
      }
      if (!paired.current) return
      if (checks.receive(event)) return
      // Resolve the address before any network wait. A slow card update in
      // another session must not consume an interrupt's short validity window.
      void bot.handle(event).catch((err) => {
        if (live()) setStatus((s) => ({ ...s, problem: String(err) }))
      })
    }
  }

  async function refreshPairing() {
    const link = active.current
    if (!link || status.phase !== 'online' || paired.current) return
    const next = await invoke<BotEvent>('feishu_refresh_pairing', { link })
    if (active.current !== link || paired.current) return
    setStatus((s) =>
      s.phase === 'online' && s.code === status.code
        ? { ...s, code: next.text, codeExpiresAt: next.expiresAt }
        : s
    )
  }

  async function reconfigure(settings: Settings) {
    const link = active.current
    if (!link || !paired.current || status.busy) return
    if (status.saved && !setMode('blocked')) {
      setStatus((s) => ({ ...s, storageError: '无法停用旧配置，授权未更改。请断开并清除配置。' }))
      return
    }
    if (status.saved) setBlocked(true)
    // Invalidate the old controller synchronously, including its queued sends
    // and remote prompts. Delay all incoming events until Rust rotates the link.
    clear()
    clearRecovery(true)
    const nextLink = randomKey()
    active.current = nextLink
    setStatus({ phase: 'connecting', busy: 'reconfigure', settings })
    const early: BotEvent[] = []
    const channel = new Channel<BotEvent>((event) => early.push(event))
    try {
      await invoke('feishu_reconfigure', { link, nextLink, settings, onEvent: channel })
      if (active.current !== nextLink) return
      setStatus({ phase: 'connecting', settings })
      const receive = attach(nextLink, settings, true, false)
      channel.onmessage = receive
      early.forEach(receive)
      if (status.saved) await remember()
    } catch (err) {
      if (active.current !== nextLink) return
      clear()
      await invoke('feishu_disconnect', { forget: false }).catch(() => {})
      setStatus({ phase: 'off', problem: String(err) + ' 已停用旧配置，请重新连接。' })
    }
  }

  async function restore() {
    if (active.current || blocked || startupMode() === 'blocked') return
    const link = randomKey()
    active.current = link
    setStatus({ phase: 'connecting', saved: true, busy: 'read' })
    // The socket may come online before the command returns the permissions.
    const early: BotEvent[] = []
    const channel = new Channel<BotEvent>((event) => early.push(event))
    try {
      const profile = await invoke<Settings | { settings: Settings; recoveryKey: string }>(
        'feishu_restore',
        { link, onEvent: channel }
      )
      if (active.current !== link) return
      const settings = 'settings' in profile ? profile.settings : profile
      const auto = startupMode() === 'auto' || setMode('auto')
      setStatus({
        phase: 'connecting',
        settings,
        saved: true,
        storageError: auto ? undefined : '未能开启自动连接。'
      })
      const receive = attach(link, settings, true, false)
      if ('recoveryKey' in profile) controller.current?.recover(profile.recoveryKey)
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
    refreshPairing,
    blocked,
    label: connectionLabel(status),
    restoring,
    confirmSend,
    remoteDelivery,
    changeConfirmation,
    skipWait: () => setRestoring(false),
    selfCheck: () => {
      if (status.phase === 'paired' && !status.busy && paired.current)
        void diagnostics.current?.start()
    },
    reconfigure,
    connect,
    disconnect,
    restore,
    remember
  }
}
export type FeishuState = ReturnType<typeof useFeishu>
