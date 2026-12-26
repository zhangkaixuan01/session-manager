import { useState } from 'react'
import { Clipboard, Check } from 'lucide-react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import type { FeishuState } from './useFeishu'

export function FeishuConnectionInfo({ status }: Pick<FeishuState, 'status'>) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const pair = '配对 ' + status.code
  return (
    <>
      {status.phase === 'online' && (
        <div className="rounded-lg bg-blue-500/10 p-3">
          <p>在飞书私聊机器人，10 分钟内发送以下配对指令。</p>
          <div className="mt-2 flex items-center justify-between gap-2">
            <code className="select-text text-sm">{pair}</code>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-blue-500"
              onClick={() =>
                void writeText(pair)
                  .then(() => setCopied(true))
                  .catch(() => setCopyFailed(true))
              }
            >
              {copied ? <Check size={14} /> : <Clipboard size={14} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          <p className="mt-2 text-[var(--sm-muted)]">请勿转发。超时请断开重连。</p>
        </div>
      )}
      {copyFailed && status.phase === 'online' && (
        <p role="alert" className="text-red-500">
          请选中配对指令手动复制。
        </p>
      )}
      {status.phase === 'paired' && (
        <p className="rounded-lg bg-emerald-500/10 p-3 leading-5">
          在机器人私聊发「#」查看当前会话，「##」列出会话，「#2」切换到 2 号。 也可以发「新建」
          {status.settings?.shareTodos && '「待办」'}或「更多」。关闭此窗口后仍会保持连接。
          <br />
          从飞书发起的任务会自动回复，需要你确认时会发卡片。送达后电脑不会重复通知。
        </p>
      )}
      {status.phase === 'paired' && (
        <div className="flex justify-between gap-3 text-[var(--sm-muted)] tabular-nums">
          <span>卡片点击 · {status.received?.button ?? '尚未收到'}</span>
          <span>底部菜单 · {status.received?.menu ?? '尚未收到'}</span>
        </div>
      )}
      {status.settings && (
        <div className="space-y-2 text-[var(--sm-muted)]">
          <p>
            开放目录 {status.settings.projects.length} 个　·　待办
            {status.settings.shareTodos ? '已开启' : '已关闭'}　·　回复摘要
            {status.settings.preview ? '已开启' : '已关闭'}
          </p>
          {status.settings.preview && (
            <p>
              从飞书新建 Claude、Codex 或 Gemini
              会话，可在私聊中处理支持的提问和单次授权。发送「esc」可中断当前任务。
            </p>
          )}
          {status.settings.projects.map((dir) => (
            <div className="break-all font-mono" key={dir}>
              {dir}
            </div>
          ))}
        </div>
      )}
    </>
  )
}
