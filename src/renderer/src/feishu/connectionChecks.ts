import { invoke } from '@tauri-apps/api/core'
import type { BotEvent } from './bot'
import { button, card, message, randomKey } from './cards'
import { layout } from './layout'

export const services = {
  online: '长连接',
  paired: '本人配对',
  text: '收到文字',
  button: '卡片点击',
  reaction: '表情回复',
  menu: '底部菜单'
}
type Service = keyof typeof services
export interface CheckResult {
  success: Partial<Record<Service, string>>
  sending?: boolean
  hint?: string
  waitingForButton?: boolean
  sendError?: string
  reactionError?: string
}

// Only allow a Feishu error code into the diagnostic report. The original
// error, card, pairing code, IDs, paths and configuration stay out of it.
export function errorCode(error: unknown) {
  return String(error).match(/飞书接口错误 (-?\d{1,10})\b/)?.[1] ?? '无错误码'
}

const testCommand = '联动自检'
const callbackPrefix = 'connection-check:'
const instructions = '请在 5 分钟内点击按钮验证卡片，并回复「联动自检」验证文字和表情。'
type Challenge = {
  key: string
  until: number
  click: boolean
  reaction: boolean
  textOnly?: boolean
}

export class ConnectionChecks {
  private result: CheckResult = { success: {} }
  private challenge?: Challenge

  constructor(
    private link: string,
    private live: () => boolean,
    private notify: (result: CheckResult) => void
  ) {}

  private update(changes: Partial<CheckResult>) {
    if (!this.live()) return
    this.result = { ...this.result, ...changes }
    this.notify(this.result)
  }

  private mark(...names: Service[]) {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    const success = { ...this.result.success }
    for (const key of names) success[key] = time
    this.update({ success })
  }

  reacted(error?: string) {
    if (!error) this.mark('reaction')
    this.update({ reactionError: error ? errorCode(error) : undefined })
  }

  restored() {
    this.mark('paired')
  }

  async start() {
    if (!this.live() || this.result.sending) return
    this.update({ sending: true, hint: undefined, sendError: undefined })
    const key = callbackPrefix + randomKey()
    this.challenge = { key, until: Date.now() + 300_000, click: false, reaction: false }
    const test = card('飞书联动自检', instructions, [button('验证卡片回调', () => message())])
    const { card: payload } = layout(test, '', () => key)
    try {
      const response = await invoke<{ status: string } | undefined>('feishu_send', {
        link: this.link,
        card: payload,
        fallback: '自检卡未送达，请回复「联动自检」验证文字和表情。',
        update: null
      })
      this.challenge.textOnly = response?.status === 'text'
      this.update({ sending: false })
      this.progress(this.challenge)
    } catch (e) {
      this.challenge = undefined
      this.update({ sending: false, sendError: errorCode(e) })
    }
  }

  private progress(test: Challenge) {
    if (test !== this.challenge) return
    let hint = instructions
    if (test.textOnly) {
      hint = test.reaction
        ? '文字和表情已验证。卡片已降级为文字，请检查卡片设置。'
        : '卡片已降级为文字。请检查卡片设置，仍可回复「联动自检」。'
    } else if (test.click) {
      hint = test.reaction
        ? '卡片回调、文字和表情已验证。'
        : '卡片回调已验证。请在私聊回复「联动自检」验证文字和表情。'
    } else if (test.reaction) {
      hint = '文字和表情已验证。请点击自检卡上的按钮。'
    }
    this.update({ hint, waitingForButton: !test.click && !test.textOnly })
  }

  // Handle our reserved probes before normal chat routing. Even an expired
  // self-check must never turn into an instruction for a selected terminal.
  receive(event: BotEvent) {
    if (event.kind === 'online') this.mark('online')
    if (event.kind === 'paired') this.mark('paired', 'text')
    if (event.kind === 'text' || event.kind === 'button' || event.kind === 'menu')
      this.mark(event.kind)
    const clicked = event.kind === 'button' && event.text?.startsWith(callbackPrefix)
    if (!clicked && !(event.kind === 'text' && event.text?.trim() === testCommand)) return false
    if (
      !this.challenge ||
      this.challenge.until < Date.now() ||
      (clicked && event.text !== this.challenge.key)
    ) {
      void this.reply('自检已过期，请从电脑的「飞书联动」重新发送自检卡。')
    } else if (clicked) {
      this.challenge.click = true
      this.progress(this.challenge)
      void this.reply('已收到卡片回调。')
    } else {
      void this.testReaction(this.challenge, event.receipt)
    }
    return true
  }

  private async testReaction(test: Challenge, receipt?: string) {
    try {
      if (!receipt) throw Error('缺少回执')
      await invoke('feishu_react', { link: this.link, receipt, status: 'done' })
      this.reacted()
      test.reaction = true
      this.progress(test)
    } catch (e) {
      this.reacted(String(e))
      await this.reply('已收到文字，表情回复失败。请在电脑的「飞书联动」检查应用权限。')
    }
  }

  private async reply(fallback: string) {
    if (!this.live()) return
    try {
      await invoke('feishu_send', { link: this.link, card: null, fallback, update: null })
    } catch (e) {
      this.update({ sendError: errorCode(e) })
    }
  }
}
