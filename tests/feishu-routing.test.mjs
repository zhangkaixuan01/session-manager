import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

function action(message, label) {
  const buttons = message.card?.body.elements
    .flatMap((row) => row.columns ?? [])
    .flatMap((col) => col.elements)
    .filter((el) => el.tag === 'button')
  const match = buttons?.find((b) => b.text.content === label)
  assert(match, '找不到「' + label + '」\n' + message.text)
  return { kind: 'button', text: match.behaviors[0].value.sm, update: 'ticket-ref' }
}

// Keep the transport stub at the IPC boundary. Launch, switch and submit use
// the same renderer code as a paired bot. No real CLI or network is involved.
async function connect(p) {
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    state.out = []
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'feishu_connect') {
        state.emit = (event) => {
          const receipt =
            event.kind === 'text' || event.kind === 'image' || event.input !== undefined
              ? 'ref-' + ++state.receipt
              : undefined
          args.onEvent.onmessage({ receipt, createdAt: Date.now(), ...event })
        }
      }
      if (cmd === 'feishu_image') {
        if (!args.link || !args.imageId) throw Error('缺少图片凭据')
        ;(state.downloads ??= []).push(args.imageId)
        if (state.imageError) throw '[image] 图片已过期，请重新发送'
        return '/fixture/temporary files/private-image.png'
      }
      if (cmd === 'feishu_input' && state.delayInput && args.text?.message === state.delayInput) {
        const result = await invoke(cmd, args)
        await new Promise((resolve) => (state.resumeInput = resolve))
        return result
      }
      if (cmd !== 'feishu_send') return invoke(cmd, args)
      if (state.delay && args.fallback.includes(state.delay)) {
        state.delay = undefined
        await new Promise((resolve) => (state.resume = resolve))
      }
      if (state.skipUpdate && args.updateOnly) {
        state.skipped = true
        return { status: 'skipped' }
      }
      await invoke(cmd, args)
      const messageId = 'om_mock_' + state.out.length
      state.out.push({ messageId, text: args.fallback, card: args.card })
      return { messageId, status: args.update ? 'updated' : args.card ? 'sent' : 'text' }
    }
  })
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('飞书联动…', { exact: true }).click()
  await p.getByLabel('App ID').fill('cli_fixture')
  await p.getByLabel('App Secret').fill('example-fixture')
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  await p.getByRole('button', { name: '连接飞书' }).click()
  await p.getByText('配对 test-code', { exact: true }).waitFor()
  await p.getByText('关闭窗口', { exact: true }).click()

  const until = async (start, pattern) => {
    const found = await p.waitForFunction(
      ([start, source]) => state.out.slice(start).find((m) => new RegExp(source).test(m.text)),
      [start, pattern.source]
    )
    return found.jsonValue()
  }
  const emit = (event) =>
    p.evaluate((event) => {
      const count = state.out.length
      state.emit(typeof event === 'string' ? { kind: 'text', text: event } : event)
      return count
    }, event)
  const send = async (event, pattern = /./) => until(await emit(event), pattern)
  const sent = () => p.evaluate(() => state.sent.map((a) => [a.paneId, a.text.message]))
  const submit = async (event) => {
    const n = (await sent()).length
    await emit(event)
    await p.waitForFunction((n) => state.sent.length > n, n)
  }
  const finish = async () =>
    until(
      await p.evaluate(() => {
        const start = state.out.length
        state.finish('本轮结果已核对')
        return start
      }),
      /本轮结果已核对/
    )
  const open = async (title, provider = 'Codex') => {
    const previous = await p.evaluate(() => state.lastLaunch?.paneId)
    const card = await send('新建 ' + provider + ' ' + title)
    const start = await emit(action(card, '确认新建'))
    await p.waitForFunction(
      (id) => state.lastLaunch?.agentOnly && state.lastLaunch.paneId !== id,
      previous
    )
    const pane = await ready(p)
    await until(start, /会话已就绪/)
    return pane
  }
  await send({ kind: 'paired' }, /已配对/)
  return { emit, send, until, submit, sent, finish, open }
}

function ready(p) {
  return p.evaluate(() => {
    const id = state.lastLaunch.paneId
    state.channels[id].onmessage(
      state.lastLaunch.structured
        ? { type: 'agent', event: { kind: 'ready', sessionId: 'fixture-' + id } }
        : { type: 'output', text: '\x1b[?2004h\r\n❯ ' }
    )
    return id
  })
}

test('term-feishu-routing-command-boundaries', async (p) => {
  const { open, send, submit, sent, finish } = await connect(p)
  await open('登录')
  const second = await open('报表')
  for (const text of ['开启简报', '关闭简报', '修改 abc123 过期编辑']) await send(text)
  for (const text of ['正文 /exit', '正文 $x', '正文 a\x1bb', '正文 ' + '中'.repeat(2800)])
    assert.match((await send(text)).text, /普通任务|8 KB|控制字符/)
  const ambiguous = await send('新建 一个接口')
  action(ambiguous, '作为任务发给 #2')
  const original = '选择 1 方案'
  const choose = await send(original)
  assert.deepEqual(await sent(), [])
  assert.match((await send('#')).text, /#2 报表/)
  await submit(action(choose, '作为任务发给 #2'))
  await finish()
  await submit('修改 README')
  await finish()
  await submit('正文 开启简报')
  assert.deepEqual(await sent(), [
    [second, original],
    [second, '修改 README'],
    [second, '开启简报']
  ])
})

test('term-feishu-routing-busy-retry-keeps-selection', async (p) => {
  const { open, submit, send, sent, finish } = await connect(p)
  await open('登录')
  const second = await open('报表')
  await submit('上一轮')
  const retry = action(await send('仅重试这条'), '仅重试到 #2')
  const stale = action(await send('另一条'), '仅重试到 #2')
  await send('#1')
  await finish()
  await submit(retry)
  await finish()
  assert.match((await send('#')).text, /#1 登录/)
  assert.match((await send(retry)).text, /过期|已处理/)
  assert.match((await send(stale)).text, /过期|重选|重新选择|变化/)
  assert.deepEqual(await sent(), [
    [second, '上一轮'],
    [second, '仅重试这条']
  ])
})

test('term-feishu-routing-late-events-and-verified-quotes', async (p) => {
  const { open, send, submit, sent, finish } = await connect(p)
  const first = await open('登录')
  await submit('原问题')
  const result = await finish()
  const createdAt = await p.evaluate(() => Date.now())
  await open('报表')
  const late = await send({ kind: 'text', createdAt, text: '切换前的问题' })
  assert.match(late.text, /切换前的问题/)
  await send({ kind: 'text', createdAt, text: '切换 1' })
  const unknown = await send({ kind: 'text', parentId: 'om_missing', text: '未核实来源' })
  assert.match(unknown.text, /未核实来源/)
  assert.deepEqual(await sent(), [[first, '原问题']])
  assert.match((await send('#')).text, /#2 报表/)
  const detail = await send('结果 T1')
  assert.match(detail.card.header.title.content, /T1.*登录/)
  for (const command of ['交接 T1', '转待办 T1']) {
    const draft = await send(command)
    assert.match(draft.text, /登录[\s\S]+本轮结果已核对/)
    assert.doesNotMatch(draft.text, /报表|当前选中|#2/)
  }
  await submit({ kind: 'text', parentId: result.messageId, text: '追问' })
  assert.deepEqual(await sent(), [
    [first, '原问题'],
    [first, '追问']
  ])
  assert.match((await send('#')).text, /#2 报表/)
})

test('term-feishu-routing-numbered-send-in-flight', async (p) => {
  const { open, emit, until, sent, send } = await connect(p)
  const first = await open('登录')
  await open('报表')
  const createdAt = await p.evaluate(() => {
    state.delayInput = '切到登录'
    return Date.now()
  })
  await p.waitForFunction((t) => Date.now() > t, createdAt)
  const start = await emit('#1 切到登录')
  await p.waitForFunction(() => !!state.resumeInput)
  // A selection made earlier may arrive while the newer send awaits IPC.
  const late = await send({ kind: 'text', createdAt, text: '#2' })
  assert.match(late.text, /切换请求已过期/)
  await emit('紧随其后的补充')
  await p.evaluate(() => state.resumeInput())
  await until(start, /已切换会话/)
  assert.deepEqual(await sent(), [[first, '切到登录']])
  await until(start, /紧随其后的补充/)
  assert.match((await send('#')).text, /#1 登录/)
})

test('term-feishu-routing-latest-explicit-number-wins', async (p) => {
  const { open, emit, submit, send, sent } = await connect(p)
  const first = await open('登录')
  const second = await open('报表')
  await p.evaluate(() => (state.delayInput = '任务甲'))
  await emit('#1 任务甲')
  await p.waitForFunction(() => !!state.resumeInput)
  // #2 is already selected, but naming it explicitly is a newer intent.
  await submit('#2 任务乙')
  await p.waitForFunction(() => state.reactions.some((r) => r.status === 'working'))
  await p.evaluate(() => state.resumeInput())
  await p.waitForFunction(() => state.reactions.filter((r) => r.status === 'working').length === 2)
  assert.deepEqual(await sent(), [
    [first, '任务甲'],
    [second, '任务乙']
  ])
  assert.match((await send('#')).text, /#2 报表/)
})

test('term-feishu-routing-picker-time-protects-late-message', async (p) => {
  const { open, send, emit, until, sent, submit, finish } = await connect(p)
  const pane = await open('报表')
  await send('解除选中')
  const picker = await send('待选目标的任务')
  const createdAt = await p.evaluate(() => Date.now())
  await p.waitForFunction((t) => Date.now() > t, createdAt)
  await submit(action(picker, '发送到此'))
  await finish()
  // The sender composed the follow-up before the picker click. Replaying it
  // after the target has gone idle must not make it eligible for direct send.
  const start = await emit({ kind: 'text', createdAt, text: '选择前的补充' })
  await p.waitForFunction((n) => state.out.length > n || state.sent.length > 1, start)
  assert.deepEqual(await sent(), [[pane, '待选目标的任务']])
  const review = await until(start, /选择前的补充/)
  assert.match(review.text, /核对|确认|重新选择/)
  assert.match((await send('#')).text, /#1 报表/)
})

test('term-feishu-routing-picker-turn-changed', async (p) => {
  const { open, send, sent, submit, finish } = await connect(p)
  const pane = await open('报表')
  await send('解除选中')
  const previous = action(await send('旧的补充'), '发送到此')
  await submit('仅发 #1 另一轮任务')
  await finish()
  const changed = await send(previous)
  assert.deepEqual(await sent(), [[pane, '另一轮任务']])
  assert.match(changed.text, /核对|确认|变化|过期|重新选择/)
  assert.match((await send('#')).text, /未选中/)
})

test('term-feishu-routing-same-request-launches-once', async (p) => {
  const { send, sent } = await connect(p)
  const list = await send('同一任务只启动一次')
  const confirm = async () => {
    const engines = await send(action(list, '新建会话'))
    return action(await send(action(engines, 'Codex')), '确认新建并发送')
  }
  const first = await confirm()
  const second = await confirm()
  await send(first)
  await p.waitForFunction(() => state.lastLaunch?.structured)
  const id = await p.evaluate(() => state.lastLaunch.paneId)
  assert.match((await send(second)).text, /已有会话正在启动/)
  assert.deepEqual(await sent(), [])
  assert.equal(await ready(p), id)
  await p.waitForFunction(() => state.sent.length === 1)
  assert.deepEqual(await sent(), [[id, '同一任务只启动一次']])
})

for (const [scenario, reconnect, elapsed] of [
  ['reconnect', true, 3000],
  ['expired', false, 240000],
  ['expired-reconnect', true, 240000]
]) {
  test('term-feishu-routing-launch-' + scenario, async (p) => {
    const { send, until, sent, emit } = await connect(p)
    const list = await send('新建后不能擅自执行')
    const engines = await send(action(list, '新建会话'))
    const confirm = await send(action(engines, 'Codex'))
    await send(action(confirm, '确认新建并发送'))
    await p.waitForFunction(() => state.lastLaunch?.structured)
    const start = await p.evaluate(() => state.out.length)
    if (reconnect) await emit({ kind: 'retry' })
    await p.clock.setFixedTime(new Date((await p.evaluate(() => Date.now())) + elapsed))
    await ready(p)
    if (reconnect) await emit({ kind: 'online' })
    const review = await until(start, /尚未执行|确认发给|未发送/)
    assert.match(review.text, /新建后不能擅自执行/)
    assert.deepEqual(await sent(), [])
  })
}

test('term-feishu-routing-urgent-stop-bypasses-other-pane', async (p) => {
  const { open, submit, emit, until } = await connect(p)
  const first = await open('登录')
  await open('报表')
  await submit('仅发 #1 运行任务甲')
  await submit('运行任务乙')
  await p.evaluate(() => (state.delay = '慢投递'))
  const start = await emit('慢投递')
  await p.waitForFunction(() => !!state.resume)
  await emit('#1 esc')
  await p.waitForFunction(() => state.controls.some((e) => e.action.kind === 'escape'))
  assert.deepEqual(
    await p.evaluate(() => state.controls.map((e) => [e.paneId, e.action])),
    [[first, { kind: 'escape', turn: 'turn-1' }]]
  )
  await p.evaluate(() => state.resume())
  await until(start, /慢投递/)
})

test('term-feishu-routing-reaction-fallback', async (p) => {
  const { open, send, sent } = await connect(p)
  const first = await open('消息')
  await p.evaluate(() => (state.denyReaction = true))
  const ack = await send('请处理')
  assert.match(ack.text, /#1.*已接收/)
  assert.equal(ack.card, null)
  assert.deepEqual(await sent(), [[first, '请处理']])
})

for (const skipped of [false, true]) {
  test('term-feishu-routing-card-ack-' + (skipped ? 'skipped' : 'updated'), async (p) => {
    const { open, send, emit, until, sent } = await connect(p)
    const first = await open('消息')
    await send('解除选中')
    const list = await send('卡片任务')
    await p.evaluate((skip) => {
      state.denyReaction = true
      state.skipUpdate = skip
    }, skipped)
    const start = await emit(action(list, '发送到此'))
    await p.waitForFunction(() => state.reactions.some((r) => r.status === 'working'))
    if (skipped) {
      await until(start, /#1.*已接收/)
      assert.equal(await p.evaluate(() => state.skipped), true)
    } else await until(start, /卡片任务/)
    await send('#', /当前选中/)
    assert.equal(
      await p.evaluate(
        (i) => state.out.slice(i).filter((m) => !m.card && m.text.includes('已接收')).length,
        start
      ),
      skipped ? 1 : 0
    )
    assert.deepEqual(await sent(), [[first, '卡片任务']])
  })
}

test('term-feishu-routing-once-and-busy-readonly', async (p) => {
  const { open, submit, send, sent } = await connect(p)
  const first = await open('登录')
  const second = await open('报表')
  await submit('仅发 #1 查登录')
  assert.match((await send('#')).text, /#2 报表/)
  await submit('查报表')
  assert.deepEqual(await sent(), [
    [first, '查登录'],
    [second, '查报表']
  ])
  await p.evaluate(() =>
    state.channels.a.onmessage({ type: 'output', text: '\x1b]7501;state=working:app=claude\x07' })
  )
  await p.locator('[data-pane-card-id="a"] [data-working="true"]').first().waitFor({ state: 'attached' })
  const list = await send('##')
  const row = list.card.body.elements.find((r) => JSON.stringify(r).includes('pane a'))
  assert.match(JSON.stringify(row), /运行中/)
  assert.match(JSON.stringify(row), /仅查看/)
  assert.doesNotMatch(JSON.stringify(row), /切换|发送到此|检查状态/)
})

test('term-feishu-routing-hold-is-a-reminder-only', async (p) => {
  const { open, send, submit, sent, finish, until } = await connect(p)
  await open('登录')
  const second = await open('报表')
  await submit('正在处理')
  const hold = action(await send('忙完再看'), '保留到空闲')
  const held = await send(hold)
  assert.match(held.text, /保留|空闲/)
  assert.match((await send(hold)).text, /过期|已处理/)
  await send('#1')
  const start = await p.evaluate(() => state.out.length)
  await finish()
  const reminder = await until(start, /发送到 #2/)
  assert.match(reminder.text, /忙完再看/)
  assert.deepEqual(await sent(), [[second, '正在处理']])
  const confirm = action(reminder, '发送到 #2')
  await submit(confirm)
  assert.match((await send('#')).text, /#1 登录/)
  assert.match((await send(confirm)).text, /过期|已处理/)
  assert.deepEqual(await sent(), [
    [second, '正在处理'],
    [second, '忙完再看']
  ])
})

const image = { kind: 'image', imageId: 'img_fixture_single' }

test('term-feishu-routing-image-locks-target', async (p) => {
  const { open, send, submit, sent } = await connect(p)
  await open('登录')
  const second = await open('报表')
  const preview = await send(image)
  assert.match(preview.text, /#2 报表/)
  assert.deepEqual(await sent(), [])
  await send('#1')
  const analyze = action(preview, '分析图片')
  await submit(analyze)
  assert.match((await send('#')).text, /#1 登录/)
  assert.match((await send(analyze)).text, /过期|已处理/)
  const commands = await p.evaluate(() => state.sent.map((e) => [e.paneId, e.text]))
  assert.equal(commands.length, 1)
  assert.equal(commands[0][0], second)
  assert.equal(commands[0][1].imageId, image.imageId)
  assert.match(commands[0][1].message, /图/)
  assert.equal(await p.evaluate(() => state.downloads), undefined)
})

test('term-feishu-routing-image-caption-is-data', async (p) => {
  const { open, send, submit, sent, finish } = await connect(p)
  await open('图片', 'Gemini')
  const text = '待办 分析表格最后一行'
  const preview = await send({ ...image, text })
  assert.match(preview.text, /分析表格最后一行/)
  assert.deepEqual(await sent(), [])
  await submit(action(preview, '发送图片'))
  assert.deepEqual(await p.evaluate(() => state.sent[0].text), {
    message: text,
    imageId: image.imageId
  })
  assert.deepEqual(await p.evaluate(() => state.todos), [])
  await finish()
  const imageId = 'img_fixture_custom'
  const another = await send({ kind: 'image', imageId })
  const field = another.card.body.elements.find((e) => e.tag === 'input')
  const input = '只读标题'
  await submit({ kind: 'button', text: field.behaviors[0].value.sm, input, update: 'ticket-ref' })
  assert.deepEqual(await p.evaluate(() => state.sent[1].text), { message: input, imageId })
  assert.equal(await p.evaluate(() => state.downloads), undefined)
})

test('term-feishu-routing-image-native-download', async (p) => {
  const { open, send, sent, emit, until } = await connect(p)
  const pane = await open('截图', 'Claude')
  const expired = action(await send(image), '分析图片')
  assert.equal(await p.evaluate(() => state.downloads), undefined)
  await p.evaluate(() => (state.imageError = true))
  assert.match((await send(expired)).text, /图片已过期/)
  assert.deepEqual(await sent(), [])
  await p.evaluate(() => (state.imageError = false))
  const text = '核对截图'
  const fresh = await send({ ...image, imageId: 'img_fixture_fresh', text })
  await emit(action(fresh, '发送图片'))
  await p.waitForFunction(() => state.sent.length === 2)
  const commands = await p.evaluate(() => state.sent.map((e) => [e.paneId, e.text]))
  assert.equal(commands[0][0], pane)
  assert.match(commands[0][1], /temporary files\/private-image\.png/)
  assert.match(commands[0][1], /核对截图/)
  assert.deepEqual(commands[1], [pane, null])
  assert.deepEqual(await p.evaluate(() => state.downloads), [image.imageId, 'img_fixture_fresh'])
  await send('进度')
  const start = await p.evaluate((id) => {
    const start = state.out.length
    state.detect = {
      providerId: 'claude',
      sessionId: 'fixture-image',
      sourcePath: '/demo/fixture-image.jsonl',
      title: '截图'
    }
    state.reply = [
      { role: 'user', text: state.sent[0].text, ts: Date.now() },
      { role: 'assistant', text: '已核对截图 /fixture/temporary files/private-image.png' }
    ]
    state.output = (text) => state.channels[id].onmessage({ type: 'output', text })
    state.output('\x1b]7501;state=working:app=claude\x07')
    return start
  }, pane)
  await p.waitForTimeout(120)
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await until(start, /已核对截图/)
  await send('进度')
  await send('结果 T1')
  await send('交接 T1')
  assert.doesNotMatch(
    await p.evaluate(() => JSON.stringify([state.out, state.notices, localStorage])),
    /private-image|temporary files|img_fixture/
  )
})

test('term-feishu-fullwidth-target', async (p) => {
  const { open, send, submit, sent, finish } = await connect(p)
  const first = await open('示例一')
  await open('示例二')
  await submit('仅发 ＃１ 任务３')
  await finish()
  assert.match((await send('#')).text, /#2 示例二/)
  for (const text of ['＃１你好', '＃ １ 请求', '＃９９９９ 不应发送']) await send(text)
  await send('切换到 ＃１')
  assert.match((await send('#')).text, /#1 示例一/)
  assert.deepEqual(await sent(), [[first, '任务３']])
})
