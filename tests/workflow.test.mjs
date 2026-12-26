import { test } from './terminal-fixture.mjs'
import assert from 'node:assert/strict'

const search = (p) => p.getByPlaceholder('搜索标题、对话内容或目录…')
const term = (p) => p.locator('[data-pane-card-id=a] .xterm-helper-textarea')
const row = (p, i = 0) => p.getByText('codex-' + i, { exact: true }).first()

for (const name of ['term-late', 'term-late-fail', 'term-late-todo'])
  test(name, async (p) => {
    await p.waitForFunction(() => !!state.boot)
    const todo = name.endsWith('todo')
    if (todo)
      await p
        .getByTitle(/文档与待办/)
        .first()
        .click()
    const input = todo ? p.getByPlaceholder('添加今日待办…') : search(p)
    await input.fill('abc')
    await p.evaluate(() => state.boot())
    await p.getByText(/终端启动中/).waitFor({ state: 'hidden' })
    await p.keyboard.type('xyz')
    assert.equal(await input.inputValue(), 'abcxyz')
    assert.deepEqual(await p.evaluate(() => state.inputs), [])
  })

test('term-background', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await row(p).click()
  await p.getByTitle('转换为 Claude 会话并分屏打开').click()
  await p.getByText('正在创建副本…').waitFor()
  await term(p).focus()
  await p.keyboard.type('abc')
  await p.evaluate(() => state.convert())
  const go = p.getByText('前往副本')
  await go.waitFor()
  await p.keyboard.type('xyz')
  await p.waitForFunction(() => state.inputs.length === 6)
  assert.deepEqual(await p.evaluate(() => [state.starts, state.inputs.join('')]), [1, 'abcxyz'])
  await go.click()
  await p.waitForFunction(() => state.starts === 2)
  assert.deepEqual(await p.evaluate(() => [state.conversions, state.lastLaunch.resumeSessionId]), [
    1,
    'copy-id'
  ])
})

test('late-list', async (p) => {
  await p.getByText('任务codex-0', { exact: true }).waitFor()
  await p.keyboard.press('Meta+k')
  const box = p.getByRole('combobox')
  await box.fill('任务')
  await box.press('ArrowDown')
  const active = p.locator('dialog [aria-selected=true]')
  assert.match(await active.innerText(), /codex-1/)
  await p.evaluate(() => state.resolveList())
  await p.locator('dialog').getByText('任务claude-0').waitFor()
  assert.match(await active.innerText(), /codex-1/)
  await box.press('Enter')
  await p.waitForFunction(() => state.starts === 1)
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), 'id1')
})

test('more', async (p) => {
  await p.getByText('发布记录', { exact: true }).first().waitFor()
  await p.keyboard.press('Meta+k')
  const box = p.getByRole('combobox')
  await box.fill('发布')
  const options = p.getByRole('option')
  await p.getByText('显示更多历史').waitFor()
  assert.match(await options.nth(0).innerText(), /customer.mobile/)
  assert.match(await options.nth(1).innerText(), /internal.mobile/)
  await p.getByText('显示更多历史').click()
  assert.equal(await options.count(), 50)
  assert.equal(await options.nth(32).getAttribute('aria-selected'), 'true')
})

test('rename', async (p) => {
  const input = p.getByPlaceholder('输入会话标题')
  async function edit(i) {
    await row(p, i).click({ button: 'right' })
    await p.getByText('重命名', { exact: true }).click()
    await input.fill('修改' + i)
  }
  await edit(0)
  await input.press('Enter')
  await p.waitForFunction(() => !!state.rename)
  await input.press('Enter')
  await input.press('Escape')
  await edit(1)
  await p.evaluate(() => state.rename())
  await p.waitForTimeout(250)
  assert.equal(await input.inputValue(), '修改1')
  assert.equal(await p.evaluate(() => state.renames.length), 1)
})

test('term-local-title', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await term(p).press('F2')
  const edit = p.getByPlaceholder('输入任务/会话名称…')
  await edit.fill('本地名')
  await p.getByRole('button', { name: '仅改窗格名' }).click()
  await edit.press('Enter')
  await p.getByText('本地名', { exact: true }).waitFor()
  assert.equal(await p.evaluate(() => state.renames.length), 0)
})

test('long-hit', async (p) => {
  await row(p).waitFor()
  await p.evaluate(() => (state.hit = true))
  await search(p).fill('库存调整')
  await row(p).click()
  await p.getByText('3 / 3').waitFor()
  for (const i of [3, 2, 1]) {
    await p.getByText(i + ' / 3').waitFor()
    assert.ok(
      await p.evaluate(() => {
        const r = CSS.highlights.get('preview-match').values().next().value
        const rect = r.getBoundingClientRect()
        return r.toString() === '库存调整' && rect.top > 0 && rect.bottom < innerHeight
      })
    )
    await p.getByTitle('上一个匹配').click()
  }
  await p.getByText('3 / 3').waitFor()
})

test('missing-cli', async (p) => {
  await row(p).dblclick()
  await p.getByText('仍尝试启动').waitFor()
  await p.getByText('重新检测', { exact: true }).click()
  await p.getByText('在终端打开', { exact: true }).waitFor()
  assert.equal(await p.evaluate(() => state.starts), 0)
})

test('term-many', async (p) => {
  await p.setViewportSize({ width: 900, height: 560 })
  await p.waitForFunction(() => state.starts === 8)
  await p
    .getByTitle(/文档与待办/)
    .first()
    .click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
  await p.keyboard.press('Meta+k')
  const box = p.getByRole('combobox')
  await box.fill('id-7')
  await box.press('Enter')
  await p.waitForFunction(
    () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'test-7'
  )
  const tabs = p.getByRole('group', { name: '窄屏窗格切换' })
  const area = await tabs.boundingBox()
  const last = await tabs.locator('[aria-pressed=true]').boundingBox()
  assert.ok(last.x >= area.x && last.x + last.width <= area.x + area.width + 1)
  await p.evaluate(() => state.activate('test-0'))
  await p.waitForFunction(
    () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'test-0'
  )
  assert.equal(await tabs.evaluate((el) => el.scrollLeft), 0)
  assert.equal(await p.evaluate(() => state.starts), 8)
})

test('virtual', async (p) => {
  await row(p).waitFor()
  const list = p.locator('.sm-session-list')
  await list.evaluate((e) => (e.scrollTop = 3280))
  await p.getByTitle(/收起会话栏/).click()
  await p.getByTitle(/展开会话栏/).click()
  assert.equal(await list.evaluate((e) => e.scrollTop), 3280)
  const input = search(p)
  await input.fill('codex-1')
  await input.evaluate((e) =>
    e.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, isComposing: true })
    )
  )
  assert.ok(await input.evaluate((e) => e === document.activeElement))
  await input.press('ArrowDown')
  assert.match(await p.evaluate(() => document.activeElement.innerText), /codex-1/)
  await p.keyboard.press('ArrowUp')
  assert.ok(await input.evaluate((e) => e === document.activeElement))
})
