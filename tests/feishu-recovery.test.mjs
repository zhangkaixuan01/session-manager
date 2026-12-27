import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Recovery, clearRecovery } from '../src/renderer/src/feishu/recovery.ts'

const scope = 'a'.repeat(64)
function fixture(t) {
  const initial = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let raw = null
  const store = {
    getItem: () => raw,
    setItem: (_, value) => {
      raw = value
    },
    removeItem: () => {
      raw = null
    }
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: store })
  t.after(() => {
    clearRecovery()
    if (initial) Object.defineProperty(globalThis, 'localStorage', initial)
    else delete globalThis.localStorage
  })
  const now = new Date(2026, 0, 1, 12, 1).getTime()
  t.mock.method(Date, 'now', () => now)
  const task = (id, phase = 'working', sent = now) => ({
    id,
    phase,
    sent,
    pane: { cwd: '/private/demo', id: 'secret-id' },
    status: 'private',
    title: 'hidden',
    todo: { text: 'private' }
  })
  return { task, store, now }
}

test('local hints require an explicit save and never carry task content or actions', (t) => {
  const { task, store } = fixture(t)
  const first = new Recovery()
  first.save([task(first.nextId())])
  assert.equal(store.getItem(), null)
  first.attach(scope)
  first.save([task('T1', 'done'), task(first.nextId(), 'pending')])
  assert.equal(first.summary(), '')
  assert.doesNotMatch(store.getItem(), /private|hidden|secret|pending|cwd|title|text|status/)
  const next = new Recovery()
  next.attach(scope)
  assert.match(next.summary(), /上次连接.*待核对.*本机.*\nT2 · 12时01分/)
  assert.doesNotMatch(next.summary(), /T1|继续读|补发/)
  assert.equal(next.nextId(), 'T3')
  next.save([])
  assert.match(next.summary(), /T2/)
  first.save([task('T4')])
  assert.equal(JSON.parse(store.getItem()).last, 3)
})

test('changed identity or grants cannot recover stale hints, forgetting removes all', (t) => {
  const { task, store } = fixture(t)
  const first = new Recovery()
  first.attach(scope)
  first.save([task('T7')])
  clearRecovery(true)
  assert.doesNotMatch(store.getItem(), /aaaa/)
  assert.equal(first.summary(), '')
  first.save([task('T7')])
  const second = new Recovery()
  second.attach('b'.repeat(64))
  assert.equal(second.summary(), '')
  assert.equal(second.nextId(), 'T8')
  second.save([task('T8')])
  const third = new Recovery()
  third.attach(scope)
  assert.equal(third.summary(), '')
  clearRecovery()
  assert.equal(store.getItem(), null)
})

test('hints are bounded, expire after one hour and never reuse a prior number', (t) => {
  const { task, store, now } = fixture(t)
  const first = new Recovery()
  first.attach(scope)
  first.save(Array.from({ length: 60 }, (_, i) => task('T' + (i + 1))))
  assert.equal(JSON.parse(store.getItem()).hints.length, 50)
  const second = new Recovery()
  second.attach(scope)
  assert.match(second.summary(), /50 项/)
  assert.match(second.summary(), /T60/)
  Date.now.mock.mockImplementation(() => now + 60 * 60_000)
  assert.equal(second.summary(), '')
  assert.deepEqual(JSON.parse(store.getItem()).hints, [])
  const third = new Recovery()
  third.attach(scope)
  assert.equal(third.nextId(), 'T61')
})

test('malformed storage, out-of-range hints and failed writes remain non-actionable', (t) => {
  const { store, now } = fixture(t)
  store.setItem('', '{broken')
  const first = new Recovery()
  first.attach(scope)
  assert.equal(first.summary(), '')
  const minute = now / 60_000
  store.setItem(
    '',
    JSON.stringify({
      key: scope,
      last: 4,
      hints: [
        ['secret', minute],
        [2, minute + 1],
        [3, minute - 60],
        [4, minute, 'path']
      ]
    })
  )
  const second = new Recovery()
  second.attach(scope)
  assert.equal(second.summary(), '')
  store.setItem = () => {
    throw Error('storage unavailable')
  }
  assert.equal(second.nextId(), 'T5')
})
