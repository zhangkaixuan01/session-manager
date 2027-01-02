import assert from 'node:assert/strict'
import { test as check } from 'node:test'
import { groupByProject, projectRootFromCwd } from '../src/renderer/src/utils.ts'
import { expandProject, projectGroup, test } from './terminal-fixture.mjs'

check('worktree-only groups preserve the root path without trimming meaningful spaces', () => {
  const worktree = '/project /.claude/worktrees/topic/'
  assert.equal(
    groupByProject([{ projectDir: worktree, sessionId: 'abc' }], true)[0].dir,
    '/project '
  )
  assert.equal(projectRootFromCwd('/.claude/worktrees/topic'), '/')
  assert.equal(projectRootFromCwd('C:\\.claude\\worktrees\\topic'), 'C:\\')
  assert.equal(projectRootFromCwd('C:\\repo\\.claude\\worktrees\\topic'), 'C:\\repo')
})

const row = (page) => page.locator('.sm-session-list [role=group]').first()
const directory = (page) => page.getByTitle(/^新建默认目录/)
const menuButton = (page) => page.getByTitle('选择新建终端或 AI 会话类型')

async function projects(page) {
  await page.getByTitle('刷新会话列表').waitFor()
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'pick_directory') return '/work/customer/mobile'
      if (cmd === 'open_web_link') {
        state.url = args.url
        return
      }
      if (cmd === 'list_sessions' && args.providerId === 'codex') {
        return [
          '/work/customer/mobile',
          '/work/customer/mobile/.claude/worktrees/feature-A',
          '/work/internal/mobile',
          ...(state.newDirectory ? [state.newDirectory] : [])
        ].map((projectDir, index) => ({
          providerId: 'codex',
          sessionId: 'id' + index,
          sourcePath: '/demo/' + index,
          title: '记录' + index,
          createdAt: 1,
          lastActiveAt: index + 1,
          projectDir,
          archived: false,
          running: index === 0
        }))
      }
      return invoke(cmd, args)
    }
    state.reply = [{ role: 'assistant', text: '[打开链接](https://example.test/read)' }]
  })
  await page.getByTitle('刷新会话列表').click()
  await expandProject(page, '/work/customer/mobile')
  await row(page).waitFor()
}

test('project group launch stays on the root and distinguishes identical basenames', async (p) => {
  await projects(p)
  const list = p.locator('.sm-session-list')
  const root = list.getByRole('button', { name: /^customer\/mobile/ })
  await root.waitFor()
  await list.getByRole('button', { name: 'internal/mobile', exact: true }).waitFor()
  await list.getByText(/工作树 feature-A/).waitFor()
  await p.getByTitle('切换为最近活跃时间流').click()
  await list.getByText(/customer\/mobile · 工作树 feature-A/).waitFor()
  await list.getByText(/internal\/mobile · /).waitFor()
  await p.getByTitle('切换为按项目目录分组').click()
  assert.equal(await root.getAttribute('aria-expanded'), 'false')
  assert.equal(await list.locator('[role=group]').count(), 0)
  await root.hover()
  await p.getByTitle('在 /work/customer/mobile 目录新建终端').click()
  await p.waitForFunction(() => state.starts === 1)
  assert.equal(await p.evaluate(() => state.lastLaunch.cwd), '/work/customer/mobile')
})

test('project expansion survives refresh, stays separate from search and resets on regrouping', async (p) => {
  await projects(p)
  const list = p.locator('.sm-session-list')
  const customer = projectGroup(p, '/work/customer/mobile')
  const internal = projectGroup(p, '/work/internal/mobile')
  const extra = projectGroup(p, '/work/extra')
  await p.evaluate(() => (state.newDirectory = '/work/extra'))
  await p.getByTitle('刷新会话列表').click()
  await extra.waitFor()
  assert.equal(await extra.getAttribute('aria-expanded'), 'false')
  assert.equal(await customer.getAttribute('aria-expanded'), 'true')
  assert.equal(await internal.getAttribute('aria-expanded'), 'false')

  const search = p.getByRole('textbox', { name: '搜索会话' })
  await search.fill('mobile')
  await p.getByTitle('切换为按项目目录分组').click()
  assert.equal(await list.locator('[role=group]').count(), 0)
  await search.press('ArrowDown')
  assert.ok(await customer.evaluate((el) => el === document.activeElement))
  await p.keyboard.press('Enter')
  await list.getByText(/工作树 feature-A/).waitFor()
  await customer.click()
  await internal.click()
  await p.getByTitle('切换为最近活跃时间流').click()
  await p.getByTitle('切换为按项目目录分组').click()
  assert.equal(await internal.getAttribute('aria-expanded'), 'false')
  await p.getByRole('button', { name: '清空搜索' }).click()
  assert.equal(await customer.getAttribute('aria-expanded'), 'true')
  assert.equal(await internal.getAttribute('aria-expanded'), 'false')
})

test('preview respects links, menu navigation, Escape and modal focus restoration', async (p) => {
  await projects(p)
  await row(p).click()
  const link = p.getByRole('link', { name: '打开链接' })
  await link.press('Enter')
  await p.waitForFunction(() => state.url === 'https://example.test/read')
  assert.equal(await p.evaluate(() => state.starts), 0)
  const more = row(p).getByTitle('更多操作（右键）')
  await more.press('Enter')
  const menu = p.getByRole('menu')
  const focused = menu.locator(':focus')
  await focused.waitFor()
  await p.keyboard.press('ArrowUp')
  assert.equal(await focused.innerText(), '删除')
  await p.keyboard.press('ArrowDown')
  assert.match(await focused.innerText(), /转为/)
  await p.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  await link.waitFor()
  assert.ok(await more.evaluate((e) => e === document.activeElement))
  await more.press('Enter')
  await menu.getByText('重命名', { exact: true }).click()
  await p.getByPlaceholder('输入会话标题').press('Escape')
  await p.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.ok(await more.evaluate((e) => e === document.activeElement))
  await menuButton(p).click()
  await p.getByRole('menu', { name: '新建与设置' }).waitFor()
  await p.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  assert.ok(await menuButton(p).evaluate((e) => e === document.activeElement))
  await link.waitFor()
})

test('narrow toolbar keeps directory clickable and the palette changes only the directory', async (p) => {
  await p.setViewportSize({ width: 900, height: 560 })
  await p.evaluate(() => {
    localStorage.setItem('sm-drawer-width-v1', '256')
    localStorage.setItem('sm-auto-update-last-check-v1', String(Date.now()))
    localStorage.setItem(
      'sm-auto-update-cached-v1',
      JSON.stringify({
        hasUpdate: true,
        currentVersion: '1.0.0',
        latestVersion: '9.9.9'
      })
    )
    localStorage.setItem(
      'sm-recent-dirs-v1',
      JSON.stringify(['/work/internal/mobile', '/work/customer/mobile'])
    )
  })
  await p.reload()
  await projects(p)
  await p.getByTitle(/发现新版本 v9.9.9/).waitFor()
  await row(p).click()
  await p.getByRole('link', { name: '打开链接' }).waitFor()
  const rect = await directory(p).boundingBox()
  const newRect = await p.getByTitle(/ 新建 终端$/).boundingBox()
  assert.ok(rect.width > 30 && rect.x + rect.width <= newRect.x)
  await p.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2)
  const items = p.getByRole('menuitemradio')
  assert.deepEqual(await items.allTextContents(), ['internal/mobile', 'customer/mobile'])
  await p.keyboard.press('Escape')
  assert.ok(await directory(p).evaluate((e) => e === document.activeElement))
  await p.keyboard.press('Meta+k')
  const box = p.getByRole('combobox')
  await box.fill('设为启动目录')
  await box.press('Enter')
  await p.getByTitle(/^新建默认目录：\/work\/customer\/mobile/).waitFor()
  assert.equal(await p.evaluate(() => state.starts), 0)
  assert.equal(await p.locator('[data-pane-card-id]').count(), 0)
})

test('session drop uses release coordinates and cancelled resize cannot persist a width', async (p) => {
  await projects(p)
  const before = await p.evaluate(() => localStorage.getItem('sm-drawer-width-v1'))
  const resize = p.getByTitle('拖拽调节会话栏宽度')
  const width = () => resize.evaluate((handle) => handle.parentElement.style.width)
  const initial = await width()
  const pos = await resize.boundingBox()
  await p.mouse.move(pos.x + 2, pos.y + 10)
  await p.mouse.down()
  await p.mouse.move(pos.x + 60, pos.y + 10)
  await p.waitForFunction((w) => document.querySelector('aside').style.width !== w, initial)
  await resize.evaluate((e) =>
    e.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
  )
  await p.mouse.move(pos.x + 100, pos.y + 10)
  await p.mouse.up()
  assert.equal(await width(), initial)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-drawer-width-v1')), before)

  const card = await row(p).boundingBox()
  await p.mouse.move(card.x + 18, card.y + 18)
  await p.mouse.down()
  await p.mouse.move(760, 480)
  await p.getByText(/松手在此开启/).waitFor()
  await p.evaluate(() => {
    for (const type of ['pointermove', 'pointerup'])
      window.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: 90, clientY: 320 }))
  })
  await p.mouse.up()
  await p.getByText(/松手在此开启/).waitFor({ state: 'hidden' })
  assert.equal(await p.locator('[data-pane-card-id]').count(), 0)
  assert.equal(await p.evaluate(() => state.starts), 0)
  await p.mouse.move(card.x + 18, card.y + 18)
  await p.mouse.down()
  await p.mouse.move(760, 480)
  await p.mouse.up()
  await p.waitForFunction(() => state.starts === 1)
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), 'id0')
})

test('term-split', async (p) => {
  await p.waitForFunction(() => state.channels.a && state.channels.b)
  const first = p.locator('[data-pane-slot=a]')
  const second = p.locator('[data-pane-slot=b]')
  const before = await first.boundingBox()
  const handle = await p.getByTitle('拖拽调整分屏比例 · 双击均分').boundingBox()
  await p.mouse.move(handle.x + 5, handle.y)
  await p.mouse.down()
  await p.mouse.move(handle.x + 5, handle.y - 80)
  await p.waitForFunction(
    (h) => document.querySelector('[data-pane-slot=a]').getBoundingClientRect().height < h - 40,
    before.height
  )
  await p.evaluate(() => window.dispatchEvent(new Event('blur')))
  await p.mouse.move(handle.x + 5, handle.y + 30)
  await p.mouse.up()
  await p.waitForFunction(
    (h) => document.querySelector('[data-pane-slot=a]').getBoundingClientRect().height === h,
    before.height
  )
  const target = await second.boundingBox()
  const overSecond = async () => {
    await p.mouse.move(before.x + 8, before.y + 12)
    await p.mouse.down()
    await p.mouse.move(target.x + target.width / 2, target.y + target.height / 2)
    await p.getByText('松手与此窗格互换位置').waitFor()
  }
  await overSecond()
  await p.evaluate(() => {
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 50, clientY: 240 }))
  })
  await p.mouse.up()
  await p.getByText('松手与此窗格互换位置').waitFor({ state: 'hidden' })
  assert.equal((await first.boundingBox()).y, before.y)
  await overSecond()
  await p.mouse.up()
  await p.waitForFunction(
    () =>
      document.querySelector('[data-pane-slot=b]').getBoundingClientRect().top <
      document.querySelector('[data-pane-slot=a]').getBoundingClientRect().top
  )
  assert.equal(await p.evaluate(() => state.starts), 2)
})
