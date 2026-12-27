import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'vite'

// Exercise the real reducers, prompt channels and outbox. Only clock and
// transport are fake. No WebView, terminal, network listener or Feishu account.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true }
})
after(() => vite.close())
const load = (path) => vite.ssrLoadModule('/src/renderer/src/' + path + '.ts')
const { Replies } = await load('feishu/replies')
const { PromptInbox } = await load('feishu/prompts')
const { splitReply } = await load('feishu/replyHistory')
const { reducePaneStatus } = await load('terminal/desktopNotice')
const { paneInfo } = await load('feishu/paneInfo')

function setup(t, { preview = true, allowPrompts = true, send = () => true } = {}) {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const reactions = []
  const posts = []
  const completions = []
  const desktop = []
  let allowed = true
  const panes = new Map()
  const native = {
    transformCallback: () => 0,
    invoke: async (command, args) => calls.push({ command, args })
  }
  globalThis.window = { __TAURI_INTERNALS__: native }
  t.after(() => delete globalThis.window)

  const replies = new Replies(
    (id) => panes.get(id),
    preview,
    { set: (_, reaction) => reactions.push(reaction) },
    (turn, status, body, complete) => ({ title: status, rows: [body], complete }),
    async (card, uuid, pane, valid, id) => {
      assert.ok(valid())
      posts.push({ id, uuid, card })
      return send(id, posts.length)
    },
    () => allowed,
    allowPrompts,
    (body) => body.replaceAll('/temporary/photo', '[图片]'),
    ({ id }, status, complete, excerpt) => completions.push({ id, status, complete, excerpt })
  )
  const track = (name = 'a', seq = 1, options = {}) => {
    const pane = {
      id: name,
      cwd: '/demo',
      agentKind: 'codex',
      incarnation: 1,
      turnSeq: seq,
      structured: true,
      status: 'working',
      ...options
    }
    panes.set(name, pane)
    const inbox = new PromptInbox(
      { link: 'test', paneId: name, generation: 'g' },
      () => true,
      () => {}
    )
    inbox.start('turn-' + seq)
    const delivery = {
      inputSent: (ok) => desktop.push(['input', ok]),
      close: (ok) => desktop.push(['end', !!ok])
    }
    const id = replies.track({
      pane,
      seq,
      delivery,
      sent: Date.now(),
      text: 'test',
      receipt: name,
      inbox,
      identity: () => ({ source: name, destination: '' })
    })
    const finish = (result) => {
      if (result) inbox.channel.onmessage({ result })
      pane.status = 'idle'
      pane.settledDoneTurnSeq = seq
    }
    return { pane, inbox, id, finish }
  }
  const tick = async (ms = 0) => {
    now += ms
    await replies.check()
  }
  return {
    replies,
    track,
    tick,
    calls,
    reactions,
    desktop,
    posts,
    completions,
    panes,
    advance: (ms) => {
      now += ms
    },
    revoke: () => {
      allowed = false
    }
  }
}

test('native failure survives both focus states, acknowledgement and late idle', async (t) => {
  const { track, tick, posts, reactions } = setup(t)
  for (const background of [false, true]) {
    const { pane } = track('p' + background, 1, { structured: false })
    const reduce = (signal, turnSeq = 1) =>
      Object.assign(
        pane,
        reducePaneStatus(pane, {
          nextStatus: 'idle',
          signal,
          turnSeq,
          isPaneBackground: background
        })
      )
    reduce('error')
    assert.equal(pane.turnOutcome, 'failed')
    assert.equal(pane.attention, background ? 'error' : null)
    reduce('ack')
    reduce('done')
    assert.equal(pane.attention, null)
    assert.equal(pane.turnOutcome, 'failed')
    await tick()
    await tick(1500)
    assert.equal(posts.at(-1).card.title, '终端报错')
    assert.equal(posts.at(-1).card.complete, false)
    assert.equal(reactions.at(-1), 'failed')
    reduce('ack', 2)
    reduce('error', 1)
    assert.equal(pane.turnOutcome, undefined)
  }
})

test('ambiguous delivery only retries the result, once per UUID, independently of subsequent turns', async (t) => {
  const { track, tick, posts, reactions, replies, calls, completions, desktop } = setup(t, {
    send: (_, n) => n > 1
  })
  const { finish, id } = track()
  finish({ body: 'ok', failed: false })
  await tick()
  await tick(1500)
  assert.equal(posts.length, 1)
  assert.equal(reactions.at(-1), 'attention')
  assert.equal(replies.has('a'), false)
  assert.deepEqual(desktop, [['end', false]])
  assert.equal(replies.list()[0].phase, 'pending')
  assert.equal(replies.list()[0].canRetry, true)
  assert.match(posts[0].uuid, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  const next = track('a', 2)
  replies.connectionChanged(false)
  await tick(5100)
  assert.equal(posts.length, 1)
  replies.connectionChanged(true)
  await Promise.all([tick(), tick()])
  assert.equal(posts.length, 2)
  assert.equal(posts[1].uuid, posts[0].uuid)
  assert.match(posts[1].card.title, /^补发 T1 · /)
  assert.equal(posts[1].card.rows[0], 'ok')
  assert.equal(reactions.at(-1), 'done')
  assert.equal(completions.length, 1)
  assert.doesNotMatch(paneInfo(next.pane).state, /T1/)
  assert.match((await replies.retry(id)).rows[0], /已送达/)
  assert.equal(posts.length, 2)
  assert.deepEqual(
    calls.map((x) => x.args.action.kind),
    ['finish']
  )
})

test('automatic retry is bounded, late manual retry needs explicit confirmation and never resubmits', async (t) => {
  const { track, tick, posts, replies, calls } = setup(t, { send: (_, n) => n >= 5 })
  const { finish, id } = track()
  finish({ body: 'answer', failed: false })
  await tick()
  await tick(1500)
  for (const delay of [4999, 1, 15000, 45000, 60000]) await tick(delay)
  assert.equal(posts.length, 4)
  assert.equal(new Set(posts.map((p) => p.uuid)).size, 1)
  assert.equal(replies.isBusy(), false)
  await tick(60000)
  replies.connectionChanged(false)
  replies.connectionChanged(true)
  await tick()
  const confirm = await replies.retry(id)
  assert.match(confirm.title, /确认仅补发/)
  assert.equal(posts.length, 4)
  await confirm.rows.at(-1)[0].action()
  assert.equal(posts.length, 5)
  assert.notEqual(posts[4].uuid, posts[0].uuid)
  assert.match(posts[4].card.title, /^补发 T1 · /)
  assert.deepEqual(
    calls.map((x) => x.args.action.kind),
    ['finish']
  )
  await tick(3600000)
  assert.deepEqual(replies.list(), [])
  assert.throws(() => replies.result(id), /过期/)
})

test('another pane can receive an answer while the first delivery is blocked', async (t) => {
  const slow = Promise.withResolvers()
  const { track, tick, replies, posts } = setup(t, {
    send: (id) => (id === 'T1' ? slow.promise : true)
  })
  track().finish({ body: 'first', failed: false })
  await tick()
  const pending = tick(1500)
  const { finish } = track('b')
  finish({ body: 'second', failed: false })
  await tick()
  await tick(1500)
  assert.deepEqual(
    posts.map((x) => x.id),
    ['T1', 'T2']
  )
  assert.equal(replies.list().find((x) => x.id === 'T2').phase, 'done')
  slow.resolve(true)
  await pending
})

test('30 minutes is a checkpoint, stopping follow-up never stops execution or deletes results', async (t) => {
  const { track, tick, replies, posts, calls } = setup(t)
  const a = track()
  const b = track('b')
  b.pane.status = 'idle'
  await tick(31 * 60000)
  assert.deepEqual(
    replies.list().map((x) => x.phase),
    ['working', 'unknown']
  )
  assert.equal(posts.length, 0)
  a.finish({ body: 'late', failed: false })
  await tick()
  await tick(1500)
  assert.match(replies.stopTracking(b.id).rows[0], /未停止终端/)
  assert.deepEqual(
    calls.map((x) => x.args.action.kind),
    ['finish', 'finish']
  )
  assert.match(replies.result(a.id).rows.join(''), /late/)
  assert.throws(() => replies.stopTracking(a.id), /不会删除/)
})

test('no reply sharing and explicit cancellation or unknown outcome never leak the answer or mark todos done', async (t) => {
  const { track, tick, replies, posts, completions } = setup(t, { preview: false })
  const a = track()
  const b = track('b')
  const c = track('c')
  replies.interrupt(a.pane)
  assert.match(replies.result(a.id).rows.join(''), /已请求中断/)
  a.finish({ body: 'private', failed: true, cancelled: true })
  b.finish()
  c.finish({ body: 'private', failed: false })
  await tick()
  await tick(8100)
  assert.deepEqual(
    replies.list().map((x) => x.phase),
    ['cancelled', 'unknown', 'done']
  )
  assert.deepEqual(
    completions.map((x) => x.complete),
    [false, false, true]
  )
  assert.doesNotMatch(JSON.stringify([posts, completions, replies.result(c.id)]), /private/)
})

test('permission retries reuse one valid card, respect request identity, version, consent and expiry', async (t) => {
  const { track, tick, replies, posts, revoke } = setup(t, {
    preview: false,
    send: (_, n) => n > 1
  })
  const { pane, inbox } = track()
  const ask = (id) =>
    inbox.channel.onmessage({
      id,
      prompt: { kind: 'permission', tool: 'Edit', cwd: '/demo', details: id }
    })
  ask('first')
  await tick()
  const old = posts[0].card
  assert.equal(old.sensitive, true)
  assert.equal(old.expiresAt, Date.now() + 300000)
  assert.equal(old.valid(), true)
  await tick(4999)
  assert.equal(posts.length, 1)
  await tick(1)
  assert.equal(posts[0].uuid, posts[1].uuid)
  ask('second')
  await tick()
  assert.equal(posts.length, 3)
  assert.deepEqual(
    replies.questions(pane).map((q) => q.id),
    ['first', 'second']
  )
  const manual = replies.reopen(pane, 'second')
  assert.equal(posts[2].card.valid(), false)
  assert.equal(old.valid(), true)
  assert.equal(manual.valid(), true)
  assert.match(manual.rows.join(''), /second/)
  assert.ok(manual.deliveryUuid)
  manual.onDelivered(false)
  replies.connectionChanged(false)
  await tick(6000)
  assert.equal(posts.length, 3)
  replies.connectionChanged(true)
  await tick()
  assert.equal(posts[3].uuid, manual.deliveryUuid)
  await tick(290000)
  assert.equal(old.valid(), false)
  assert.equal(manual.valid(), true)
  revoke()
  assert.equal(manual.valid(), false)
  assert.throws(() => replies.reopen(pane), /过期/)
  await tick()
  assert.equal(replies.has(pane.id), false)
})

test('permission sharing disabled never transmits a request, even when result sharing is enabled', async (t) => {
  const { track, tick, replies, posts } = setup(t, { allowPrompts: false })
  const { pane, inbox } = track()
  inbox.channel.onmessage({ id: 'x', prompt: { kind: 'permission', details: 'private' } })
  pane.attention = 'needs-input'
  await tick()
  await tick(600)
  assert.equal(replies.questions(pane).length, 0)
  assert.equal(posts.at(-1).card.title, '需要本机确认')
  assert.doesNotMatch(JSON.stringify(posts), /private/)
})

test('paging preserves paragraphs, multibyte boundaries and the conclusion, then expires with sharing', async (t) => {
  const { track, tick, replies, posts, revoke } = setup(t)
  const body = '开头\n' + '🍎'.repeat(1800) + '\n/temporary/photo\n' + '答'.repeat(2000) + '\n结尾'
  const { finish, id } = track()
  finish({ body, failed: false })
  await tick()
  await tick(1500)
  assert.match(posts[0].card.rows[0], /开头[\s\S]+中间省略[\s\S]+结尾[\s\S]+继续读 T1/)
  const first = replies.result(id, 1)
  assert.ok(first.valid())
  const pages = splitReply(body, id).pages
  assert.equal(pages.join(''), body)
  assert.ok(pages.every((x) => Array.from(x).length <= 1800))
  const content = pages.map((_, i) => replies.result(id, i + 1).rows[0]).join('')
  assert.equal(content, body.replace('/temporary/photo', '[图片]'))
  const huge = splitReply('首' + '🍎'.repeat(50000) + '尾', id).pages.join('')
  assert.ok(Buffer.byteLength(huge) <= 65536)
  assert.match(huge, /^首[\s\S]+中间部分[\s\S]+尾$/)
  assert.doesNotMatch(huge, /�/)
  revoke()
  assert.equal(first.valid(), false)
  assert.throws(() => replies.result(id), /过期/)
})

test('a delayed answer cannot be reopened or resubmitted while terminal IPC is pending', async (t) => {
  const { track, tick, replies, posts } = setup(t)
  const { pane, inbox } = track()
  inbox.channel.onmessage({
    id: 'one',
    prompt: {
      kind: 'question',
      questions: [{ question: 'Color?', options: [{ label: 'blue' }] }]
    }
  })
  await tick()
  const request = Promise.withResolvers()
  const ipc = t.mock.method(window.__TAURI_INTERNALS__, 'invoke', () => request.promise)
  const answer = posts[0].card.rows.find((row) => row.control).control
  const inflight = answer.action()
  assert.equal(posts[0].card.valid(), false)
  assert.throws(() => answer.action(), /已处理/)
  assert.throws(() => replies.reopen(pane, 'one'), /正在提交/)
  await tick(2000)
  assert.equal(replies.has(pane.id), true)
  assert.equal(posts.length, 1)
  assert.equal(ipc.mock.callCount(), 1)
  request.resolve()
  await inflight
  assert.throws(() => replies.reopen(pane, 'one'), /过期/)
})

test('permission with an attachment path requires local inspection instead of a redacted command', async (t) => {
  const { track, tick, replies, posts } = setup(t)
  const { pane, inbox } = track()
  pane.attention = 'needs-input'
  inbox.channel.onmessage({
    id: 'attachment',
    prompt: { kind: 'permission', tool: 'Read', cwd: '/demo', details: '/temporary/photo' }
  })
  await tick()
  await tick(600)
  assert.equal(posts[0].card.title, '需要本机确认')
  assert.deepEqual(replies.questions(pane), [])
  assert.doesNotMatch(JSON.stringify(posts), /temporary\/photo/)
})

test('a newly bound session is pinned, even when the result changes during a history read', async (t) => {
  const { track, tick, panes, posts } = setup(t)
  const { pane, finish } = track('a', 1, { structured: false, boundSessionId: null })
  const read = Promise.withResolvers()
  t.mock.method(window.__TAURI_INTERNALS__, 'invoke', (cmd) =>
    cmd === 'preview_session' ? read.promise : Promise.resolve()
  )
  // Desktop state uses immutable snapshots. Change the binding independently
  // of the original pane reference retained by the task.
  finish()
  const snapshot = {
    ...pane,
    boundSessionId: 'first',
    boundProviderId: 'codex',
    boundSourcePath: 'first.jsonl'
  }
  panes.set('a', snapshot)
  await tick()
  const pending = tick(1500)
  panes.set('a', { ...snapshot, boundSessionId: 'second' })
  read.resolve({
    messages: [
      { role: 'user', text: 'test', ts: Date.now() },
      { role: 'assistant', text: 'private-old' }
    ]
  })
  await pending
  await tick()
  assert.equal(posts.length, 1)
  assert.equal(posts[0].card.title, '跟踪已结束')
  assert.doesNotMatch(JSON.stringify(posts), /private-old/)
})

test('reconnect during a stalled send waits for that send before retrying the same result', async (t) => {
  const slow = Promise.withResolvers()
  const { track, replies, tick, posts } = setup(t, {
    send: (_, n) => (n === 1 ? slow.promise : true)
  })
  track().finish({ failed: false, body: 'result' })
  await tick()
  const pending = tick(1500)
  replies.connectionChanged(false)
  replies.connectionChanged(true)
  await tick()
  assert.equal(posts.length, 1)
  slow.resolve(false)
  await pending
  await tick()
  assert.equal(posts.length, 2)
  assert.equal(posts[0].uuid, posts[1].uuid)
})

test('incomplete or stale native transcripts are never used as a verified reply', async (t) => {
  const { track, tick, posts } = setup(t)
  const { finish } = track('a', 1, {
    structured: false,
    boundSessionId: 'S1',
    boundProviderId: 'codex',
    boundSourcePath: 'S1.jsonl'
  })
  finish()
  let warning = 'incomplete'
  const messages = [
    { role: 'user', text: 'test', ts: Date.now() },
    { role: 'assistant', text: 'private-stale', ts: Date.now() }
  ]
  t.mock.method(window.__TAURI_INTERNALS__, 'invoke', async () => ({ warning, messages }))
  await tick()
  await tick(1500)
  assert.equal(posts.length, 0)
  warning = null
  messages[1].ts -= 5000
  await tick(7000)
  assert.equal(posts[0].card.complete, false)
  assert.match(posts[0].card.title, /结果未知/)
  assert.doesNotMatch(JSON.stringify(posts), /private-stale/)
})
