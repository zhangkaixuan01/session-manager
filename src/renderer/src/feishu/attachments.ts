import { invoke } from '@tauri-apps/api/core'
import { button, card, short, type Card } from './cards'
import type { Request } from './bot'

export class Attachments {
  private paths = new Set<string>()
  constructor(private link: string) {}
  clean(text: string) {
    for (const path of this.paths) text = text.replaceAll(path, '[飞书图片]')
    text = text.replaceAll('/private[飞书图片]', '[飞书图片]')
    return text
  }
  async input(req: Request) {
    if (!req.imageId) return req.text
    const path = await invoke<string>('feishu_image', { link: this.link, imageId: req.imageId })
    this.paths.add(path)
    if (path.startsWith('/var/')) this.paths.add('/private' + path)
    if (path.startsWith('/private/var/')) this.paths.add(path.slice(8))
    return (
      req.text + '\n请查看本机图片「' + path + '」。如果无法读取，请说明原因，不要猜测图片内容。'
    )
  }
  compose(
    req: Request,
    source: string | undefined,
    send: () => Card | Promise<Card>,
    select: () => Card
  ): Card {
    const caption = req.text
    const submit = (text: string, choose = false) => {
      if (req.used) throw Error('图片已提交或已取消。')
      req.text = text || '请分析这张图片。'
      req.label = '🖼 图片 · ' + req.text
      return choose ? select() : send()
    }
    return {
      ...card(
        '图片 · 待发送',
        source ? '仅发给 ' + source : '先选择接收图片的会话。',
        short(caption, 220),
        '图片将交给 AI，请先检查敏感信息。',
        [
          ...(source
            ? [button(caption ? '发送图片' : '分析图片', () => submit(caption), true)]
            : []),
          button(source ? '重选会话' : '选择会话', () => submit(caption, true)),
          button('取消', () => {
            req.used = true
            return card('已取消，图片未发送。')
          })
        ]
      ),
      imageExpiresAt: req.imageExpiresAt,
      compose: {
        after: true,
        placeholder: source
          ? caption
            ? '改写说明，回车发送'
            : '输入问题，回车发送'
          : '输入问题，回车选会话',
        run: (text) => submit(text)
      }
    }
  }
}
