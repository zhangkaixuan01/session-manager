import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] }
})
const [{ Bot }, { registerTarget, shareProjects }, { Targets }, { publishPaneInfo }, exit] =
  await Promise.all(
    ['feishu/bot', 'feishu/terminal', 'feishu/targets', 'feishu/paneInfo', 'app/exitState'].map(
      (file) => server.ssrLoadModule('/src/renderer/src/' + file + '.ts')
    )
  ).finally(() => server.close())

// Keep the clock and the CLI channel under test control. The entire launch,
// picker, permission and delivery pipeline runs without a real terminal or IM.
async function fixture(t) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const settings = { projects: ['/demo'], shareTodos: false, preview: true }
  shareProjects(new Set(settings.projects))
  const panes = {}
  const state = { sends: [], decisions: [], output: [] }
  const workspace = {
    panes,
    createPane(opts) {
      const id = 'pane-' + Object.keys(panes).length
      const pane = {
        ...opts,
        id,
        agentKind: opts.launchKind,
        incarnation: 1,
        turnSeq: 0,
        status: 'idle'
      }
      panes[id] = state.pane = pane
      const activity = (state.activity = {
        phase: 'running',
        lastUserInputAt: 0,
        turnSeq: 0,
        agent: {
          snapshot: () => ({ phase: 'idle' }),
          begin: () => (activity.turnSeq = ++pane.turnSeq),
          failed: () => {}
        }
      })
      const target = { pane, activity, latestRef: { current: { pane } } }
      t.after(registerTarget(target, id))
      return id
    }
  }
  globalThis.window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (cmd, payload) => {
        if (cmd === 'feishu_input') {
          if (state.error) throw state.error
          state.sends.push(payload.text.message)
          state.channel = payload.onPrompt
          return 'turn-1'
        }
        if (cmd === 'feishu_control' && payload.action.kind === 'answer') {
          state.decisions.push(payload.action.decision.kind)
          state.lastDecision = payload.action
          state.onDecision?.()
          if (state.controlError) throw state.controlError
        }
      }
    }
  }
  const bot = new Bot(
    'fixture',
    settings,
    () => ({ workspace, allSessions: [], providerAvailability: { installed: { codex: true } } }),
    () => null,
    () => true,
    async (payload, update) => {
      state.output.push({ ...payload, update })
      if (state.skipEdit && payload.updateOnly) return { status: 'skipped' }
      return { status: update ? 'updated' : 'sent' }
    },
    () => false,
    async () => {}
  )
  t.after(() => {
    bot.dispose()
    delete globalThis.window
    shareProjects(new Set())
    exit.finishExit()
  })
  bot.connectionChanged(true)
  await bot.check()
  const send = async (event) => {
    const before = state.output.length
    await bot.handle({
      createdAt: now,
      ...(typeof event === 'string' ? { kind: 'text', text: event } : event)
    })
    return state.output[before]
  }
  const click = (view, label) => {
    const control = view.card.body.elements
      .flatMap((row) => row.columns ?? [])
      .flatMap((col) => col.elements)
      .find((el) => el.tag === 'button' && el.text.content === label)
    assert.ok(control, label + ' ' + view.fallback)
    return send({ kind: 'button', text: control.behaviors[0].value.sm, update: 'ticket' })
  }
  const launch = async () => {
    const confirm = await click(await send('任务甲'), '新建会话')
    return click(confirm, '确认新建并发送')
  }
  const signal = async (prompt) => {
    state.channel.onmessage({ id: 'req', prompt })
    await bot.check()
    return state.output.at(-1)
  }
  const tick = async (ms) => {
    now += ms
    await bot.check()
  }
  return { state, launch, tick, signal, click, send }
}

test('a second task cannot consume the first launch slot before the readiness poll', async (t) => {
  const { state, launch, send, tick } = await fixture(t)
  await launch()
  await tick(500)
  const second = await send('任务乙')
  assert.match(second.fallback, /未发送.*正在启动[\s\S]*任务乙[\s\S]*首条/)
  assert.deepEqual(state.sends, [])
  await tick(250)
  await tick(3000)
  assert.deepEqual(state.sends, ['任务甲'])
})

test('a taskless launch still accepts a direct message as soon as the terminal is ready', async (t) => {
  const { state, send, click, tick } = await fixture(t)
  await click(await send('新建 Codex'), '确认新建')
  await tick(500)
  await send('就绪后直发')
  await tick(500)
  assert.deepEqual(state.sends, ['就绪后直发'])
  assert.doesNotMatch(state.output.at(-1).fallback, /会话已就绪|确认发给/)
})

for (const change of ['completed turn', 'erased draft']) {
  test('startup requires a new confirmation after local ' + change, async (t) => {
    const { state, launch, tick, click } = await fixture(t)
    await launch()
    if (change === 'completed turn') state.activity.turnSeq = state.pane.turnSeq = 1
    else state.activity.lastUserInputAt = Date.now()
    await tick(4000)
    const preview = state.output.at(-1)
    assert.match(preview.fallback, /尚未执行/)
    assert.deepEqual(state.sends, [])
    await click(preview, '确认发送')
    await click(preview, '确认发送')
    assert.deepEqual(state.sends, ['任务甲'])
  })
}

test('cancel and window close both prevent deferred execution', async (t) => {
  const { state, launch, tick, click, send } = await fixture(t)
  const pending = await launch()
  exit.startExit()
  await tick(2000)
  assert.match((await send('任务乙')).fallback, /退出或更新/)
  assert.deepEqual(state.sends, [])
  exit.finishExit()
  assert.match((await click(pending, '取消')).fallback, /已取消/)
  await tick(2000)
  assert.deepEqual(state.sends, [])
})

test('the image deadline applies to reusable selection and new launch confirmations', async (t) => {
  const { state, tick, send, click } = await fixture(t)
  const image = await send({ kind: 'image', imageId: 'opaque', expiresAt: Date.now() + 5000 })
  const select = await click(image, '选择会话')
  const confirm = await click(select, '新建会话')
  await tick(5001)
  await send('帮助')
  assert.match((await click(confirm, '确认新建并发送')).fallback, /图片已过期/)
  assert.equal(state.pane, undefined)
  assert.deepEqual(state.sends, [])
})

test('expiry while opening never retries or submits an image', async (t) => {
  const { state, tick, send, click } = await fixture(t)
  const image = await send({ kind: 'image', imageId: 'opaque', expiresAt: Date.now() + 500 })
  const confirm = await click(await click(image, '选择会话'), '新建会话')
  await click(confirm, '确认新建并发送')
  await tick(1000)
  const last = state.output.at(-1)
  assert.match(last.fallback, /图片已过期/)
  assert.equal(last.card, null)
  assert.deepEqual(state.sends, [])
})

test('only a transient image failure may offer manual retry', async (t) => {
  const { state, tick, send, click } = await fixture(t)
  await click(await send('新建 Codex'), '确认新建')
  await tick(1200)
  state.error = '[image]图片已过期，请重新发送。'
  const fail = await click(await send({ kind: 'image', imageId: 'expired' }), '分析图片')
  assert.match(fail.fallback, /图片已过期/)
  assert.equal(fail.card, null)
  state.error = '[image-retry]图片下载失败。'
  const retry = await click(await send({ kind: 'image', imageId: 'fresh' }), '分析图片')
  assert.match(retry.fallback, /仅重试到 #1/)
  assert.deepEqual(state.sends, [])
})

const permission = {
  kind: 'permission',
  tool: 'Read',
  cwd: '/demo',
  details: 'only on the original prompt'
}
test('a skipped permission card update gets a short result, never a second decision', async (t) => {
  const { state, launch, tick, signal, click } = await fixture(t)
  await launch()
  await tick(1000)
  const question = await signal(permission)
  state.skipEdit = true
  const before = state.output.length
  await click(question, '允许一次')
  assert.equal(state.output.length, before + 2)
  const last = state.output.at(-1)
  assert.equal(last.card, null)
  assert.equal(last.update, undefined)
  assert.match(last.fallback, /已允许一次[\s\S]*#1/)
  assert.doesNotMatch(last.fallback, /original prompt/)
  await click(question, '允许一次')
  assert.deepEqual(state.decisions, ['allow'])
})

test('a rejected interrupt keeps an unresolved approval actionable', async (t) => {
  const { state, launch, tick, signal, click } = await fixture(t)
  await launch()
  await tick(1000)
  const question = await signal(permission)
  state.controlError = '[interrupt-unconfirmed] CLI 未确认中断，请核对本机状态后重试。'
  const warning = await click(question, '取消本轮')
  assert.match(warning.fallback, /未确认中断/)
  await tick(1500)
  const reissued = state.output.at(-1)
  assert.match(reissued.fallback, /需要确认/)
  state.controlError = undefined
  await click(reissued, '拒绝')
  assert.deepEqual(state.decisions, ['cancel', 'deny'])
})

test('a rejected oversized answer restarts the original form without resubmitting', async (t) => {
  const { state, launch, tick, signal, send } = await fixture(t)
  await launch()
  await tick(1000)
  const first = await signal({
    kind: 'question',
    questions: ['第一题', '第二题', '第三题'].map((question) => ({ question, options: [] }))
  })
  const input = (view, input) =>
    send({
      kind: 'button',
      text: view.card.body.elements.find((el) => el.tag === 'input').name,
      input,
      update: 'ticket'
    })
  const long = '文'.repeat(950)
  const third = await input(await input(first, long), long)
  state.controlError = '[answer-rejected] 回答合计超过 8 KiB，未提交。请精简后重新回答。'
  const retry = await input(third, long)
  assert.match(retry.fallback, /第一题/)
  assert.match(retry.fallback, /8 KiB，未提交/)
  assert.doesNotMatch(retry.fallback, /answer-rejected/)
  state.controlError = undefined
  const before = state.output.length
  await tick(1500)
  assert.equal(state.output.length, before)
  assert.match((await input(third, 'stale')).fallback, /已操作|过期/)
  assert.deepEqual(state.decisions, ['answers'])
  const done = await input(await input(await input(retry, 'A'), 'B'), 'C')
  assert.match(done.fallback, /已回答/)
  assert.deepEqual(state.lastDecision, {
    kind: 'answer',
    turn: 'turn-1',
    id: 'req',
    decision: { kind: 'answers', values: ['A', 'B', 'C'] }
  })
  assert.deepEqual(state.decisions, ['answers', 'answers'])
  assert.deepEqual(state.sends, ['任务甲'])
})

for (const resolved of [true, false]) {
  const reason = resolved ? 'concurrent desktop resolution' : 'unknown delivery failure'
  test('an answer cannot reopen after ' + reason, async (t) => {
    const { state, launch, tick, signal, click } = await fixture(t)
    await launch()
    await tick(1000)
    const question = await signal({
      kind: 'question',
      questions: [{ question: '第一题', options: [{ label: '选项' }] }]
    })
    if (resolved) state.onDecision = () => state.channel.onmessage({ id: 'req' })
    state.controlError = resolved ? '[answer-rejected] 未提交' : 'write failed'
    const warning = await click(question, '选择')
    assert.match(warning.fallback, resolved ? /过期/ : /未能提交/)
    assert.equal(warning.card, null)
    const before = state.output.length
    await tick(1500)
    assert.equal(state.output.length, before)
    await click(question, '选择')
    assert.deepEqual(state.decisions, ['answers'])
  })
}

test('a concurrent desktop interrupt resets the rejected multi-question form to its first question', async (t) => {
  const { state, launch, tick, signal, click } = await fixture(t)
  await launch()
  await tick(1000)
  const question = await signal({
    kind: 'question',
    questions: ['第一题', '第二题'].map((question) => ({
      question,
      options: [{ label: '选项' }]
    }))
  })
  const second = await click(question, '选择')
  assert.match(second.fallback, /第二题/)
  state.controlError = '[interrupt-unconfirmed] 中断请求正在处理中，请稍后核对。'
  const warning = await click(second, '选择')
  assert.match(warning.fallback, /中断请求正在处理中/)
  await tick(1500)
  const reissued = state.output.at(-1)
  assert.match(reissued.fallback, /第一题/)
  state.controlError = undefined
  await click(await click(reissued, '选择'), '选择')
  assert.deepEqual(state.decisions, ['answers', 'answers'])
})

test('sharing indexes the snapshot once but always rechecks current grants and binding', () => {
  let reads = 0
  const sessions = Array.from({ length: 5000 }, (_, i) => ({
    providerId: 'codex',
    projectDir: '/demo',
    get sessionId() {
      reads++
      return 'a' + i
    }
  }))
  const data = { allSessions: sessions }
  const settings = { projects: ['/demo'] }
  const pane = {
    id: 'A',
    incarnation: 1,
    cwd: '/demo',
    boundProviderId: 'codex',
    boundSessionId: 'A3324'
  }
  const targets = new Targets(settings, () => data)
  for (let i = 0; i < 50; i++) assert.equal(targets.canShare(pane), true)
  assert.equal(reads, 5000)
  settings.projects = []
  assert.equal(targets.canShare(pane), false)
  settings.projects = ['/demo']
  publishPaneInfo(pane, { binding: 'foreign' })
  assert.equal(targets.canShare(pane), false)
  publishPaneInfo(pane, { binding: undefined })
  data.allSessions = [{ providerId: 'codex', sessionId: 'a3324', projectDir: '/private' }]
  assert.equal(targets.canShare(pane), false)
  data.allSessions = [
    ...data.allSessions,
    { providerId: 'codex', sessionId: 'a3324', projectDir: '/demo' }
  ]
  assert.equal(targets.canShare(pane), true)
  data.allSessions = data.allSessions.map((s) => ({ ...s, sourcePath: s.projectDir + '/a.jsonl' }))
  pane.boundSourcePath = '/private/a.jsonl'
  assert.equal(targets.canShare(pane), false)
  pane.boundSourcePath = '/demo/a.jsonl'
  assert.equal(targets.canShare(pane), true)
})
