import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

const pane = (p, id) => p.locator('[data-pane-card-id="' + id + '"]')
const input = (p, id) => pane(p, id).locator('.xterm-helper-textarea')

test('term-foreground-approval-cycle', async (p) => {
  await p.setViewportSize({ width: 1940, height: 900 })
  await p.waitForFunction(() => !!state.channels.a)
  const ids = ['a']
  for (let i = 1; i <= 2; i++) {
    await input(p, 'a').press(i === 1 ? 'Meta+d' : 'Meta+Shift+d')
    await p.waitForFunction((n) => state.starts === n, i + 1)
    ids.push(await p.evaluate(() => state.lastLaunch.paneId))
  }
  for (const id of ids) {
    await pane(p, id)
      .locator('.xterm-screen')
      .click({ position: { x: 32, y: 32 } })
    await p.evaluate(
      (id) =>
        state.channels[id].onmessage({
          type: 'output',
          text: '\x1b]7501;state=idle:app=codex\x07'
        }),
      id
    )
    await pane(p, id).getByAltText('Codex').waitFor()
    await input(p, id).press('a')
    await input(p, id).press('Enter')
    await p.evaluate(
      (id) =>
        state.channels[id].onmessage({
          type: 'output',
          text: '\x1b]7501;state=working:app=codex\x07\x1b]7501;state=blocked:app=codex\x07'
        }),
      id
    )
    await p.waitForFunction((n) => document.title.includes(n + ' 待确认'), ids.indexOf(id) + 1)
  }
  // Position in the split tree is independent of creation order.
  let previous = ids.at(-1)
  const visited = []
  for (let i = 0; i < 6; i++) {
    await p.keyboard.press('Alt+u')
    const next = await p.waitForFunction((old) => {
      const id = document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId
      return id && id !== old && id
    }, previous)
    previous = await next.jsonValue()
    visited.push(previous)
  }
  assert.deepEqual(new Set(visited.slice(0, 3)), new Set(ids))
  assert.deepEqual(visited.slice(0, 3), visited.slice(3))
  await p.waitForTimeout(1300)
  assert.deepEqual(await p.evaluate(() => state.notices), [])
})

test('term-exit-before-idle', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await input(p, 'a').press('a')
  await input(p, 'a').press('Enter')
  await p.waitForFunction(() => state.inputs.includes('\r'))
  await p.evaluate(() => {
    state.channels.a.onmessage({ type: 'output', text: 'working on a long answer to the task' })
    state.channels.a.onmessage({ type: 'exit', code: 1 })
  })
  const restart = pane(p, 'a').getByText('重新启动 (Enter)')
  await restart.waitFor()
  await p.waitForTimeout(2400)
  assert.equal(await restart.count(), 1)
  await input(p, 'a').press('Enter')
  await p.waitForFunction(() => state.starts === 2)
})

test('term-feishu-composer-shortcuts', async (p) => {
  const menu = p.getByTitle('选择新建终端或 AI 会话类型')
  await menu.click()
  await p.getByText('飞书联动…', { exact: true }).click()
  await p.getByLabel('App ID').fill('cli_fixture')
  await p.getByLabel('App Secret').fill('example-fixture')
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  await p.getByRole('button', { name: '连接飞书' }).click()
  await p.getByText('配对 test-code', { exact: true }).waitFor()
  await p.getByText('关闭窗口', { exact: true }).click()
  await p.evaluate(() => state.bot('paired'))
  await menu.click()
  await p.getByText('新建飞书联动会话…', { exact: true }).click()
  await p.getByRole('button', { name: '新建 Codex 联动会话' }).click()
  await p.waitForFunction(() => state.lastLaunch?.structured)
  const id = await p.evaluate(() => state.lastLaunch.paneId)
  const field = p.getByLabel('联动会话输入')
  await field.fill('本地内容')
  await field.press('F2')
  const rename = pane(p, id).locator('input').first()
  await rename.waitFor()
  await rename.press('Escape')
  await field.press('Meta+d')
  await p.waitForFunction(() => Object.keys(state.channels).length === 3)
  assert.equal(await field.inputValue(), '本地内容')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})
