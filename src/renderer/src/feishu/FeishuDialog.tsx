import { useState } from 'react'
import { FolderPlus, LockKeyhole } from 'lucide-react'
import { FeishuConnectionInfo } from './FeishuConnectionInfo'
import { Modal } from '../components/Modal'
import { api } from '../api'
import type { FeishuState } from './useFeishu'

const field =
  'mt-1.5 w-full rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-inset)] px-3 py-2 font-mono text-xs focus:outline-2 focus:outline-blue-500'
const primary =
  'rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-500 disabled:opacity-50'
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
  const [projects, setProjects] = useState<string[]>([])
  const [shareTodos, setShareTodos] = useState(true)
  const [preview, setPreview] = useState(true)
  const [remember, setRemember] = useState(false)
  const [confirmForget, setConfirmForget] = useState(false)
  const [error, setError] = useState('')
  const choices = [...new Set([...projects, ...dirs.filter(Boolean)])]
  const pick = async () => {
    try {
      const dir = await api.pickDirectory(dirs[0])
      if (dir && !projects.includes(dir)) setProjects([...projects, dir])
    } catch {
      setError('未能打开目录选择器。')
    }
  }
  const enabled = status.phase !== 'off'
  const setup = !enabled && !status.saved && !status.busy
  const label =
    status.busy === 'read'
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
          if (!setup) return
          void state.connect(
            id.trim(),
            secret.trim(),
            { projects, shareTodos, preview },
            remember && canSave
          )
          setSecret('')
          setError('')
        }}
      >
        <div className="max-h-[68vh] space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex items-center gap-2 font-medium">
            <span
              className={`size-2 rounded-full ${status.phase === 'paired' ? 'bg-emerald-500' : enabled ? 'bg-amber-500' : 'bg-[var(--sm-faint)]'}`}
            />
            {label}
          </div>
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
              <div>
                <div className="mb-2 flex items-center justify-between font-medium">
                  允许访问的项目
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-blue-500"
                    onClick={() => void pick()}
                  >
                    <FolderPlus size={14} />
                    选择目录
                  </button>
                </div>
                <div className="max-h-28 overflow-y-auto rounded-lg border border-[var(--sm-border)] p-2">
                  {choices.map((dir) => (
                    <label
                      key={dir}
                      className="flex items-center gap-2 rounded px-1.5 py-1.5 hover:bg-[var(--sm-hover)]"
                    >
                      <input
                        type="checkbox"
                        checked={projects.includes(dir)}
                        onChange={(e) =>
                          setProjects(
                            e.target.checked
                              ? [...projects, dir]
                              : projects.filter((d) => d !== dir)
                          )
                        }
                      />
                      <span title={dir} className="truncate font-mono text-[11px]">
                        {dir}
                      </span>
                    </label>
                  ))}
                </div>
                <p className="mt-2 leading-5 text-[var(--sm-muted)]">
                  仅开放勾选目录内的 AI 会话。配对后新开的 AI 窗格可接收任务，CLI
                  退出会关闭进程。代理仍使用本机权限。
                </p>
              </div>
              <div className="space-y-2.5">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={shareTodos}
                    onChange={(e) => setShareTodos(e.target.checked)}
                  />
                  允许查看和修改每日待办（跨项目）
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={preview}
                    onChange={(e) => setPreview(e.target.checked)}
                  />
                  回传飞书发起任务的 AI 回复节选（最多 1,800 字）和支持的提问、单次授权请求
                </label>
              </div>
            </>
          ) : (
            <FeishuConnectionInfo status={status} />
          )}
          {(setup || enabled || status.saved) && (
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
          {status.reactionError && (
            <p role="status" className="rounded-lg bg-amber-500/10 p-2.5 leading-5">
              表情反馈暂不可用，任务不受影响。{status.reactionError}。请检查应用权限
              im:message.reactions:write_only。
            </p>
          )}
          {status.phase === 'paired' && !status.saved && canSave && (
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
          {(error || status.problem) && (
            <p role="alert" className="text-red-500">
              {error || status.problem}
            </p>
          )}
          <details className="rounded-lg bg-[var(--sm-inset)] px-3 py-2 leading-5 text-[var(--sm-muted)]">
            <summary className="cursor-pointer text-[var(--sm-fg)]">飞书后台配置</summary>
            <div className="mt-2 select-text break-all">
              <p>
                1. 添加机器人，开通应用身份权限 im:message.p2p_msg:readonly 和
                im:message:send_as_bot。
              </p>
              <p>
                2. 本机连接后，事件与回调均选长连接。事件添加
                im.message.receive_v1、application.bot.menu_v6，回调添加 card.action.trigger。
              </p>
              <p>
                3. 可选菜单事件键为 sm_sessions、sm_todos、sm_more。发布后私聊配对。仅限本人使用。
              </p>
            </div>
          </details>
          {status.saved &&
            !status.busy &&
            (confirmForget ? (
              <div className="flex items-center gap-3">
                <span className="mr-auto">清除后需重新输入凭证并配对。</span>
                <button type="button" onClick={() => setConfirmForget(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="text-red-500"
                  onClick={() => {
                    setConfirmForget(false)
                    setRemember(false)
                    setId('')
                    setProjects([])
                    void state.disconnect(true)
                  }}
                >
                  确认清除
                </button>
              </div>
            ) : (
              <button type="button" className="text-red-500" onClick={() => setConfirmForget(true)}>
                {enabled ? '断开并清除配置' : '清除已保存的配置'}
              </button>
            ))}
        </div>
        <div className="flex justify-end gap-3 border-t border-[var(--sm-border)] px-5 py-3">
          <button
            type="button"
            className="rounded-lg px-3 py-2 hover:bg-[var(--sm-hover)]"
            onClick={close}
          >
            {setup ? '取消' : '关闭窗口'}
          </button>
          {enabled ? (
            <button
              type="button"
              disabled={!!status.busy}
              className="rounded-lg bg-red-500/10 px-4 text-red-500 disabled:opacity-50"
              onClick={() => {
                setConfirmForget(false)
                void state.disconnect()
              }}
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
              disabled={!id.trim() || !secret.trim() || (!projects.length && !shareTodos)}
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
