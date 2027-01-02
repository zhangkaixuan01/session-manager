import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

function controls(card) {
  assert.equal(card.schema, '2.0')
  return card.body.elements
    .flatMap((row) => row.columns || [])
    .flatMap((col) => col.elements)
    .filter((el) => el.tag === 'button')
    .map((b) => ({ text: b.text, value: b.behaviors[0].value }))
}

async function connect(p, remember = false, confirm = false) {
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('飞书联动…', { exact: true }).click()
  await p.getByLabel('App ID').fill('cli_fixture')
  await p.getByLabel('App Secret').fill('example-fixture')
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  assert.equal(await p.getByLabel('发送前确认').isChecked(), false)
  if (confirm) await p.getByLabel('发送前确认').check()
  if (remember) {
    await p.getByLabel('记住配置，启动后自动连接飞书').check()
    await p.getByLabel(/允许查看和修改每日待办/).uncheck()
    await p.getByLabel(/回传飞书发起任务/).uncheck()
    await p.getByLabel(/允许在飞书处理提问/).uncheck()
  }
  await p.getByRole('button', { name: '连接飞书' }).click()
  await p.getByText('配对 test-code', { exact: true }).waitFor()
  assert.equal(
    await p.evaluate(() => JSON.stringify(localStorage).includes('example-fixture')),
    false
  )
  assert.equal(await p.evaluate(() => state.remembered ?? 0), 0)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), null)
  await p.getByText('关闭窗口', { exact: true }).click()
  const send = async (kind, text = '', input) => {
    const n = await p.evaluate(
      ([kind, text, input]) => {
        const count = state.messages.length
        state.bot(kind, text, input)
        return count
      },
      [kind, text, input]
    )
    await p.waitForFunction((n) => state.messages.length > n, n)
    return p.evaluate(() => state.messages.at(-1))
  }
  const click = async (label) => {
    const last = await p.evaluate(() => state.messages.at(-1))
    const b = controls(last).find((x) => x.text.content === label)
    assert(b, JSON.stringify(last))
    return send('button', b.value.sm)
  }
  assert.match(await send('paired'), /已配对/)
  await p.waitForTimeout(320)
  const open = async (name = '数据核对') => {
    const previous = await p.evaluate(() => state.lastLaunch?.paneId)
    await send('text', '新建 ' + name)
    await click('Claude')
    assert.match(await click('确认新建'), /正在启动/)
    await p.waitForFunction(
      (old) => state.lastLaunch?.agentOnly && state.lastLaunch.paneId !== old,
      previous
    )
    await p.evaluate(() => {
      const id = state.lastLaunch.paneId
      state.output = (text) => state.channels[id].onmessage({ type: 'output', text })
      state.output('\x1b[?2004h\r\n› ')
    })
    await p.waitForFunction(() => state.messages.at(-1)?.includes?.('会话已就绪'))
    return p.evaluate(() => state.lastLaunch.paneId)
  }
  return { send, click, open }
}

test('term-feishu-todos-drag', async (p) => {
  const { send } = await connect(p)
  await p.getByTitle(/文档与待办/).first().click()
  const zone = p.locator('[data-sm-todo-zone]')
  await zone.getByPlaceholder('添加今日待办…').waitFor()
  for (const label of ['A', 'B', 'C']) await send('text', '待办：' + label)
  const pointer = async (name) => {
    const box = await zone.getByText(name, { exact: true }).boundingBox()
    await p.mouse.move(box.x + box.width / 2, box.y + box.height * 0.85)
  }
  const drag = async () => {
    await pointer('A')
    await p.mouse.down()
    await pointer('C')
    await p.waitForFunction(() => document.body.style.cursor === 'grabbing')
  }
  for (const cancel of ['Escape', 'blur', 'pointercancel']) {
    await drag()
    if (cancel === 'Escape') {
      const list = await send('text', '待办')
      const selectB = controls(list).filter((b) => b.text.content === '处理')[1]
      const detail = await send('button', selectB.value.sm)
      assert.match(JSON.stringify(detail), /"B"/)
      await send('button', controls(detail).find((b) => b.text.content === '标记完成').value.sm)
    }
    await send('text', '待办 ' + cancel)
    if (cancel === 'Escape') await p.keyboard.press(cancel)
    else await p.evaluate((event) => window.dispatchEvent(new Event(event)), cancel)
    await p.mouse.up()
    await zone.getByText(cancel, { exact: true }).waitFor()
    assert.equal(await zone.getByRole('checkbox', { checked: true }).count(), 1)
    assert.equal(await zone.getByRole('checkbox').first().getAttribute('aria-checked'), 'false')
    assert.equal(await zone.locator('span').filter({ hasText: /^[AC]$/ }).first().textContent(), 'A')
  }

  await drag()
  await send('text', '待办 并发新增')
  await p.mouse.up()
  await p.waitForFunction(() => {
    const order = (s) => state.todos.find((it) => it.text === s)?.sortOrder
    return order('C') < order('A')
  })
  await zone.getByTitle('删除此条').first().click()
  await send('text', '待办 撤销期间新增')
  await zone.getByText('撤销删除', { exact: true }).click()
  await p.waitForFunction(() => state.todos.length === 8)
  const rows = await p.evaluate(() => state.todos)
  assert.deepEqual(rows.filter((r) => r.completed).map((r) => r.text), ['B'])
  assert.ok(rows.some((r) => r.text === '撤销期间新增'))
  assert.equal(rows.filter((r) => !r.completed).sort((a, b) => a.sortOrder - b.sortOrder)[0].text, 'C')
})

test('term-feishu-todos', async (p) => {
  // Reproduce a message arriving after pairing but before the lazy drawer
  // has finished its initial disk read.
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'load_todos') {
        state.loadingTodos ??= new Promise((done) => (state.finishLoadingTodos = done))
        await state.loadingTodos
      }
      return invoke(cmd, args)
    }
  })
  const { send, click } = await connect(p)
  await p.waitForFunction(() => !!state.finishLoadingTodos)
  await p.evaluate(() => {
    state.bot('text', '待办 周一检查导入日志')
    state.finishLoadingTodos()
  })
  await p.waitForFunction(() => state.messages.length > 1)
  const msg = await p.evaluate(() => state.messages.at(-1))
  assert.match(msg, /已保存/)
  assert.equal(await p.evaluate(() => state.todos.length), 1)
  assert.equal(await p.evaluate(() => state.todos[0].text), '周一检查导入日志')
  const list = await send('menu', 'sm_todos')
  assert.match(JSON.stringify(list), /周一检查导入日志/)
  assert.deepEqual(
    controls(list).map((b) => b.text.content),
    ['处理', '昨天', '刷新']
  )
  const old = controls(list)[0].value.sm
  await click('处理')
  const completed = await click('标记完成')
  assert.ok(controls(completed).some((b) => b.text.content === '撤销'))
  assert.equal(await p.evaluate(() => state.todos[0].completed), true)
  assert.match(JSON.stringify(await send('button', old)), /已变更|过期/)
  const today = await send('text', '待办')
  assert.doesNotMatch(JSON.stringify(today), /周一检查导入日志/)
  const finished = await click('已完成')
  assert.match(JSON.stringify(finished), /周一检查导入日志/)
  await click('查看')
  await click('恢复到今天')
  assert.equal(await p.evaluate(() => state.todos[0].completed), false)
  await click('处理')
  const edit = await click('修改')
  const key = JSON.stringify(edit).match(/修改 (\w+) 新的内容/)[1]
  const saved = await send('text', '修改 ' + key + ' 改过的内容')
  assert.match(JSON.stringify(saved), /已保存修改/)
  assert.equal(await p.evaluate(() => state.todos[0].text), '改过的内容')
  await click('处理')
  const update = await click('修改')
  const input = update.body.elements.find((row) => row.tag === 'input')
  const revised = await send('button', input.behaviors[0].value.sm, '卡片内修改')
  assert.match(JSON.stringify(revised), /已保存修改/)
  assert.equal(await p.evaluate(() => state.todos[0].text), '卡片内修改')
  await p.evaluate(() => {
    state.failWrite = true
  })
  assert.match(JSON.stringify(await send('text', '待办 不应报成功')), /写入失败/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-todos-on-demand', async (p) => {
  const { send } = await connect(p)
  await send('text', '待办 手动查看清单')
  const count = await p.evaluate(() => state.messages.length)
  for (const hour of [9, 18]) {
    const time = new Date()
    time.setHours(hour, 0, 0, 0)
    await p.clock.setFixedTime(time)
    // Keep the bot's regular 1.5s polling active at each former delivery time.
    await p.waitForTimeout(1800)
    assert.equal(await p.evaluate(() => state.messages.length), count)
  }
  assert.match(JSON.stringify(await send('menu', 'sm_todos')), /手动查看清单/)
  assert.match(JSON.stringify(await send('text', '待办')), /手动查看清单/)
})

test('term-feishu-routing', async (p) => {
  const { send, click, open } = await connect(p, false, true)
  const old = await send('menu', 'sm_sessions')
  assert.match(JSON.stringify(old), /仅查看/)
  await open()
  const invalid = await send('text', '/exit')
  assert.match(JSON.stringify(invalid), /普通任务/)
  const preview = await send('text', '查看测试')
  assert.match(JSON.stringify(preview), /确认发给/)
  const key = controls(preview)[0].value.sm
  assert.match(await click('取消'), /已取消/)
  await send('button', key)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await send('text', '查看测试')
  const result = await click('确认发送')
  assert.doesNotMatch(JSON.stringify(result), /已提交/)
  assert.equal(await p.evaluate(() => state.delivery.updateOnly), true)
  assert.deepEqual(
    await p.evaluate(() => state.sent.map((s) => [s.paneId === state.lastLaunch.paneId, s.text])),
    [
      [true, '查看测试'],
      [true, null]
    ]
  )
  await p.evaluate(() => state.output('\x1b]7501;state=working:app=claude\x07'))
  await p.waitForTimeout(100)
  const busy = await send('text', '不能插队')
  assert.doesNotMatch(JSON.stringify(busy), /确认发送/)
  await p.evaluate(() => {
    state.sent.at(-1).onPrompt.onmessage({
      claudeTurn: { phase: 'finished', sessionId: 'S', body: '已收到路由测试' }
    })
    state.output('\x1b]7501;state=done:app=claude\x07')
  })
  await p.waitForFunction(() => JSON.stringify(state.messages.at(-1)).includes('已收到路由测试'))
  assert.equal(await p.evaluate(() => state.sent.length), 2)
})

test('term-feishu-task-reply', async (p) => {
  const { send, click, open } = await connect(p, false, true)
  await open()
  await send('text', '检查字段')
  assert.match(await click('转为待办'), /已保存到今日待办/)
  await send('text', '待办')
  await click('处理')
  await click('发给会话')
  const prompt = await click('预览发送')
  assert.match(JSON.stringify(prompt), /检查字段/)
  await click('确认发送')
  assert.match(JSON.stringify(await send('text', '待办')), /#\d+ · 处理中/)
  await p.evaluate(() => {
    state.detect = {
      providerId: 'claude',
      sessionId: 'new-model',
      sourcePath: '/demo/new.jsonl',
      title: '测试'
    }
    state.reply = [
      { role: 'user', text: '检查字段', ts: Date.now() - 100000 },
      { role: 'assistant', text: '旧回复' }
    ]
    state.output('\x1b]7501;state=working:app=claude\x07')
  })
  await p.waitForTimeout(100)
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await p.waitForFunction(() => state.previewReads > 0)
  await p.evaluate(() => {
    state.reply = [
      { role: 'user', text: '检查字段', ts: Date.now() },
      { role: 'assistant', text: '字段已核对' }
    ]
  })
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('已回复'))
  const all = await p.evaluate(() => JSON.stringify(state.messages))
  assert.match(all, /字段已核对/)
  assert.doesNotMatch(all, /旧回复/)
  assert.equal(await p.evaluate(() => state.todos[0].completed), false)
  const result = await p.evaluate(() => state.messages.at(-1))
  assert.deepEqual(
    controls(result).map((b) => b.text.content),
    ['标记完成']
  )
  assert.match(JSON.stringify(await send('text', '待办')), /待验收/)
  const detail = await click('验收')
  assert.match(JSON.stringify(detail), /字段已核对/)
  assert.match(await send('button', controls(result)[0].value.sm), /已完成/)
  assert.equal(await p.evaluate(() => state.delivery.update), null, '保留原始任务结果')
  assert.equal(await p.evaluate(() => state.todos[0].completed), true)
  await p.getByText('管理', { exact: true }).click()
  await p.getByRole('button', { name: '断开连接' }).click()
  await p.evaluate(() => state.bot('text', '待办 断开后不可写入'))
  await p.waitForTimeout(150)
  assert.equal(await p.evaluate(() => state.todos.length), 1)
})

test('term-feishu-blocked', async (p) => {
  const { open, send, click } = await connect(p, false, true)
  await open()
  const first = await send('text', '要取消的任务')
  const key = controls(first)[0].value.sm
  await send('text', '解除选中')
  assert.match(JSON.stringify(await send('button', key)), /已切换目标/)
  await send('text', '会话')
  await click('选择')
  await send('text', '查看测试')
  await p.evaluate(() => state.output('\r\nDo you want to proceed?\r\n› 1. Yes'))
  await p.waitForTimeout(200)
  assert.match(JSON.stringify(await click('确认发送')), /未发送/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  assert.match(JSON.stringify(await send('text', '待我处理')), /待本机确认/)
})

test('term-feishu-reusable-navigation', async (p) => {
  const { send } = await connect(p)
  const press = (card, label) => {
    const key = controls(card).find((b) => b.text.content === label).value.sm
    return send('button', key)
  }
  const sessions = await send('menu', 'sm_sessions')
  assert.match(sessions.header.title.content, /我的会话/)
  assert.deepEqual(
    controls(sessions).map((b) => b.text.content),
    ['接续', '新建会话', '最近会话', '刷新']
  )
  assert.equal(sessions.body.vertical_spacing, 'medium')
  assert.equal(sessions.config.width_mode, 'compact')
  assert.equal(sessions.config.enable_forward, false)
  assert.match((await press(sessions, '刷新')).header.title.content, /我的会话/)
  assert.match((await press(sessions, '新建会话')).header.title.content, /选择引擎/)
  assert.match((await press(sessions, '刷新')).header.title.content, /我的会话/)
  assert.match(await press(sessions, '最近会话'), /没有可恢复/)
  const todos = await send('menu', 'sm_todos')
  assert.match(JSON.stringify(todos), /还没有待办/)
  assert.ok(todos.body.elements.some((e) => e.tag === 'input'))
  assert.match(JSON.stringify(await send('text', '每日代办')), /还没有待办/)
  const progress = await send('menu', 'sm_progress')
  assert.equal(progress.header.title.content, '暂无待处理事项')
  assert.match(JSON.stringify(progress), /还没有飞书任务/)
  assert.equal((await press(progress, '刷新进度')).header.title.content, '暂无待处理事项')
  assert.match(await send('menu', 'sm_wait'), /没有需要本机确认/)
  assert.match(await send('menu', 'sm_recent'), /没有可恢复/)
  assert.match(await send('text', '帮助'), /切换 2/)
  assert.match(await send('unsupported'), /单张 PNG、JPEG 图片/)
  const more = await send('menu', 'sm_more')
  assert.deepEqual(
    controls(more).map((b) => b.text.content),
    ['新建会话', '最近会话', '待我处理']
  )
  assert.doesNotMatch(await send('text', '帮助'), /提醒设置|任务提醒|简报/)
  assert.match(await send('menu', 'sm_settings'), /任务默认回复/)
  assert.match((await send('menu', 'sm_new')).header.title.content, /选择引擎/)
  await p.getByText('管理', { exact: true }).click()
  await p.getByText(/卡片点击 · \d\d?:\d\d:\d\d/).waitFor()
  await p.getByText(/底部菜单 · \d\d?:\d\d:\d\d/).waitFor()
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-auto', async (p) => {
  const { send } = await connect(p, true)
  assert.deepEqual(await p.evaluate(() => state.settings), {
    projects: ['/demo'],
    shareTodos: false,
    preview: false
  })
  assert.equal(await p.evaluate(() => state.remembered), 1)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'auto')
  assert.doesNotMatch(
    await p.evaluate(() => JSON.stringify(localStorage)),
    /example-fixture|cli_fixture/
  )

  await p.reload()
  await p.getByText('飞书联动 · 已配对', { exact: true }).waitFor()
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  assert.deepEqual(
    await p.evaluate(() => [state.restores, state.starts, state.messages.length]),
    [1, 0, 0]
  )
  assert.match(JSON.stringify(await send('menu', 'sm_todos')), /未授权/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await p.getByText('管理', { exact: true }).click()
  await p.getByText(/待办已关闭.*回复正文已关闭/).waitFor()
  assert.equal(await p.getByLabel('App Secret').count(), 0)
  await p.getByRole('button', { name: '暂停连接' }).click()
  await p.getByRole('button', { name: '恢复连接' }).waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'paused')
  await p.reload()
  await p.getByText('飞书联动 · 已暂停').waitFor()
  assert.equal(await p.evaluate(() => state.restores || 0), 0)
  await p.getByText('管理', { exact: true }).click()
  await p.getByRole('button', { name: '恢复连接' }).click()
  await p.getByText('飞书联动 · 已配对').waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'auto')
  await p.getByRole('button', { name: '断开并清除配置' }).click()
  assert.equal(await p.evaluate(() => !!state.forgot), false)
  await p.getByRole('button', { name: '确认清除' }).click()
  await p.getByLabel('App ID').waitFor()
  assert.equal(await p.evaluate(() => state.forgot), true)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), null)
  await p.reload()
  await p.waitForFunction(() => state.starts > 0)
  assert.equal(await p.evaluate(() => state.restores || 0), 0)
})

test('term-feishu-save-fails', async (p) => {
  const { send } = await connect(p, true)
  await p.getByText('管理', { exact: true }).click()
  await p.getByText(/写入凭证库失败/).waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), null)
  assert.match(JSON.stringify(await send('text', '更多')), /待我处理/)
  await p.evaluate(() => {
    state.allowRetry = true
  })
  await p.getByRole('button', { name: '记住配置，启动后自动连接飞书' }).click()
  await p.getByRole('button', { name: '暂停连接' }).waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'auto')
})

test('term-feishu-locked', async (p) => {
  await connect(p, true)
  await p.reload()
  await p.waitForFunction(() => state.starts > 0)
  await p.getByText('管理', { exact: true }).click()
  await p.getByText(/请解锁系统凭证库/).waitFor()
  assert.equal(await p.evaluate(() => state.lastLaunch.agentOnly), false)
  await p.evaluate(() => {
    state.unlocked = true
    state.denyForget = true
  })
  await p.getByRole('button', { name: '恢复连接' }).click()
  await p.getByRole('button', { name: '断开并清除配置' }).click()
  await p.getByRole('button', { name: '确认清除' }).click()
  await p.getByText(/删除失败/).waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'paused')
  await p.evaluate(() => {
    state.denyForget = false
  })
  await p.getByRole('button', { name: '清除已保存的配置' }).click()
  await p.getByRole('button', { name: '确认清除' }).click()
  await p.getByLabel('App ID').waitFor()
})

test('term-feishu-no-opt-in', async (p) => {
  await connect(p)
  assert.equal(await p.evaluate(() => state.remembered || 0), 0)
  await p.reload()
  await p.waitForFunction(() => state.starts > 0)
  assert.equal(await p.evaluate(() => state.restores || 0), 0)
})

test('term-feishu-delayed', async (p) => {
  const { send } = await connect(p, true)
  const old = controls(await send('text', '会话'))[0].value.sm
  await p.reload()
  await p.getByRole('button', { name: /先启动终端/ }).click()
  await p.waitForFunction(() => state.starts > 0 && state.unlock)
  await p.evaluate(() => state.unlock())
  await p.getByText('飞书联动 · 连接异常').waitFor()
  await p.evaluate(() => state.bot('online'))
  await p.getByText('飞书联动 · 已配对').waitFor()
  assert.equal(await p.evaluate(() => state.messages.length), 0)
  assert.match(JSON.stringify(await send('button', old)), /过期/)
  assert.match(JSON.stringify(await send('text', '会话')), /仅查看/)
  assert.deepEqual(await p.evaluate(() => [state.starts, state.sent.length]), [1, 0])
})

test('term-feishu-empty', async (p) => {
  const { send, click } = await connect(p, false, true)
  const list = await send('text', '请回复一条简短的确认')
  assert.match(JSON.stringify(list), /没有正在运行/)
  assert.equal(controls(list)[0].text.content, '新建会话')
  await click('新建会话')
  await click('Claude')
  const confirm = await p.evaluate(() => state.messages.at(-1))
  const old = controls(confirm)[0].value.sm
  assert.match(JSON.stringify(confirm), /简短的确认/)
  await click('确认新建')
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  assert.equal(await p.evaluate(() => state.lastLaunch.launchKind), 'claude')
  assert.equal(await p.evaluate(() => state.delivery.update), 'ticket-ref')
  await send('button', old)
  assert.match(await p.evaluate(() => state.messages.at(-1)), /过期/)
  await p.evaluate(() =>
    state.channels[state.lastLaunch.paneId].onmessage({ type: 'output', text: '\x1b[?2004h\r\n❯ ' })
  )
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('确认发给'))
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  const key = await p.evaluate(() => state.delivery.fallback.match(/操作 (\w+) 1/)[1])
  const choices = JSON.stringify(await send('text', '操作'))
  assert.match(choices, /1\. 确认发送/)
  assert(choices.includes('操作 ' + key + ' 1'))
  await p.evaluate((key) => state.bot('text', '操作 ' + key + ' 1'), key)
  await p.waitForFunction(() => state.sent.length === 2)
  await send('text', '操作 ' + key + ' 1')
  assert.deepEqual(await p.evaluate(() => state.sent.map((entry) => entry.text)), [
    '请回复一条简短的确认',
    null
  ])
})

test('term-feishu-history', async (p) => {
  const { send, click } = await connect(p)
  await send('text', '待处理的消息')
  const history = await click('最近会话')
  assert.match(JSON.stringify(history), /恢复原记录/)
  await click('恢复')
  await click('确认恢复并发送')
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), 'old-claude')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-fork', async (p) => {
  const { send, click } = await connect(p, false, true)
  await send('text', '会话')
  const fork = await click('接续')
  assert.match(JSON.stringify(fork), /独立 Claude 分支/)
  await click('确认接续')
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  assert.equal(await p.evaluate(() => state.lastLaunch.forkSessionId), 'abcd')
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), null)
  await p.evaluate(() =>
    state.channels[state.lastLaunch.paneId].onmessage({ type: 'output', text: '\x1b[?2004h\r\n❯ ' })
  )
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('已就绪'))
  await send('text', '解除选中')
  await send('text', '我的会话')
  const pick = await send('text', '切换 2')
  assert.match(pick, /已切换会话\n🟢 #2/)
  const preview = await send('text', '#2 继续核对')
  assert.match(preview.header.title.content, /确认发给 🟢 #2/)
  await click('确认发送')
  assert.deepEqual(await p.evaluate(() => state.sent.map((x) => [x.paneId !== 'a', x.text])), [
    [true, '继续核对'],
    [true, null]
  ])
})

test('term-feishu-compose', async (p) => {
  const { send, click, open } = await connect(p, false, true)
  const field = (card) => card.body.elements.find((el) => el.tag === 'input').behaviors[0].value.sm
  await open()
  const ready = await p.evaluate(() => state.messages.at(-1))
  assert.match(ready, /会话已就绪/)
  const preview = await send('text', '检查本周计划')
  assert.match(preview.header.title.content, /确认发给/)
  const confirm = controls(preview)[0].value.sm
  assert.match(await send('button', confirm, '不能绕过确认'), /请填写内容/)
  assert.equal(await p.evaluate(() => state.delivery.update), null)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await send('text', '我的会话')
  const sessions = await click('刷新')
  assert.match(JSON.stringify(sessions), /已刷新/)
  assert.match(JSON.stringify(sessions), /当前会话/)
  assert.deepEqual(
    controls(sessions).slice(-4).map((b) => b.text.content),
    ['新建会话', '最近会话', '刷新', '解除选中']
  )
  assert.doesNotMatch(JSON.stringify(sessions), /发消息|更多|每日待办|placeholder/)
  assert.match(await send('text', '/exit'), /普通任务/)
  await send('text', '待办 第一项')
  await send('text', '每日代办')
  const todo = await click('刷新')
  assert.match(JSON.stringify(todo), /已刷新/)
  const value = field(todo)
  const updated = await send('button', value, '输入框保存')
  assert.match(JSON.stringify(updated), /已添加/)
  assert.match(await send('button', value, '输入框保存'), /过期/)
  assert.deepEqual(
    await p.evaluate(() => state.todos.map((t) => t.text).sort()),
    ['第一项', '输入框保存'].sort()
  )
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

for (const single of [false, true])
  test(single ? 'term-feishu-single' : 'term-feishu-direct', async (p) => {
    const { open, send } = await connect(p)
    await open()
    const before = await p.evaluate(() => {
      state.delayReaction = true
      state.bot('text', '直接发送测试')
      return state.messages.length
    })
    await p.waitForFunction(() => state.sent.length === 2 && !!state.resumeReaction)
    assert.equal(await p.evaluate(() => state.messages.length), before)
    assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['直接发送测试', null])
    assert.deepEqual(await p.evaluate(() => state.reactions), [
      { receipt: 'ref-2', status: 'working' }
    ])
    await p.evaluate(() => {
      state.detect = {
        providerId: 'claude',
        sessionId: 'direct',
        sourcePath: '/demo/direct.jsonl',
        title: '测试'
      }
      state.reply = [
        { role: 'user', text: '直接发送测试', ts: Date.now() },
        { role: 'assistant', text: '直发成功' }
      ]
      state.output('\x1b]7501;state=working:app=claude\x07')
    })
    await p.waitForTimeout(120)
    const busy = await send('text', '第二条请勿插队')
    assert.match(JSON.stringify(busy), /未发送/)
    assert.deepEqual(await p.evaluate(() => state.reactions.at(-1)), {
      receipt: 'ref-3',
      status: 'attention'
    })
    await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
    await p.waitForFunction(() => state.messages.at(-1)?.includes?.('直发成功'))
    assert.deepEqual(await p.evaluate(() => state.reactions.map((r) => r.status)), [
      'working',
      'attention'
    ])
    await p.evaluate(() => state.resumeReaction())
    await p.waitForFunction(() => state.reactions.at(-1).status === 'done')
    assert.deepEqual(await p.evaluate(() => state.reactions.at(-1)), {
      receipt: 'ref-2',
      status: 'done'
    })
    assert.equal(await p.evaluate(() => state.sent.length), 2)
    const cards = await p.evaluate(() => JSON.stringify(state.messages))
    assert.doesNotMatch(cards, /确认发送|已提交|继续对话/)
    assert.match(cards, /直发成功/)
    assert.deepEqual(await p.evaluate(() => state.notices), [])
    assert.doesNotMatch(cards, /切换会话/)
    const reply = await p.evaluate(() => state.messages.at(-1))
    assert.equal(reply, '🟢 #1 数据核对 · Claude\n直发成功')
  })
test('term-feishu-choose-send', async (p) => {
  const { open, send, click } = await connect(p)
  await open()
  await send('text', '解除选中')
  const list = await send('text', '手动选一个')
  const key = controls(list).find((b) => b.text.content === '发送到此').value.sm
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  const result = await click('发送到此')
  assert.doesNotMatch(JSON.stringify(result), /确认发给|已提交/)
  assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['手动选一个', null])
  assert.equal(await p.evaluate(() => state.delivery.updateOnly), true)
  assert.deepEqual(await p.evaluate(() => state.reactions), [
    { status: 'working', receipt: 'ref-3' }
  ])
  assert.match(JSON.stringify(await send('button', key)), /过期/)
  assert.equal(await p.evaluate(() => state.sent.length), 2)
})
test('term-feishu-number', async (p) => {
  const { open, send } = await connect(p)
  await open()
  await send('text', '会话')
  const bad = await send('text', '#999 错误编号')
  assert.match(JSON.stringify(bad), /没有这个编号/)
  assert.match(JSON.stringify(await send('text', '#2未加空格')), /编号后请加空格/)
  assert.deepEqual(await p.evaluate(() => state.reactions.map((r) => r.status)), [
    'failed',
    'failed'
  ])
  await p.evaluate(() => {
    state.denyReaction = true
    state.bot('text', '#1 编号直发')
  })
  await p.waitForFunction(() => state.sent.length === 2)
  assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['编号直发', null])
  await p.getByText('管理', { exact: true }).click()
  await p.getByText(/表情反馈暂不可用/).waitFor()
  assert.equal(await p.evaluate(() => state.sent.length), 2)
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /确认发送|已提交/)
})
test('term-feishu-select-chat', async (p) => {
  const { open, send, click } = await connect(p)
  await open()
  assert.match(await send('menu', 'sm_unlink'), /已解除选中/)
  await send('menu', 'sm_sessions')
  assert.equal(await click('选择'), '已切换会话\n🟢 #1 数据核对 · Claude')
  await p.waitForFunction(() => !!state.refreshedList)
  const edit = await p.evaluate(() => state.refreshedList)
  assert.equal(edit.update, 'ticket-ref')
  assert.match(JSON.stringify(edit.card), /当前会话/)
  assert.doesNotMatch(JSON.stringify(edit.card), /发消息|placeholder/)
  const before = await p.evaluate(() => {
    state.bot('text', '聊天框直发')
    return state.messages.length
  })
  await p.waitForFunction(() => state.sent.length === 2 && state.reactions.length === 1)
  assert.equal(await p.evaluate(() => state.messages.length), before)
  assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['聊天框直发', null])
  assert.deepEqual(await p.evaluate(() => state.reactions), [
    { status: 'working', receipt: 'ref-2' }
  ])
})
test('term-feishu-current-shortcuts', async (p) => {
  const { open, send, click } = await connect(p)
  assert.match(await send('text', '#'), /未选中会话.*##/)
  const first = await open('登录')
  const second = await open('报表')
  assert.equal(await send('text', '#'), '当前选中 🟢 #2 报表 · Claude · 空闲')
  const list = await send('text', '##')
  assert.equal(list.header.title.content, '我的会话 · 3')
  assert.equal(
    list.body.elements[0].columns[0].elements[0].text.content,
    '🟢 当前会话 · #2 报表 · Claude'
  )
  assert.equal(list.body.elements[0].background_style, 'green-50')
  assert.equal(list.body.elements.filter((row) => row.background_style).length, 1)
  assert.equal(controls(list).filter((b) => b.text.content === '切换').length, 1)
  assert.match(await click('切换'), /已切换会话\n🟢 #1 登录/)
  await p.waitForFunction(() => state.refreshedList)
  const refreshed = await p.evaluate(() => state.refreshedList.card)
  assert.equal(
    refreshed.body.elements[0].columns[0].elements[0].text.content,
    '🟢 当前会话 · #1 登录 · Claude'
  )
  assert.match(await send('text', '#2'), /🟢 #2 报表/)
  assert.match(await send('text', '#'), /🟢 #2 报表/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  const switched = await send('text', '#1 检查登录')
  assert.equal(switched, '已切换会话\n🟢 #1 登录 · Claude\n本条已发送')
  assert.doesNotMatch(switched, /请等空闲后再发送/)
  assert.match(await send('text', '#'), /🟢 #1 登录/)
  assert.match(await send('text', '#2'), /🟢 #2 报表/)
  assert.match(await send('text', '#1 esc'), /⚪ #1 登录.*\n当前选中 🟢 #2 报表/)
  assert.match(await send('text', '#'), /🟢 #2 报表/)
  await p.evaluate(() => state.bot('text', '## Markdown 标题'))
  await p.waitForFunction(() => state.sent.length === 4)
  assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])), [
    [first, '检查登录'],
    [first, null],
    [second, '## Markdown 标题'],
    [second, null]
  ])
})

test('term-feishu-current-exited', async (p) => {
  const { open, send } = await connect(p)
  const target = await open()
  const oldList = await send('text', '##')
  assert.match(JSON.stringify(oldList), /🟢 当前会话/)
  await p.evaluate((id) => state.channels[id].onmessage({ type: 'exit', code: 0 }), target)
  await p.getByText('重新启动 (Enter)').waitFor()
  assert.match(await send('text', '#'), /未选中会话/)
  assert.doesNotMatch(JSON.stringify(await send('text', '##')), /🟢|数据核对/)
  assert.match(await send('text', '#1'), /没有这个编号/)
  assert.match(JSON.stringify(await send('text', '继续')), /选择会话并发送/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-current-pages', async (p) => {
  const { open, send, click } = await connect(p)
  await open()
  let list = await send('text', '##')
  const numbers = []
  for (let i = 0; i < 3; i++) {
    if (i) list = await click('下一页')
    const rows = list.body.elements.flatMap(
      (row) => row.columns?.[0].elements[0].text?.content ?? []
    )
    assert.equal(rows[0], '🟢 当前会话 · #1 数据核对 · Claude')
    assert.equal(rows.filter((s) => s.includes('当前会话')).length, 1)
    assert.equal(list.body.elements[0].background_style, 'green-50')
    for (const row of rows) if (row.startsWith('⚪')) numbers.push(row.match(/#\d+/)[0])
  }
  assert.deepEqual(numbers, ['#2', '#3', '#4', '#5', '#6', '#7', '#8', '#9'])
  assert.match(await send('text', '#'), /🟢 #1 数据核对/)
})

test('term-feishu-background-identity', async (p) => {
  const { open, send } = await connect(p)
  await open('报表')
  await open('登录')
  await p.evaluate(() => state.bot('text', '查登录日志'))
  await p.waitForFunction(() => state.sent.length === 2)
  await p.evaluate(() => {
    state.detect = {
      providerId: 'claude',
      sessionId: 'login',
      sourcePath: '/demo/login.jsonl',
      title: '登录'
    }
    state.reply = [
      { role: 'user', text: '查登录日志', ts: Date.now() },
      { role: 'assistant', text: '登录正常' }
    ]
    state.output('\x1b]7501;state=working:app=claude\x07')
  })
  await send('text', '#1')
  const list = await send('text', '##')
  assert.match(JSON.stringify(list), /🔵 #2 登录/)
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('登录正常'))
  assert.equal(
    await p.evaluate(() => state.messages.at(-1)),
    '⚪ #2 登录 · Claude\n登录正常\n当前选中 🟢 #1 报表 · Claude'
  )
  assert.match(await send('text', '#'), /🟢 #1 报表/)
})

test('term-feishu-confirm-mode', async (p) => {
  const { open, send, click } = await connect(p)
  await open()
  await p.getByText('管理', { exact: true }).click()
  await p.getByLabel('发送前确认').check()
  await p.getByText('关闭窗口', { exact: true }).click()
  assert.match((await send('text', '确认模式')).header.title.content, /确认发给/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  assert.equal(await p.evaluate(() => state.reactions.length), 0)
  await p.evaluate(() => (state.failPaste = true))
  const result = await click('确认发送')
  assert.match(result, /未按回车.*核对输入/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  assert.doesNotMatch(result, /仅重试到 #1/)
  assert.deepEqual(await p.evaluate(() => state.reactions), [
    { status: 'failed', receipt: 'ref-2' }
  ])
  await p.reload()
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('飞书联动…', { exact: true }).click()
  assert.equal(await p.getByLabel('发送前确认').isChecked(), true)
})
test('term-feishu-launch-send', async (p) => {
  const { send, click } = await connect(p)
  await send('text', '预留启动任务')
  await click('新建会话')
  await click('Claude')
  await click('确认新建并发送')
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await p.evaluate(() =>
    state.channels[state.lastLaunch.paneId].onmessage({ type: 'output', text: '\x1b[?2004h\r\n❯ ' })
  )
  await p.waitForFunction(() => state.sent.length === 2)
  assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['预留启动任务', null])
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /确认发给|已提交/)
})

async function startBackgroundTurn(p, options = {}) {
  const { open } = await connect(p)
  await open()
  await p.evaluate((opts) => {
    Object.defineProperty(document, 'hasFocus', { value: () => false })
    Object.assign(state, opts)
    state.bot('text', '通知去重测试')
  }, options)
  await p.waitForFunction(() => state.sent.length === 2 && state.reactions.length > 0)
  await p.evaluate(() => state.output('\x1b]7501;state=working:app=claude\x07'))
  await p.waitForTimeout(100)
}

test('term-feishu-notice-independent-local', async (p) => {
  const local = p.locator('[data-pane-card-id="a"] .xterm-helper-textarea')
  await startBackgroundTurn(p, { pauseNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() => !!state.releaseNotice)
  await local.press('Enter')
  await p.waitForFunction(() => state.inputs.includes('\r'))
  await p.evaluate(() =>
    state.channels.a.onmessage({ type: 'output', text: '\x1b]7501;state=error:app=claude\x07' })
  )
  await p.waitForFunction(() => state.notices.length > 0)
  const notice = await p.evaluate(() => state.notice)
  assert.equal(notice.paneId, 'a')
  assert.match(notice.title, /失败/)
  assert.doesNotMatch(notice.body, /数据核对/)
  await p.evaluate(() => state.releaseNotice())
  await p.waitForFunction(() =>
    state.messages.at(-1)?.header?.title.content.includes('需要本机确认')
  )
  await p.waitForTimeout(1400)
  assert.equal(await p.evaluate(() => state.notices.length), 1)
  assert.match(await p.title(), /待确认/)
})

test('term-feishu-notice-failed', async (p) => {
  await startBackgroundTurn(p, { rejectNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=error:app=claude\x07'))
  await p.waitForFunction(() => state.failedNotice && state.notice)
  assert.match(await p.evaluate(() => state.notice.title), /执行失败/)
  assert.equal(await p.evaluate(() => state.notice.paneId === state.lastLaunch.paneId), true)
  await p.evaluate(() => state.output('\x1b]7501;state=error:app=claude\x07'))
  await p.waitForTimeout(1350)
  assert.equal(await p.evaluate(() => state.notices.length), 1)
})

test('term-feishu-notice-retry', async (p) => {
  await startBackgroundTurn(p, { pauseNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() => !!state.releaseNotice)
  await p.waitForTimeout(1400)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
  await p.evaluate(() => state.bot('retry', '正在重连'))
  await p.waitForFunction(() => state.notice)
  assert.match(await p.evaluate(() => state.notice.title), /等你确认/)
  await p.evaluate(() => {
    state.rejectNotice = true
    state.releaseNotice()
    state.bot('online')
  })
  await p.waitForTimeout(1400)
  assert.equal(await p.evaluate(() => state.notices.length), 1)
})

test('term-feishu-always-reply', async (p) => {
  const { open, send } = await connect(p)
  await open()
  for (const text of ['提醒设置', '关闭任务提醒', '开启任务提醒']) {
    assert.match(await send('text', text), /任务默认回复/)
  }
  assert.doesNotMatch(JSON.stringify(await send('text', '更多')), /提醒设置|任务提醒|简报/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await p.evaluate(() => state.bot('text', '你好'))
  await p.waitForFunction(() => state.sent.length === 2)
  await p.evaluate(() => {
    state.detect = {
      providerId: 'claude',
      sessionId: 'hello',
      sourcePath: '/demo/hello.jsonl',
      title: '你好'
    }
    state.reply = [
      { role: 'user', text: '你好', ts: Date.now() },
      { role: 'assistant', text: '你好，已收到' }
    ]
    state.output('\x1b]7501;state=working:app=claude\x07')
  })
  await p.waitForTimeout(100)
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('你好，已收到'))
  assert.equal(
    await p.evaluate(() => state.messages.at(-1)),
    '🟢 #1 数据核对 · Claude\n你好，已收到'
  )
  assert.deepEqual(await p.evaluate(() => state.sent.map((s) => s.text)), ['你好', null])
})

test('term-feishu-notice-disconnect', async (p) => {
  await startBackgroundTurn(p)
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await p.waitForFunction(() => document.title.includes('已完成'))
  await p.getByText('管理', { exact: true }).click()
  await p.getByRole('button', { name: '断开连接' }).click()
  await p.waitForFunction(() => !!state.notice)
  assert.match(await p.evaluate(() => state.notice.title), /已完成/)
})

test('term-feishu-notice-acknowledged', async (p) => {
  await startBackgroundTurn(p, { pauseNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() => !!state.releaseNotice)
  await p.evaluate(() => state.output('\x1b]7501;state=working:app=claude\x07'))
  await p.waitForFunction(() => !document.title.includes('待确认'))
  await p.evaluate(() => {
    state.rejectNotice = true
    state.releaseNotice()
  })
  await p.waitForFunction(() => state.failedNotice)
  await p.waitForTimeout(1450)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
})

test('term-feishu-notice-stages', async (p) => {
  await startBackgroundTurn(p)
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() =>
    state.messages.at(-1)?.header?.title.content.includes('需要本机确认')
  )
  await p.waitForTimeout(1400)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
  await p.evaluate(() => {
    state.rejectNotice = true
    state.output('\x1b]7501;state=working:app=claude\x07')
  })
  await p.waitForFunction(() => !document.title.includes('待确认'))
  await p.evaluate(() => state.output('\x1b]7501;state=error:app=claude\x07'))
  await p.waitForFunction(() => state.failedNotice && state.notice)
  assert.deepEqual(await p.evaluate(() => state.notices.map((n) => n.title)), [
    '❌ 数据核对 执行失败'
  ])
})

test('term-feishu-notice-system-off', async (p) => {
  await startBackgroundTurn(p, { pauseNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() => !!state.releaseNotice)
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('系统通知：已开启', { exact: true }).click()
  await p.evaluate(() => {
    state.rejectNotice = true
    state.releaseNotice()
  })
  await p.waitForFunction(() => state.failedNotice)
  await p.waitForTimeout(1450)
  assert.match(await p.title(), /待确认/)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
})

test('term-feishu-notice-timeout', async (p) => {
  await startBackgroundTurn(p, { pauseNotice: true })
  await p.evaluate(() => state.output('\x1b]7501;state=blocked:app=claude\x07'))
  await p.waitForFunction(() => !!state.releaseNotice)
  await p.waitForFunction(() => !!state.notice, null, { timeout: 26000 })
  assert.match(await p.evaluate(() => state.notice.title), /等你确认/)
  await p.evaluate(() => {
    state.rejectNotice = true
    state.releaseNotice()
  })
  await p.waitForFunction(() => state.failedNotice)
  await p.waitForTimeout(1400)
  assert.equal(await p.evaluate(() => state.notices.length), 1)
})

async function remoteTurn(p) {
  const helpers = await connect(p)
  await helpers.open()
  await p.evaluate(() => state.bot('text', '测试交互'))
  await p.waitForFunction(() => state.prompt && state.sent.length === 2)
  await p.evaluate(() => state.output('\x1b]7501;state=working:app=claude\x07'))
  return helpers
}

// Desktop-created panes use the CLI in xterm, including Codex and Gemini.
const engines = { codex: 'Codex', claude: 'Claude Code', gemini: 'Gemini CLI' }
// PTY output, xterm's title parser and the React commit are asynchronous.
// Observe the engine's actual working indicator before asking Feishu for
// its status. Slow CI workers need not render that change within 100 ms.
const workingIcon = (pane) => pane.locator('span[data-working="true"][title$=" · /demo"]')
async function localAgent(p, engine = 'codex') {
  const { send, click, open } = await connect(p)
  const previous = await p.evaluate(() => state.lastLaunch?.paneId)
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('新建 ' + engines[engine], { exact: true }).click()
  await p.waitForFunction(
    ([old, kind]) => state.lastLaunch?.launchKind === kind && state.lastLaunch.paneId !== old,
    [previous, engine]
  )
  const id = await p.evaluate(() => state.lastLaunch.paneId)
  const pane = p.locator('[data-pane-card-id="' + id + '"]')
  await pane.getByText('历史未关联', { exact: true }).waitFor()
  await p.evaluate(
    ([id, engine]) => {
      state.output = (text) => state.channels[id].onmessage({ type: 'output', text })
      state.agentStatus = (status) => {
        if (engine === 'codex') return state.output('\x1b]7501;state=' + status + ':app=codex\x07')
        const working = status === 'working'
        const title =
          engine === 'claude'
            ? working
              ? '⠋ Claude Code'
              : '✳ Claude Code'
            : working
              ? '✦  Thinking... (demo)'
              : '◇  Ready (demo)'
        state.output('\x1b]0;' + title + '\x07')
      }
      state.agentStatus('idle')
      state.output('\x1b[?1000h\x1b[?1006h\x1b[?2004h\r\n')
      state.emptyEditor = () => {
        if (engine === 'codex')
          return state.output('\r\x1b[K› \x1b[2mAsk Codex to do anything\x1b[0m\r\x1b[2C')
        const bar = '─'.repeat(30)
        const prompt =
          engine === 'claude'
            ? '❯\u00a0\x1b[7m \x1b[0m'
            : ' > \x1b[7m \x1b[0m Type your message or @path/to/file'
        state.output(
          '\x1b[1;1H' +
            bar +
            '\r\n\x1b[K' +
            prompt +
            '\r\n' +
            bar +
            '\x1b[2;' +
            (engine === 'claude' ? 3 : 4) +
            'H'
        )
      }
      state.emptyEditor()
    },
    [id, engine]
  )
  await send('text', '会话')
  assert.match(await click('选择'), new RegExp(engine, 'i'))
  return { send, id, pane, open }
}

test('term-feishu-collapsed', async (p) => {
  const { id, pane, send } = await localAgent(p)
  const number = (await send('text', '#')).match(/#\d+/)[0]
  await pane.getByRole('button', { name: '折叠窗格' }).click()
  const folded = p.locator('[data-collapsed-pane="' + id + '"]')
  await folded.getByText(number, { exact: true }).waitFor()
  assert.match(await send('text', '#'), /Codex · 空闲/)
  await p.evaluate(() => state.bot('text', '后台测试'))
  await p.waitForFunction(() => state.sent.length === 2)
  assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])), [
    [id, '后台测试'],
    [id, null]
  ])
  await p.evaluate(() => state.agentStatus('working'))
  await folded.locator('[data-state=working]').waitFor()
  await p.evaluate(() => state.agentStatus('blocked'))
  await folded.locator('[data-state=needs-input]').waitFor()
  assert.equal(await pane.isVisible(), false)
  await p.getByTitle(/一键跳转到待处理终端/).click()
  await pane.waitFor()
  assert.equal(await folded.count(), 0)
})

test('term-feishu-tiny-grid', async (p) => {
  const { id, pane, send } = await localAgent(p)
  const host = pane.locator('.sm-xterm-host')
  // Reproduce a deep split without changing the surrounding workspace.
  await host.evaluate((el) => {
    el.style.width = '66px'
    el.style.height = '45px'
  })
  await p.setViewportSize({ width: 940, height: 560 })
  await p.waitForFunction((id) => {
    const size = state.sizes[id]
    return size?.cols === 30 && size?.rows === 10
  }, id)
  await p.evaluate(() => {
    state.output('\x1b[2J\x1b[H')
    state.emptyEditor()
  })
  assert.match(await send('text', '#'), /空闲/)
  await host.evaluate((el) => {
    el.style.removeProperty('width')
    el.style.removeProperty('height')
  })
  await p.setViewportSize({ width: 1600, height: 920 })
  await p.waitForFunction((id) => state.sizes[id].cols > 30 && state.sizes[id].rows > 10, id)
  assert.equal(await p.evaluate(() => state.lastLaunch.paneId), id)
})

// Switch the Feishu destination while the desktop keyboard stays in another
// pane. A focus report makes Codex re-address the editor, masking the bug.
for (const engine of ['codex', 'claude']) {
  test('term-feishu-background-first-' + engine + '-win', async (p) => {
    const { send, pane, id, open } = await localAgent(p, engine)
    const number = (await send('text', '#')).match(/#\d+/)[0]
    await pane.locator('.xterm-helper-textarea').focus()
    await p.evaluate(() => state.output('\x1b[?1004h'))
    await p.waitForFunction(() => state.inputs.includes('\x1b[I'))
    const second = await open('电脑端工作窗口')
    const other = p.locator('[data-pane-card-id="' + second + '"]')
    await other.getByTitle(/临时最大化当前窗格/).click()
    await pane.locator('.xterm-screen').waitFor({ state: 'hidden' })
    await other.locator('.xterm-screen').click()
    await p.waitForFunction(() => state.inputs.includes('\x1b[O'))
    assert.match(await send('text', '#'), /电脑端工作窗口/)
    await p.evaluate(([kind, target]) => {
      const output = (text) => state.channels[target].onmessage({ type: 'output', text })
      const codex = kind === 'codex'
      const rule = codex ? '' : '─'.repeat(25)
      const marker = codex ? '› ' : '❯\u00a0'
      const hint = codex ? 'Ask Codex to do anything' : ''
      const footer = codex ? '  ← for agents' : '  manual mode on'
      const redraw = (text) => output(
        '\x1b[2J\x1b[H' + rule + '\r\n' + marker + text + '\r\n' + rule + '\r\n' + footer
      )
      redraw(hint)
      output('\x1b[5n')
      const api = window.__TAURI_INTERNALS__
      const invoke = api.invoke
      api.invoke = async (cmd, args) => {
        if (cmd === 'feishu_input' && args.paneId === target && args.text) redraw(args.text)
        return invoke(cmd, args)
      }
    }, [engine, id])
    await p.waitForFunction(() => state.inputs.includes('\x1b[0n'))
    const keys = await p.evaluate(() => state.inputs.slice())
    assert.match(await send('text', number), /已切换会话/)
    assert.match(await send('text', '#'), /· 空闲/)
    await p.evaluate(() => state.bot('text', '后台第一条'))
    await p.waitForFunction(() => state.sent.length === 2)
    assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])),
      [[id, '后台第一条'], [id, null]])
    assert.equal(await other.locator('.xterm-helper-textarea').evaluate(
      (el) => document.activeElement === el
    ), true)
    assert.equal(await pane.locator('.xterm-screen').isVisible(), false)
    assert.deepEqual(await p.evaluate(() => state.inputs), keys)
  })
}

test('term-feishu-claude-to-wrapped-codex-win', async (p) => {
  const { send, open, id } = await localAgent(p)
  const number = (await send('text', '#')).match(/#\d+/)[0]
  const other = await open('另一个会话')
  await p.evaluate(() => state.bot('text', '第一轮'))
  await p.waitForFunction(() => state.sent.length === 2)
  await p.evaluate(() => {
    state.detect = {
      providerId: 'claude', sessionId: 'other', sourcePath: '/demo/other.jsonl', title: '另一个会话'
    }
    state.reply = [
      { role: 'user', text: '第一轮', ts: Date.now() },
      { role: 'assistant', text: '收到第一轮' }
    ]
    state.output('\x1b]7501;state=working:app=claude\x07')
  })
  await workingIcon(p.locator('[data-pane-card-id="' + other + '"]')).waitFor()
  await p.evaluate(() => state.output('\x1b]7501;state=done:app=claude\x07'))
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('收到第一轮'))
  // Ask xterm for the right edge after splitting. A full-width rule followed
  // by the prompt without CRLF reproduces ConPTY's isWrapped flag.
  await p.evaluate((target) => {
    state.codex = (text) => state.channels[target].onmessage({ type: 'output', text })
    state.codex('\x1b[H\x1b[999C\x1b[6n')
  }, id)
  await p.waitForFunction(() => state.inputs.some((s) => /^\x1b\[1;\d+R$/.test(s)))
  await p.evaluate((target) => {
    const cols = Number(state.inputs.find((s) => /^\x1b\[1;\d+R$/.test(s)).slice(4, -1))
    const bar = '─'.repeat(cols)
    const draw = (body) => state.codex(
      '\x1b[2J\x1b[H' + bar + '› ' + body + '\r\n' + bar +
      '\r\n  model · demo\r\n  ← for agents\x1b[2;3H'
    )
    draw('\x1b[2m' + 'Ask Codex to do anything'.padEnd(cols - 2) + '\x1b[0m')
    const api = window.__TAURI_INTERNALS__
    const invoke = api.invoke
    api.invoke = (cmd, args) => {
      if (cmd === 'feishu_input' && args.paneId === target && args.text) draw(args.text)
      return invoke(cmd, args)
    }
  }, id)
  assert.match(await send('text', number), /已切换会话/)
  assert.match(await send('text', '#'), /Codex · 空闲/)
  await p.evaluate(() => state.bot('text', '你好'))
  await p.waitForFunction(() => state.sent.length === 4)
  assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])), [
    [other, '第一轮'], [other, null], [id, '你好'], [id, null]
  ])
})

test('term-feishu-local-codex-first-message', async (p) => {
  const { send, id, pane } = await localAgent(p)
  await p.evaluate(() => state.output('\x1b[8$p\x1b[?1007$p'))
  await p.waitForFunction(() => state.inputs.includes('\x1b[8;0$y'))
  assert.match(await send('text', '#'), /Codex · 空闲/)
  await pane.locator('.xterm-screen').click({ position: { x: 95, y: 125 } })
  await p.waitForFunction(() => state.inputs.some((s) => s.startsWith('\x1b[<0;')))
  await p.waitForTimeout(1100)
  assert.match(await send('text', '#'), /Codex · 空闲/)
  await p.evaluate(() => state.bot('text', 'hello'))
  await p.waitForFunction(() => state.sent.length === 2)
  assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])), [
    [id, 'hello'],
    [id, null]
  ])
})

for (const engine of Object.keys(engines)) {
  test('term-feishu-local-' + engine + '-fast-edit', async (p) => {
    const { pane, send } = await localAgent(p, engine)
    const input = pane.locator('.xterm-helper-textarea')
    for (const startsWork of [false, true]) {
      await input.press('Space')
      await input.press('Enter')
      await p.waitForTimeout(1100)
      assert.match(await send('text', '#'), /· 空闲/)
      await input.press('x')
      await p.evaluate(() => state.output('\x1b[Kx'))
      await p.waitForTimeout(100)
      // Both keys reach the PTY before the CLI redraws the editor.
      await input.press('Backspace')
      await input.press('Enter')
      await p.evaluate(() => state.emptyEditor())
      if (startsWork) {
        await p.evaluate(() => state.agentStatus('working'))
        await workingIcon(pane).waitFor()
        assert.match(await send('text', '#'), /运行中/)
        await p.evaluate(() => state.agentStatus('done'))
      }
      await p.waitForTimeout(1100)
      assert.match(await send('text', '#'), /· 空闲/)
    }
    assert.equal(await p.evaluate(() => state.inputs.filter((key) => key === '\r').length), 4)
  })

  test('term-feishu-local-' + engine + '-preserve-draft', async (p) => {
    const { send, pane } = await localAgent(p, engine)
    const input = pane.locator('.xterm-helper-textarea')
    await input.press('a')
    await p.waitForFunction(() => state.inputs.includes('a'))
    await pane.locator('.xterm-screen').click({ position: { x: 95, y: 125 } })
    await p.evaluate(() => state.output('\x1b[8$p\x1b[?1007$p'))
    await p.waitForTimeout(1100)
    assert.match(JSON.stringify(await send('text', '不要覆盖本机草稿')), /本机正在输入/)
    await input.press('Backspace')
    await p.evaluate(() => state.emptyEditor())
    await p.waitForTimeout(1100)
    assert.match(await send('text', '#'), /· 空闲/)
    await input.press('ArrowUp')
    await p.evaluate(() => state.emptyEditor())
    await p.waitForTimeout(100)
    // The recalled draft might even have the same text as the placeholder.
    await p.evaluate((kind) => {
      const recalled = {
        codex: '› Ask Codex to do anything\r\x1b[2C',
        claude: '❯\u00a0\x1b[7ma\x1b[0m\r\x1b[2C',
        gemini: ' > Type your message or @path/to/file\r\x1b[3C'
      }
      state.output('\r\x1b[K' + recalled[kind])
    }, engine)
    await p.waitForTimeout(1100)
    assert.match(JSON.stringify(await send('text', '不要提交历史输入')), /本机正在输入/)
    if (engine !== 'codex') {
      await p.evaluate(() => {
        state.emptyEditor()
        state.output('\x1b7\x1b[3;1H\x1b[K  本机草稿下一行\x1b8')
      })
      await p.waitForTimeout(100)
      assert.match(await send('text', '#'), /本机正在输入/)
    }
    assert.equal(await p.evaluate(() => state.sent.length), 0)
  })

  test('term-feishu-local-' + engine + '-empty-enter', async (p) => {
    const { send, pane } = await localAgent(p, engine)
    await p.evaluate((kind) => {
      // Claude has a PID match. The other two use cwd and time.
      if (kind === 'claude') return
      state.detect = {
        providerId: kind,
        sessionId: 'other-' + kind,
        sourcePath: '/demo/other.jsonl',
        title: '同目录的其他会话'
      }
    }, engine)
    const input = pane.locator('.xterm-helper-textarea')
    await input.press('Enter')
    await p.waitForFunction(() => state.inputs.includes('\r'))
    await p.waitForTimeout(1100)
    assert.match(await send('text', '#'), /· 空闲/)
    await input.press('Shift+Tab')
    await input.press('Escape')
    await input.press('Enter')
    // Allow the three-second session detection timer to see the other file.
    await p.waitForTimeout(2250)
    assert.equal(await pane.getByText('历史未关联', { exact: true }).count(), 1)
    await p.evaluate(() => {
      state.detect = null
    })
    assert.match(await send('text', '#'), /· 空闲/)
    assert.equal(await p.evaluate(() => state.notices.length), 0)
    for (const [index, text] of ['你好', '第二轮'].entries()) {
      await p.evaluate((text) => state.bot('text', text), text)
      await p.waitForFunction((n) => state.sent.length === n, 2 * (index + 1))
      assert.match(await send('text', '#'), /等待本轮结束/)
      await p.evaluate(
        ([text, kind]) => {
          state.detect = {
            providerId: kind,
            sessionId: 'desktop-' + kind,
            sourcePath: '/demo/desktop-' + kind + '.jsonl',
            title: '本机测试'
          }
          state.reply = [
            { role: 'user', text, ts: Date.now() },
            { role: 'assistant', text: '已收到' + text }
          ]
          state.agentStatus('working')
        },
        [text, engine]
      )
      await workingIcon(pane).waitFor()
      assert.match(await send('text', '#'), /运行中/)
      await p.evaluate(() => state.agentStatus('done'))
      await p.waitForFunction((text) => state.messages.at(-1)?.includes?.('已收到' + text), text)
      assert.match(await send('text', '#'), /· 空闲/)
    }
    assert.deepEqual(await p.evaluate(() => state.sent.map((s) => s.text)), [
      '你好',
      null,
      '第二轮',
      null
    ])
  })
}

// Exercise xterm's real wrap flags, cursor addressing and paste echo. Changing
// only the title/OSC between turns leaves the first editor intact forever.
for (const engine of ['codex', 'claude']) {
  for (const platform of ['win', 'mac']) {
    test('term-feishu-local-' + engine + '-redraw-' + platform, async (p) => {
      const { send, pane, id } = await localAgent(p, engine)
      await p.evaluate((kind) => {
        const s = state
        const codex = kind === 'codex'
        const bar = '─'.repeat(s.lastLaunch.cols)
        const padding = ' '.repeat(s.lastLaunch.cols)
        const marker = codex ? '› ' : '❯\u00a0'
        const hint = codex ? '\x1b[2mAsk Codex to do anything\x1b[0m' : ''
        const footer = codex ? '  ? for shortcuts' : '  manual mode on'
        s.redraw = (mode, text = '') => {
          s.mode = mode
          // A full-width redraw without CRLF marks the next row as
          // wrapped. The footer can also be the last addressed line.
          s.output(
            '\x1b[2J\x1b[H' + marker + '之前的任务\r\n上一轮回复\r\n' +
            (codex ? padding : bar) + (mode === 'wrap' ? '' : '\r\n') +
            marker + (text || hint) + '\r\n' + (codex ? '' : bar) +
            '\r\n' + footer + (mode === 'wrap' ? '\x1b[4;3H' : '')
          )
        }
        const api = window.__TAURI_INTERNALS__
        const invoke = api.invoke
        api.invoke = async (cmd, args) => {
          if (cmd === 'feishu_input' && args.text && s.mode) s.redraw(s.mode, args.text)
          return invoke(cmd, args)
        }
      }, engine)
      const turns = ['第一轮', '第二轮', '第三轮']
      for (const [i, text] of turns.entries()) {
        if (i === 1) await p.locator('[data-pane-card-id="a"] .xterm-screen').click()
        await p.evaluate(([i, text]) => {
          if (i === 2) state.redraw('footer')
          state.bot('text', text)
        }, [i, text])
        await p.waitForFunction((n) => state.sent.length === n, 2 * (i + 1))
        await p.evaluate(([text, kind]) => {
          state.detect = {
            providerId: kind, sessionId: 'demo-' + kind, sourcePath: '/demo/reply.jsonl', title: '测试'
          }
          state.reply = [
            { role: 'user', text, ts: Date.now() },
            { role: 'assistant', text: '已收到' + text }
          ]
          state.agentStatus('working')
        }, [text, engine])
        await workingIcon(pane).waitFor()
        await p.evaluate((i) => {
          state.redraw(i === 0 ? 'wrap' : 'footer')
          state.agentStatus('done')
        }, i)
        await p.waitForFunction((text) => state.messages.at(-1)?.includes?.('已收到' + text), text)
        assert.match(await send('text', '#'), /· 空闲/)
      }
      await p.evaluate(() => {
        state.output('\r\n› 1. Yes, allow once')
        state.bot('text', '不能替我确认')
      })
      await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content === '未发送 · 待本机确认')
      assert.deepEqual(await p.evaluate(() => state.sent.map((s) => [s.paneId, s.text])),
        turns.flatMap((text) => [[id, text], [id, null]]))
    })
  }
}

test('term-feishu-local-codex-real-local-turn', async (p) => {
  const { send, pane } = await localAgent(p)
  const input = pane.locator('.xterm-helper-textarea')
  await input.press('a')
  await input.press('Enter')
  await p.waitForTimeout(1100)
  assert.match(JSON.stringify(await send('text', '本机正在提交')), /等待本轮结束|本机正在输入/)
  await p.evaluate(() => state.agentStatus('working'))
  await workingIcon(pane).waitFor()
  assert.match(await send('text', '#'), /运行中/)
  await input.press('Enter')
  await p.evaluate(() => state.agentStatus('blocked'))
  await workingIcon(pane).waitFor({ state: 'hidden' })
  assert.match(JSON.stringify(await send('text', '不要替我确认')), /待本机确认/)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await p.evaluate(() => {
    state.agentStatus('working')
    state.agentStatus('done')
  })
  await p.waitForTimeout(1100)
  assert.match(await send('text', '#'), /Codex · 空闲/)
})

test('term-feishu-claude-mode-switch', async (p) => {
  const { send, open } = await connect(p)
  await open()
  const id = await p.evaluate(() => state.lastLaunch.paneId)
  const term = p.locator(`[data-pane-card-id="${id}"] .xterm-helper-textarea`)
  await term.press('Shift+Tab')
  await p.waitForFunction(() => state.inputs.includes('\x1b[Z'))
  await p.waitForTimeout(1100)
  assert.doesNotMatch(JSON.stringify(await send('text', '会话')), /本机正在输入/)
  await term.press('a')
  await term.press('Shift+Tab')
  await p.waitForTimeout(1100)
  assert.match(JSON.stringify(await send('text', '会话')), /本机正在输入/)
  await send('text', '不要覆盖本机草稿')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-escape', async (p) => {
  const { send, open } = await connect(p)
  assert.match(await send('text', 'esc'), /未选中/)
  await open()
  assert.match(await send('text', '停止'), /没有正在执行/)
  await p.evaluate(() => state.bot('text', '执行稍长的任务'))
  await p.waitForFunction(() => state.sent.length === 2)
  await p.evaluate(() => {
    state.output('\x1b]7501;state=working:app=claude\x07')
    state.createdAt = Date.now() - 60000
  })
  assert.match(await send('text', 'Esc'), /会话或轮次已变化/)
  await p.evaluate(() => delete state.createdAt)
  assert.match(await send('text', '停止'), /^已发送 Esc · 🟢 #1/)
  assert.match(await send('text', 'ESC'), /刚刚已发送/)
  assert.deepEqual(
    await p.evaluate(() =>
      state.controls
        .filter((e) => e.action.kind === 'escape')
        .map((e) => [e.paneId === state.lastLaunch.paneId, e.action])
    ),
    [[true, { kind: 'escape' }]]
  )
  assert.deepEqual(await p.evaluate(() => state.sent.map((e) => e.text)), ['执行稍长的任务', null])
})

test('term-feishu-escape-numbered', async (p) => {
  const { send } = await remoteTurn(p)
  await send('text', '解除选中')
  await send('text', '会话')
  assert.match(await send('text', '#2 esc'), /仅查看/)
  assert.match(await send('text', '#1 eSc'), /^已发送 Esc · ⚪ #1.*\n未选中会话/)
  assert.match(await send('text', 'esc'), /未选中/)
  assert.equal(
    await p.evaluate(() => state.controls.filter((e) => e.action.kind === 'escape').length),
    1
  )
})

const colorQuestion = {
  question: '选颜色',
  options: [
    { label: '蓝色', description: 'Blue' },
    { label: '绿色', description: 'Green' }
  ],
  multiSelect: false
}
const permission = { kind: 'permission', tool: 'Bash', details: 'printf hello', cwd: '/demo' }
test('term-feishu-prompt-before-finish', async (p) => {
  // Claude can announce idle just before or during a PermissionRequest.
  await startBackgroundTurn(p)
  await p.evaluate((prompt) => {
    state.detect = {
      providerId: 'claude',
      sessionId: 'permission-test',
      sourcePath: '/demo/permission.jsonl',
      title: '测试'
    }
    state.reply = [
      { role: 'user', text: '通知去重测试', ts: Date.now() },
      { role: 'assistant', text: '等你确认后继续' }
    ]
    state.output('\x1b]7501;state=done:app=claude\x07')
    state.testPrompt = prompt
  }, permission)
  await p.waitForFunction(() => document.title.includes('已完成'))
  await p.evaluate(() => state.prompt('first', state.testPrompt))
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要确认'))
  assert.match(await p.title(), /待确认/)
  await p.evaluate(() => {
    state.prompt('second', state.testPrompt)
    state.prompt('first')
    state.output('\x1b]7501;state=working:app=claude\x07\x1b]7501;state=done:app=claude\x07')
  })
  await p.waitForFunction(
    () => state.messages.filter((m) => m.header?.title.content.includes('需要确认')).length === 2
  )
  assert.match(await p.title(), /待确认/)
  const allow = controls(await p.evaluate(() => state.messages.at(-1)))[0]
  await p.evaluate((key) => state.bot('button', key), allow.value.sm)
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content === '已允许一次')
  await p.waitForTimeout(3300)
  assert.doesNotMatch(await p.title(), /待确认|已完成/)
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /等你确认后继续/)
  await p.evaluate(() => {
    state.reply[1].text = '最终结果 9212'
    state.output('\x1b]7501;state=done:app=claude\x07')
  })
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('最终结果 9212'))
  assert.match(await p.title(), /已完成/)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
})

async function showPrompt(p, id, prompt) {
  await p.evaluate(
    ([id, prompt]) => {
      state.prompt(id, prompt)
      state.output('\x1b]7501;state=blocked:app=claude\x07')
    },
    [id, prompt]
  )
  await p.waitForFunction(() =>
    /^需要(确认|回答)/.test(state.messages.at(-1)?.header?.title.content)
  )
  return p.evaluate(() => state.messages.at(-1))
}

test('term-feishu-prompt-auto-escape', async (p) => {
  const { send } = await remoteTurn(p)
  assert.match(await send('menu', 'sm_settings'), /任务默认回复/)
  assert.match(await send('text', '关闭任务提醒'), /任务默认回复/)
  const automatic = await showPrompt(p, 'auto', permission)
  assert.match(JSON.stringify(automatic), /printf hello/)
  const manual = await send('menu', 'sm_wait')
  assert.match(JSON.stringify(manual), /printf hello/)
  assert.match(await send('text', 'esc'), /已发送 Esc/)
  assert.match(await send('button', controls(automatic)[0].value.sm), /过期/)
  assert.match(await send('button', controls(manual)[0].value.sm), /过期/)
  assert.equal(
    await p.evaluate(() => state.controls.some((e) => e.action.kind === 'answer')),
    false
  )
})

test('term-feishu-prompt-reconnect', async (p) => {
  await remoteTurn(p)
  await p.evaluate((prompt) => {
    state.bot('retry', '正在重连')
    state.prompt('while-reconnecting', prompt)
    state.output('\x1b]7501;state=blocked:app=claude\x07')
  }, permission)
  await p.waitForTimeout(1700)
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /printf hello/)
  await p.evaluate(() => state.bot('online'))
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要确认'))
  assert.match(await p.evaluate(() => JSON.stringify(state.messages.at(-1))), /printf hello/)
})

test('term-feishu-prompt-switch', async (p) => {
  const { open, send } = await connect(p)
  await open('报表')
  const target = await open('登录')
  await p.evaluate(() => state.bot('text', '测试问答'))
  await p.waitForFunction(() => state.prompt && state.sent.length === 2)
  const q = await showPrompt(p, 'multi', {
    kind: 'question',
    questions: [colorQuestion, { ...colorQuestion, question: '第二种颜色' }]
  })
  assert.match(q.header.title.content, /🟢 #2 登录/)
  await send('text', '#1')
  const next = await send('button', controls(q)[0].value.sm)
  assert.match(next.header.title.content, /⚪ #2 登录/)
  assert.match(JSON.stringify(next), /当前选中 🟢 #1 报表/)
  const answered = await send('button', controls(next)[1].value.sm)
  assert.match(JSON.stringify(answered), /当前选中 🟢 #1 报表/)
  assert.equal(await p.evaluate(() => state.controls.at(-1).paneId), target)
  assert.match(await send('text', '#'), /🟢 #1 报表/)
})

test('term-feishu-prompt-decisions', async (p) => {
  const { click, send } = await remoteTurn(p)
  for (const [key, label] of [
    ['allow', '允许一次'],
    ['deny', '拒绝'],
    ['cancel', '取消本轮']
  ]) {
    const prompt = await showPrompt(p, key, permission)
    assert.match(JSON.stringify(prompt), /printf hello/)
    assert.deepEqual(
      controls(prompt).map((b) => b.text.content),
      ['允许一次', '拒绝', '取消本轮']
    )
    const actions = prompt.body.elements
      .flatMap((row) => row.columns ?? [])
      .flatMap((column) => column.elements)
      .filter((el) => el.tag === 'button')
    assert.ok(actions.every((b) => b.type === 'default'))
    assert.match(JSON.stringify(prompt), /有效至.*剩余/)
    const fallback = await p.evaluate(() => state.delivery.fallback)
    assert.match(fallback, /有效至[\s\S]+Bash · \/demo\nprintf hello/)
    assert.match(fallback, /操作 \w+ 序号/)
    assert.doesNotMatch(fallback, /操作 \w+ 1|执行第/)
    const prior = controls(prompt)[0].value.sm
    await click(label)
    assert.equal(await p.evaluate(() => state.delivery.updateOnly), true)
    assert.deepEqual(await p.evaluate(() => state.controls.at(-1).action), {
      kind: 'answer',
      turn: 'turn-2',
      id: key,
      decision: { kind: key }
    })
    assert.match(await send('button', prior), /过期/)
  }
  assert.equal(await p.evaluate(() => state.sent.length), 2)
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /需要本机确认/)
})

test('term-feishu-prompt-custom', async (p) => {
  const { send } = await remoteTurn(p)
  const q = await showPrompt(p, 'custom', { kind: 'question', questions: [colorQuestion] })
  const field = q.body.elements.find((e) => e.tag === 'input')
  assert.match(field.placeholder.content, /自定义回答/)
  await send('menu', 'sm_unlink')
  await send('button', field.behaviors[0].value.sm, '  青柠色  ')
  assert.deepEqual(await p.evaluate(() => state.controls.at(-1).action.decision), {
    kind: 'answers',
    values: ['青柠色']
  })
  assert.equal(
    await p.evaluate(() => state.controls.at(-1).paneId === state.lastLaunch.paneId),
    true
  )
  assert.equal(await p.evaluate(() => state.sent.length), 2)
})

test('term-feishu-prompt-multiple', async (p) => {
  const { click, send } = await remoteTurn(p)
  const q = await showPrompt(p, 'many', {
    kind: 'question',
    questions: [colorQuestion, { ...colorQuestion, question: '可选多个', multiSelect: true }]
  })
  assert.match(JSON.stringify(q), /1\/2/)
  await send('button', controls(q)[1].value.sm)
  await click('选中')
  await click('选中')
  assert.equal(await p.evaluate(() => state.controls.length), 0)
  await click('提交选择')
  assert.deepEqual(await p.evaluate(() => state.controls.at(-1).action.decision), {
    kind: 'answers',
    values: ['绿色', '蓝色, 绿色']
  })
  assert.equal(await p.evaluate(() => state.sent.length), 2)
})

test('term-feishu-prompt-stale', async (p) => {
  const { send } = await remoteTurn(p)
  const prior = await showPrompt(p, 'first', permission)
  const latest = await send('menu', 'sm_wait')
  assert.match(latest.header.title.content, /需要确认/)
  assert.match(await send('button', controls(prior)[0].value.sm), /过期/)
  await p.evaluate(() => state.prompt('first'))
  assert.match(await send('button', controls(latest)[0].value.sm), /过期/)
  assert.equal(await p.evaluate(() => state.controls.length), 0)
  const next = await showPrompt(p, 'second', permission)
  await p.evaluate(() => (state.rejectDecision = true))
  assert.match(await send('button', controls(next)[0].value.sm), /未能提交/)
  assert.match(await send('button', controls(next)[0].value.sm), /过期/)
  assert.equal(await p.evaluate(() => state.controls.length), 1)
})

async function protocolPane(p, provider) {
  const { send, click } = await connect(p)
  await send('text', '新建 ' + provider + ' 验收')
  assert.match(await click('确认新建'), /正在启动/)
  await p.waitForFunction(() => state.lastLaunch?.structured)
  const launch = await p.evaluate(() => {
    const args = state.lastLaunch
    state.channels[args.paneId].onmessage({
      type: 'agent',
      event: { kind: 'ready', sessionId: 'native' }
    })
    return args
  })
  assert.equal(launch.launchKind, provider.toLowerCase())
  assert.equal(launch.agentOnly, true)
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('会话已就绪'))
  assert.match(await send('text', '#'), new RegExp('验收 · ' + provider + ' · 空闲'))
  return { send, click }
}

test('term-feishu-progress-reply', async (p) => {
  const { send, click } = await protocolPane(p, 'Codex')
  await p.evaluate(() => {
    // Observe the outbound IPC without changing the shared fixture or its delivery behavior.
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === 'feishu_send' && !args.card) {
        const { card, post, fallback } = args
        state.lastReply = { card, post, fallback }
      }
      return invoke(cmd, args)
    }
    state.bot('text', '核对示例')
  })
  await p.waitForFunction(() => state.sent.length === 1 && state.reactions.at(-1)?.status === 'working')
  const running = await send('menu', 'sm_progress')
  assert.equal(running.header.title.content, '任务进度')
  assert.equal(running.header.subtitle.content, '进行中 1')
  assert.match(JSON.stringify(running), /T\d+ · #1 · 运行中/)
  assert.match(JSON.stringify(await click('查看')), /核对示例/)
  const stop = await click('停止跟踪')
  assert.match(stop.header.title.content, /确认停止跟踪 · T\d+/)
  await click('继续跟踪')
  await click('返回列表')
  assert.equal(await p.evaluate(() => state.controls.length), 0)

  const body = '核对 **x** 与 <at user_id="all">\n第二行'
  await p.evaluate((body) => state.finish(body), body)
  await p.waitForFunction((body) => state.messages.at(-1)?.includes?.(body), body)
  const payload = await p.evaluate(() => state.lastReply)
  assert.equal(payload.card, null)
  assert.equal(payload.fallback, await p.evaluate(() => state.messages.at(-1)))
  const [source, ...lines] = payload.fallback.split('\n')
  assert.match(source, /验收 · Codex$/)
  assert.equal(lines.join('\n'), body)
  const paragraphs = payload.post.zh_cn.content
  assert.ok(paragraphs.flat().every((span) => span.tag === 'text'))
  assert.deepEqual(paragraphs[0], [{ tag: 'text', text: source, style: ['bold'] }])
  assert.deepEqual(paragraphs[1], [
    { tag: 'text', text: '核对 ' },
    { tag: 'text', text: 'x', style: ['bold'] },
    { tag: 'text', text: ' 与 <at user_id="all">' }
  ])
  assert.deepEqual(paragraphs[2], [{ tag: 'text', text: '第二行' }])
  const recent = await send('text', '待处理')
  assert.equal(recent.header.subtitle.content, '最近结果 1')
  const result = await click('结果')
  assert.match(JSON.stringify(result), /核对 x 与 <at/)
  assert.doesNotMatch(JSON.stringify(result), /\*\*x\*\*|"tag":"(?:at|markdown|lark_md)"/)
  await click('返回列表')
  assert.equal(await p.evaluate(() => state.sent.length), 1)
})

test('term-feishu-progress-prompt', async (p) => {
  const { send, click } = await protocolPane(p, 'Gemini')
  await p.evaluate(() => state.bot('text', '测试授权'))
  await p.waitForFunction(() => state.sent.length === 1)
  await p.evaluate(() =>
    state.ask('p', { kind: 'permission', cwd: '/demo', tool: 'Edit', details: 'example' })
  )
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要确认'))
  const original = await p.evaluate(() => state.messages.at(-1))
  const progress = await send('menu', 'sm_progress')
  assert.equal(progress.header.title.content, '待处理 · 1')
  assert.deepEqual(controls(progress).map((b) => b.text.content), ['回答', '刷新进度'])
  const prompt = await click('回答')
  assert.match(prompt.header.title.content, /需要确认/)
  assert.equal(prompt.config.width_mode, 'default')
  assert.match(JSON.stringify(prompt), /example/)
  assert.match(await send('button', controls(original)[0].value.sm), /过期/)
  assert.equal(await p.evaluate(() => state.controls.length), 0)
  const deny = controls(prompt).find((b) => b.text.content === '拒绝')
  await send('button', deny.value.sm)
  assert.deepEqual(await p.evaluate(() => state.controls.map((c) => c.action.decision)), [
    { kind: 'deny' }
  ])
  assert.equal(await p.evaluate(() => state.sent.length), 1)
})

for (const provider of ['Codex', 'Gemini']) {
  test('term-feishu-protocol-' + provider, async (p) => {
    const { send, click } = await protocolPane(p, provider)
    await p.evaluate(() => state.bot('text', '你好\n第二行'))
    await p.waitForFunction(() => state.sent.length === 1)
    assert.deepEqual(await p.evaluate(() => state.sent[0].text), { message: '你好\n第二行' })
    await p.evaluate(() =>
      state.ask('p', { kind: 'permission', cwd: '/demo', tool: 'Edit', details: 'example' })
    )
    await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要确认'))
    const old = await p.evaluate(() => state.messages.at(-1))
    await click('允许一次')
    assert.deepEqual(await p.evaluate(() => state.controls.at(-1).action), {
      kind: 'answer',
      turn: 'turn-1',
      id: 'p',
      decision: { kind: 'allow' }
    })
    await p.evaluate(() => {
      state.ask('p')
      state.finish('结果正确')
    })
    await p.waitForFunction(() => state.messages.at(-1)?.includes?.('结果正确'))
    assert.match(
      await p.evaluate(() => state.messages.at(-1)),
      new RegExp('验收 · ' + provider + '\n结果正确')
    )
    assert.match(await send('button', controls(old)[0].value.sm), /过期/)
    const field = p.getByLabel('联动会话输入')
    await field.fill('本机草稿')
    assert.match(JSON.stringify(await send('text', '暂不投递')), /本机正在输入/)
    await field.press('Enter')
    await p.waitForFunction(() => state.local?.text === '本机草稿')
    assert.equal(await p.evaluate(() => state.sent.length), 1)
    assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /local-only/)
  })
}
test('term-feishu-protocol-interrupt', async (p) => {
  const { send } = await protocolPane(p, 'Codex')
  await p.evaluate(() => state.bot('text', '等待测试'))
  await p.waitForFunction(() => state.sent.length === 1)
  await p.evaluate(() =>
    state.ask('q', {
      kind: 'question',
      questions: [{ question: '选择', options: [{ label: '红' }, { label: '绿' }], custom: false }]
    })
  )
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要回答'))
  const msg = await p.evaluate(() => state.messages.at(-1))
  assert.equal(
    msg.body.elements.some((e) => e.tag === 'input'),
    false
  )
  assert.match(await send('text', 'esc'), /已发送 Esc|已请求中断/)
  assert.deepEqual(
    await p.evaluate(() => state.controls.find((c) => c.action.kind === 'escape').action),
    { kind: 'escape', turn: 'turn-1' }
  )
  assert.match(await send('button', controls(msg)[0].value.sm), /过期|处理/)
})

test('term-feishu-protocol-async-question', async (p) => {
  const { send } = await protocolPane(p, 'Codex')
  await p.evaluate(() => state.bot('text', '选择一种颜色'))
  await p.waitForFunction(() => state.sent.length === 1)
  await p.evaluate(() =>
    state.ask('q', {
      kind: 'question',
      questions: [{ question: '颜色', options: [{ label: '红' }, { label: '绿' }], custom: true }]
    })
  )
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title.content.includes('需要回答'))
  const msg = await p.evaluate(() => state.messages.at(-1))
  const green = controls(msg)[1].value.sm
  assert.equal(
    msg.body.elements.some((e) => e.tag === 'input'),
    true
  )
  await send('menu', 'sm_unlink')
  await send('button', green)
  assert.deepEqual(await p.evaluate(() => state.controls.at(-1).action), {
    kind: 'answer',
    turn: 'turn-1',
    id: 'q',
    decision: { kind: 'answers', values: ['绿'] }
  })
  await p.evaluate(() => {
    state.ask('q')
    state.finish('绿色已选')
  })
  await p.waitForFunction(() => state.messages.at(-1)?.includes?.('绿色已选'))
  assert.match(await p.evaluate(() => state.messages.at(-1)), /验收 · Codex/)
  assert.match(await send('button', green), /过期|处理/)
  assert.equal(await p.evaluate(() => state.sent.length), 1)
})

test('term-feishu-number-lookup', async (p) => {
  const { open, send } = await connect(p)
  const first = await open('登录回调')
  await open('报表')
  assert.match(await send('text', '#'), /🟢 #2 报表/)
  const box = p.getByRole('combobox')
  await p.keyboard.press('Meta+k')
  await box.fill('#999')
  await box.press('Enter')
  await p.getByText(/当前连接没有这个飞书编号/).waitFor()
  assert.equal(await p.getByRole('option').count(), 0)
  await box.fill('＃1')
  assert.match(await p.getByRole('option').innerText(), /登录回调/)
  await box.press('Enter')
  await p.waitForFunction(
    (id) => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === id,
    first
  )
  assert.match(await send('text', '#'), /🟢 #2 报表/)
  await p.getByTitle(/文档与待办/).first().click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
  await send('text', '待办：核对回调')
  await p.getByText('核对回调', { exact: true }).click({ button: 'right' })
  const insert = p.getByRole('button', { name: /填入 #1.*登录回调/ })
  await insert.click()
  await p.waitForFunction(() => state.inputs.join('').includes('核对回调'))
  assert.equal(await p.evaluate(() => state.inputs.join('').includes('\r')), false)
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await p.getByText('管理', { exact: true }).click()
  await p.getByRole('button', { name: '断开连接' }).click()
  await p.getByRole('button', { name: '取消', exact: true }).click()
  await p.keyboard.press('Meta+k')
  await box.fill('#1')
  await p.getByText(/当前连接没有这个飞书编号/).waitFor()
  assert.equal(await p.getByRole('option').count(), 0)
})

test('term-feishu-titles-win', async (p) => {
  const { send } = await connect(p)
  await send('text', '会话')
  await expandProject(p)
  await p.getByTitle(/文档与待办/).first().click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
  const a = p.locator('[data-pane-card-id=a]')
  const b = p.locator('[data-pane-card-id=b]')
  await b.locator('[aria-label^="飞书 #"]').waitFor()
  await b.locator('.xterm-screen').click()
  const output = (status) => p.evaluate((status) => state.channels.b.onmessage({
    type: 'output', text: '\x1b]7501;state=' + status + ':app=claude\x07'
  }), status)
  await output('idle')
  await p.keyboard.type('x')
  await p.keyboard.press('Enter')
  await p.waitForFunction(() => state.inputs.includes('\r'))
  await a.locator('.xterm-screen').click()
  await output('working')
  await output('blocked')
  await b.locator('[data-state=needs-input]').waitFor()
  const row = p.locator('[data-item]').filter({ hasText: '移动端导航精简' })
  await row.hover()
  const badge = row.locator('[data-state=needs-input]')
  await badge.waitFor()
  assert.ok(await badge.evaluate((el) => el.checkVisibility({ opacityProperty: true })))
  const title = b.getByRole('button', { name: '移动端导航精简' })
  for (const width of [1280, 1440, 1720]) {
    await p.setViewportSize({ width, height: 810 })
    await p.waitForFunction((w) => {
      const b = document.querySelector('[data-pane-card-id=b]')
      return Math.abs(b.getBoundingClientRect().right - w) < 10
    }, width)
    assert.ok(await title.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    assert.equal(await p.locator('[data-pane-card-id]:visible').count(), 2)
  }
  const header = a.locator('.sm-pane-titlebar')
  const color = () => header.evaluate((el) => getComputedStyle(el).backgroundColor)
  const active = await color()
  await p.getByPlaceholder('搜索标题、对话内容或目录…').focus()
  assert.notEqual(await color(), active)
})

test('term-feishu-composer-focus', async (p) => {
  const { send } = await protocolPane(p, 'Codex')
  const field = p.getByLabel('联动会话输入')
  const number = (await send('text', '#')).match(/#\d+/)[0]
  await field.fill('保留本机草稿')
  const target = p.locator('[data-pane-card-id]').filter({ has: field })
  await target.getByRole('button', { name: '折叠窗格' }).click()
  await field.waitFor({ state: 'hidden' })
  await p.locator('[data-pane-card-id=a] .xterm-screen').click()
  await p.keyboard.press('Meta+k')
  const box = p.getByRole('combobox')
  await box.fill(number)
  await box.press('Enter')
  await p.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '联动会话输入')
  await target.getByTitle('更多终端与会话操作').click()
  await p.keyboard.press('Escape')
  await p.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '联动会话输入')
  assert.equal(await field.inputValue(), '保留本机草稿')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  assert.equal(await p.evaluate(() => state.local), undefined)
})
