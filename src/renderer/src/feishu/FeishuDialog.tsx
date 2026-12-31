import { useState } from 'react'
import { LockKeyhole } from 'lucide-react'
import { FeishuConnectionInfo } from './FeishuConnectionInfo'
import { Modal } from '../components/Modal'
import { FeishuPermissions } from './FeishuPermissions'
import type { Settings } from './bot'
import type { FeishuState } from './useFeishu'

const field =
  'mt-1.5 w-full rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-inset)] px-3 py-2 font-mono text-xs focus:outline-2 focus:outline-blue-500'
const primary =
  'rounded-lg bg-[var(--sm-action)] px-4 py-2 font-medium text-white hover:brightness-110 disabled:opacity-50'
const initial: Settings = { projects: [], shareTodos: true, preview: true }

export function FeishuDialog({
  state,
  dirs,
  canSave
}: {
  state: FeishuState
  dirs: string[]
  canSave: boolean
}) {
  const { status } = state
  const close = () => state.setOpen(false)
  const [id, setId] = useState('')
  const [secret, setSecret] = useState('')
  const [draft, setDraft] = useState<Settings>(initial)
  const [editing, setEditing] = useState(false)
  const [remember, setRemember] = useState(false)
  const [confirmForget, setConfirmForget] = useState(false)
  function disconnect(forget = false) {
    setConfirmForget(false)
    setRemember(false)
    setId('')
    setSecret('')
    setDraft(initial)
    void state.disconnect(forget)
  }
  const { projects, shareTodos, preview, allowPrompts } = draft
  const settings = allowPrompts === preview ? { projects, shareTodos, preview } : draft
  const available = projects.length > 0 || shareTodos
  const changed =
    status.settings &&
    (status.settings.shareTodos !== shareTodos ||
      status.settings.preview !== preview ||
      (status.settings.allowPrompts ?? status.settings.preview) !== (allowPrompts ?? preview) ||
      status.settings.projects.length !== projects.length ||
      status.settings.projects.some((dir) => !projects.includes(dir)))
  const enabled = status.phase !== 'off'
  const setup = !enabled && !status.saved && !status.busy
  const label =
    status.busy === 'reconfigure'
      ? '正在应用授权'
      : status.busy === 'read'
        ? '正在读取系统凭证库'
        : status.busy === 'disconnect'
          ? '正在断开'
          : {
              paired: '已配对 · 仅本人私聊',
              online: '长连接已建立 · 等待配对',
              retry: '正在重连',
              connecting: '正在连接飞书',
              off: status.saved ? '飞书未连接' : '连接企业自建机器人'
            }[status.phase]
  return (
    <Modal title="飞书联动" onClose={close} width="w-[31rem]">
      <form
        className="text-xs"
        onSubmit={(e) => {
          e.preventDefault()
          if (status.busy) return
          if (editing && changed) {
            setEditing(false)
            void state.reconfigure(
              available ? settings : { projects: [], shareTodos: false, preview: false }
            )
            return
          }
          if (!setup || !available) return
          void state.connect(id.trim(), secret.trim(), settings, remember && canSave)
          setSecret('')
        }}
      >
        <div className="max-h-[68vh] space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex items-center gap-2 font-medium">
            <span
              className={`size-2 rounded-full ${status.phase === 'paired' ? 'bg-emerald-500' : enabled ? 'bg-amber-500' : 'bg-[var(--sm-faint)]'}`}
            />
            {label}
          </div>
          {state.blocked && !status.busy && (
            <p role="status" className="rounded-lg bg-amber-500/10 p-2.5 leading-5">
              上次授权变更未保存完成。为避免恢复已撤销的权限，已停用旧配置。可重新保存或清除旧配置。
            </p>
          )}
          {status.saved && !status.busy && !status.storageError && (
            <div className="flex items-start gap-1.5 rounded-lg bg-blue-500/10 p-2.5 leading-5">
              <LockKeyhole size={14} className="mt-0.5 shrink-0" />
              {enabled
                ? '配置已保存，启动后自动连接。暂停后需手动恢复。'
                : '配置已保留。恢复后将使用原账号和授权范围，并开启自动连接。'}
            </div>
          )}
          {setup ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label>
                  App ID
                  <input
                    className={field}
                    value={id}
                    onChange={(e) => setId(e.target.value)}
                    placeholder="cli_…"
                    autoComplete="off"
                    required
                  />
                </label>
                <label>
                  App Secret
                  <input
                    type="password"
                    className={field}
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    placeholder="输入应用密钥"
                    autoComplete="new-password"
                    required
                  />
                </label>
              </div>
              {canSave && (
                <div className="space-y-1">
                  <label className="flex items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      checked={remember}
                      onChange={(e) => setRemember(e.target.checked)}
                    />
                    记住配置，启动后自动连接飞书
                  </label>
                  <p className="pl-5 text-[11px] leading-4 text-[var(--sm-muted)]">
                    {remember
                      ? '配对成功后，将凭证、配对账号和授权范围存入系统凭证库。'
                      : '默认仅本次使用。请只在受信任的电脑上开启。'}
                  </p>
                </div>
              )}
            </>
          ) : editing ? (
            <p className="rounded-lg bg-amber-500/10 p-2.5 leading-5">
              保存后自动重连，无需重新配对。旧卡片和当前选择会失效。已发送的任务仍在本机执行，
              结果不再回传，请到本机接手。
            </p>
          ) : (
            <FeishuConnectionInfo
              status={status}
              selfCheck={state.selfCheck}
              refreshPairing={state.refreshPairing}
              onEdit={() => {
                if (!status.settings) return
                setConfirmForget(false)
                setDraft(status.settings)
                setEditing(true)
              }}
            />
          )}
          {(setup || editing) && (
            <>
              <FeishuPermissions dirs={dirs} value={draft} change={setDraft} />
              {!available && (
                <p role="status" className="text-amber-500">
                  {editing
                    ? '保存将停止所有项目、回复、提问和待办共享，保留本人配对。'
                    : '请至少选择一个项目或开启每日待办。'}
                </p>
              )}
            </>
          )}
          {!editing && (setup || enabled || status.saved) && (
            <div className="space-y-1">
              <label className="flex items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={state.confirmSend}
                  onChange={(e) => state.changeConfirmation(e.target.checked)}
                />
                发送前确认
              </label>
              <p className="pl-5 text-[11px] leading-4 text-[var(--sm-muted)]">
                {state.confirmSend
                  ? '每条任务先在飞书预览，确认后再发送给终端。'
                  : '普通消息将直接交给选中的 AI 执行，可能产生模型费用。新建或恢复会话仍需确认。'}
              </p>
            </div>
          )}
          {status.checks?.reactionError && (
            <p role="status" className="rounded-lg bg-amber-500/10 p-2.5 leading-5">
              表情反馈暂不可用，任务不受影响。{status.checks.reactionError}。请检查应用权限
              im:message.reactions:write_only。
            </p>
          )}
          {!editing && status.phase === 'paired' && !status.saved && canSave && (
            <div className="space-y-1">
              <button
                type="button"
                disabled={!!status.busy}
                className="font-medium text-blue-500"
                onClick={() => void state.remember()}
              >
                {status.busy === 'write' ? '正在保存…' : '记住配置，启动后自动连接飞书'}
              </button>
              <p className="text-[11px] leading-4 text-[var(--sm-muted)]">
                将凭证、配对账号和授权范围存入系统凭证库。
              </p>
            </div>
          )}
          {status.storageError && (
            <p role="alert" className="text-red-500">
              {status.storageError}
            </p>
          )}
          {status.problem && (
            <p role="alert" className="text-red-500">
              {status.problem}
            </p>
          )}
          <details className="rounded-lg bg-[var(--sm-inset)] px-3 py-2 leading-5 text-[var(--sm-muted)]">
            <summary className="cursor-pointer text-[var(--sm-fg)]">飞书后台配置</summary>
            <div className="mt-2 select-text break-all">
              <p>
                1. 在飞书开放平台为企业自建应用添加机器人。应用身份权限需开通
                im:message.p2p_msg:readonly（接收私聊）、im:message:send_as_bot（回复）。
              </p>
              <p>
                2. 表情反馈需 im:message.reactions:write_only。接收图片另需
                im:message:readonly（获取单聊、群组消息，权限范围较大，按需开通）。
                不启用这两项仍可收发文字。
              </p>
              <p>
                3. 本机连接后，事件与回调均选长连接。事件添加 im.message.receive_v1， 回调添加
                card.action.trigger。
              </p>
              <p>
                4. 如需底部菜单，添加事件 application.bot.menu_v6。建议使用悬浮菜单，三个一级入口
                均选推送事件，分别配置会话 sm_sessions、待处理 sm_progress、待办 sm_todos。
              </p>
              <p>5. 发布应用版本，在机器人私聊发送配对指令。完成后可在这里发送自检卡。</p>
            </div>
          </details>
          {!editing &&
            (status.saved || state.blocked) &&
            !status.busy &&
            (confirmForget ? (
              <div className="flex items-center gap-3">
                <span className="mr-auto">清除后需重新输入凭证并配对。</span>
                <button type="button" onClick={() => setConfirmForget(false)}>
                  取消
                </button>
                <button type="button" className="text-red-500" onClick={() => disconnect(true)}>
                  确认清除
                </button>
              </div>
            ) : (
              <button type="button" className="text-red-500" onClick={() => setConfirmForget(true)}>
                {enabled ? '断开并清除配置' : state.blocked ? '清除旧配置' : '清除已保存的配置'}
              </button>
            ))}
        </div>
        <div className="flex justify-end gap-3 border-t border-[var(--sm-border)] px-5 py-3">
          <button
            type="button"
            className="rounded-lg px-3 py-2 hover:bg-[var(--sm-hover)]"
            onClick={editing ? () => setEditing(false) : close}
          >
            {editing ? '取消修改' : setup ? '取消' : '关闭窗口'}
          </button>
          {editing ? (
            <button type="submit" className={primary} disabled={!!status.busy || !changed}>
              保存授权
            </button>
          ) : enabled ? (
            <button
              type="button"
              disabled={!!status.busy}
              className="rounded-lg bg-red-500/10 px-4 text-red-500 disabled:opacity-50"
              onClick={() => disconnect()}
            >
              {status.saved ? '暂停连接' : '断开连接'}
            </button>
          ) : !setup ? (
            <button
              type="button"
              className={primary}
              disabled={!!status.busy}
              onClick={() => {
                setConfirmForget(false)
                void state.restore()
              }}
            >
              恢复连接
            </button>
          ) : (
            <button
              type="submit"
              disabled={!id.trim() || !secret.trim() || !available}
              className={primary}
            >
              连接飞书
            </button>
          )}
        </div>
      </form>
    </Modal>
  )
}
