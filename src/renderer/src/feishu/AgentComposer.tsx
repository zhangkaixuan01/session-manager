import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AgentPrompt } from '@shared/types'
import type { AgentSession } from './agentSession'
import { handlePaneShortcut } from '../terminal/pane/paneShortcuts'
import type { LivePaneRef } from '../terminal/pane/paneTypes'

const control =
  'shrink-0 rounded-lg border border-[var(--sm-border-strong)] bg-[var(--sm-control)] px-2.5 py-1 hover:bg-[var(--sm-hover-strong)] aria-pressed:border-[var(--sm-accent)] aria-pressed:text-[var(--sm-accent)] disabled:opacity-45'
function Prompt({ agent, id, content }: { agent: AgentSession; id: string; content: AgentPrompt }) {
  const [values, setValues] = useState<string[]>([])
  const answer = (kind: string) =>
    agent.answer(id, { kind, values: kind === 'answers' ? values : undefined })
  return (
    <div className="max-h-48 overflow-auto pb-2">
      {content.kind === 'permission' ? (
        <>
          <div className="font-medium">
            {content.tool} · {content.cwd}
          </div>
          <pre className="my-2 whitespace-pre-wrap break-all">{content.details}</pre>
          <button className={control} onClick={() => answer('allow')}>
            允许一次
          </button>{' '}
          <button className={control} onClick={() => answer('deny')}>
            拒绝
          </button>
        </>
      ) : (
        <>
          {content.questions.map((q, i) => {
            const set = (text: string) => {
              const next = values.slice()
              next[i] = text
              setValues(next)
            }
            return (
              <div className="mb-2" key={i}>
                <div className="mb-1">{q.question}</div>
                {q.options.map((o) => (
                  <button
                    key={o.label}
                    className={control}
                    title={o.description}
                    aria-pressed={values[i] === o.label}
                    onClick={() => set(o.label)}
                  >
                    {values[i] === o.label ? '✓ ' : ''}
                    {o.label}
                  </button>
                ))}
                {q.custom !== false && (
                  <input
                    placeholder="自定义回答"
                    maxLength={1000}
                    className="mt-1 w-full rounded border border-[var(--sm-border)] p-1"
                    value={values[i] || ''}
                    onChange={(e) => set(e.target.value)}
                  />
                )}
              </div>
            )
          })}
          <button
            className={control}
            disabled={!content.questions.every((_, i) => values[i]?.trim())}
            onClick={() => answer('answers')}
          >
            提交回答
          </button>
        </>
      )}
    </div>
  )
}

export function AgentComposer({
  agent,
  latestRef,
  field
}: {
  agent: AgentSession
  latestRef: LivePaneRef
  field: React.RefObject<HTMLTextAreaElement | null>
}) {
  const { draft, phase, prompt } = useSyncExternalStore(agent.subscribe, agent.snapshot)
  useEffect(() => {
    agent.focus = () => field.current?.focus()
    return () => {
      agent.focus = undefined
    }
  }, [agent, field])
  const busy = phase === 'working'
  return (
    <div className="max-h-[75%] shrink-0 overflow-auto border-t border-[var(--sm-border)] px-3 py-2.5 text-xs">
      {prompt && <Prompt key={prompt.id} agent={agent} {...prompt} />}
      <div className="flex items-center gap-2">
        <textarea
          ref={field}
          rows={2}
          aria-label="联动会话输入"
          value={draft}
          onChange={(e) => agent.edit(e.target.value)}
          placeholder={
            busy
              ? prompt
                ? '等待确认…'
                : '正在执行…'
              : phase === 'idle'
                ? '发消息 · Shift + Enter 换行'
                : phase === 'starting'
                  ? '正在连接本机 CLI…'
                  : '请检查 CLI 登录和版本…'
          }
          className="sm-agent-input min-w-0 flex-1 resize-none rounded-[10px] border border-[var(--sm-border-strong)] bg-[var(--sm-inset)] px-2.5 py-1.5 text-[13px] focus:border-[var(--sm-ring)] focus:outline-none"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
            if (handlePaneShortcut(e.nativeEvent, latestRef.current)) return
            if (e.key === 'Escape' && busy) {
              e.preventDefault()
              agent.stop()
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void agent.send()
            }
          }}
        />
        {busy ? (
          <button className={control} onClick={() => agent.stop()}>
            停止
          </button>
        ) : (
          <button
            className="shrink-0 rounded-full bg-[var(--sm-action)] px-3 py-1.5 font-medium text-white enabled:hover:brightness-110 disabled:opacity-45"
            disabled={!draft.trim() || phase !== 'idle'}
            onClick={() => void agent.send()}
          >
            发送
          </button>
        )}
      </div>
    </div>
  )
}
