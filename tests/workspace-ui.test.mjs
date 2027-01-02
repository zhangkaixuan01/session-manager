import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

const toolbar = (p) => p.locator('.sm-toolbar')
const viewMenu = (p) => p.getByRole('menu', { name: '分屏布局' })
const showLayout = (p) => toolbar(p).getByTitle('分屏布局').click()
const command = async (p, name) => {
  await showLayout(p)
  await viewMenu(p).getByRole('menuitem', { name, exact: true }).click()
  await viewMenu(p).waitFor({ state: 'hidden' })
}

test('term-toolbar-layout', async (p) => {
  await p.waitForFunction(() => state.starts === 1)
  await showLayout(p)
  assert.ok(await viewMenu(p).getByText('均分窗格').isDisabled())
  await p.keyboard.press('ArrowDown')
  assert.equal(await p.evaluate(() => document.activeElement.innerText), '向下拆分')
  await p.keyboard.press('Enter')
  await p.waitForFunction(() => state.starts === 2)
  const first = p.locator('[data-pane-card-id=a]')
  const second = p.locator('[data-pane-card-id]:not([data-pane-card-id=a])')
  await p.waitForFunction(() => document.querySelectorAll('.xterm-screen').length === 2)
  assert.ok((await first.boundingBox()).y < (await second.boundingBox()).y)
  assert.equal((await first.boundingBox()).x, (await second.boundingBox()).x)
  await p.evaluate(() => { state.terminals = [...document.querySelectorAll('.xterm-screen')] })
  await command(p, '最大化当前窗格')
  await first.waitFor({ state: 'hidden' })
  await command(p, '还原分屏')
  await first.waitFor()
  await first.getByTitle(/折叠窗格/).click()
  await p.locator('[data-collapsed-pane=a]').waitFor()
  await command(p, '展开全部窗格')
  await first.waitFor()
  await command(p, '均分窗格')
  assert.ok(Math.abs((await first.boundingBox()).height - (await second.boundingBox()).height) <= 1)
  const canvasColors = () => p.evaluate(() =>
    [document.documentElement, document.body, document.querySelector('.sm-workspace')]
      .map((el) => getComputedStyle(el).backgroundColor))
  const dark = await canvasColors()
  assert.deepEqual(dark, [dark[0], dark[0], dark[0]])
  await toolbar(p).getByTitle('切换为亮色外观').click()
  const light = await canvasColors()
  assert.notEqual(light[0], dark[0])
  assert.deepEqual(light, [light[0], light[0], light[0]])
  await p.getByTitle(/收起会话栏/).click()
  await showLayout(p)
  await p.keyboard.press('Escape')
  assert.ok(await toolbar(p).getByTitle('分屏布局').evaluate((el) => el === document.activeElement))
  await showLayout(p)
  await toolbar(p).getByTitle('选择新建终端或 AI 会话类型').click()
  await viewMenu(p).waitFor({ state: 'hidden' })
  await p.getByRole('menu', { name: '新建与设置' }).waitFor()
  await p.keyboard.press('Escape')
  assert.deepEqual(await p.evaluate(() => [
    state.starts, state.kills ?? [], state.terminals.every((el) => el.isConnected),
    localStorage.getItem('sm-theme'), state.inputs
  ]), [2, [], true, 'light', []])
})

test('term-toolbar-compact-win', async (p) => {
  await p.setViewportSize({ width: 900, height: 560 })
  await p.evaluate(() => localStorage.setItem('sm-drawer-width-v1', '460'))
  await p.reload()
  await p.waitForFunction(() => state.starts === 1)
  await toolbar(p).getByTitle(/文档与待办/).click()
  const field = p.getByPlaceholder('添加今日待办…')
  await field.fill('保留草稿')
  await p.getByTitle(/展开会话栏/).click()
  const toolbarFits = () => toolbar(p).evaluate((bar) =>
    bar.scrollWidth <= bar.clientWidth &&
    [...bar.querySelectorAll('button')].every((btn) => {
      const rect = btn.getBoundingClientRect()
      return rect.width >= 22 && rect.x >= bar.getBoundingClientRect().left && rect.right <= innerWidth
    }))
  assert.ok(await toolbarFits())
  const main = await p.locator('main').boundingBox()
  assert.ok(main.x + main.width <= 900 && main.width >= 300)
  await p.getByRole('button', { name: /^飞书联动 · 未连接/ }).click()
  await p.getByRole('dialog', { name: '飞书联动' }).waitFor()
  await p.keyboard.press('Escape')
  await p.getByTitle(/收起会话栏/).click()
  assert.equal(await field.inputValue(), '保留草稿')
  await p.setViewportSize({ width: 1000, height: 560 })
  await p.getByTitle(/展开会话栏/).click()
  const sidebar = p.getByRole('complementary', { name: '会话栏' })
  const constrained = (await sidebar.boundingBox()).width
  assert.ok(constrained < 460)
  const handle = await p.getByTitle('拖拽调节会话栏宽度').boundingBox()
  await p.mouse.move(handle.x + 2, handle.y + 20)
  await p.mouse.down()
  await p.mouse.move(handle.x - 28, handle.y + 20)
  await p.waitForFunction((w) => document.querySelector('.sm-library').offsetWidth === w, constrained - 30)
  await p.keyboard.press('Escape')
  await p.mouse.up()
  assert.equal((await sidebar.boundingBox()).width, constrained)
  await toolbar(p).getByTitle(/文档与待办/).click()
  await field.waitFor({ state: 'hidden' })
  assert.ok(await toolbarFits())
  assert.equal((await sidebar.boundingBox()).width, 460)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-drawer-width-v1')), '460')
  assert.equal(await p.evaluate(() => state.starts), 1)
})

test('term-toolbar-selection', async (p) => {
  await p.waitForFunction(() => state.starts === 1)
  await p.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd !== 'list_sessions' || args.providerId !== 'codex') return original(cmd, args)
      return ['a', 'b'].map((name) => ({
        providerId: 'codex', sessionId: 'abcd', sourcePath: '/demo/' + name + '.jsonl',
        title: '会话 ' + name, projectDir: '/demo', lastActiveAt: 1, createdAt: 1, archived: false
      }))
    }
  })
  await p.getByTitle('刷新会话列表').click()
  await expandProject(p)
  const current = p.locator('.sm-session-list [aria-current=true]')
  await current.waitFor()
  assert.match(await current.innerText(), /会话 a/)
  await p.getByText('会话 b', { exact: true }).click()
  await p.getByTitle('关闭预览 (Esc)').waitFor()
  assert.match(await current.innerText(), /会话 b/)
  await p.getByTitle('关闭预览 (Esc)').click()
  assert.match(await current.innerText(), /会话 a/)
  assert.equal(await p.evaluate(() => state.starts), 1)
})
