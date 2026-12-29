import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ConfirmDialog } from '../components/ConfirmDialog'
import type { TerminalPaneCardProps } from '../terminal/pane/paneTypes'
import {
  paneInfo,
  publishPaneInfo,
  useFeishuPane,
  useProjectShared,
  usePromptsShared,
  type InterruptedInput
} from './paneInfo'
import { capabilities, needsAttention, recoverInput } from './terminal'

const explanations: Record<InterruptedInput['stage'], string> = {
  'paste-unknown': '文字可能已填入，未按回车。',
  pasted: '终端发生变化，文字可能已填入，未按回车。',
  'enter-refused': '文字已填入，回车未入队。',
  'submit-unknown': '回车结果未知，任务可能已经执行。请先核对执行记录，避免重复发送。'
}

export function PaneLink({ options, width }: { options: TerminalPaneCardProps; width: number }) {
  const { pane, onToast, onEditBinding } = options
  const shared = useProjectShared(pane.cwd)
  usePromptsShared()
  const info = useFeishuPane(pane)
  const [check, setCheck] = useState<{
    info: NonNullable<typeof info>
    id: typeof pane.boundSessionId
  }>()
  const [error, setError] = useState('')
  if (!shared || !info || pane.agentKind === 'shell' || pane.status === 'exited') return null
  const interrupted = info.interrupted?.seq === (pane.turnSeq ?? 0) ? info.interrupted : undefined
  const binding = info.binding
  if (binding || interrupted) {
    const foreign = binding === 'foreign'
    const title = foreign ? '重新关联' : binding ? '核对关联' : '核对输入'
    const confirm = () => {
      if (check?.info !== paneInfo(pane) || check?.id !== pane.boundSessionId) {
        setError('窗格状态已变化，请关闭弹窗后重新核对。')
        return
      }
      if (binding === 'manual') {
        if (pane.status !== 'idle' || needsAttention(pane)) {
          setError('当前任务仍在运行或待确认，请先在电脑上处理。')
          return
        }
        publishPaneInfo(pane, { binding: undefined, state: undefined })
      } else if (interrupted) {
        try {
          recoverInput(pane, interrupted)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
          return
        }
      } else return
      setCheck(undefined)
      onToast('info', binding ? '已核对关联，请在飞书刷新会话。' : '已解除阻断，未补发任务。')
    }
    return (
      <>
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (foreign) return onEditBinding(pane.id)
            setError('')
            setCheck({ info, id: pane.boundSessionId })
          }}
          title={foreign ? '飞书已暂停，请关联同一项目的会话' : '飞书已暂停，请在电脑上' + title}
          className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
        >
          {title}
        </button>
        {check &&
          createPortal(
            <ConfirmDialog
              title={'恢复飞书收发 · ' + title}
              confirmText="已核对，恢复接收"
              onClose={() => setCheck(undefined)}
              onConfirm={confirm}
            >
              <div className="space-y-2 break-all text-xs leading-relaxed">
                <p>{[info.number, pane.agentKind, pane.cwd].filter(Boolean).join(' · ')}</p>
                {binding ? (
                  <>
                    <p>当前关联 · {pane.boundSessionId || '无关联'}</p>
                    <p>
                      修改关联不会切换终端进程。请确认上方目录和会话 ID 与终端一致，再恢复飞书收发。
                    </p>
                  </>
                ) : (
                  interrupted && (
                    <>
                      <p>{explanations[interrupted.stage]}</p>
                      <p>
                        请先核对终端已空闲、输入框已清空。恢复不会清除草稿、补按回车或重发任务。
                      </p>
                    </>
                  )
                )}
                {error && (
                  <p role="alert" className="text-red-500">
                    {error}
                  </p>
                )}
              </div>
            </ConfirmDialog>,
            document.body
          )}
      </>
    )
  }
  if (!info.number || width < 120) return null
  const access = capabilities(pane)
  const mode = !access.writable ? '仅查看' : access.remotePrompts ? '飞书可确认' : '本机确认'
  const label = [
    '飞书 ' + info.number,
    info.selected ? '已选中' : '',
    info.project,
    info.state,
    mode
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span
      title={label}
      aria-label={label}
      className={
        'max-w-[28%] shrink-0 truncate rounded px-1 py-0.5 text-[11px] font-medium leading-[14px] ' +
        (info.selected
          ? 'bg-[var(--sm-link-bg)] text-[var(--sm-link)]'
          : 'bg-[var(--sm-inset)] text-[var(--sm-muted)]')
      }
    >
      {info.selected && width >= 170 && '● '}
      {width >= 420 ? '飞书 ' : ''}
      {info.number}
      {width >= 640 && info.state ? ' · ' + info.state : ''}
      {width >= 800 && info.project ? ' · ' + info.project : ''}
    </span>
  )
}
