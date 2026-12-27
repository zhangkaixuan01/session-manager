import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readableReply, richReply } from '../src/renderer/src/feishu/richReply.ts'

const source = '🟢 #1 数据核对 · Codex'
const plain = (text) => ({ tag: 'text', text })
const bold = (text) => ({ tag: 'text', text, style: ['bold'] })

test('short replies, session references and malformed markup remain plain text', () => {
  for (const answer of [
    '你好',
    '#2 去处理',
    '##',
    '#标题',
    '**尚未完成',
    '***',
    '\\**字面量**',
    '***不解析***',
    '** 空格 **'
  ]) {
    assert.equal(richReply(source, answer), undefined)
  }
  assert.equal(richReply('', '**内容**'), undefined)
  assert.equal(richReply(source, ''), undefined)
  assert.equal(richReply(source, 'src/**/tests/**'), undefined)
})

test('recursive globs, commands and powers keep their stars beside formatted text', () => {
  for (const line of [
    'git checkout -- **/api/**',
    '**/fixtures/**/case.ts',
    'src/**/types/**/*.ts',
    '**\\api\\**\\test',
    'x**2 + y**2'
  ]) {
    assert.equal(richReply(source, line), undefined)
    assert.deepEqual(richReply(source, '**示例**\n' + line).zh_cn.content[2], [plain(line)])
  }
})

test('native post separates source, headings, inline emphasis and all blank lines', () => {
  const original =
    '## **进度**\r\n\r\n已处理 **三项**，剩余 **两项**。\n\n\n # 结论\n  原样保留  \n'
  assert.deepEqual(richReply(source, original), {
    zh_cn: {
      content: [
        [bold(source)],
        [bold('进度')],
        [plain(' ')],
        [plain('已处理 '), bold('三项'), plain('，剩余 '), bold('两项'), plain('。')],
        [plain(' ')],
        [plain(' ')],
        [bold(' 结论')],
        [plain('  原样保留  ')],
        [plain(' ')]
      ]
    }
  })
})

test('inline, multiline, fenced and indented code do not enable or consume markup', () => {
  const code = [
    '````txt',
    '# 原样',
    '```',
    '**代码**',
    '````',
    '~~~',
    '**代码**',
    '  ~~~~',
    '    # 保留',
    '\t**缩进**',
    '``a` **保留**``',
    '`第一行',
    '# 第二行',
    '**第三行**`'
  ]
  assert.equal(richReply(source, code.join('\n')), undefined)
  const answer = [...code, '示例 `**保留**`，**重点**', '```', '# 未闭合'].join('\n')
  assert.deepEqual(richReply(source, answer).zh_cn.content, [
    [bold(source)],
    ...code.map((line) => [plain(line)]),
    [plain('示例 `**保留**`，'), bold('重点')],
    [plain('```')],
    [plain('# 未闭合')]
  ])
})

test('markup in the source, links and mention-like data are inert text', () => {
  const title = '#1 **普通标题** · Claude'
  const data = '<at user_id="all">所有人</at> [示例](https://example.invalid) @张三 _文本_'
  assert.deepEqual(richReply(title, '结果 **' + data + '**'), {
    zh_cn: { content: [[bold(title)], [plain('结果 '), bold(data)]] }
  })
})

test('a reply from another session keeps the current destination literal and distinct', () => {
  const destination = '当前选中 🟢 #2 **原样保留** · Claude'
  const answer = richReply('⚪ #1 报表 · Codex', '**成功**', destination)
  assert.deepEqual(answer.zh_cn.content.at(-1), [bold(destination)])
  assert.equal(richReply(source, '普通文字', destination), undefined)
})

test('result cards keep the visible text of posts without interpreting links or code', () => {
  const text = '## 移动验证\n结果 **427**\n<at user_id="all">\n~~~\n## **code**\n~~~'
  assert.equal(readableReply(text), '移动验证\n结果 427\n<at user_id="all">\n~~~\n## **code**\n~~~')
  assert.equal(readableReply('普通文字\n\n  测试'), '普通文字\n\n  测试')
})

test('wire limit includes UTF-8, double JSON escaping and each paragraph envelope', () => {
  const post = richReply(source, '**图**')
  const remaining = 28_000 - Buffer.byteLength(JSON.stringify(JSON.stringify(post)))
  const atLimit = '**图' + 'A'.repeat(remaining) + '**'
  assert.ok(richReply(source, atLimit))
  assert.equal(richReply(source, atLimit, '当前选中 #2'), undefined)
  assert.equal(richReply(source, atLimit.replace('图', '图A')), undefined)
  for (const value of ['图'.repeat(10_000), '"'.repeat(8_000), '\n'.repeat(1_000)])
    assert.equal(richReply(source, '**图**' + value), undefined)
})
