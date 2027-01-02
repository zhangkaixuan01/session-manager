import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

const wait = (p) => p.waitForTimeout(470)
const savedPanes = (p) =>
  p.evaluate(() => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes)
const pane = (p) => p.locator('[data-pane-card-id=a]')
test('term-late-resize', async (p) => {
  await p.waitForFunction(() => !!state.boot)
  const screen = pane(p).locator('.xterm-screen')
  const initial = await screen.boundingBox()
  await p.setViewportSize({ width: 970, height: 580 })
  await p.waitForFunction((width) =>
    document.querySelector('.xterm-screen').clientWidth < width - 200, initial.width)
  // The backend cannot apply a resize until it has registered the PTY.
  assert.deepEqual(await p.evaluate(() => state.sizes), {})
  await p.evaluate(() => state.boot())
  await p.waitForFunction(() => state.sizes.a?.cols < state.lastLaunch.cols)
  await p.getByText(/终端启动中/).waitFor({ state: 'hidden' })
  assert.equal(await p.evaluate(() => state.starts), 1)
})

test('term-fail', async (p) => {
  await p.waitForFunction(() => state.starts === 1)
  await p.getByText('重新启动 (Enter)').waitFor()
  await pane(p).locator('.xterm-helper-textarea').press('Enter')
  await p.waitForFunction(() => state.starts === 2)
  await wait(p)
  assert.equal(await p.evaluate(() => state.starts), 2)
  assert.equal(await p.evaluate(() => state.inputs.includes('\r')), false)
})
test('term-close', async (p) => {
  await p.waitForFunction(() => state.starts === 1)
  await pane(p).getByTitle('关闭窗格').click()
  await pane(p).getByText('强制关闭').waitFor()
  await pane(p).getByText('取消').click()
  await pane(p).waitFor()
})
test('term-collision', async (p) => {
  await p.waitForFunction(() => state.channels.a && state.channels.b)
  for (const id of ['a', 'b']) {
    const input = p.locator('[data-pane-card-id="' + id + '"] .xterm-helper-textarea')
    await input.press(id)
    await input.press('Enter')
  }
  await p.waitForFunction(() => state.detection.length >= 2)
  await p.waitForTimeout(1150)
  const panes = await savedPanes(p)
  assert.deepEqual(panes.map((x) => x.boundSessionId).filter(Boolean), ['same-id'])
  assert.deepEqual(await p.evaluate(() => state.detection.slice(0, 2)), [[], []])
})
test('term-rebind', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  const send = (text) =>
    p.evaluate((t) => state.channels.a.onmessage({ type: 'output', text: t }), text)
  await send('\x1b]7;file:///demo\x07')
  await p.waitForTimeout(100)
  await send('\x1b]0;Claude working\x07')
  await wait(p)
  assert.equal(await pane(p).locator('img').getAttribute('alt'), 'Claude Code')
  assert.equal((await savedPanes(p))[0].boundSessionId, null)
})
test('term-root', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await p.evaluate(() =>
    state.channels.a.onmessage({ type: 'output', text: '\x1b]7;file:///\x07' })
  )
  await wait(p)
  assert.equal((await savedPanes(p))[0].cwd, '/')
})
test('term-rename', async (p) => {
  await p.waitForFunction(() => state.starts === 1)
  await pane(p).getByText('pane a', { exact: true }).click()
  const edit = pane(p).locator('input').first()
  await edit.fill('not written')
  await edit.press('Enter')
  await p.waitForFunction(() => state.renames.length > 0)
  await wait(p)
  assert.equal((await savedPanes(p))[0].customTitle, 'pane a')
})
test('term-error', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await pane(p).locator('.xterm-helper-textarea').press('Enter')
  await p.waitForFunction(() => state.inputs.includes('\r'))
  await p.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', { value: () => false })
    state.channels.a.onmessage({ type: 'output', text: '\x1b]7501;state=error:app=codex\x07' })
  })
  await p.waitForFunction(() => !!state.notice)
  assert.match(await p.evaluate(() => state.notice.title), /失败/)
})
test('term-split', async (p) => {
  await p.waitForFunction(() => !!state.channels.a && !!state.channels.b)
  const layout = () =>
    p.evaluate(() => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).layout)
  assert.equal((await layout()).direction, 'vertical')
  const second = p.locator('[data-pane-card-id=b]')
  await second.getByTitle('关闭窗格').click()
  await second.waitFor({ state: 'detached' })
  await p.keyboard.press('Meta+Shift+t')
  await p.waitForFunction(() => state.starts === 3)
  await wait(p)
  assert.equal((await layout()).direction, 'vertical')
  assert.equal((await layout()).ratio, 0.65)
  await p.setViewportSize({ width: 1100, height: 500 })
  const divider = p.locator('[data-terminal-stage] [role=separator]')
  await divider.hover()
  await p.mouse.down()
  const top = await pane(p).boundingBox()
  await p.mouse.move(top.x + top.width / 2, top.y + 72, { steps: 5 })
  await p.mouse.up()
  await p.waitForFunction(() => state.sizes.a?.rows === 2)
  assert.ok((await pane(p).boundingBox()).height < 108)
  assert.equal(await p.locator('[data-pane-card-id]:visible').count(), 2)
  assert.ok(await divider.isVisible())
})
test('preview', async (p) => {
  await expandProject(p)
  await p.getByText('title-v1', { exact: true }).first().click()
  await p.getByText('text-v1', { exact: true }).waitFor()
  await p.evaluate(() => {
    state.version = 2
  })
  await p.getByTitle('刷新会话列表').click()
  await p.getByText('title-v2', { exact: true }).first().waitFor()
  await p.getByText('text-v2', { exact: true }).waitFor()
  assert.equal(await p.getByText('title-v1', { exact: true }).count(), 0)
})

test('term-cwd', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  await p.evaluate(() =>
    state.channels.a.onmessage({ type: 'output', text: '\x1b]7;file:///changed\x07' })
  )
  await wait(p)
  const [tab] = await savedPanes(p)
  assert.equal(tab.cwd, '/changed')
  assert.equal(tab.boundSessionId, 'abcd')
})

test('term-controls', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  const input = pane(p).locator('.xterm-helper-textarea')
  const edit = pane(p).getByPlaceholder('输入任务/会话名称…')
  // Two rename actions can fit in one slow paint. Release the queued focus
  // callbacks only after the second editor has mounted.
  await p.evaluate(() => {
    const frame = window.requestAnimationFrame
    const cancel = window.cancelAnimationFrame
    let next = 0
    const queued = new Map()
    window.requestAnimationFrame = (fn) => {
      queued.set(--next, fn)
      return next
    }
    window.cancelAnimationFrame = (id) => (id < 0 ? queued.delete(id) : cancel(id))
    state.paint = () => {
      window.requestAnimationFrame = frame
      window.cancelAnimationFrame = cancel
      for (const fn of queued.values()) fn(performance.now())
    }
  })
  await input.press('F2')
  await edit.fill('新标题')
  await edit.press('Enter')
  await pane(p).getByText('新标题', { exact: true }).waitFor()

  // The handlers installed during boot must use the current title even after a layout change.
  await p.setViewportSize({ width: 1060, height: 720 })
  await input.press('F2')
  await edit.waitFor()
  await p.evaluate(() => state.paint())
  assert.equal(await edit.inputValue(), '新标题')
  assert.ok(await edit.evaluate((el) => document.activeElement === el))
  await edit.press('Escape')
  await input.press('Meta+f')
  const find = pane(p).getByPlaceholder('查找终端输出…')
  await find.fill('query')
  await find.press('Escape')
  await find.waitFor({ state: 'hidden' })
  await input.press('Enter')
  await p.waitForFunction(() => state.inputs.includes('\r'))
  assert.equal(await p.evaluate(() => state.starts), 1)
  assert.deepEqual(await p.evaluate(() => state.renames), [])
})

for (const name of ['term-palette', 'term-palette-win']) {
  test(name, async (p) => {
    await p.waitForFunction(() => state.starts === 2)
    const term = pane(p).locator('.xterm-helper-textarea')
    const shortcut = name.endsWith('-win') ? 'Control+k' : 'Meta+k'
    await term.press(shortcut)
    const box = p.getByRole('combobox')
    await box.waitFor()
    await p.keyboard.press('Shift+Tab')
    await p.keyboard.type('demo')
    assert.equal(await box.inputValue(), 'demo')
    await p.keyboard.press('Escape')
    await p.waitForFunction(
      () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'a'
    )
    assert.ok(await term.evaluate((el) => el === document.activeElement))
    assert.deepEqual(await p.evaluate(() => state.inputs), [])
    await term.press(shortcut)
    await box.fill('pane b')
    await box.press('Enter')
    await p.waitForFunction(
      () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'b'
    )
  })
}
for (const name of ['term-restore', 'term-restore-version']) {
  test(name, async (p) => {
    const restore = p.getByText(/恢复上次有效布局/)
    await restore.waitFor()
    await wait(p)
    assert.ok(
      await p.evaluate(
        () =>
          state.ready &&
          !state.starts &&
          localStorage.getItem('sm-terminal-workspace-v1') === state.damaged
      )
    )
    if (name === 'term-restore') {
      await restore.click()
      await p.waitForFunction(() => state.starts === 1)
      assert.equal((await savedPanes(p))[0].boundSessionId, 'abcd')
    } else {
      await p.getByText('从空布局开始').click()
      await wait(p)
      assert.equal(await p.evaluate(() => state.starts), 0)
      assert.deepEqual(await savedPanes(p), [])
    }
    assert.ok(
      await p.evaluate(() =>
        Object.keys(localStorage).some(
          (k) => k.includes('-damaged-') && localStorage.getItem(k) === state.damaged
        )
      )
    )
  })
}
test('term-compact', async (p) => {
  await p.waitForFunction(() => state.starts === 2)
  await p
    .getByTitle(/文档与待办/)
    .first()
    .click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
  const term = pane(p).locator('.xterm-helper-textarea')
  await term.press('Meta+Shift+Enter')
  await p.getByPlaceholder('添加今日待办…').waitFor({ state: 'hidden' })
  await term.press('Meta+Shift+Enter')
  await p.getByPlaceholder('添加今日待办…').waitFor()
  await p.setViewportSize({ width: 900, height: 560 })
  const second = p.locator('[data-pane-card-id=b]')
  await p.waitForFunction(() => {
    const a = document.querySelector('[data-pane-card-id=a]')
    return a.offsetWidth < 224 && a.checkVisibility({ visibilityProperty: true })
  })
  await second.locator('.xterm-screen').click()
  await p.waitForFunction(
    () => document.activeElement.closest('[data-pane-card-id]')?.dataset.paneCardId === 'b'
  )
  assert.ok(await pane(p).isVisible())
  assert.equal(await p.locator('[data-terminal-stage] [role=separator]:visible').count(), 1)
  const menu = second.getByTitle('更多终端与会话操作')
  await menu.click()
  const maximize = p.getByRole('button', { name: /最大化当前窗格/ })
  await maximize.waitFor()
  await p.keyboard.press('Escape')
  await maximize.waitFor({ state: 'hidden' })
  await p.waitForFunction(() => document.activeElement.matches('[data-pane-card-id=b] .xterm-helper-textarea'))
  await second.locator('.xterm-screen').click({ button: 'right' })
  const copy = p.getByRole('button', { name: /复制选中内容/ })
  await copy.waitFor()
  await p.keyboard.press('Escape')
  await copy.waitFor({ state: 'hidden' })
  await p.waitForFunction(() => document.activeElement.matches('[data-pane-card-id=b] .xterm-helper-textarea'))
  // The menu owns the first Escape. Only an explicit second Escape reaches the PTY.
  await p.keyboard.press('Escape')
  await p.waitForFunction(() => state.inputs.includes('\x1b'))
  assert.equal(await p.evaluate(() => state.inputs.filter((s) => s === '\x1b').length), 1)
  await p.setViewportSize({ width: 1560, height: 860 })
  await pane(p).waitFor()
  await second.waitFor()
  assert.equal(await p.evaluate(() => state.starts), 2)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-drawer-width-v1')), '450')
})
test('term-project-grid-win', async (p) => {
  await p.setViewportSize({ width: 2560, height: 1380 })
  await p.waitForFunction(() => state.starts === 7)
  await p.getByTitle(/文档与待办/).first().click()
  await p.getByPlaceholder('添加今日待办…').waitFor()

  // Compare the original seven panes relative to their own project, even after adding a sibling.
  const checkGrid = async (count) => {
    await p.waitForFunction((n) => {
      const slots = [...document.querySelectorAll('[data-pane-slot]')]
      return slots.length === n && slots.every((slot) => {
        const card = document.querySelector('[data-pane-card-id="' + slot.dataset.paneSlot + '"]')
        if (!card?.checkVisibility({ visibilityProperty: true })) return false
        const box = card.getBoundingClientRect()
        const target = slot.getBoundingClientRect()
        return ['x', 'y', 'width', 'height'].every((k) => Math.abs(box[k] - target[k]) <= 1)
      })
    }, count)
    const boxes = await p.locator('[data-pane-card-id]').evaluateAll((cards) =>
      cards.map((card) => ({ id: card.dataset.paneCardId, ...card.getBoundingClientRect().toJSON() }))
    )
    const [a, b, c, d, e, f, g] = Array.from({ length: 7 }, (_, i) =>
      boxes.find((box) => box.id === 'grid-' + i)
    )
    const width = d.right - a.left
    const height = g.bottom - a.top
    for (const row of [[a, b, c, d], [e, f, g]]) {
      assert.equal(row.at(-1).right, d.right)
      for (const box of row) assert.equal(box.y, row[0].y)
    }
    assert.ok(Math.abs(a.height / height - 0.47) < 0.01)
    assert.ok(Math.abs(a.width / width - 0.58 * 0.6) < 0.01)
    assert.ok(Math.abs(c.width / width - 0.42 * 0.45) < 0.01)
    assert.ok(Math.abs(e.width / width - 0.32) < 0.01)
    if (count === 8) {
      const sibling = boxes.find((box) => !box.id.startsWith('grid-'))
      assert.equal(sibling.x, d.right + 1)
      assert.equal(sibling.height, height)
    }
    assert.equal(await p.evaluate(() => state.starts), count)
    return width
  }
  const wide = await checkGrid(7)
  await p.setViewportSize({ width: 1728, height: 810 })
  assert.ok(await checkGrid(7) < wide)
  await p.setViewportSize({ width: 2560, height: 1380 })
  assert.equal(await checkGrid(7), wide)
  await p.getByTitle('选择新建终端或 AI 会话类型').click()
  await p.getByText('新建 Claude Code', { exact: true }).click()
  await p.waitForFunction(() => state.starts === 8)
  assert.equal(await p.evaluate(() => state.lastLaunch.cwd), 'D:\\work-b')
  const left = await checkGrid(8)
  assert.ok(left < wide)
  await p.setViewportSize({ width: 900, height: 560 })
  assert.ok(await checkGrid(8) < left)
  const narrow = p.locator('[data-pane-card-id=grid-2]')
  assert.ok((await narrow.boundingBox()).width < 40)
  await p.waitForFunction(() => {
    const host = document.querySelector('[data-pane-card-id=grid-2] .sm-xterm-host')
    return host.querySelector('.xterm-screen').clientHeight <= host.clientHeight
  })
  await p.setViewportSize({ width: 1728, height: 810 })
  assert.ok(await checkGrid(8) < left)
  await p.setViewportSize({ width: 2560, height: 1380 })
  assert.equal(await checkGrid(8), left)
  const right = await p.locator('[data-pane-card-id]:not([data-pane-card-id^="grid-"])').boundingBox()
  await p.mouse.move(right.x - 1, right.y + right.height / 2)
  await p.mouse.down()
  await p.mouse.move(right.x - 151, right.y + right.height / 2, { steps: 4 })
  await p.mouse.up()
  assert.ok(await checkGrid(8) < left - 140)
  await p.waitForFunction(
    () => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes.length === 8
  )
  assert.equal((await savedPanes(p)).find((item) => item.id === 'grid-2').fontSize, 15)
})
test('term-binding', async (p) => {
  await p.waitForFunction(() => !!state.channels.a)
  const open = async () => {
    await pane(p).getByTitle('更多终端与会话操作').click()
    await p.getByText('管理会话关联', { exact: true }).click()
  }
  await open()
  await p.getByText('解除关联并暂停识别').click()
  await wait(p)
  assert.equal((await savedPanes(p))[0].boundSessionId, null)
  await open()
  await p
    .getByRole('dialog')
    .getByText(/Codex · codex-0/)
    .click()
  await p.getByText('确认关联').click()
  await wait(p)
  assert.equal((await savedPanes(p))[0].boundSourcePath, '/demo/codex0')
  assert.deepEqual(await p.evaluate(() => [state.starts, state.inputs, state.renames]), [1, [], []])
})
test('pair', async (p) => {
  await expandProject(p)
  for (const id of ['claude', 'codex']) {
    await p.getByText(id + '-0', { exact: true }).click()
    await p.getByText(id + ' preview').waitFor()
  }
})
test('convert', async (p) => {
  await expandProject(p)
  await p.getByText('codex-0', { exact: true }).click()
  await p.getByTitle('转换为 Claude 会话并分屏打开').click()
  await p.getByText(/副本已创建 · 终端已停止/).click()
  await p.getByText('已跳过图像', { exact: true }).waitFor()
  await p.getByText('重新启动 (Enter)').click()
  await p.getByText(/副本已创建 · 终端已启动/).waitFor()
  assert.deepEqual(await p.evaluate(() => [state.conversions, state.resume]), [
    1,
    ['copy-id', 'copy-id']
  ])
  // A CLI can quit back to its parent shell even though PTY spawn succeeded.
  await p.evaluate(() =>
    Object.values(state.channels)[0].onmessage({ type: 'output', text: '\x1b]7;file:///demo\x07' })
  )
  await p.getByText(/已解除关联，可续接/).waitFor()
  const resume = p.getByText('续接已有副本')
  if (!(await resume.isVisible())) await p.getByText(/已解除关联，可续接/).click()
  await resume.click()
  await p.waitForFunction(() => state.starts === 3)
  assert.deepEqual(await p.evaluate(() => [state.conversions, state.resume[2]]), [1, 'copy-id'])
})
test('virtual', async (p) => {
  await expandProject(p)
  await p.getByText('codex-0', { exact: true }).waitFor()
  const rows = p.locator('.sm-session-list [data-item]')
  assert.ok((await rows.count()) < 60)
  await p.mouse.move(1250, 330)
  await rows.first().focus()
  await p.keyboard.press('ArrowDown')
  await p.keyboard.press('Tab')
  await wait(p)
  assert.ok(
    await p.evaluate(() => {
      let el = document.activeElement
      if (el.tagName !== 'BUTTON') return false
      for (; el; el = el.parentElement) if (getComputedStyle(el).opacity === '0') return false
      return true
    })
  )
  await p.keyboard.press('End')
  await p.getByText('codex-4999', { exact: true }).waitFor()
  await p.keyboard.press('Space')
  await p.getByText('text-v1').waitFor()
  await p.keyboard.press('Home')
  await p.keyboard.press('ArrowDown')
  await p.getByText('codex-0', { exact: true }).first().waitFor()
  assert.ok((await rows.count()) < 60)
})
test('search', async (p) => {
  await p.getByPlaceholder('搜索标题、对话内容或目录…').fill('库存调整')
  await p.getByText('没有匹配的会话').waitFor()
  await p.evaluate(() => (state.hit = true))
  await p.getByTitle('刷新会话列表').click()
  await p.getByText('codex-0', { exact: true }).click()
  await p.locator('mark').getByText('库存调整').waitFor()
  await p.waitForFunction(
    () => document.querySelector('[data-preview-hit]')?.getBoundingClientRect().top > 0
  )
  assert.ok(await p.evaluate(() => state.searches >= 2))
})
test('scan', async (p) => {
  await p.getByText('Codex 读取失败').waitFor()
  assert.equal(await p.getByText('暂无历史会话记录').count(), 0)
  await p.evaluate(() => (state.partial = true))
  await p.getByText('重试', { exact: true }).click()
  await p.getByText('Codex 有 1 处未能读取').waitFor()
  await expandProject(p)
  await p.getByText('codex-0', { exact: true }).waitFor()
  await p.evaluate(() => (state.recovered = true))
  await p.getByText('重试', { exact: true }).click()
  await p.getByText('Codex 有 1 处未能读取').waitFor({ state: 'hidden' })
})

test('double-click', async (p) => {
  await expandProject(p)
  await p.setViewportSize({ width: 900, height: 560 })
  await p.getByText('codex-0', { exact: true }).dblclick()
  await p.waitForFunction(() => state.starts === 1)
  assert.equal(await p.getByTitle('关闭预览 (Esc)').count(), 0)
})
