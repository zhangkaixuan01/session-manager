import { expandProject, test } from './terminal-fixture.mjs'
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
  await expandProject(p)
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
  await expandProject(p)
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
  await expandProject(p, '/work/customer/mobile')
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
  await expandProject(p)
  const input = p.getByPlaceholder('输入会话标题')
  await row(p).click({ button: 'right' })
  await p.getByText('重命名', { exact: true }).click()
  assert.equal(await input.inputValue(), 'a'.repeat(200) + '  结尾')
  await input.press('Enter')
  await input.waitFor({ state: 'hidden' })
  assert.equal(await p.evaluate(() => state.renames.length), 0)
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
  await expandProject(p)
  await row(p).waitFor()
  const match = p.locator('.sm-session-list mark').first()
  await search(p).fill('CoDeX')
  assert.equal(await match.textContent(), 'codex')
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
    if (i > 1) await p.getByTitle('上一个匹配').click()
  }
  assert.ok(await p.getByTitle('上一个匹配').isDisabled())
  await p.getByText(/已是第一处/).waitFor()
  await p.getByTitle('下一个匹配').click()
  await p.getByText('2 / 3').waitFor()
  await p.getByTitle('下一个匹配').click()
  await p.getByText('3 / 3').waitFor()
  assert.ok(await p.getByTitle('下一个匹配').isDisabled())
})

test('missing-cli', async (p) => {
  await expandProject(p)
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
  const visible = p.locator('[data-pane-card-id]:visible')
  assert.equal(await visible.count(), 8)
  assert.equal(await p.locator('[data-terminal-stage] [role=separator]:visible').count(), 7)
  await p.waitForFunction(() => state.sizes['test-7']?.cols === 10)
  const last = p.locator('[data-pane-card-id=test-7]')
  assert.ok(await last.locator('.sm-xterm-host').evaluate((el) => el.scrollWidth > el.clientWidth))
  await last.getByTitle('更多终端与会话操作').click()
  await p.getByText('最大化当前窗格', { exact: true }).click()
  await last.getByTitle(/还原分屏网格/).waitFor()
  assert.equal(await visible.count(), 1)
  await last.getByTitle(/还原分屏网格/).click()
  await p.waitForFunction(() => state.sizes['test-7']?.cols === 10)
  await p.evaluate(() => state.activate('test-0'))
  await p.waitForFunction(
    () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'test-0'
  )
  assert.equal(await visible.count(), 8)
  assert.equal(await p.evaluate(() => state.starts), 8)
})

test('virtual', async (p) => {
  await expandProject(p)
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

test('stale-conversion', async (p) => {
  await expandProject(p)
  await row(p).click()
  await p.getByText('snapshot-original', { exact: true }).waitFor()
  const convert = p.getByTitle('转换为 Claude 会话并分屏打开')
  await convert.click()
  await p.getByText(/源会话已变化/).waitFor()
  assert.deepEqual(await p.evaluate(() => [state.conversionArgs.contentRevision, state.starts]), [
    'original',
    0
  ])
  await p.evaluate(() => (state.edited = true))
  await p.getByTitle('刷新会话列表').click()
  await p.getByText('snapshot-updated', { exact: true }).waitFor()
  await convert.click()
  await p.waitForFunction(() => state.starts === 1)
  assert.equal(await p.evaluate(() => state.conversionArgs.contentRevision), 'updated')
})

test('history-identity', async (p) => {
  await expandProject(p)
  const other = p.locator('.sm-session-list').getByText('目标 B', { exact: true })
  await row(p).dblclick()
  await p.waitForFunction(() => state.starts === 1)
  await other.dblclick()
  await p.getByText('/demo/B-original', { exact: true }).waitFor()
  await p.getByText('复制为独立会话', { exact: true }).waitFor()
  assert.equal(await p.locator('.sm-session-list').getByText('已打开', { exact: true }).count(), 1)
  assert.equal(await p.evaluate(() => state.starts), 1)
  await p.getByText('定位已打开项', { exact: true }).click()
  await row(p).click()
  await p.getByText('/demo/codex0-original', { exact: true }).waitFor()
  await p.getByTitle('导出完整对话为 Markdown').click()
  await p.waitForFunction(() => !!state.finishExport)
  assert.equal(await p.evaluate(() => state.exported.sessionId), 'abcd')
  assert.equal(await p.evaluate(() => state.exported.contentRevision), 'original')
  await search(p).fill('同名检索')
  await p.waitForFunction(() => state.searches > 0)
  await p.getByText('不在当前列表 · 查看首项').click()
  await p.getByText('/demo/B-original', { exact: true }).waitFor()
  await p.evaluate(() => { state.finishExport(); state.edited = true })
  await p.getByTitle('刷新会话列表').click()
  await p.getByText('/demo/B-edited', { exact: true }).waitFor()
  assert.equal(await p.getByText('已导出 2 条消息').count(), 0)
  await p.getByText('记录不完整').waitFor()
  await p.getByTitle('切换为按项目目录分组').click()
  await p.getByTitle('切换为最近活跃时间流').waitFor()
})

test('cancel-search', async (p) => {
  for (const scope of ['sidebar', 'palette']) {
    if (scope === 'palette') await p.keyboard.press('Meta+k')
    const input = scope === 'sidebar' ? search(p) : p.getByRole('combobox')
    await input.fill('cancel this')
    await p.waitForFunction((s) => state.pendingSearch?.scope === s, scope)
    if (scope === 'sidebar') await input.fill('')
    else await input.press('Escape')
    await p.waitForFunction((s) => state.cancelledSearch?.scope === s, scope)
    const [sent, cancelled] = await p.evaluate(() => {
      state.finishSearch()
      return [state.pendingSearch.requestId, state.cancelledSearch.requestId]
    })
    assert.ok(sent)
    assert.equal(cancelled, sent)
  }
})
