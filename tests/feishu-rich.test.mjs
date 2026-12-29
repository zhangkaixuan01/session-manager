import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] }
})
const { readableReply, renderReply } = await server
  .ssrLoadModule('/src/renderer/src/feishu/richReply.ts')
  .finally(() => server.close())
const richReply = (...args) => renderReply(...args).post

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

test('code blocks preserve their contents and isolate inner Markdown from surrounding prose', () => {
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
  const answer = [...code, '示例 `**保留**`，**重点**', '```', '# 未闭合'].join('\n')
  assert.deepEqual(richReply(source, answer).zh_cn.content, [
    [bold(source)],
    [{ tag: 'code_block', text: '# 原样\n```\n**代码**' }],
    [{ tag: 'code_block', text: '**代码**' }],
    [plain('    # 保留')],
    [plain('\t**缩进**')],
    [bold('a` **保留**')],
    ...code.slice(-3).map((line) => [plain(line)]),
    [{ tag: 'md', text: '示例 `**保留**`，**重点**' }],
    [plain('```')],
    [plain('# 未闭合')]
  ])
  const literal = '| a | b |\n|---|---|\n| a | b |\n**bold**'
  assert.deepEqual(richReply(source, '```ts\n' + literal + '\n```').zh_cn.content[1], [
    { tag: 'code_block', language: 'typescript', text: literal }
  ])
  for (const open of ['```sh\n# literal', '`multi\n**text**\n`', '    # code'])
    assert.equal(richReply(source, open), undefined)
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

test('narrow tables use one native md paragraph, including alignment and code cells', () => {
  const text = '## 统计\r\n组件 | 通过 | 失败\r\n:--- | ---: | ---:\r\n`app` | 12 | 0\r\n后端 | 8 | 1\r\n请复查。'
  const { post, fallback } = renderReply(source, text)
  assert.deepEqual(post.zh_cn.content, [
    [bold(source)],
    [bold('统计')],
    [{ tag: 'md', text: '| 组件 | 通过 | 失败 |\n| :--- | ---: | ---: |\n| `app` | 12 | 0 |\n| 后端 | 8 | 1 |' }],
    [plain('请复查。')]
  ])
  assert.equal(fallback, readableReply(text))
  assert.doesNotMatch(fallback, /[|`]|---/)
  assert.match(fallback, /组件　app\n通过　12 · 失败　0/)
})

test('a wide report has one consistent set of named fields per record and keeps the destination', () => {
  const text = [
    '`api` 和 `ui` 已检查。',
    '',
    '| 仓库 | 当前分支 | 落后远端 | 领先远端 | 未提交改动 | 本地 HEAD |',
    '|---|:---|---:|---:|---:|---|',
    '| `api` | `feature/notifications` | 0 | 0 | 0 项 | `abcd123` 检查结果 |',
    '| `ui`（前端） | `main` | 0 | 1 | 2 项 | `1234def` 新建页面 |',
    '',
    '**提醒** 检查 `ui`。'
  ].join('\n')
  const destination = '当前选中 #2 · Gemini'
  const { post, fallback } = renderReply(source, text, destination)
  const rows = post.zh_cn.content
  assert.deepEqual(rows[0], [bold(source)])
  assert.deepEqual(rows.at(-1), [bold(destination)])
  assert.deepEqual(rows[3], [bold('仓库　api')])
  assert.deepEqual(rows[4], [{ tag: 'md', text: '当前分支　`feature/notifications`' }])
  assert.doesNotMatch(JSON.stringify(rows), /\||---/)
  assert.equal(fallback, [
    'api 和 ui 已检查。', '',
    '仓库　api', '当前分支　feature/notifications',
    '落后远端　0 · 领先远端　0', '未提交改动　0 项', '本地 HEAD　abcd123 检查结果', '',
    '仓库　ui（前端）', '当前分支　main',
    '落后远端　0 · 领先远端　1', '未提交改动　2 项', '本地 HEAD　1234def 新建页面', '',
    '提醒 检查 ui。'
  ].join('\n'))
})

test('literal pipes, missing cells, multiple tables and long values keep their meaning', () => {
  const first = '| 名称 | 说明 |\n| --- | --- |\n| `a|b` | A\\|B |\n| 无 | |'
  const second = '文件 | 分支\n---|---\napp | feature/a-very-long-readable-branch'
  const result = readableReply(first + '\n\n' + second)
  assert.equal(result, '名称　a|b\n说明　A|B\n\n名称　无\n说明　—\n\n文件　app\n分支　feature/a-very-long-readable-branch')
  for (const input of ['ls | grep test', 'a | b\n---|---', '| a | b |\n| -- | -- | -- |\n| 1 | 2 |',
    '| a | b |\n|--|--|\n| wrong | number | here |']) {
    assert.equal(richReply(source, input), undefined)
    assert.equal(readableReply(input), input)
  }
})

test('inline code, checklist and bullets work without leaking markup or changing commands', () => {
  const text = '执行 `echo **raw**`\n- [x] **检查 `ui`**\n- [ ] 核对\n* 运行 `pnpm test`'
  const rows = richReply(source, text).zh_cn.content
  assert.deepEqual(rows[1], [{ tag: 'md', text: '执行 `echo **raw**`' }])
  assert.equal(readableReply(text), '执行 echo **raw**\n☑ 检查 ui\n☐ 核对\n• 运行 pnpm test')
  assert.equal(readableReply('``a`b``'), 'a`b')
  assert.equal(readableReply('未配对的 `string'), '未配对的 `string')
})

test('user-controlled active syntax is never routed to the md parser', () => {
  for (const raw of ['<at user_id="all">', '![a](img_demo)', '[a](file:///demo)', 'https://example.invalid',
    'www.example.invalid', 'a@example.invalid', 'a&b', 'C:\\demo']) {
    const text = '`文` ' + raw + '\n\nX | Y\n---|---\nZ | ' + raw
    const { post, fallback } = renderReply(source, text)
    assert.ok(post.zh_cn.content.flat().every((part) => part.tag === 'text'))
    assert.equal(fallback.split(raw).length, 3)
  }
})

test('repeated wide headers cannot crowd the last row out of the plain fallback', () => {
  const text = ['字段'.repeat(30) + ' | 值', '---|---',
    ...Array.from({ length: 125 }, (_, i) => i + ' | OK')].join('\n')
  const { fallback } = renderReply(source, text)
  assert.ok(fallback.length < 2000)
  assert.ok(fallback.endsWith('124 · OK'))
})
