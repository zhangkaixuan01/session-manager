import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

async function copyMenu(p, header = false) {
  await p.waitForFunction(() => !!state.channels.a)
  const target = p.locator('[data-pane-card-id=a] ' + (header ? '.sm-pane-titlebar' : '.xterm-screen'))
  await target.click({ button: 'right', position: { x: 65, y: header ? 15 : 100 } })
  return p.getByRole('button', { name: '复制当前会话', exact: true })
}

for (const provider of ['codex', 'claude', 'gemini']) {
  test('term-copy-' + provider, async (p) => {
    const menu = await copyMenu(p, provider === 'claude')
    await p.getByRole('button', { name: /复制选中内容/ }).waitFor()
    await menu.click()
    await p.waitForFunction(() => state.starts === 2)
    const { copies, lastLaunch, inputs, kills } = await p.evaluate(() => state)
    assert.equal(copies.length, 1)
    assert.equal(copies[0].providerId, provider)
    assert.equal(copies[0].targetProvider, provider)
    assert.equal(copies[0].sessionId, 'abcd')
    assert.equal(copies[0].sourcePath, '/demo/a.jsonl')
    assert.equal(lastLaunch.launchKind, provider)
    assert.equal(lastLaunch.cwd, '/demo')
    assert.notEqual(lastLaunch.paneId, 'a')
    assert.equal(lastLaunch.resumeSessionId, 'copy-id')
    assert.deepEqual(inputs, [])
    assert.deepEqual(kills ?? [], [])
    await p.waitForFunction(() => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes.length === 2)
    const ws = await p.evaluate(() => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')))
    assert.deepEqual(ws.panes.map(r => [r.boundSessionId, r.boundSourcePath]), [
      ['abcd', '/demo/a.jsonl'], ['copy-id', '/demo/copy.jsonl']
    ])
    assert.equal(ws.layout.direction, 'horizontal')
    assert.equal(ws.layout.first.paneId, 'a')
    assert.equal(ws.layout.second.paneId, lastLaunch.paneId)
    await p.getByText('pane a · 副本', { exact: true }).first().waitFor()
  })
}

test('term-copy-unbound', async (p) => {
  const item = await copyMenu(p)
  assert.equal(await item.isDisabled(), true)
  assert.match(await item.getAttribute('title'), /关联/)
  assert.equal(await p.evaluate(() => state.copies), undefined)
})

for (const [scenario, message] of [
  ['conflict', /无法确认副本是独立会话/],
  ['failure', /复制失败.*源会话已变化/]
]) {
  test('term-copy-' + scenario, async (p) => {
    await (await copyMenu(p)).click()
    await p.getByText(message).waitFor()
    assert.deepEqual(await p.evaluate(() => [state.starts, state.kills ?? [], state.inputs]), [1, [], []])
  })
}

test('term-copy-slow', async (p) => {
  await (await copyMenu(p)).click()
  await p.waitForFunction(() => !!state.convert)
  await (await copyMenu(p)).click()
  await p.getByText(/正在创建这个副本/).waitFor()
  const search = p.getByPlaceholder('搜索标题、对话内容或目录…')
  await search.fill('abc')
  await p.evaluate(() => state.convert())
  const go = p.getByText('前往副本')
  await go.waitFor()
  await p.keyboard.type('xyz')
  assert.equal(await search.inputValue(), 'abcxyz')
  assert.deepEqual(await p.evaluate(() => [state.starts, state.copies.length]), [1, 1])
  await go.click()
  await p.waitForFunction(() => state.starts === 2)
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), 'copy-id')
})

test('term-copy-launch', async (p) => {
  await (await copyMenu(p)).click()
  await p.getByRole('button', { name: /重新启动/ }).click()
  await p.waitForFunction(() => state.starts === 3)
  assert.deepEqual(await p.evaluate(() => [
    state.copies.length, state.lastLaunch.resumeSessionId, (state.kills ?? []).includes('a')
  ]), [1, 'copy-id', false])
})

test('term-copy-background-win', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  const source = p.locator('[data-pane-card-id=a] .xterm-helper-textarea')
  await source.focus()
  await p.keyboard.type('draft')
  await p.waitForFunction(() => state.inputs.join('') === 'draft')
  await source.press('Alt+Shift+d')
  await p.waitForFunction(() => state.starts === 2)
  await p.evaluate(() => { state.original = document.querySelector('[data-pane-card-id=a] .xterm-screen') })
  await (await copyMenu(p)).click()
  await p.waitForFunction(() => state.starts === 3)
  assert.deepEqual(await p.evaluate(() => [
    state.original.isConnected, state.copies[0].sessionId, state.lastLaunch.resumeSessionId,
    state.inputs.join(''), state.kills ?? []
  ]), [true, 'abcd', 'copy-id', 'draft', []])
})

test('term-copy-busy', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await p.evaluate(() => state.channels.a.onmessage({
    type: 'output', text: '\x1b]7501;state=working:app=codex\x07'
  }))
  await p.locator('[data-pane-card-id=a] [data-working]').first().waitFor()
  const button = await copyMenu(p)
  assert.equal(await button.isDisabled(), true)
  assert.match(await button.innerText(), /任务中/)
  assert.equal(await p.evaluate(() => state.copies), undefined)
})
