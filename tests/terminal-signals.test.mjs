import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true }
})
after(() => vite.close())
const load = (path) => vite.ssrLoadModule('/src/renderer/src/' + path + '.ts')
const { buildDesktopNotice, collectTurnNotices, reducePaneStatus } =
  await load('terminal/desktopNotice')
const { registerTerminalInput } = await load('terminal/pane/terminalInput')
const { TerminalActivity } = await load('terminal/pane/terminalActivity')
const { handlePaneShortcut } = await load('terminal/pane/paneShortcuts')
const { NoticeDelivery } = await load('feishu/noticeDelivery')
const { submit, shareProjects, registerTarget, unavailable, needsAttention, recoverInput } =
  await load('feishu/terminal')
const { forgetPaneInfo, paneInfo } = await load('feishu/paneInfo')

const initial = {
  id: 'demo',
  cwd: '/demo',
  incarnation: 1,
  agentKind: 'claude',
  launchKind: 'claude',
  status: 'idle',
  turnSeq: 0
}

function fixture(t, onPaste = () => {}) {
  const lines = ['上一轮对话提到了是否信任该工作区', '❯ ']
  const writes = []
  const input = []
  const term = {
    rows: 14,
    modes: { bracketedPasteMode: true },
    buffer: {
      active: {
        baseY: 0,
        cursorY: 1,
        cursorX: 2,
        getLine: (y) =>
          lines[y] !== undefined
            ? {
                translateToString: () => lines[y],
                getCell: () => ({ isDim: () => true, isInverse: () => true })
              }
            : undefined
      }
    },
    attachCustomKeyEventHandler() {},
    onData(callback) {
      term.input = callback
      return { dispose() {} }
    },
    onWriteParsed(callback) {
      term.parsed = callback
      return { dispose() {} }
    }
  }
  const current = {
    pane: { ...initial },
    onStatusChange(_id, nextStatus, detectedAgent, needsInputHint, signal, turnSeq) {
      current.pane = reducePaneStatus(current.pane, {
        nextStatus,
        detectedAgent,
        needsInputHint,
        signal,
        turnSeq,
        isPaneBackground: true
      })
    }
  }
  const latestRef = { current }
  const activity = new TerminalActivity(latestRef)
  activity.phase = 'running'
  const events = { term, pane: current.pane, activity, latestRef }
  registerTerminalInput(events, {})
  const unregister = registerTarget(events, 'generation')
  shareProjects(new Set(['/demo']))
  globalThis.window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (command, args) => {
        if (command === 'pty_write') input.push(args.data)
        if (command !== 'feishu_input') return
        writes.push(args.text)
        if (args.text) onPaste(lines, args.text)
        return 'turn'
      }
    }
  }
  t.after(() => {
    unregister()
    activity.dispose()
    shareProjects(new Set())
    forgetPaneInfo(initial)
    delete globalThis.window
  })
  const send = (task = '你好') =>
    submit('link', current.pane, task, () => true, new NoticeDelivery())
  return { send, writes, activity, input, current, lines, term }
}

test('native send revalidates the live pane before writing the first byte', async (t) => {
  const { current, writes } = fixture(t)
  const previous = current.pane
  current.pane = { ...previous, boundSessionId: 'changed' }
  await assert.rejects(
    submit('link', previous, 'hello', () => true, new NoticeDelivery()),
    /目标或任务已变化/
  )
  assert.deepEqual(writes, [])
})

test('Claude local menu navigation preserves the prompt and remote turn until actual resolution', async (t) => {
  const { send, activity, input, current, term } = fixture(t)
  const { inbox, delivery, seq } = await send()
  inbox.channel.onmessage({
    id: 'one',
    prompt: { kind: 'permission', tool: 'Bash', details: 'example', cwd: '/demo' }
  })
  assert.equal(inbox.pending.length, 1)
  assert.ok(needsAttention(current.pane))
  for (const key of ['\x1b[B', '\x1bOA', '\x1b[1;2D']) term.input(key)
  assert.equal(inbox.pending.length, 1)
  assert.ok(needsAttention(current.pane))
  assert.equal(activity.turnSeq, seq)
  term.input('\r')
  assert.equal(inbox.pending.length, 0)
  assert.deepEqual(input, ['\x1b[B', '\x1bOA', '\x1b[1;2D', '\r'])
  inbox.channel.onmessage({ id: 'one' })
  activity.maybeArmTurnOnProtocolWork()
  assert.equal(activity.turnSeq, seq)
  assert.equal(current.pane.status, 'working')
  assert.equal(needsAttention(current.pane), false)
  current.onStatusChange('demo', 'idle', null, false, 'done', seq)
  assert.equal(current.pane.turnOutcome, 'done')
  delivery.close()
})

for (const warning of [
  '是否信任该工作区',
  '› 1. 确认',
  'Trust this folder?',
  'Allow once',
  'Esc to cancel'
]) {
  test('native paste withholds Enter if a new choice appears: ' + warning, async (t) => {
    const { send, writes, current } = fixture(t, (lines) => {
      lines[0] = warning
    })
    assert.equal(unavailable(current.pane), null)
    await assert.rejects(send(), /未按回车/)
    assert.deepEqual(writes, ['你好'])
    assert.equal(current.pane.turnSeq, 0)
  })
}

test('native paste tolerates approval phrases in an earlier answer and exact editor echo', async (t) => {
  const { send, writes, current } = fixture(t, (lines, text) => {
    lines[1] = '❯ ' + text
  })
  assert.equal(unavailable(current.pane), null)
  const task = '检查文案 Allow once 是否已翻译'
  const { delivery } = await send(task)
  assert.deepEqual(writes, [task, null])
  delivery.close()
})

test('a multiline echo is accepted only for the submitted body', async (t) => {
  const { send, term, writes } = fixture(t, (lines, text) => {
    lines.splice(1, 1, ...('❯ ' + text).split('\n'))
    term.buffer.active.cursorY = lines.length - 1
  })
  const task = '检查本地化\nAllow once 是否已翻译'
  const { delivery } = await send(task)
  assert.deepEqual(writes, [task, null])
  delivery.close()
})

test('Claude indents continuation rows and can wrap both at a space and inside Chinese text', async (t) => {
  const { send, term, writes } = fixture(t, (lines) => {
    lines.splice(1, 1, '❯ 请使用', '  AskUserQuestion 提问，选项为山', '  和海。回答后只回复选择。')
    term.buffer.active.cursorY = lines.length - 1
  })
  const task = '请使用 AskUserQuestion 提问，选项为山和海。回答后只回复选择。'
  const { delivery } = await send(task)
  assert.deepEqual(writes, [task, null])
  delivery.close()
})

test('an extra decision or changed word inside an indented paste is not its echo', async (t) => {
  const { send, term, writes } = fixture(t, (lines) => {
    lines.splice(1, 1, '❯ 检查授权', '  Allow once', '  是否已翻译')
    term.buffer.active.cursorY = lines.length - 1
  })
  await assert.rejects(send('检查授权是否已翻译'), /未按回车/)
  assert.deepEqual(writes, ['检查授权是否已翻译'])
})

test('desktop review can recover a blurred empty Claude editor without submitting a draft', async (t) => {
  const { send, term, current, lines, writes } = fixture(t, (rows) => {
    rows[0] = 'Trust this folder?'
  })
  await assert.rejects(send(), /未按回车/)
  const block = paneInfo(current.pane).interrupted
  const review = () => recoverInput(current.pane, block)
  const b = term.buffer.active
  const original = b.getLine
  b.getLine = (y) => y === 1 ? { ...original(y), getCell: () => ({ isInverse: () => false }) } : original(y)
  lines.splice(0, 2, '────────', '❯\u00a0草稿', '────────')
  assert.throws(review, /清空输入/)
  lines[1] = '❯\u00a0'
  lines[2] = '   下一行草稿'
  assert.throws(review, /清空输入/)
  lines[2] = '────────'
  review()
  assert.equal(paneInfo(current.pane)?.interrupted, undefined)
  assert.deepEqual(writes, ['你好'])
})

test('native submit never presses Enter while xterm still has queued output', async (t) => {
  const { send, writes, activity } = fixture(t, () => {
    activity.outputPending = true
  })
  await assert.rejects(send(), /未按回车/)
  assert.deepEqual(writes, ['你好'])
})

function afterRedraw(t, onPaste = () => {}) {
  const env = fixture(t, onPaste)
  const { lines, current, term, activity } = env
  activity.advanceTurn()
  current.onStatusChange('demo', 'idle', null, false, 'done', 1)
  lines.splice(0, lines.length, '❯ first', 'answer', '────────', '❯\u00a0', '────────', '  manual mode on')
  term.buffer.active.cursorY = 5
  return env
}

test('a parked cursor never recovers an old prompt, menu or draft as an empty editor', async (t) => {
  const { lines, term, current, activity, writes, send } = afterRedraw(t)
  const pane = current.pane
  assert.equal(unavailable(pane), null)
  assert.equal(unavailable({ ...pane, turnSeq: 0, settledDoneTurnSeq: 0 }), '等待输入提示')
  assert.equal(unavailable({ ...pane, settledDoneTurnSeq: 0 }), '等待本轮结束')
  assert.equal(unavailable({ ...pane, agentKind: 'codex', launchKind: 'codex' }), '等待输入提示')
  for (const line of ['❯ 草稿', '❯ 1. Yes', '❯\u00a0下一行', '> ', 'Trust this folder?']) {
    lines[3] = line
    await assert.rejects(send(), /未发送/)
  }
  lines[3] = '❯\u00a0'
  lines[4] = '  草稿的下一行'
  await assert.rejects(send(), /未发送/)
  lines[4] = '────────'
  lines[5] = 'Press Enter to continue'
  await assert.rejects(send(), /未发送/)
  lines[5] = '  manual mode on'
  term.modes.bracketedPasteMode = false
  assert.equal(unavailable(pane), '等待粘贴模式')
  await assert.rejects(send(), /未发送/)
  term.modes.bracketedPasteMode = true
  activity.outputPending = true
  assert.equal(unavailable(pane), '等待终端刷新')
  await assert.rejects(send(), /未发送/)
  activity.outputPending = false
  term.input('x')
  activity.lastUserInputAt = 0
  assert.equal(unavailable(pane), '本机正在输入')
  await assert.rejects(send(), /未发送/)
  assert.deepEqual(writes, [])
})

// ConPTY can fill the entire row with spaces, flag the next row as wrapped
// and retain cells to the right of the viewport after narrowing the pane.
function codexFrame(t, cols, paste = (lines, text) => { lines[2] = '› ' + text }) {
  const env = fixture(t, paste)
  const { term, current, activity, lines } = env
  current.pane.agentKind = current.pane.launchKind = 'codex'
  activity.spawned = true
  term.cols = cols
  const b = term.buffer.active
  b.cursorY = 2
  const bar = '─'.repeat(cols)
  const hint = '› Ask Codex to do anything'.slice(0, cols - 1).padEnd(cols)
  lines.splice(0, lines.length, '历史', bar, hint, bar, '  model · demo', '  ← for agents')
  const original = b.getLine
  b.getLine = (y) => lines[y] === undefined ? undefined : {
    ...original(y),
    isWrapped: y >= 1,
    translateToString: (_, from, to) => lines[y].slice(from, to)
  }
  return env
}

for (const cols of [65, 24, 21]) {
  test('Windows Codex accepts a wrapped framed editor at ' + cols + ' columns', async (t) => {
    const { term, lines, current, send, writes } = codexFrame(t, cols)
    if (cols === 21) {
      lines[2] += '─'.repeat(20)
      lines[3] += 'thing'
    }
    assert.equal(unavailable(current.pane), null)
    term.buffer.active.cursorY = 5
    assert.equal(unavailable(current.pane), null)
    term.buffer.active.cursorY = 2
    const { delivery } = await send()
    delivery.close()
    assert.deepEqual(writes, ['你好', null])
  })
}

test('a Windows Codex frame never authorizes a menu, draft, broken border or missing echo', async (t) => {
  const { lines, send, writes } = codexFrame(t, 60, () => {})
  for (const [y, value] of [
    [0, '› 1. Yes, allow once'],
    [0, 'Trust this folder?'],
    [1, '上一条消息'],
    [2, '› 私人草稿'],
    [3, '  第二行草稿'],
    [5, '']
  ]) {
    const old = lines[y]
    lines[y] = value
    await assert.rejects(send(), /未发送/)
    lines[y] = old
  }
  assert.deepEqual(writes, [])
  await assert.rejects(send(), /未按回车/)
  assert.deepEqual(writes, ['你好'])
})

for (const mode of ['valid', 'no echo', 'lost boundary', 'approval', 'draft']) {
  test('an unwrapped Codex frame uses the same input checks: ' + mode, async (t) => {
    const { term, lines, send, writes } = codexFrame(t, 58, (rows, text) => {
      if (mode !== 'no echo') rows[2] = '› ' + text
      if (mode === 'lost boundary') rows[3] = '  additional text'
    })
    const buffer = term.buffer.active
    const original = buffer.getLine
    buffer.getLine = (y) => {
      const line = original(y)
      return line && { ...line, isWrapped: false }
    }
    if (mode === 'approval') lines[0] = '› 1. Yes, allow once'
    if (mode === 'draft') lines[2] = '› 本机草稿'
    if (mode === 'valid') {
      const { delivery } = await send()
      delivery.close()
      assert.deepEqual(writes, ['你好', null])
    } else if (mode === 'approval' || mode === 'draft') {
      await assert.rejects(send(), /未发送/)
      assert.deepEqual(writes, [])
    } else {
      await assert.rejects(send(), /未按回车/)
      assert.deepEqual(writes, ['你好'])
    }
  })
}

test('clearing a local edit in a wrapped Codex frame needs the dim placeholder', (t) => {
  const { term, activity, current } = codexFrame(t, 60)
  const b = term.buffer.active
  const original = b.getLine
  let dim = false
  b.getLine = (y) => y === 2 ? { ...original(y), getCell: () => ({ isDim: () => dim }) } : original(y)
  term.input('a')
  term.input('\x7f')
  term.parsed()
  activity.lastUserInputAt = 0
  assert.equal(unavailable(current.pane), '本机正在输入')
  dim = true
  assert.equal(unavailable(current.pane), null)
})

test('Codex can grow its framed editor upwards to echo a wrapped paste', async (t) => {
  const { send, writes } = codexFrame(t, 24, (lines) => {
    lines.splice(0, 3, '─'.repeat(24), '› 这条测试消息超过一行', '  还有下一行')
  })
  const text = '这条测试消息超过一行还有下一行'
  const { delivery } = await send(text)
  delivery.close()
  assert.deepEqual(writes, [text, null])
})

for (const [name, change] of [
  ['missing text', (rows) => { rows[2] = '  还有下一' }],
  ['additional text', (rows) => { rows[2] += '别的内容' }],
  ['missing upper rule', (rows) => { rows[0] = '历史' }],
  ['moved lower rule', (rows) => rows.splice(3, 0, '')],
  ['cursor in footer', (_, b) => { b.cursorY = 5 }],
  ['new approval', (rows) => { rows[4] = '› 1. Yes, allow once' }]
]) {
  test('framed Codex withholds Enter on ' + name, async (t) => {
    const { send, writes, term } = codexFrame(t, 24, (lines) => {
      lines.splice(0, 3, '─'.repeat(24), '› 核对第一行', '  还有下一行')
      change(lines, term.buffer.active)
    })
    const text = '核对第一行\n还有下一行'
    await assert.rejects(send(text), /未按回车/)
    assert.deepEqual(writes, [text])
  })
}

test('a narrow background Codex hint needs the real clipping column and an editor footer', async (t) => {
  const { current, term, lines, activity, send, writes } = fixture(t, (rows) => {
    rows[1] = '› 你好'
  })
  const pane = current.pane
  pane.agentKind = pane.launchKind = 'codex'
  activity.spawned = true
  term.cols = 25
  term.buffer.active.cursorY = 4
  lines.splice(0, lines.length, '历史', '› Ask Codex to do anythi', '', '  model', '  ← for agents  ⚠ 1 · f2')
  assert.equal(unavailable(pane), null)
  term.cols = 60
  assert.equal(unavailable(pane), '等待输入提示')
  term.cols = 25
  lines[4] = ''
  assert.equal(unavailable(pane), '等待输入提示')
  lines[4] = '  ← for agents'
  lines[2] = '  未完成的下一行'
  await assert.rejects(send(), /未发送/)
  lines[2] = ''
  const { delivery } = await send()
  delivery.close()
  assert.deepEqual(writes, ['你好', null])
})

test('an inactive Claude pane recovers only its current frame, including before the first turn', async (t) => {
  const { term, lines, current, activity, send, writes } = fixture(t)
  activity.spawned = true
  const pane = current.pane
  lines.splice(0, lines.length, '历史', '────────', '❯\u00a0', '────────', '  manual mode on')
  term.buffer.active.cursorY = 4
  assert.equal(unavailable(pane), null)
  for (const footer of ['', '历史回复', 'Press Enter to continue', '› 1. Yes, allow once']) {
    lines[4] = footer
    await assert.rejects(send(), /未发送/)
  }
  lines[4] = '  manual mode on'
  for (const above of ['Trust this folder?', '› 1. Yes, allow once', '是否信任此目录？']) {
    lines[0] = above
    await assert.rejects(send(), /未发送/)
  }
  lines[0] = '历史'
  term.input('x')
  activity.lastUserInputAt = 0
  assert.equal(unavailable(pane), '本机正在输入')
  assert.deepEqual(writes, [])
})

test('a recovered first editor needs the complete echo before Enter', async (t) => {
  const { term, lines, activity, send, writes } = fixture(t, (rows) => {
    rows[1] = '❯ 你'
  })
  activity.spawned = true
  lines.splice(0, lines.length, '────────', '❯\u00a0', '────────', '  ? for shortcuts')
  term.buffer.active.cursorY = 3
  await assert.rejects(send(), /未按回车/)
  assert.deepEqual(writes, ['你好'])
})

test('a second menu choice cannot mask the selected confirmation above an inactive editor', async (t) => {
  const { term, lines, activity, send, writes } = fixture(t)
  activity.spawned = true
  lines.splice(0, lines.length,
    'Do you want to proceed?', '❯ 1. Yes, allow once', '  2. No',
    '────────', '❯\u00a0', '────────', '  manual mode on'
  )
  term.buffer.active.cursorY = 6
  await assert.rejects(send(), /未发送/)
  assert.deepEqual(writes, [])
})

test('blank padding after a completed turn needs a live footer even for a dim Codex hint', async (t) => {
  const { current, lines, term, send, writes } = afterRedraw(t, (rows) => {
    rows[1] = '› 你好'
  })
  const pane = current.pane
  pane.agentKind = pane.launchKind = 'codex'
  term.buffer.active.cursorY = 13
  lines.splice(0, lines.length, '历史', '› Ask Codex to do anything', '', '历史')
  assert.equal(unavailable(pane), '等待输入提示')
  lines[3] = '  ← for agents'
  assert.equal(unavailable(pane), null)
  const { delivery } = await send()
  delivery.close()
  assert.deepEqual(writes, ['你好', null])
})

test('a plain Codex placeholder needs the footer and cannot override a local edit', async (t) => {
  const { current, term, lines, activity, send, writes } = afterRedraw(t)
  const pane = current.pane
  pane.agentKind = pane.launchKind = 'codex'
  const b = term.buffer.active
  const original = b.getLine
  b.getLine = (y) => y === 3 ? { ...original(y), getCell: () => ({ isDim: () => false }) } : original(y)
  lines.splice(2, 4, '', '› Ask Codex to do anything', '', '')
  assert.equal(unavailable(pane), '等待输入提示')
  lines[5] = '  ? for shortcuts'
  assert.equal(unavailable(pane), null)
  lines[3] = '› unfinished'
  await assert.rejects(send(), /未发送/)
  lines[3] = '› Ask Codex to do anything'
  term.input('\x1b[A')
  term.parsed()
  activity.lastUserInputAt = 0
  assert.equal(unavailable(pane), '本机正在输入')
  await assert.rejects(send(), /未发送/)
  assert.deepEqual(writes, [])
})

test('a recovered Claude editor cannot hide a question behind its separator', async (t) => {
  const { lines, send, writes } = afterRedraw(t)
  lines[1] = 'Press Enter to continue'
  await assert.rejects(send(), /未发送/)
  assert.deepEqual(writes, [])
})

for (const extra of [false, true]) {
  test('a recovered compact Codex editor checks the line before its footer, extra=' + extra, async (t) => {
    const { current, lines, send, writes } = afterRedraw(t, (rows) => {
      rows[3] = '› 你好'
      if (extra) rows.splice(4, 0, '  其他文字')
    })
    current.pane.agentKind = current.pane.launchKind = 'codex'
    lines.splice(2, 4, '', '› Ask Codex to do anything', '  ? for shortcuts', '')
    if (extra) {
      await assert.rejects(send(), /未按回车/)
      assert.deepEqual(writes, ['你好'])
    } else {
      const { delivery } = await send()
      delivery.close()
      assert.deepEqual(writes, ['你好', null])
    }
  })
}

for (const [name, change] of [
  ['no echo', () => {}],
  ['partial echo', (lines) => { lines[3] = '❯ 你' }],
  ['old echo', (lines) => { lines[0] = '❯ 你好' }],
  ['different prompt', (lines) => { lines[3] = '> 你好' }],
  ['extra draft line', (lines) => lines.splice(3, 1, '❯ 你好', '  其他文字')],
  ['new menu', (lines) => lines.splice(3, 3, '❯ 你好', '────────', '› 1. Yes')],
  ['new question', (lines) => lines.splice(1, 3, 'Trust this folder?', '────────', '❯ 你好')]
]) {
  test('a parked cursor withholds Enter after ' + name, async (t) => {
    const { send, writes, current } = afterRedraw(t, change)
    await assert.rejects(send(), /未按回车/)
    assert.deepEqual(writes, ['你好'])
    assert.equal(paneInfo(current.pane)?.interrupted?.stage, 'pasted')
    assert.match(unavailable(current.pane), /请在本机检查输入|待本机确认/)
  })
}

test('a parked cursor accepts only the matching multiline echo at the recovered editor', async (t) => {
  const { send, writes, term } = afterRedraw(t, (lines) => {
    lines.splice(3, 1, '❯ 检查文案', '  Allow once')
    term.buffer.active.cursorY++
  })
  const text = '检查文案\nAllow once'
  const { delivery } = await send(text)
  delivery.close()
  assert.deepEqual(writes, [text, null])
})

test('a redraw can park the cursor after the paste but before Enter', async (t) => {
  const { send, writes, term } = afterRedraw(t, (lines) => {
    lines[3] = '❯ 你好'
    term.buffer.active.cursorY = 5
  })
  term.buffer.active.cursorY = 3
  const { delivery } = await send()
  delivery.close()
  assert.deepEqual(writes, ['你好', null])
})

test('a normal multiline paste can scroll the editor up on a later turn', async (t) => {
  const { send, writes, term } = afterRedraw(t, (lines) => {
    lines.splice(0, 6, 'answer', '────────', '❯ 检查文案', '  Allow once', '────────', '  manual mode on')
  })
  term.buffer.active.cursorY = 3
  const text = '检查文案\nAllow once'
  const { delivery } = await send(text)
  delivery.close()
  assert.deepEqual(writes, [text, null])
})

test('a late redraw completes before Enter, with local typing still protected', async (t) => {
  const { send, writes, activity, term } = fixture(t, () => {
    activity.outputPending = true
  })
  term.onWriteParsed = (cb) => {
    queueMicrotask(() => {
      term.input('x')
      activity.outputPending = false
      cb()
    })
    return { dispose() {} }
  }
  await assert.rejects(send(), /未按回车/)
  assert.deepEqual(writes, ['你好'])
})

test('a bare input prompt immediately after a trust question is not a safe editor', (t) => {
  const { current, lines } = fixture(t)
  lines[0] = 'Trust this folder?'
  assert.equal(unavailable(current.pane), '待本机确认')
})

for (const warning of [
  'Trust this folder?',
  '是否信任该工作区',
  'Approve this patch? [y/N]',
  'Press Enter to continue'
]) {
  test('a blank spacer cannot hide a confirmation: ' + warning, (t) => {
    const { term, current, lines } = fixture(t)
    lines.splice(0, 2, warning, '', '❯ ')
    term.buffer.active.cursorY = 2
    assert.equal(unavailable(current.pane), '待本机确认')
  })
}

for (const [first, second] of [
  ['Trust this', 'folder?'],
  ['Press Enter to cont', 'inue']
]) {
  test('soft-wrapped prompt withholds Enter on paste: ' + first, async (t) => {
    const { term, send, writes, current } = fixture(t, (lines) => {
      lines.splice(0, 2, first, second, '❯ ')
      const buf = term.buffer.active
      const original = buf.getLine
      buf.getLine = (y) => (y === 1 ? { ...original(y), isWrapped: true } : original(y))
      buf.cursorY = 2
    })
    assert.equal(unavailable(current.pane), null)
    await assert.rejects(send(), /未按回车/)
    assert.deepEqual(writes, ['你好'])
  })
}

test('control and movement keys preserve real drafts without inventing new ones', (t) => {
  const { activity, term, lines, current } = fixture(t)
  current.pane.agentKind = 'codex'
  lines[1] = '› Ask Codex to do anything'
  for (const key of ['\x03', '\x0c', '\x1b[H', '\x1b[F', '\x1bOH', '\x1b[4~']) {
    term.input(key)
    assert.equal(activity.draft.present(term, 'codex'), false)
    term.input('\r')
    assert.equal(activity.turnSeq, 0)
  }
  term.input('text')
  lines[1] = '› text'
  for (const key of ['\x0c', '\x1b[H', '\x1b[F', '\x03']) {
    term.input(key)
    assert.equal(activity.draft.present(term, 'codex'), true)
  }
  lines[1] = '› Ask Codex to do anything'
  term.parsed()
  assert.equal(activity.draft.present(term, 'codex'), false)
})

test('output callbacks from a previous turn are cancelled and cannot revive an exited pane', (t) => {
  const { activity } = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const key of ['outputIdleTimer', 'promptCheckTimer', 'titleRestTimer']) {
    activity[key] = setTimeout(() => assert.fail(key + ' fired after advanceTurn'), 1200)
  }
  activity.advanceTurn()
  t.mock.timers.tick(2500)
  const pane = reducePaneStatus(
    { ...initial, status: 'working', turnSeq: 1 },
    { nextStatus: 'exited' }
  )
  for (const nextStatus of ['working', 'idle']) {
    assert.equal(reducePaneStatus(pane, { nextStatus, turnSeq: 1 }), pane)
  }
})

test('same-turn approvals rearm independently, foreground requests remain visible without an OS alert', async () => {
  let pane = { ...initial, status: 'working', turnSeq: 1 }
  const receipts = new NoticeDelivery()
  const delivery = receipts.start(pane, 1)
  const seen = new Set()
  const collect = () => collectTurnNotices({ demo: pane }, seen, true)
  const block = (isPaneBackground = true) => {
    pane = reducePaneStatus(pane, { nextStatus: 'idle', needsInputHint: true, isPaneBackground })
  }
  const resume = () => {
    pane = reducePaneStatus(pane, { nextStatus: 'working', isPaneBackground: true })
    assert.equal(needsAttention(pane), false)
    assert.equal(pane.attention, null)
  }
  block(false)
  assert.equal(pane.attention, 'needs-input')
  assert.deepEqual(collect(), [])
  block()
  assert.deepEqual(collect(), [])
  resume()
  block()
  const earlier = collect()
  assert.equal(earlier.length, 1)
  const first = receipts.wait(earlier[0])
  delivery.inputSent(true, pane.blockSeq)
  assert.equal(await first, true)
  block()
  assert.deepEqual(collect(), [])
  resume()
  block()
  assert.equal(buildDesktopNotice(earlier, { demo: pane }), null)
  const later = collect()
  assert.equal(later.length, 1)
  const next = receipts.wait(later[0])
  delivery.inputSent(true, earlier[0].blockSeq)
  delivery.inputSent(false, pane.blockSeq)
  assert.equal(await next, false)
  assert.match(buildDesktopNotice(later, { demo: pane }).title, /等你确认/)
  delivery.close()
})

test('unverified idle never appears as success and a late confirmation is coalesced', () => {
  const first = reducePaneStatus(
    { ...initial, status: 'working', turnSeq: 1 },
    { nextStatus: 'idle', isPaneBackground: true }
  )
  const seen = new Set()
  const batch = collectTurnNotices({ demo: first }, seen, true)
  assert.equal(first.attention, 'unverified')
  assert.match(buildDesktopNotice(batch, { demo: first }).title, /结果待核对/)
  const done = reducePaneStatus(first, {
    nextStatus: 'idle',
    isPaneBackground: true,
    signal: 'done'
  })
  assert.equal(done.attention, 'done')
  assert.equal(collectTurnNotices({ demo: done }, seen, true).length, 0)
  assert.match(buildDesktopNotice(batch, { demo: done }).title, /已完成/)
})

test('pane command handlers support both platforms and exclude composition and editing', () => {
  const calls = []
  const pane = {
    pane: initial,
    startInlineRename: () => calls.push('rename'),
    onSplit: (_, dir) => calls.push(dir),
    onToggleZoom: () => calls.push('zoom')
  }
  const press = (key, options = {}) =>
    handlePaneShortcut({ key, code: key, ...options, preventDefault() {} }, pane)
  for (const isMac of [true, false]) {
    pane.isMac = isMac
    assert.equal(press('F2', { isComposing: true }), false)
    assert.equal(press('Enter', { shiftKey: true }), false)
    press('F2')
    press('KeyD', isMac ? { metaKey: true } : { ctrlKey: true, shiftKey: true })
    press(isMac ? 'KeyD' : 'KeyE', { shiftKey: true, metaKey: isMac, ctrlKey: !isMac })
    press(isMac ? 'Enter' : 'KeyZ', { shiftKey: true, metaKey: isMac, altKey: !isMac })
    assert.deepEqual(calls.splice(0), ['rename', 'horizontal', 'vertical', 'zoom'])
  }
})
