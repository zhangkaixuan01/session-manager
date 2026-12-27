import type { Card, Control } from './cards'
import type { RichPost } from './richReply'

const plain = (content: string) => ({ tag: 'plain_text', content })
function line(content: string, small = false, selected = false) {
  // All user-authored titles, prompts and output are inert plain text.
  return {
    tag: 'div',
    text: {
      ...plain(content),
      ...(small ? { text_size: 'notation', text_color: 'grey' } : {}),
      ...(selected ? { text_size: 'heading-4', text_color: 'green' } : {})
    }
  }
}
function column(elements: unknown[], grow = true, inset = false) {
  return {
    tag: 'column',
    ...(grow ? { width: 'weighted', weight: 1 } : { width: 'auto' }),
    vertical_align: 'center',
    vertical_spacing: 'small',
    ...(inset ? { padding: '6px 6px 6px 6px' } : {}),
    elements
  }
}
function columns(items: unknown[], selected = false) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'medium',
    ...(selected ? { background_style: 'green-50' } : {}),
    columns: items
  }
}

// Allow for avatar, chat gutters, and larger type on a 320px phone. Preserve
// action order so text shortcuts and callbacks address exactly the same row.
function actionRows(buttons: Control[], sensitive: boolean) {
  const width = (b: Control) => Array.from(b.label).length
  if (buttons.length === 3 && buttons.every((b) => width(b) <= 3)) return [buttons]
  const groups: Control[][] = []
  for (let i = 0; i < buttons.length; ) {
    const first = buttons[i]
    const next = buttons[i + 1]
    const full =
      !next ||
      width(first) > 5 ||
      width(next) > 5 ||
      (buttons.length === 3 && i === 0 && first.primary && !sensitive)
    groups.push(full ? [first] : [first, next])
    i += full ? 1 : 2
  }
  return groups
}

function headerIcon(input: Card) {
  if (input.sensitive || input.color === 'red') return 'warning_outlined'
  if (input.color === 'turquoise') return 'done_outlined'
  if (input.color === 'orange' || /^待处理/.test(input.title)) return 'bell_outlined'
  if (input.color === 'green') return 'done_outlined'
  if (/^(最近|历史|T\d+)/.test(input.title)) return 'time_outlined'
  return 'chat_outlined'
}

function deadline(until: number) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000))
  const time = new Date(until).toLocaleTimeString('zh-CN', { hour12: false })
  return `有效至 ${time} · 发出时剩余 ${seconds} 秒`
}

export type Outbound = {
  card: ReturnType<typeof layout>['card']
  post?: RichPost
  fallback: string
  updateOnly: boolean
}

export function layout(input: Card, code: string, bind: (b: Control) => string, field?: string) {
  const rows = input.rows.filter((row) =>
    typeof row === 'string' || Array.isArray(row) ? !!row.length : true
  )
  const buttons = rows.flatMap((row) =>
    typeof row === 'string' ? [] : Array.isArray(row) ? row : row.control ? [row.control] : []
  )
  // A card without actions is just a message. Only in-place edits need
  // a card payload to remove controls from an already consumed prompt.
  if (!buttons.length && !field && !input.updateOnly) {
    const lines = rows.flatMap((row) =>
      typeof row === 'string' ? [row] : Array.isArray(row) ? [] : [row.title, row.detail]
    )
    return {
      card: null,
      ...(input.post ? { post: input.post } : {}),
      fallback: [input.title, input.subtitle, ...lines].filter(Boolean).join('\n'),
      updateOnly: false
    }
  }
  const primary = input.sensitive ? undefined : buttons.find((b) => b.primary)
  const title = Array.from(input.title).slice(0, 100).join('')
  const elements: unknown[] = []
  const fallback = [title]
  // Feishu truncates a header subtitle to a single line. Put instructions
  // and project names that might wrap in a plain-text body element instead.
  const subtitle = input.subtitle
  const inline = !!subtitle && Array.from(subtitle).length <= 14 && !subtitle.includes('\n')
  if (subtitle) {
    fallback.push(subtitle)
    if (!inline) elements.push(line(subtitle, true))
  }
  if (input.expiresAt) {
    const time = deadline(input.expiresAt)
    elements.push(line(time, true))
    fallback.push(time)
  }
  let index = 0
  const compose =
    input.compose && field
      ? {
          tag: 'input',
          name: field,
          width: 'fill',
          input_type: 'text',
          max_length: 1000,
          placeholder: plain(input.compose.placeholder),
          behaviors: [{ type: 'callback', value: { sm: field } }]
        }
      : null
  if (compose && !input.compose?.after) elements.push(compose)
  function control(b: Control, fill: boolean, item?: string) {
    fallback.push(`${++index}. ${b.label}${item ? ' · ' + item : ''}`)
    return {
      tag: 'button',
      text: plain(b.label),
      type: b === primary ? 'primary_filled' : 'default',
      size: fill ? 'large' : 'medium',
      ...(fill ? { width: 'fill' } : {}),
      behaviors: [{ type: 'callback', value: { sm: bind(b) } }]
    }
  }
  for (const row of rows) {
    if (typeof row === 'string') {
      fallback.push(row)
      elements.push(
        line(
          row,
          /^(按钮无响应|已刷新|可发|也可|直接发|第 \d+ \/|发送「|完成后|仅显示|普通文字)/.test(row)
        )
      )
    } else if (Array.isArray(row)) {
      for (const part of actionRows(row, !!input.sensitive)) {
        elements.push(columns(part.map((b) => column([control(b, true)]))))
      }
    } else {
      const items = [
        column(
          [
            line(row.title, false, row.highlighted),
            ...(row.detail ? [line(row.detail, true)] : [])
          ],
          true,
          row.highlighted
        )
      ]
      if (row.control)
        items.push(column([control(row.control, false, row.title)], false, row.highlighted))
      else fallback.push(row.title)
      fallback.push(row.detail)
      elements.push(columns(items, row.highlighted))
    }
  }
  if (compose && input.compose?.after) elements.push(compose)
  if (buttons.length) {
    const hint = input.sensitive
      ? `核对完整操作后，回复「操作 ${code} 序号」，将序号换成你的选择。如有疑问请在电脑处理。`
      : input.neutral
        ? `按钮无响应？发「操作 ${code} 序号」，将序号换成你的选择。`
        : `按钮无响应？发「操作 ${code} 1」执行第一个按钮，末位换成对应序号。`
    fallback.push(hint)
  }
  return {
    updateOnly: !!input.updateOnly,
    card: {
      schema: '2.0',
      config: {
        update_multi: true,
        width_mode:
          input.sensitive || rows.some((r) => typeof r === 'string' && r.length > 180)
            ? 'default'
            : 'compact',
        enable_forward: false,
        summary: { content: title }
      },
      header: {
        title: plain(title),
        ...(inline ? { subtitle: plain(subtitle) } : {}),
        icon: { tag: 'standard_icon', token: headerIcon(input) },
        template: input.color,
        padding: '8px 12px 8px 12px'
      },
      body: {
        direction: 'vertical',
        vertical_spacing: 'medium',
        padding: '8px 12px 8px 12px',
        elements
      }
    },
    fallback: fallback.filter(Boolean).join('\n')
  }
}
