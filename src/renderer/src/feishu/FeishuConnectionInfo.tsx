import { useEffect, useState } from 'react'
import { Clipboard, Check } from 'lucide-react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { services, errorCode } from './connectionChecks'
import type { FeishuState } from './useFeishu'

function Pairing({
  code,
  expiresAt,
  refresh
}: {
  code: string
  expiresAt: number
  refresh: () => Promise<void>
}) {
  const [now, setNow] = useState(Date.now)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const expired = !code || !seconds
  const pair = '配对 ' + code
  useEffect(() => {
    if (expired) return
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [expired])
  async function copy() {
    if (Date.now() >= expiresAt) {
      setNow(Date.now())
      return
    }
    setError('')
    try {
      await writeText(pair)
      setCopied(true)
    } catch {
      setError('请选中配对指令手动复制。')
    }
  }
  return (
    <div className="rounded-lg bg-blue-500/10 p-3">
      {expired ? (
        <div className="flex items-center justify-between gap-2">
          <span>配对码已过期</span>
          <button
            type="button"
            className="text-blue-500 disabled:opacity-50"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError('')
              void refresh()
                .catch(() => setError('刷新失败，请检查连接后重试。'))
                .finally(() => setBusy(false))
            }}
          >
            {busy ? '刷新中…' : '刷新配对码'}
          </button>
        </div>
      ) : (
        <>
          <p>在飞书私聊机器人，发送以下配对指令。请勿转发。</p>
          <div className="mt-2 flex items-center justify-between gap-2">
            <code className="select-text text-sm">{pair}</code>
            <span className="text-[var(--sm-muted)] tabular-nums">
              剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-blue-500"
              onClick={copy}
            >
              {copied ? <Check size={14} /> : <Clipboard size={14} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-500">
          {error}
        </p>
      )}
    </div>
  )
}

export function FeishuConnectionInfo({
  status,
  selfCheck,
  refreshPairing,
  onEdit
}: Pick<FeishuState, 'status' | 'selfCheck' | 'refreshPairing'> & { onEdit: () => void }) {
  const { settings, checks } = status
  const paired = status.phase === 'paired'
  const editable = paired || (status.phase === 'retry' && !!checks?.success.paired)
  return (
    <>
      {status.phase === 'online' && (
        <Pairing
          key={status.code}
          code={status.code ?? ''}
          expiresAt={status.codeExpiresAt ?? 0}
          refresh={refreshPairing}
        />
      )}
      {paired && (
        <p className="rounded-lg bg-emerald-500/10 p-2.5 leading-5">
          {settings?.projects.length
            ? '私聊发「会话」选目标，「#」查看当前会话，「esc」请求中断。发「待处理」看进度，「待我处理」只看提问和确认。'
            : '未开放会话。可通过「修改授权」选择项目。'}
          {settings?.shareTodos && ' 发「待办」查看今日清单。'}关闭窗口后仍保持连接。
        </p>
      )}
      {settings && (
        <section className="space-y-2 leading-5">
          <div className="flex items-center justify-between font-medium">
            共享范围
            {editable && (
              <button
                type="button"
                className="text-blue-500 disabled:opacity-50"
                disabled={!!status.busy}
                onClick={onEdit}
              >
                修改授权
              </button>
            )}
          </div>
          <p className="text-[var(--sm-muted)]">
            开放目录 {settings.projects.length} 个　·　待办
            {settings.shareTodos ? '已开启' : '已关闭'}　·　回复正文
            {settings.preview ? '已开启' : '已关闭'}　·　提问
            {(settings.allowPrompts ?? settings.preview) ? '已开启' : '已关闭'}
          </p>
          {settings.projects.length > 0 && (
            <div className="max-h-20 overflow-y-auto rounded-lg bg-[var(--sm-inset)] px-2 py-1">
              {settings.projects.map((dir) => (
                <div className="break-all font-mono text-[11px]" key={dir}>
                  {dir}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {(checks || status.phase === 'retry') && (
        <Diagnostics status={status} selfCheck={selfCheck} />
      )}
    </>
  )
}

function Diagnostics({ status, selfCheck }: Pick<FeishuState, 'status' | 'selfCheck'>) {
  const [copy, setCopy] = useState('')
  const { checks } = status
  const lines = (Object.keys(services) as (keyof typeof services)[]).map(
    (key) =>
      services[key] + ' · ' + (checks?.success[key] ?? (key === 'menu' ? '可选，未收到' : '未验证'))
  )
  function copyReport() {
    const report = [
      '飞书联动 · ' + status.phase,
      ...lines,
      status.problem && '连接或投递异常 · ' + errorCode(status.problem),
      checks?.sendError && '自检消息异常 · ' + checks.sendError,
      checks?.reactionError && '表情异常 · ' + checks.reactionError
    ]
      .filter(Boolean)
      .join('\n')
    void writeText(report)
      .then(() => setCopy('已复制脱敏诊断'))
      .catch(() => setCopy('复制失败，请重试'))
  }
  return (
    <section className="space-y-2 rounded-lg border border-[var(--sm-border)] p-3">
      <div className="flex justify-between gap-3 font-medium">
        本次连接 · 最近成功时间
        <button type="button" className="text-blue-500" onClick={copyReport}>
          {copy || '复制脱敏诊断'}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-x-2 gap-y-1.5 select-text text-[var(--sm-muted)] tabular-nums">
        {lines.map((line) => (
          <span key={line}>{line}</span>
        ))}
      </div>
      {status.phase === 'paired' && (
        <>
          <button
            type="button"
            disabled={!!status.busy || !!checks?.sending}
            className="rounded-md bg-blue-500/10 px-2.5 py-1.5 font-medium text-blue-500 disabled:opacity-50"
            onClick={selfCheck}
          >
            {checks?.sending ? '正在发送…' : '发送自检卡给自己'}
          </button>
          <div role="status" className="leading-5 text-[var(--sm-muted)]">
            {checks?.sendError ? (
              <p className="text-amber-500">
                自检消息未送达（{checks.sendError}）。请检查网络、发消息权限和应用发布范围。
              </p>
            ) : (
              <p>{checks?.hint ?? '自检仅发到已配对的私聊，无需启动终端。'}</p>
            )}
            {checks?.hint && checks.waitingForButton && (
              <p>如未收到点击，请检查 card.action.trigger。</p>
            )}
            {checks?.hint && (
              <p>
                已配置底部菜单时，分别点「会话」「待处理」「待办」，核对会话列表、任务进度和今日清单。
              </p>
            )}
          </div>
        </>
      )}
    </section>
  )
}
