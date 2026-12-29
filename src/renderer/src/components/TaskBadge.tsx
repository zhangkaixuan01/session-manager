import { AlertCircle, Bell, CheckCircle2, CircleDashed, Loader } from 'lucide-react'
import type { PaneAttentionKind } from '@shared/types'

const badges = {
  'needs-input': { text: '待确认', icon: Bell, title: '等待确认或输入' },
  error: { text: '失败', icon: AlertCircle, title: '任务失败' },
  unverified: { text: '待核对', icon: CircleDashed, title: '已空闲，结果待核对' },
  done: { text: '已完成', icon: CheckCircle2, title: '任务已完成' },
  working: { text: '运行中', icon: Loader, title: '任务运行中' }
}

export function TaskBadge({
  state,
  compact = false,
  withIcon = false
}: {
  state: NonNullable<PaneAttentionKind> | 'working'
  compact?: boolean
  withIcon?: boolean
}) {
  const { text, icon: Icon, title } = badges[state]
  return (
    <span className="sm-badge" data-state={state} title={title} aria-label={text}>
      {(compact || withIcon) && <Icon size={12} aria-hidden="true" />}
      {!compact && text}
    </span>
  )
}
