import type { Card, Control } from './cards'

const plain = (content: string) => ({ tag: 'plain_text', content })
function line(content: string, small = false) {
  // All user-authored titles, prompts and output are inert plain text.
  return {
    tag: 'div',
    text: { ...plain(content), ...(small ? { text_size: 'notation', text_color: 'grey' } : {}) }
  }
}
function column(elements: unknown[], grow = true) {
  return {
    tag: 'column',
    ...(grow ? { width: 'weighted', weight: 1 } : { width: 'auto' }),
    vertical_align: 'center',
    vertical_spacing: 'small',
    elements
  }
}
function columns(items: unknown[]) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'medium', columns: items }
}

function deadline(until: number) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000))
  const time = new Date(until).toLocaleTimeString('zh-CN', { hour12: false })
  return `有效至 ${time} · 此消息发出时剩余 ${seconds} 秒`
}

export type Outbound = {
  card: ReturnType<typeof layout>['card']
  fallback: string
  updateOnly: boolean
}

export function layout(
  input: Card,
  code: string,
  bind: (b: Control) => string,
  field?: string
) {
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
      fallback: [input.title, ...lines].filter(Boolean).join('\n'),
      updateOnly: false
    }
  }
  const highlighted = rows.some(
    (row) => typeof row === 'object' && !Array.isArray(row) && row.highlighted
  )
  const primary = input.sensitive
    ? undefined
    : buttons.find((b) => b.primary) ?? (highlighted || input.neutral ? undefined : buttons[0])
  const title = Array.from(input.title).slice(0, 100).join('')
  const elements: unknown[] = []
  const fallback = [title]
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
      size: 'small',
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
      const count = row.some((b) => Array.from(b.label).length > 6) || row.length === 4 ? 2 : 3
      for (let i = 0; i < row.length; i += count) {
        const part = row.slice(i, i + count)
        elements.push(columns(part.map((b) => column([control(b, true)]))))
      }
    } else {
      const items = [column([line(row.title), ...(row.detail ? [line(row.detail, true)] : [])])]
      if (row.control) items.push(column([control(row.control, false, row.title)], false))
      else fallback.push(row.title)
      fallback.push(row.detail)
      elements.push(columns(items))
      if (row.highlighted) elements.push({ tag: 'hr' })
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
        width_mode: 'default',
        enable_forward: false,
        summary: { content: title }
      },
      header: { title: plain(title), template: input.color },
      body: {
        direction: 'vertical',
        vertical_spacing: 'small',
        padding: '8px 12px 8px 12px',
        elements
      }
    },
    fallback: fallback.filter(Boolean).join('\n')
  }
}
