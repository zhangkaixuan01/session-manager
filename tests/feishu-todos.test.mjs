import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

// Load the same TypeScript and JSX dependencies used by the app. No network,
// desktop APIs, application credentials or persistent storage are involved.
const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] }
})
const [{ TodoCards }, { Controls, card, button, message }, model, { sameTodo }] =
  await Promise.all([
    server.ssrLoadModule('/src/renderer/src/feishu/todoCards.ts'),
    server.ssrLoadModule('/src/renderer/src/feishu/cards.ts'),
    server.ssrLoadModule('/src/renderer/src/components/todos/todoModel.ts'),
    server.ssrLoadModule('/src/renderer/src/feishu/todos.ts')
  ]).finally(() => server.close())

function buttons(view) {
  return view.card.body.elements
    .flatMap((row) => row.columns ?? [])
    .flatMap((column) => column.elements)
    .filter((el) => el.tag === 'button')
}
function key(view, label, index = 0) {
  const b = buttons(view).filter((b) => b.text.content === label)[index]
  assert.ok(b, label + ' missing on ' + view.card.header.title.content)
  return b.behaviors[0].value.sm
}
function field(view) {
  return view.card.body.elements.find((row) => row.tag === 'input').behaviors[0].value.sm
}
function fixture(n = 4) {
  const today = model.getLocalDateKey()
  let rows = []
  for (let i = 1; i <= n; i++) rows = model.addDailyTodo(rows, '任务 ' + i, today, i)
  const read = () => rows
  const store = {
    read,
    async change(action, text, todo) {
      if (todo && !rows.some((entry) => sameTodo(entry, todo))) throw Error('已变化')
      if (action === 'edit') rows = rows.map((row) => row.id === todo.id ? { ...todo, text } : row)
      if (action === 'toggle') rows = model.toggleDailyTodo(rows, todo.id, today, Date.now())
      if (action === 'add') rows = model.addDailyTodo(rows, text, today, Date.now())
    }
  }
  const todos = new TodoCards(() => store, (t) => message('分派 ' + t.text))
  const controls = new Controls()
  const render = (item) => controls.render(item)
  const click = async (view, label, index = 0) =>
    render(await controls.click(key(view, label, index)))
  return { read, todos, controls, render, click }
}

test('todo list separates item actions and retains page after edit, completion and cancel', async () => {
  const { todos, controls, read, render, click } = fixture(8)
  const list = await click(render(todos.list()), '下一页')
  assert.equal(buttons(list).filter((b) => b.text.content === '处理').length, 4)
  assert.doesNotMatch(list.fallback, /标记完成|发给会话|修改/)
  const choices = render(controls.choices()).fallback
  assert.match(choices, /1\. 处理 · ○ 任务 5/)
  assert.match(choices, /2\. 处理 · ○ 任务 6/)
  const edit = await click(await click(list, '处理'), '修改')
  assert.match(edit.fallback, /任务 5/)
  const another = await click(list, '处理', 1)
  const confirmed = await click(another, '标记完成')
  assert.match(confirmed.fallback, /第 2 \/ 2 页/)
  assert.equal(read()[5].completed, true)
  await assert.rejects(click(list, '处理', 1), /已变更|过期/)
  const saved = render(await controls.click(field(edit), '只改 5'))
  assert.match(saved.fallback, /已保存修改 · 只改 5/)
  assert.match(saved.fallback, /第 2 \/ 2 页/)
  assert.equal(read()[4].text, '只改 5')
  await assert.rejects(controls.click(field(edit), '旧提交'), /过期/)
  const edit2 = await click(await click(saved, '处理'), '修改')
  const code = edit2.fallback.match(/修改 (\w+) 新的内容/)[1]
  assert.match((await click(edit2, '取消修改')).fallback, /第 2 \/ 2 页/)
  await assert.rejects(controls.click(field(edit2), '不能保存'), /过期/)
  await assert.rejects(todos.update('修改 ' + code + ' 不能保存'), /有效编号/)
  assert.equal(read()[4].text, '只改 5')
})

test('yesterday is read-only and an extra argument needs explicit confirmation', async () => {
  const { todos, read, render, click } = fixture(1)
  const yesterday = model.shiftDateKey(model.getLocalDateKey(), -1)
  Object.assign(read()[0], { activeDate: yesterday, completed: true })
  const list = render(todos.list(true))
  assert.match(list.fallback, /只读/)
  assert.doesNotMatch(list.fallback, /处理|修改|恢复|发给会话/)
  assert.ok(!list.card.body.elements.some((e) => e.tag === 'input'))
  read()[0].text = '昨日任务\n' + '旧'.repeat(320) + '尾注'
  const long = render(todos.list(true))
  assert.doesNotMatch(long.fallback, /尾注/)
  const detail = await click(long, '查看')
  assert.match(detail.fallback, /尾注/)
  assert.deepEqual(buttons(detail).map((b) => b.text.content), ['返回清单'])
  const offer = render(todos.yesterdayExtra('复盘'))
  assert.equal(read().length, 1)
  await click(offer, '取消')
  await assert.rejects(click(offer, '添加到今天'), /过期/)
  await click(render(todos.yesterdayExtra('复盘')), '添加到今天')
  assert.equal(read().length, 2)
  assert.equal(read()[1].text, '复盘')
})

test('todo assignment follows the item, requires manual completion and rejects previous results', async () => {
  const { todos, read, render, click } = fixture(1)
  const original = read()[0]
  const old = await click(render(todos.list()), '处理')
  todos.dispatched(original, '#3 测试 · Claude', () => true, 'T1')
  const busy = render(todos.list())
  assert.match(busy.fallback, /#3 · 处理中/)
  assert.doesNotMatch((await click(busy, '处理')).fallback, /发给会话|标记完成/)
  await assert.rejects(click(old, '标记完成'), /过期/)
  todos.settled(original, '已回复', '', true, 'T1')
  todos.settled(original, '已回复', '第一轮结果', true, 'T1')
  assert.ok(todos.canComplete(original, 'T1'))
  const first = render(card('结果', [todos.completion(original, 'T1')]))
  const ready = render(todos.list())
  assert.match(ready.fallback, /有结果，待验收/)
  assert.match((await click(ready, '处理')).fallback, /第一轮结果/)
  assert.equal(read()[0].completed, false)
  todos.dispatched(original, '#4 新窗口 · Codex', () => true, 'T2')
  todos.settled(original, '已回复', '第一轮结果重发', true, 'T1')
  assert.equal(todos.canComplete(original, 'T1'), false)
  await assert.rejects(click(first, '标记完成'), /重新分派/)
  todos.settled(original, '终端报错', '第二轮失败', false, 'T2')
  const failed = await click(render(todos.list()), '处理')
  assert.match(failed.fallback, /第二轮失败/)
  assert.doesNotMatch(failed.fallback, /标记完成|第一轮结果/)
  todos.dispatched(original, '#3 测试 · Claude', () => true, 'T3')
  todos.settled(original, '已回复', '第三轮结果', true, 'T3')
  const retried = render(card('结果补发', [todos.completion(original, 'T1')]))
  await assert.rejects(click(retried, '标记完成'), /重新分派/)
  await click(await click(render(todos.list()), '处理'), '标记完成')
  assert.equal(read()[0].completed, true)
  assert.doesNotMatch(JSON.stringify(read()), /结果|Claude/)
})

test('revoked session access closes the result and its previous action shortcuts', async () => {
  const { todos, read, render, click, controls } = fixture(1)
  const todo = read()[0]
  let canShare = true
  todos.dispatched(todo, '#8 Demo · Gemini', () => canShare, 'T1')
  todos.settled(todo, '已回复', '联动节选', true, 'T1')
  const result = await click(render(todos.list()), '处理')
  assert.match(result.fallback, /联动节选/)
  canShare = false
  assert.doesNotMatch(render(controls.choices()).fallback, /联动节选/)
  await assert.rejects(click(result, '标记完成'), /过期/)
  assert.doesNotMatch((await click(render(todos.list()), '处理')).fallback, /联动节选|#8/)
  assert.equal(read()[0].completed, false)
})

test('permission buttons stay neutral and text options retain full context and validity', async () => {
  const controls = new Controls()
  let active = true
  let decisions = 0
  const request = {
    ...card('需要确认 · #2 API', 'Bash · /demo', 'printf hello', [
      button('允许一次', () => { decisions++; return message('ok') }, true),
      button('拒绝', () => message('no'))
    ]),
    expiresAt: Date.now() + 300000,
    sensitive: true,
    valid: () => active
  }
  const view = controls.render(request)
  assert.ok(buttons(view).every((b) => b.type === 'default'))
  const fallback = () => controls.render(controls.choices()).fallback
  for (const text of [view.fallback, fallback()]) {
    assert.match(text, /#2 API[\s\S]+剩余[\s\S]+Bash · \/demo\nprintf hello/)
    assert.doesNotMatch(text, /操作 \w+ 1|执行第/)
  }
  const code = view.fallback.match(/操作 (\w+) 序号/)[1]
  const queued = controls.choices()
  assert.equal(queued.valid(), true)
  active = false
  assert.equal(queued.valid(), false)
  assert.doesNotMatch(fallback(), /允许一次|printf hello/)
  await assert.rejects(controls.shortcut('操作 ' + code + ' 1'), /过期/)
  active = true
  await controls.shortcut('操作 ' + code + ' 1')
  await assert.rejects(controls.click(key(view, '允许一次')), /过期/)
  assert.equal(decisions, 1)
  assert.doesNotMatch(fallback(), /允许一次/)
  const huge = controls.render({ ...request, rows: ['x'.repeat(5200), ...request.rows] })
  assert.equal(huge.card, null)
  assert.doesNotMatch(huge.fallback, /允许一次/)
  const stale = controls.render({ ...request, expiresAt: Date.now() - 1 })
  assert.equal(stale.card, null)
  assert.doesNotMatch(stale.fallback, /允许一次|printf hello/)
})
