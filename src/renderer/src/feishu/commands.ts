import type { ProviderId } from '@shared/types'

const menus: Record<string, string> = {
  sm_sessions: '会话',
  sm_todos: '待办',
  sm_more: '更多',
  sm_new: '新建',
  sm_recent: '最近会话',
  sm_wait: '待我处理',
  sm_progress: '进度',
  sm_unlink: '解除选中',
  sm_settings: '提醒设置'
}
export function menuCommand(key: string) {
  return Object.hasOwn(menus, key) ? menus[key] : '更多'
}
type Command =
  | {
      kind:
        | 'choices'
        | 'current'
        | 'list'
        | 'retired'
        | 'help'
        | 'more'
        | 'waiting'
        | 'progress'
        | 'unlink'
        | 'paired'
        | 'malformed'
        | 'ambiguous'
    }
  | { kind: 'shortcut' | 'todo' | 'task' | 'history'; text: string }
  | { kind: 'stop'; number?: number }
  | { kind: 'direct'; number: number; text?: string; once: boolean }
  | { kind: 'create'; name: string; provider?: ProviderId }
  | { kind: 'result'; action: string; id: string }

// A command may consume the whole message or none of it. In particular a
// sentence beginning with “选择 1” must never be shortened and sent to #1.
export function parseCommand(original: string): Command {
  if (/^正文\s+/.test(original)) return { kind: 'task', text: original.replace(/^\S+\s+/, '') }
  // Normalize only a destination prefix. Never change digits, symbols or
  // whitespace inside a prompt or an explicit 正文 message.
  const text = original
    .replace(/^(?:(?:仅发\s*)?[#＃]+|(?:切换|选择)\s*(?:[到至]\s*)?(?:会话\s*)?[#＃]*)[０-９0-9]*/, (prefix) =>
      prefix.replace(/[＃０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    )
    .replace(/^((?:每日|昨日)?)[待代]办(?=\s|[：:]|$)/, '$1待办')
    .replace(/^(?:今日|我的)[待代]办(?=\s|[：:]|$)/, '待办')
    .replace(/^((?:每日|昨日)?待办|修改\s+[a-f\d]{6})\s*[：:]\s*/i, '$1 ')
    .replace(/^转代办(?=\s|T|$)/i, '转待办')
    .trimEnd()
  if (/^操作\s+[a-f0-9]{6}\s+\d+$/i.test(text)) return { kind: 'shortcut', text }
  if (/^操作(?:\s|$)/.test(text)) return { kind: 'choices' }
  if (text === '#') return { kind: 'current' }
  if (['##', '会话', '我的会话', '状态', '切换会话', '选择会话', '会话列表'].includes(text))
    return { kind: 'list' }
  const stop = /^(?:esc|停止)$/i
  if (stop.test(text)) return { kind: 'stop' }
  const select = /^(?:切换|选择)\s*(?:[到至]\s*)?(?:会话\s*)?#?(\d+)$/.exec(text)
  if (select) return { kind: 'direct', number: Number(select[1]), once: false }
  if (/^(?:切换|选择)\s*(?:[到至]\s*)?(?:会话\s*)?(?:[#＃]|[0-9０-９])/.test(text))
    return { kind: 'ambiguous' }
  const direct = /^(仅发\s*)?#(\d+)(?:\s+([\s\S]+))?$/.exec(text)
  if (direct && (!direct[1] || direct[3])) {
    const number = Number(direct[2])
    if (direct[3] && stop.test(direct[3].trim())) return { kind: 'stop', number }
    return { kind: 'direct', number, text: direct[3], once: !!direct[1] }
  }
  if (/^(?:#+\s*[+＋\-－]?[0-9０-９]|仅发\s*#)/.test(text)) return { kind: 'malformed' }
  if (/^(?:提醒设置|(?:开启|关闭)(?:任务提醒|(?:待办|代办)?简报))(?:\s|$)/.test(text))
    return { kind: 'retired' }
  if (text === '帮助') return { kind: 'help' }
  if (text === '更多' || text === '菜单') return { kind: 'more' }
  if (text === '待我处理') return { kind: 'waiting' }
  if (text === '待处理' || text === '进度') return { kind: 'progress' }
  const result = /^(结果|继续读|补发|停止跟踪|转待办|交接)\s*(T\d+)$/i.exec(text)
  if (result) return { kind: 'result', action: result[1], id: result[2].toUpperCase() }
  if (text === '解除选中') return { kind: 'unlink' }
  const history = /^(?:最近会话|历史|历史会话|恢复会话|搜索会话)(?:\s+(.+))?$/.exec(text)
  if (history) return { kind: 'history', text: history[1]?.trim() ?? '' }
  if (/^新建(?:会话)?(?:\s|$)/.test(text)) {
    const name = text.replace(/^新建(?:会话)?/, '').trim()
    const parts = /^(claude|codex|gemini)(?:\s+(.+))?$/i.exec(name)
    if (
      !parts &&
      /^新建\s/.test(text) &&
      (/^(?:一[个份条张套种]|几个|这个|一些|并)/.test(name) || /\s/.test(name))
    )
      return { kind: 'ambiguous' }
    return {
      kind: 'create',
      name: parts ? (parts[2] ?? '') : name,
      provider: parts?.[1].toLowerCase() as ProviderId | undefined
    }
  }
  if (/^(?:(?:每日|昨日)?待办|修改\s+[a-f\d]{6})(?:\s|$)/i.test(text)) return { kind: 'todo', text }
  // Near misses must not become direct prompts in the selected session.
  // Keep ordinary instructions such as “修改 README” unambiguous.
  if (/^(?:修改\s*[a-f\d]{6}|转待办(?:\s|[：:T]|$))/i.test(text)) return { kind: 'ambiguous' }
  if (/^(?:今日|我的|每日|昨日)?[待代]办[，,]/.test(text)) return { kind: 'ambiguous' }
  if (/^配对(?:\s|$)/.test(text)) return { kind: 'paired' }
  return { kind: 'task', text: original }
}
