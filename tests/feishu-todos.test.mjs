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
const [
  { TodoCards },
  { Controls, card, button, message },
  model,
  { sameTodo },
  { Bot },
  terminal,
  { parseCommand },
  { previewMove, commitMove }
] = await Promise.all([
  server.ssrLoadModule('/src/renderer/src/feishu/todoCards.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/cards.ts'),
  server.ssrLoadModule('/src/renderer/src/components/todos/todoModel.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/todos.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/bot.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/terminal.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/commands.ts'),
  server.ssrLoadModule('/src/renderer/src/components/todos/todoOrder.ts')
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
    isEditing: () => false,
    async change(action, text, todo) {
      if (todo && !rows.some((entry) => sameTodo(entry, todo))) throw Error('已变化')
      if (action === 'edit') rows = rows.map((row) => row.id === todo.id ? { ...todo, text } : row)
      if (action === 'toggle') rows = model.toggleDailyTodo(rows, todo.id, today, Date.now())
      if (action === 'add') rows = model.addDailyTodo(rows, text, today, Date.now())
      return todo && rows.find((it) => it.id === todo.id)
    }
  }
  const todos = new TodoCards(() => store, (t) => message('分派 ' + t.text))
  const controls = new Controls()
  const render = (item) => controls.render(item)
  const click = async (view, label, index = 0) =>
    render(await controls.click(key(view, label, index)))
  return { read, todos, controls, render, click, store }
}

test('todo punctuation and near-command typos never dispatch as an ordinary prompt', () => {
  for (const input of ['待办：确认文档', '代办 : 确认文档', '今日待办：确认文档', '待办 确认文档'])
    assert.deepEqual(parseCommand(input), { kind: 'todo', text: '待办 确认文档' })
  assert.deepEqual(parseCommand('我的代办'), { kind: 'todo', text: '待办' })
  assert.deepEqual(parseCommand('修改 abc123：新内容'), { kind: 'todo', text: '修改 abc123 新内容' })
  assert.deepEqual(parseCommand('转代办 T1'), { kind: 'result', action: '转待办', id: 'T1' })
  for (const input of ['修改 abc123新内容', '修改abc123 说明', '转待办 T 1', '转待办：T1'])
    assert.equal(parseCommand(input).kind, 'ambiguous')
  for (const input of ['修改 README', '修改代码', '待办事项怎么同步'])
    assert.deepEqual(parseCommand(input), { kind: 'task', text: input })
  assert.deepEqual(parseCommand('正文 待办：确认文档'), { kind: 'task', text: '待办：确认文档' })
})

test('sorting projects only the moved row onto the latest list and rejects changed groups', () => {
  const { read } = fixture(3)
  const [a, b, c] = read()
  const move = { day: a.activeDate, source: a.id, anchor: b.id, after: true, completed: false }
  assert.deepEqual(previewMove(read(), move), [b, a, c])
  assert.deepEqual(read(), [a, b, c])
  const newer = model.addDailyTodo([{ ...a, text: '改名' }, b, c], 'new', a.activeDate, 5)
  const changed = model.toggleDailyTodo(newer, c.id, a.activeDate, 6)
  const final = commitMove(changed, move)
  assert.equal(final[0].text, '改名')
  for (const i of [1, 2, 3]) assert.equal(final[i], changed[i])
  assert.deepEqual(model.todosOnDay(final, a.activeDate).map((r) => r.id), [b.id, a.id, newer[3].id, c.id])
  const stale = model.toggleDailyTodo(changed, b.id, a.activeDate, 7)
  assert.equal(commitMove(stale, move), stale)
  const tightlySpaced = read().map((r, sortOrder) => ({ ...r, sortOrder }))
  const ordered = model.todosOnDay(commitMove(tightlySpaced, move), a.activeDate)
  assert.deepEqual(ordered.map((r) => r.id), [b.id, a.id, c.id])
  assert.ok(ordered.every((r) => Number.isSafeInteger(r.sortOrder)))
})

test('local edit locks are checked at assignment and again just before dispatch', async () => {
  const { store, click, render } = fixture(1)
  const [item] = store.read()
  let v
  const todos = new TodoCards(() => store, (_, version) => {
    v = version
    return message('picker')
  })
  const detail = () => click(render(todos.list()), '处理')
  const open = await detail()
  store.isEditing = (id) => id === item.id
  await assert.rejects(click(open, '发给会话'), /正在电脑上编辑/)
  store.isEditing = () => false
  await click(await detail(), '发给会话')
  assert.ok(todos.canDispatch(item, v))
  store.isEditing = (id) => id === item.id
  assert.throws(() => todos.check(item, v), /正在电脑上编辑/)
  assert.equal(todos.canDispatch(item, v), false)
})

test('undo never adopts another completion during a slow flush, including timestamp ties', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 8, 1, 12) })
  const { todos, store, click, render } = fixture(1)
  const toggle = () => store.change('toggle', '', store.read()[0])
  const original = store.change
  let release
  store.change = async (...args) => {
    const saved = await original(...args)
    store.change = original
    await new Promise((resolve) => (release = resolve))
    return saved
  }
  const pending = click(await click(render(todos.list()), '处理'), '标记完成')
  await new Promise((resolve) => setImmediate(resolve))
  await toggle()
  await toggle()
  release()
  const stale = await pending
  assert.ok(!buttons(stale).some((b) => b.text.content === '撤销'))
  assert.ok(store.read()[0].completed)
  await toggle()
  const undo = await click(await click(render(todos.list()), '处理'), '标记完成')
  await toggle()
  await toggle()
  await assert.rejects(click(undo, '撤销'), /已变更/)
  assert.ok(store.read()[0].completed)
})

test('todo list separates item actions and retains page after edit, completion and cancel', async () => {
  const { todos, controls, read, render, click } = fixture(8)
  const list = await click(render(todos.list()), '下一页')
  assert.equal(buttons(list).filter((b) => b.text.content === '处理').length, 4)
  assert.doesNotMatch(list.fallback, /标记完成|发给会话|修改/)
  const choices = render(controls.choices()).fallback
  assert.match(choices, /1\. 处理 · 任务 5/)
  assert.match(choices, /2\. 处理 · 任务 6/)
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

test('empty list accepts the first item inline, hides finished items and offers scoped undo', async () => {
  const { todos, read, render, click, controls } = fixture(0)
  const empty = render(todos.list())
  assert.match(empty.fallback, /还没有待办/)
  const added = render(await controls.click(field(empty), '整理报表'))
  assert.match(added.fallback, /整理报表/)
  await assert.rejects(controls.click(field(empty), '重复添加'), /过期/)
  const completed = await click(await click(added, '处理'), '标记完成')
  assert.match(completed.fallback, /全部完成/)
  assert.doesNotMatch(completed.fallback, /处理 · 整理报表/)
  assert.ok(field(completed))
  const fresh = render(todos.list())
  assert.doesNotMatch(fresh.fallback, /整理报表/)
  const finished = await click(fresh, '已完成')
  assert.match(finished.fallback, /整理报表/)
  const detail = await click(finished, '查看')
  assert.doesNotMatch(detail.fallback, /发给会话|验收/)
  const restored = await click(detail, '恢复到今天')
  assert.match(restored.fallback, /处理 · 整理报表/)
  await assert.rejects(click(completed, '撤销'), /变更|过期/)
  const completedAgain = await click(await click(restored, '处理'), '标记完成')
  await click(completedAgain, '撤销')
  assert.equal(read().length, 1)
  assert.equal(read()[0].completed, false)
  await assert.rejects(click(completedAgain, '撤销'), /过期/)
})

test('mobile lists keep compact titles, full text in details and section-specific pagination', async () => {
  const { todos, read, render, click, controls } = fixture(11)
  const text = '确认明细\n' + '长'.repeat(80) + '任务末尾'
  read()[0].text = text
  const list = render(todos.list())
  assert.doesNotMatch(list.fallback, /任务末尾/)
  const detail = await click(list, '处理')
  assert.match(detail.fallback, /任务末尾/)
  assert.equal((await click(detail, '发给会话')).fallback, '分派 ' + text)
  for (let i = 0; i < 5; i++) {
    const first = await click(render(todos.list()), '处理')
    await click(first, '标记完成')
  }
  const pending = await click(render(todos.list()), '下一页')
  assert.match(pending.fallback, /任务 10/)
  const finished = await click(await click(pending, '已完成'), '下一页')
  assert.match(finished.fallback, /任务 5/)
  assert.doesNotMatch(finished.fallback, /任务 10/)
  const edit = await click(await click(finished, '查看'), '修改')
  const saved = render(await controls.click(field(edit), '完成项已改名'))
  assert.match(saved.fallback, /今日已完成[\s\S]+完成项已改名/)
  assert.match(saved.fallback, /第 2 \/ 2 页/)
  const back = await click(saved, '今天')
  assert.match(back.fallback, /任务 10/)
  assert.doesNotMatch(back.fallback, /完成项已改名/)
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

test('local midnight closes prior edit codes, details, undo and stale inline additions', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 9, 23, 59) })
  const { todos, controls, read, render, click } = fixture(2)
  read()[0].text = '跨日测试' + '长'.repeat(40)
  const list = render(todos.list())
  const undo = await click(await click(list, '处理'), '标记完成')
  const completed = await click(render(todos.list()), '已完成')
  const detail = await click(completed, '查看')
  const edit = await click(await click(completed, '查看'), '修改')
  const code = edit.fallback.match(/修改 (\w+) 新的内容/)[1]
  const add = render(todos.yesterdayExtra('昨日清单'))
  const inline = render(todos.list())
  const pending = await click(render(todos.list()), '处理')
  const before = structuredClone(read())
  t.mock.timers.tick(61_000)
  await assert.rejects(todos.update('修改 ' + code + ' 旧编辑码'), /日期已变化/)
  await assert.rejects(controls.click(field(edit), '旧输入框'), /过期/)
  await assert.rejects(click(detail, '恢复到今天'), /过期/)
  await assert.rejects(click(completed, '查看'), /日期已变化/)
  await assert.rejects(click(undo, '撤销'), /日期已变化|过期/)
  await assert.rejects(click(pending, '发给会话'), /过期/)
  await assert.rejects(controls.click(field(inline), '过期添加'), /日期已变化/)
  await assert.rejects(click(add, '添加到今天'), /日期已变化|过期/)
  const yesterday = await click(render(todos.list(true)), '查看')
  assert.match(yesterday.fallback, /跨日测试/)
  assert.deepEqual(
    buttons(yesterday).map((b) => b.text.content),
    ['返回清单']
  )
  assert.deepEqual(read(), before)
})

test('a carried task requires a fresh completion card after midnight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 9, 23, 59) })
  const { todos, read, render, click } = fixture(1)
  const original = read()[0]
  todos.dispatched(original, '#1 A', () => true, 'T1')
  todos.settled(original, '已回复', '完成了', true, 'T1')
  const reply = render(card('结果', [todos.completion(original, 'T1')]))
  t.mock.timers.tick(61_000)
  await assert.rejects(click(reply, '标记完成'), /变更|过期/)
  assert.equal(original.completed, false)
  read()[0] = { ...original, activeDate: model.getLocalDateKey() }
  const current = await click(render(todos.list()), '验收')
  await click(current, '标记完成')
  assert.equal(read()[0].completed, true)
})

test('expired assignment revisions never revive a picker from before dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 10, 12) })
  const { store, controls, render, click } = fixture(1)
  const versions = []
  const todos = new TodoCards(
    () => store,
    (todo, version) => {
      versions.push(version)
      return card('分派', [
        button('提交', () => {
          todos.check(todo, version)
          return message('可以提交')
        })
      ])
    }
  )
  const original = store.read()[0]
  const open = async (label, action) => click(await click(render(todos.list()), label), action)
  await open('处理', '发给会话')
  todos.dispatched(original, '#1 A', () => true, 'T1')
  todos.settled(original, '已回复', '完成了', true, 'T1')
  t.mock.timers.tick(3_590_000)
  const view = await open('验收', '重新分派')
  t.mock.timers.tick(11_000)
  await assert.rejects(controls.click(key(view, '提交')), /变更|过期/)
  const fresh = await open('处理', '发给会话')
  assert.throws(() => todos.check(original, versions[0]), /变更/)
  assert.equal((await click(fresh, '提交')).fallback, '可以提交')
})

test('one accepted dispatch invalidates sibling pickers even after the answer arrives', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 10, 12) })
  const { store } = fixture(1)
  const inputs = []
  const messages = []
  const panes = {}
  const settings = { projects: ['/demo'], shareTodos: true, preview: true }
  terminal.shareProjects(new Set(settings.projects))
  t.after(() => terminal.shareProjects(new Set()))
  for (const id of ['A', 'B']) {
    const pane = {
      id,
      cwd: '/demo',
      agentKind: 'codex',
      launchKind: 'codex',
      structured: true,
      status: 'idle',
      customTitle: id,
      turnSeq: 0,
      incarnation: 1
    }
    panes[id] = pane
    const agent = { snapshot: () => ({ phase: 'idle' }), begin: () => ++pane.turnSeq }
    const events = { pane, activity: { phase: 'running', agent }, latestRef: { current: { pane } } }
    t.after(terminal.registerTarget(events, 'fixture-' + id))
  }
  globalThis.window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (cmd, payload) => {
        if (cmd !== 'feishu_input') return
        inputs.push(payload.paneId)
        const pane = panes[payload.paneId]
        pane.settledDoneTurnSeq = pane.turnSeq
        payload.onPrompt.onmessage({ result: { failed: false, body: '完成了' } })
        return 'turn-' + pane.id
      }
    }
  }
  t.after(() => {
    delete globalThis.window
  })
  const bot = new Bot(
    'fixture',
    settings,
    () => ({ workspace: { panes }, allSessions: [] }),
    () => store,
    () => true,
    async (view) => {
      messages.push(view)
    },
    () => false,
    async () => {}
  )
  bot.connectionChanged(true)
  const send = async (kind, text) => {
    const before = messages.length
    await bot.handle({ kind, text })
    return messages[before]
  }
  const click = (view, label, index) => send('button', key(view, label, index))
  const list = await send('text', '待办')
  const choose = async () => click(await click(list, '处理'), '发给会话')
  const first = await choose()
  const second = await choose()
  await click(first, '发送到此', 0)
  assert.deepEqual(inputs, ['A'])
  await bot.check()
  t.mock.timers.tick(2_000)
  await bot.check()
  const ready = await send('text', '待办')
  assert.match(ready.fallback, /待验收/)
  assert.match((await click(second, '发送到此', 1)).fallback, /已分派|过期/)
  assert.deepEqual(inputs, ['A'])
  const reassign = await click(await click(ready, '验收'), '重新分派')
  await click(reassign, '发送到此', 1)
  assert.deepEqual(inputs, ['A', 'B'])
  bot.dispose()
})

test('todo assignment follows the item, requires manual completion and rejects previous results', async () => {
  const { todos, read, render, click } = fixture(1)
  const original = read()[0]
  const old = await click(render(todos.list()), '处理')
  todos.dispatched(original, '#3 测试 · Claude', () => true, 'T1')
  const busy = render(todos.list())
  assert.match(busy.fallback, /#3 · 处理中/)
  const progress = await click(busy, '进度')
  assert.doesNotMatch(progress.fallback, /发给会话|标记完成/)
  await assert.rejects(click(old, '标记完成'), /过期/)
  todos.settled(original, '已回复', '', true, 'T1')
  todos.settled(original, '已回复', '第一轮结果', true, 'T1')
  assert.ok(todos.canComplete(original, 'T1'))
  const first = render(card('结果', [todos.completion(original, 'T1')]))
  const ready = render(todos.list())
  assert.match(ready.fallback, /待验收/)
  assert.match((await click(ready, '验收')).fallback, /第一轮结果/)
  assert.match((await click(progress, '刷新进度')).fallback, /第一轮结果/)
  assert.equal(read()[0].completed, false)
  todos.dispatched(original, '#4 新窗口 · Codex', () => true, 'T2')
  todos.settled(original, '已回复', '第一轮结果重发', true, 'T1')
  assert.equal(todos.canComplete(original, 'T1'), false)
  await assert.rejects(click(first, '标记完成'), /重新分派/)
  todos.settled(original, '终端报错', '第二轮失败', false, 'T2')
  const failed = await click(render(todos.list()), '查看')
  assert.match(failed.fallback, /第二轮失败/)
  assert.match(failed.fallback, /重新分派/)
  assert.doesNotMatch(failed.fallback, /标记完成|第一轮结果/)
  todos.dispatched(original, '#3 测试 · Claude', () => true, 'T3')
  todos.settled(original, '已回复', '第三轮结果', true, 'T3')
  const retried = render(card('结果补发', [todos.completion(original, 'T1')]))
  await assert.rejects(click(retried, '标记完成'), /重新分派/)
  await click(await click(render(todos.list()), '验收'), '标记完成')
  assert.equal(read()[0].completed, true)
  assert.doesNotMatch(JSON.stringify(read()), /结果|Claude/)
})

test('revoked session access closes the result and its previous action shortcuts', async () => {
  const { todos, read, render, click, controls } = fixture(1)
  const todo = read()[0]
  let canShare = true
  todos.dispatched(todo, '#8 Demo · Gemini', () => canShare, 'T1')
  todos.settled(todo, '已回复', '联动节选', true, 'T1')
  const result = await click(render(todos.list()), '验收')
  assert.match(result.fallback, /联动节选/)
  canShare = false
  assert.doesNotMatch(render(controls.choices()).fallback, /联动节选/)
  await assert.rejects(click(result, '标记完成'), /过期/)
  assert.doesNotMatch((await click(render(todos.list()), '处理')).fallback, /联动节选|#8/)
  assert.equal(read()[0].completed, false)
})

test('long results expand in place and lose their actions after the assignment expires', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { todos, read, render, click, controls } = fixture(1)
  const todo = read()[0]
  todos.dispatched(todo, '#3 评审 · Claude', () => true, 'T1')
  todos.settled(todo, '已回复', '一\n二\n三\n结论在最后一行', true, 'T1')
  const compact = await click(render(todos.list()), '验收')
  assert.match(compact.fallback, /一\n二\n三…/)
  assert.doesNotMatch(compact.fallback, /结论在最后一行/)
  const expanded = await click(compact, '展开结果')
  assert.match(expanded.fallback, /结论在最后一行/)
  await assert.rejects(click(compact, '标记完成'), /过期/)
  const collapsed = await click(expanded, '收起结果')
  assert.doesNotMatch(collapsed.fallback, /结论在最后一行/)
  now += 3600001
  assert.doesNotMatch(render(controls.choices()).fallback, /结论在最后一行|标记完成/)
  await assert.rejects(click(collapsed, '标记完成'), /过期/)
  assert.equal(todos.canComplete(todo, 'T1'), false)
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

test('routing accepts full-width addresses without changing task text or escaping near misses', () => {
  for (const input of ['＃1 你好＃１', '#１ 你好＃１', '＃１　你好＃１']) {
    assert.deepEqual(parseCommand(input), { kind: 'direct', number: 1, text: '你好＃１', once: false })
  }
  assert.deepEqual(parseCommand('仅发 ＃１２ 任务３'), { kind: 'direct', number: 12, text: '任务３', once: true })
  assert.deepEqual(parseCommand('切换到 ＃１'), { kind: 'direct', number: 1, once: false })
  assert.deepEqual(parseCommand('正文 ＃１ 原文'), { kind: 'task', text: '＃１ 原文' })
  assert.deepEqual(parseCommand('＃１ esc'), { kind: 'stop', number: 1 })
  assert.deepEqual(parseCommand('＃＃'), { kind: 'list' })
  for (const s of ['＃１检查', '#-1 任务', '＃＋２ 任务', '仅发 ＃１', '＃ ２ 你好', '选择 ＃３ 这段', '切换到 #1 并执行', '待办，开会'])
    assert.ok(['ambiguous','malformed'].includes(parseCommand(s).kind),s)
  for (const s of ['切换到开发分支', '文档 ＃１２', '仅发送摘要', '１２３个例子', '切换' + ' '.repeat(8000) + '分支', '# 标题'])
    assert.deepEqual(parseCommand(s), { kind: 'task', text: s })
})
