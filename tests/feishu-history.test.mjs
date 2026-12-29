import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] }
})
const [
  { Bot },
  { Launcher },
  { projectLabel, sharedSessionTitle },
  { Controls },
  { publishPaneInfo, forgetPaneInfo },
  { Targets },
  { SessionPicker },
  { registerTarget, shareProjects },
  { addDailyTodo, getLocalDateKey }
] = await Promise.all([
  server.ssrLoadModule('/src/renderer/src/feishu/bot.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/launch.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/history.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/cards.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/paneInfo.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/targets.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/sessionPicker.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/terminal.ts'),
  server.ssrLoadModule('/src/renderer/src/components/todos/todoModel.ts')
]).finally(() => server.close())

const a = '/private/team-a/site'
const b = '/private/team-b/site'
const c = '/private/home'
const projects = [a, b, c]

// Feed an already completed CLI turn through the bot's real delivery and
// result views, without opening a terminal, using credentials or sending IPC.
async function completedTurn(t, result, skipFirst = false, todo = undefined) {
  const { data, state } = fixture()
  const pane = state.panes.P
  pane.turnSeq = pane.settledDoneTurnSeq = 1
  const sent = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const bot = new Bot(
    'test',
    { projects, preview: true, shareTodos: true },
    data,
    () => todo?.activeDate ? { read: () => [todo] } : null,
    () => true,
    async (payload) => {
      sent.push(payload)
      return { status: skipFirst && sent.length === 1 ? 'skipped' : 'sent' }
    },
    () => false,
    async () => {}
  )
  t.after(() => {
    bot.dispose()
    forgetPaneInfo(pane)
  })
  const settled = t.mock.method(bot.todos, 'settled')
  bot.connectionChanged(true)
  if (todo?.activeDate) bot.todos.dispatched(todo, '#1', () => true, 'T1')
  bot.replies.track({
    pane,
    todo,
    seq: pane.turnSeq,
    text: '核对',
    sent: now,
    delivery: { close() {} },
    inbox: { restrict() {}, pending: [], result, close() {} },
    identity: () => ({ source: '#1', destination: '' })
  })
  await bot.replies.check()
  now += 1500
  await bot.replies.check()
  assert.equal(sent.length, 1)
  return {
    first: sent[0],
    todoExcerpt: settled.mock.calls.at(-1)?.arguments[2],
    async command(text) {
      const before = sent.length
      await bot.handle({ kind: 'text', text })
      assert.ok(sent.length > before)
      return sent.at(-1)
    }
  }
}

test('initial delivery and retries keep a partial code fence literal', async (t) => {
  const body =
    '说明'.repeat(600) + '\n```sh\n' + '# example\n'.repeat(140) + '# echo DO_NOT_RUN\n```'
  const { first, command, todoExcerpt } = await completedTurn(t, { body, failed: false }, true, {
    id: 'test-todo'
  })
  assert.match(todoExcerpt, /中间省略[\s\S]*# echo DO_NOT_RUN/)
  for (const payload of [first, await command('补发 T1')]) {
    assert.equal(payload.post, undefined)
    assert.match(payload.fallback, /中间省略[\s\S]*# echo DO_NOT_RUN/)
  }
})

test('only intact answers are formatted on initial delivery and result cards', async (t) => {
  for (const truncated of [true, false]) {
    await t.test(truncated ? 'truncated' : 'complete', async (t) => {
      const body = '**完成**'
      const { first, command, todoExcerpt } = await completedTurn(
        t,
        { body, failed: false, truncated },
        false,
        { id: 'test-todo' }
      )
      assert.equal(todoExcerpt, truncated ? body : '完成')
      assert.equal(!!first.post, !truncated)
      assert.equal((await command('结果 T1')).fallback.includes(body), truncated)
    })
  }
})

test('a wide table remains readable on delivery, retry, task lookup and todo review', async (t) => {
  const body = [
    '检查 `api`',
    '| 项目 | 分支 | 领先 | 落后 | 备注 |',
    '|---|---|---|---|---|',
    '| `api` | `release/test` | 1 | 0 | 已核对 |',
    '| `web` | `main` | 0 | 2 | 待确认 |'
  ].join('\n')
  const { first, command, todoExcerpt } = await completedTurn(t, { body, failed: false }, true, {
    id: 'test-table'
  })
  const retry = await command('补发 T1')
  const result = await command('结果 T1')
  for (const reply of [first, retry]) {
    assert.equal(reply.card, null)
    assert.deepEqual(reply.post.zh_cn.content[1], [{ tag: 'md', text: '检查 `api`' }])
    assert.deepEqual(reply.post.zh_cn.content.slice(1), first.post.zh_cn.content.slice(1))
  }
  for (const text of [first.fallback, retry.fallback, result.fallback, todoExcerpt]) {
    assert.doesNotMatch(text, /[|`]|---/)
    assert.match(text, /项目　api[\s\S]+分支　release\/test[\s\S]+项目　web[\s\S]+待确认/)
  }
  assert.doesNotMatch(JSON.stringify(result.card), /"tag":"(?:md|markdown|lark_md)"/)
})

test('an actionable todo keeps the final record even when repeating labels would exceed its limit', async (t) => {
  const body = [
    '项目 | 通过 | 失败',
    '---|---|---',
    ...Array.from({ length: 100 }, (_, i) => 'app' + i + ' | 8 | 0')
  ].join('\n')
  const [todo] = addDailyTodo([], '核对统计', getLocalDateKey(), 1)
  const { first, todoExcerpt } = await completedTurn(t, { body, failed: false }, false, todo)
  assert.ok(first.card)
  assert.equal(first.post, undefined)
  assert.match(first.fallback, /标记完成/)
  assert.ok(first.fallback.includes(todoExcerpt))
  assert.ok(Array.from(todoExcerpt).length <= 1800)
  assert.match(todoExcerpt, /^项目 · 通过 · 失败\napp0 · 8 · 0[\s\S]*app99 · 8 · 0$/)
})

test('result cards retain the terminal failure when delivery is pending', async (t) => {
  const { command } = await completedTurn(t, { body: '', failed: true }, true)
  assert.match((await command('结果 T1')).fallback, /结果待补发 · 终端报错/)
  await command('补发 T1')
  const delivered = (await command('结果 T1')).fallback
  assert.match(delivered, /终端报错/)
  assert.doesNotMatch(delivered, /待补发/)
})

test('a one-character final page does not hide the conclusion in result and draft excerpts', async (t) => {
  const ending = '最终结论为构建失败，不能发布。'
  const body = '🍎'.repeat(1801 - ending.length) + ending
  const { command } = await completedTurn(t, { body, failed: false })
  for (const text of ['结果 T1', '交接 T1', '转待办 T1']) {
    const { fallback } = await command(text)
    assert.ok(fallback.includes(ending), text)
    assert.doesNotMatch(fallback, /\uFFFD|发「继续读/)
  }
})

const rows = (card) => card.rows.filter((row) => row.control)
function press(card, label) {
  const controls = card.rows.flatMap((row) => (Array.isArray(row) ? row : row.control || []))
  const control = controls.find((b) => b.label === label)
  assert.ok(control, label + ' missing on ' + card.title)
  return control.action()
}

function fixture() {
  let seq = 0
  function session(projectDir, providerId, title, extra = {}) {
    return {
      projectDir,
      providerId,
      title,
      sessionId: 's' + ++seq,
      sourcePath: 'local-' + seq,
      lastActiveAt: Date.now() - seq * 60_000,
      ...extra
    }
  }
  const allSessions = [
    session(b, 'claude', '文档修复'),
    session(c, 'gemini', '临时记录'),
    session(a, 'codex', '上一轮', { running: true }),
    session(a, 'claude', '讨论 Codex'),
    session(a, 'codex', '隐藏记录', { archived: true }),
    session(a, 'codex', '占用记录', { running: true }),
    session('/secret', 'codex', '未授权'),
    session(a, 'codex', '另外一条'),
    session(a, 'codex', '已移到其他项目')
  ]
  const p = {
    id: 'P',
    status: 'idle',
    cwd: a,
    agentKind: 'codex',
    boundProviderId: 'codex',
    boundSessionId: 'S3',
    boundSourcePath: 'local-3',
    incarnation: 2,
    customTitle: '进行中',
    structured: true
  }
  const panes = { P: p, X: { ...p, id: 'X', cwd: '/secret', boundSessionId: 's9' } }
  const state = { current: '空闲', panes, launches: [], routes: [] }
  const data = () => ({
    allSessions,
    workspace: { panes, createPane: (opts) => state.launches.push(opts) },
    providerAvailability: {
      installed: { claude: true, codex: true, gemini: true },
      versions: { codex: '0.180.0' }
    }
  })
  const launcher = new Launcher(
    projects,
    data,
    () => ({}),
    () => ({}),
    (req) => {
      if (req.used) throw Error('已处理')
    },
    (req) => !!req.confirm,
    (pane, req, refresh) => {
      state.routes.push({ pane, req })
      return { refreshSource: refresh }
    },
    () => ({ number: '#3', state: state.current, canFork: true })
  )
  return { state, launcher, data }
}

test('history shows minimal shared path suffixes, paginates and filters on visible metadata', async () => {
  assert.equal(projectLabel(a, projects), 'team-a/site')
  assert.equal(projectLabel(c, projects), 'home')
  assert.equal(projectLabel('/site', ['/site', b]), '/site')
  assert.equal(projectLabel('D:\\b\\site', ['C:\\b\\site', 'D:\\b\\site']), 'D:/b/site')
  const { launcher } = fixture()
  const history = launcher.history()
  const next = press(history, '下一页')
  assert.equal(rows(history).length, 4)
  assert.equal(rows(next).length, 1)
  const controls = new Controls()
  const view = controls.render(history)
  assert.doesNotMatch(
    JSON.stringify([view, controls.render(next)]),
    /private|secret|local-|未授权|隐藏记录|占用记录|已移到/
  )
  const field = view.card.body.elements.find((el) => el.tag === 'input')
  const result = await controls.click(field.behaviors[0].value.sm, 'team-a CODEX')
  assert.deepEqual(
    rows(result).map((r) => r.title),
    ['#3 进行中', '另外一条']
  )
  assert.match(rows(result)[0].detail, /空闲.*team-a\/site.*Codex 联动.*3m/)
  assert.equal(rows(result.compose.run('Claude Code team-b 文档'))[0].title, '文档修复')
  assert.equal(rows(result.compose.run('Gemini CLI'))[0].title, '临时记录')
  assert.equal(rows(result.compose.run('private')).length, 0)
  assert.equal(rows(press(result, '清除筛选')).length, 4)
})

test('project pins affect both pickers and reset with the connection', () => {
  const { launcher } = fixture()
  let pins = press(launcher.history(), '常用项目')
  pins = press(pins, '置顶')
  assert.equal(rows(press(pins, '返回'))[0].title, '#3 进行中')
  assert.equal(rows(launcher.create())[0].title, '★ team-a/site')
  assert.equal(rows(fixture().launcher.history())[0].title, '文档修复')
  press(pins, '取消置顶')
  assert.equal(rows(launcher.history())[0].title, '文档修复')
})

test('history shows the current destination once and keeps sends and read-only forks actionable', (t) => {
  const { launcher, state } = fixture()
  const pane = state.panes.P
  publishPaneInfo(pane, { selected: true })
  t.after(() => forgetPaneInfo(pane))
  const browse = (req) => launcher.history(req, 0, '进行中')
  const focus = browse().rows.find((r) => r.highlighted)
  assert.equal(focus.title, '🟢 #3 进行中')
  assert.match(focus.detail, /当前会话.*空闲.*team-a\/site/)
  assert.equal(focus.control, undefined)
  assert.equal(rows(browse({ text: '任务' }))[0].control.label, '发送到此')
  state.current = '仅查看'
  assert.equal(rows(browse())[0].control.label, '接续')
})

test('switching from search refreshes that search with the new current session highlighted', (t) => {
  const { launcher, state } = fixture()
  const browse = launcher.history(undefined, 0, '进行中')
  const selected = press(browse, '切换')
  publishPaneInfo(state.panes.P, { selected: true })
  t.after(() => forgetPaneInfo(state.panes.P))
  const updated = selected.refreshSource()
  assert.equal(updated.subtitle, browse.subtitle)
  assert.match(updated.subtitle, /进行中/)
  assert.equal(updated.rows.filter((row) => row.highlighted).length, 1)
  assert.equal(updated.rows.find((row) => row.highlighted).control, undefined)
})

test('new session retains its page, engine, project and title through mobile navigation', () => {
  const { data, state } = fixture()
  const long = 'company-' + 'a'.repeat(30) + '-mobile'
  const many = [...projects, '/other', '/somewhere/' + long]
  const launcher = new Launcher(
    many,
    data,
    () => ({}),
    () => ({}),
    () => {},
    () => false
  )
  const page = press(launcher.create('活动页'), '下一页')
  const engines = press(page, '选择')
  assert.match(engines.subtitle, /company-.*….*-mobile · 活动页/)
  assert.equal(rows(press(engines, '返回'))[0].title, rows(page)[0].title)
  const confirm = press(engines, 'Claude')
  assert.equal(confirm.title, '新建并选中 · Claude')
  assert.ok(JSON.stringify(confirm).includes(long))
  assert.equal(state.launches.length, 0)
  press(confirm, '确认新建')
  assert.equal(state.launches[0].cwd, many[4])
  assert.equal(state.launches[0].customTitle, '活动页')
  assert.equal(state.launches[0].launchKind, 'claude')
})

test('open sessions switch in place and stale state changes never turn checks into submissions', () => {
  const { state, launcher } = fixture()
  const req = { text: '任务' }
  const find = () => launcher.history(req, 0, '进行中')
  const prior = launcher.history(undefined, 0, '上一轮')
  press(prior, '切换')
  assert.deepEqual(state.routes, [{ pane: state.panes.P, req: undefined }])
  assert.equal(state.launches.length, 0)
  for (const [label, status] of [
    ['刷新状态', '运行中'],
    ['接续', '仅查看']
  ]) {
    state.current = status
    const busy = find()
    state.current = '空闲'
    const updated = press(busy, label)
    assert.match(updated.rows[0], /已刷新/)
    assert.equal(rows(updated)[0].control.label, '发送到此')
  }
  req.confirm = true
  const preview = find()
  req.confirm = false
  press(preview, '预览发送')
  assert.equal(state.routes.length, 1)
  const send = find()
  press(send, '发送到此')
  assert.equal(state.routes[1].req, req)
  req.used = true
  assert.throws(() => press(send, '发送到此'), /已处理/)
  state.panes.P = { ...state.panes.P, incarnation: 3 }
  assert.throws(() => press(prior, '切换'), /会话状态/)
})

test('a binding awaiting local review is hidden and cannot be selected by an old card', () => {
  const { state, launcher } = fixture()
  const prior = launcher.history(undefined, 0, '进行中')
  const pane = state.panes.P
  publishPaneInfo(pane, { binding: 'foreign' })
  try {
    assert.equal(rows(launcher.history(undefined, 0, '进行中')).length, 0)
    assert.throws(() => press(prior, '切换'), /会话状态/)
    assert.equal(state.routes.length, 0)
  } finally {
    forgetPaneInfo(pane)
  }
})

test('an old history send cannot target a different turn or a rebound pane', () => {
  const { state, launcher } = fixture()
  const req = { text: '仅本轮' }
  const pane = state.panes.P
  pane.turnSeq = 5
  const old = launcher.history(req, 0, '进行中')
  pane.turnSeq = 6
  const updated = press(old, '发送到此')
  assert.match(updated.rows[0], /新一轮.*未发送/)
  assert.equal(state.routes.length, 0)
  assert.ok(!req.used)
  pane.customTitle = '已改名'
  press(updated, '发送到此')
  assert.equal(state.routes.length, 1)
  assert.equal(state.routes[0].pane.turnSeq, 6)
  assert.equal(state.routes[0].pane.customTitle, '进行中')
  const rebound = launcher.history({ text: '另一条任务' }, 0, '已改名')
  pane.boundSessionId = 's99'
  assert.throws(() => press(rebound, '发送到此'), /会话状态/)
  assert.equal(state.routes.length, 1)
})

test('restore confirmation preserves the exact destination and image label', () => {
  const { state, launcher } = fixture()
  const req = { text: '图片任务', label: '📷 看图', imageId: 'hidden-id', once: true }
  const result = launcher.history(req, 0, '另外一条')
  const confirm = press(result, '恢复')
  assert.doesNotMatch(confirm.title, /并选中/)
  assert.match(JSON.stringify(confirm), /联动窗格.*0\.180\.0.*📷 看图/)
  assert.doesNotMatch(JSON.stringify([result, confirm]), /hidden-id/)
  press(confirm, '确认恢复并发送')
  assert.equal(state.launches.length, 1)
  assert.equal(state.launches[0].boundSessionId, 's8')
  assert.equal(state.launches[0].structured, true)
  const claude = press(launcher.history(undefined, 0, '文档修复'), '恢复')
  assert.match(JSON.stringify(claude), /原生终端.*版本未核验/)
})

test('possibly running Codex history is hidden and stale restore confirmations cannot launch it', () => {
  const { state, launcher, data } = fixture()
  const session = data().allSessions.find((s) => s.sessionId === 's8')
  const browse = () => launcher.history(undefined, 0, session.title)
  const confirm = press(browse(), '恢复')
  session.running = false
  session.possiblyRunning = true
  assert.equal(rows(browse()).length, 0)
  assert.throws(() => press(confirm, '确认恢复'), /会话状态已变化/)
  assert.deepEqual(state.launches, [])
})

test('fork rechecks the session project after discovery updates a pending confirmation', () => {
  const { state, launcher, data } = fixture()
  const fork = () => launcher.confirm({ cwd: a, provider: 'codex', title: '接续', fork: state.panes.P })
  const stale = fork()
  const session = data().allSessions.find((s) => s.sessionId === 's3')
  session.projectDir = '/other'
  assert.throws(() => press(stale, '确认接续'), /原会话状态已变化/)
  assert.deepEqual(state.launches, [])
  session.projectDir = a
  press(fork(), '确认接续')
  assert.equal(state.launches[0].forkSessionId, 'S3')
})

test('a protocol id alone cannot authorize a fork before history discovery', () => {
  const { state, launcher } = fixture()
  const pane = state.panes.P
  const fork = launcher.confirm({ cwd: a, provider: 'codex', title: '接续', fork: pane })
  pane.boundSourcePath = null
  assert.throws(() => press(fork, '确认接续'), /历史尚未就绪/)
  pane.boundSourcePath = 'other-path'
  assert.throws(() => press(fork, '确认接续'), /原会话状态已变化/)
  assert.deepEqual(state.launches, [])
})

test('confirmation checks the fork and restore identities seen when the card was drawn', () => {
  const { state, launcher, data } = fixture()
  const pane = state.panes.P
  pane.turnSeq = 1
  const fork = launcher.confirm({ cwd: a, provider: 'codex', title: '接续', fork: pane })
  pane.turnSeq++
  assert.throws(() => press(fork, '确认接续'), /原会话状态已变化/)
  const history = launcher.history(undefined, 0, '另外一条')
  const session = data().allSessions.find((s) => s.sessionId === 's8')
  session.sessionId = 'different'
  const restore = press(history, '恢复')
  assert.throws(() => press(restore, '确认恢复'), /会话状态已变化/)
  assert.deepEqual(state.launches, [])
})

test('native image path stays out of labels, filters, restore previews and pane titles after reconnect', () => {
  const { launcher, state, data } = fixture()
  const targets = new Targets({ projects }, data)
  const sessions = data().allSessions
  const path = '/fixture/confidential/sm-feishu-123456789012345678901234.png'
  const prompt = '请查看本机图片「' + path + '」。如果无法读取，请说明原因，不要猜测图片内容。'
  const question = '检查截图的报错'
  const old = prompt + '\n' + question
  const current = question + '\n' + prompt
  assert.equal(sharedSessionTitle(old), question)
  assert.equal(sharedSessionTitle(current), question)
  assert.equal(sharedSessionTitle(current.slice(0, 34)), question)
  assert.equal(sharedSessionTitle(old.slice(0, 29)), '图片任务')
  assert.equal(
    sharedSessionTitle('检查 E:\\Temp\\sm-feishu-123456789012345678901234.jpg'),
    '图片任务'
  )
  assert.equal(sharedSessionTitle('普通标题'), '普通标题')
  assert.equal(sharedSessionTitle('修复 /sm-feishu-tests 构建'), '修复 /sm-feishu-tests 构建')
  assert.equal(sharedSessionTitle('请查看本机图片「相册」'), '请查看本机图片「相册」')
  sessions[0].title = old
  sessions[2].title = current
  const pane = state.panes.P
  pane.customTitle = old
  assert.match(targets.label(pane), /检查截图的报错/)
  assert.doesNotMatch(targets.label(pane), /fixture|confidential|sm-feishu/)
  assert.equal(rows(launcher.history(undefined, 0, 'confidential')).length, 0)
  const found = launcher.history(undefined, 0, '截图')
  assert.deepEqual(
    rows(found).map((r) => r.title),
    [question, '#3 ' + question]
  )
  const confirm = press(found, '恢复')
  assert.doesNotMatch(JSON.stringify([found, confirm]), /fixture|confidential|sm-feishu/)
  press(confirm, '确认恢复')
  assert.equal(state.launches[0].customTitle, question)
  assert.equal(sessions[0].title, old)
})

function home(t, count = 6) {
  const { data, launcher } = fixture()
  const config = { projects, shareTodos: true }
  const panes = {}
  const targets = new Targets(config, () => ({ allSessions: [], workspace: { panes } }))
  const statuses = ['空闲', '运行中', '待你回答', '空闲', '空闲', '仅查看']
  const calls = []
  const dispose = []
  shareProjects(new Set(projects))
  for (let i = 0; i < count; i++) {
    const pane = {
      ...data().workspace.panes.P,
      id: 'slot-' + i,
      cwd: projects[i % 3],
      boundSessionId: 'id-' + i,
      launchKind: 'codex',
      turnSeq: 1,
      customTitle: i ? '任务' + i : '很长的会话名称'.repeat(8)
    }
    panes[pane.id] = pane
    if (statuses[i] !== '仅查看') {
      dispose.push(
        registerTarget({ pane, activity: { phase: 'running', agent: {} } }, 'test-' + i, true)
      )
    }
  }
  t.after(() => {
    targets.select(undefined)
    dispose.forEach((close) => close())
    shareProjects(new Set())
  })
  const status = (p) => statuses[Number(p.id.slice(5))]
  const picker = new SessionPicker(
    config,
    targets,
    { awaiting: (p) => status(p) === '待你回答' },
    { questions: (p) => ({ title: '问题 ' + p.id }) },
    launcher,
    {
      validate: (req) => {
        if (req.used) throw Error('已处理')
      },
      state: status,
      needsPreview: (req) => req.confirm,
      canFork: () => true,
      cancel: () => ({ label: '取消' }),
      saveOption: () => [],
      unlink: () => {
        targets.select(undefined)
        return { title: '已解除选中' }
      },
      route: (p, req, options) => calls.push({ p, req, options })
    }
  )
  return { targets, picker, panes: Object.values(panes), calls, config }
}

test('session home keeps the current target and shortcuts in focus on every page', (t) => {
  const { picker, targets, panes } = home(t)
  targets.select(panes[3])
  const first = picker.list()
  assert.equal(first.title, '我的会话 · 6')
  assert.match(first.subtitle, /3 个空闲.*1 个待处理/)
  const second = press(first, '下一页')
  for (const page of [first, second]) {
    const focus = page.rows.filter((row) => row.highlighted)
    assert.equal(focus.length, 1)
    assert.equal(focus[0].title, '🟢 当前会话 · #1 任务3 · Codex')
    assert.match(focus[0].detail, /空闲.*team-a\/site.*飞书可确认/)
    assert.ok(!focus[0].control)
    assert.match(press(page, '最近会话').title, /最近会话/)
    assert.match(press(page, '新建会话').title, /选择项目/)
    assert.match(JSON.stringify(press(page, '刷新')), /已刷新/)
    assert.deepEqual(
      page.rows.find((r) => Array.isArray(r) && r[0]?.label === '新建会话').map((b) => b.label),
      ['新建会话', '最近会话', '刷新', '解除选中']
    )
  }
  assert.deepEqual(
    [...rows(first), ...rows(second)].map((r) => r.title.match(/#\d+/)[0]),
    ['#2', '#3', '#4', '#5', '#6']
  )
  assert.match(rows(first)[0].title, /… · Codex$/)
  assert.match(rows(first)[1].title, /^🔵 #3/)
  assert.match(rows(first)[2].title, /^🟠 #4/)
  assert.match(rows(second)[1].detail, /仅查看.*新开分支/)
  assert.equal(rows(second)[1].control.label, '接续')
  assert.equal(picker.list(undefined, 0, true).title, '问题 slot-2')
  targets.select(panes[2])
  assert.equal(press(picker.list(), '回答').title, '问题 slot-2')
})

test('unlink only clears the exact session represented by a current home card', (t) => {
  const { picker, targets, panes } = home(t)
  assert.doesNotMatch(JSON.stringify(picker.list()), /解除选中/)
  targets.select(panes[0])
  assert.doesNotMatch(JSON.stringify(picker.list({ text: '任务' })), /解除选中/)
  const first = picker.list()
  targets.select(panes[1])
  assert.match(JSON.stringify(press(first, '解除选中')), /未解除.*重新核对/)
  assert.equal(targets.current, panes[1])
  targets.select(panes[0])
  assert.match(JSON.stringify(press(first, '解除选中')), /未解除/)
  const beforeTurn = picker.list()
  panes[0].turnSeq++
  assert.match(JSON.stringify(press(beforeTurn, '解除选中')), /未解除/)
  const beforeBinding = picker.list()
  panes[0].boundSessionId = 'other-session'
  assert.match(JSON.stringify(press(beforeBinding, '解除选中')), /未解除/)
  assert.equal(targets.current, panes[0])
  assert.equal(press(picker.list(), '解除选中').title, '已解除选中')
  assert.equal(targets.current, undefined)
})

test('session home preserves request identity, capture time and explicit preview at selection', (t) => {
  const { picker, targets, panes, calls } = home(t)
  targets.select(panes[3])
  const req = { text: '拿这张图检查结果', label: '🖼 图片 · 检查结果', once: true }
  const selection = picker.list(req)
  assert.match(selection.subtitle, /当前会话保持不变/)
  const current = selection.rows.find((r) => r.highlighted)
  assert.equal(current.control.label, '发送到此')
  assert.match(JSON.stringify(press(selection, '最近会话')), /🖼 图片 · 检查结果/)
  panes[3].turnSeq++
  current.control.action()
  assert.equal(calls[0].p.turnSeq, 1)
  assert.equal(calls[0].req, req)
  assert.equal(calls[0].options.previewOnly, false)
  press(picker.list({ ...req, confirm: true }), '预览发送')
  assert.equal(calls[1].options.previewOnly, true)
  press(selection, '检查状态')
  assert.equal(calls[2].options.previewOnly, true)
  req.used = true
  assert.throws(() => press(selection, '最近会话'), /已处理/)
})

test('session home offers creation and history only for authorized projects', (t) => {
  const { picker, config } = home(t, 0)
  const empty = picker.list()
  assert.match(empty.subtitle, /新建或恢复/)
  assert.equal(empty.title, '我的会话')
  assert.match(press(empty, '新建会话').title, /选择项目/)
  assert.match(press(empty, '最近会话').title, /最近会话/)
  config.projects = []
  config.shareTodos = false
  const blocked = picker.list()
  assert.match(JSON.stringify(blocked), /修改授权/)
  assert.doesNotMatch(JSON.stringify(blocked), /仅开放待办|最近会话|新建会话/)
})
