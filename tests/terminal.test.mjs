import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'
import { before, after, test as runTest } from 'node:test'
const root = path.resolve('dist/web')
let browser
before(async () => {
  browser = await chromium.launch({
    channel: process.env.CI ? undefined : 'chrome',
    args: ['--disable-webgl']
  })
})
after(async () => browser?.close())
function test(name, run) {
  runTest(name, async (t) => {
    const { page, errors } = await setup(browser, name)
    t.after(() => page.close())
    await run(page)
    assert.deepEqual(errors, [])
  })
}
async function setup(browser, scenario) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 880 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (r) => {
    const url = new URL(r.request().url())
    if (url.host !== 'sm.test') return r.abort()
    return r.fulfill({
      path: path.join(root, url.pathname === '/' ? 'index.html' : url.pathname)
    })
  })
  await page.addInitScript((s) => {
    const state = {
      reads: 0,
      writes: [],
      todos: [],
      starts: 0,
      inputs: [],
      detection: [],
      channels: {},
      version: 1,
      previewReads: 0,
      renames: []
    }
    window.state = state
    if (s.startsWith('term')) {
      const two = s === 'term-collision' || s === 'term-split'
      const pane = (id) => ({
        id,
        cwd: '/demo',
        launchKind: 'codex',
        agentKind: 'codex',
        customTitle: 'pane ' + id,
        ...(two || s === 'term-controls'
          ? {}
          : {
              boundProviderId: 'codex',
              boundSessionId: 'abcd',
              boundSourcePath: '/demo/a.jsonl'
            })
      })
      const leaf = (paneId) => ({ type: 'leaf', paneId })
      const layout = two
        ? {
            type: 'split',
            id: 'split',
            direction: s === 'term-split' ? 'vertical' : 'horizontal',
            ratio: s === 'term-split' ? 0.65 : 0.5,
            first: leaf('a'),
            second: leaf('b')
          }
        : leaf('a')
      localStorage.setItem(
        'sm-terminal-workspace-v1',
        JSON.stringify({
          panes: two ? [pane('a'), pane('b')] : [pane('a')],
          layout,
          activePaneId: 'a',
          selectedDir: '/demo'
        })
      )
    }
    let n = 0
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} }
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => ++n,
      unregisterCallback: () => {},
      invoke: async (cmd, a) => {
        if (cmd === 'notify_desktop') {
          state.notice = a.args
          return
        }
        if (cmd === 'app_info')
          return {
            version: '0.8.1',
            os: 'macos',
            homeDir: '/demo',
            installedProviders: { claude: true, codex: true, gemini: true }
          }
        if (cmd === 'list_sessions')
          return s === 'preview' && a.providerId === 'codex'
            ? [
                {
                  providerId: 'codex',
                  sessionId: 'abcd',
                  title: 'title-v' + state.version,
                  projectDir: '/demo',
                  createdAt: 1,
                  lastActiveAt: state.version,
                  sourcePath: '/demo/a.jsonl',
                  archived: false,
                  running: false
                }
              ]
            : []
        if (cmd === 'preview_session') {
          state.previewReads++
          return {
            messages: [{ role: 'assistant', text: 'text-v' + state.version }],
            truncated: false
          }
        }
        if (cmd === 'pty_spawn') {
          state.starts++
          if (s === 'term-fail' && state.starts === 1) throw Error('spawn failed')
          state.channels[a.args.paneId] = a.onEvent
          return { effectiveCwd: a.args.cwd, shellLabel: 'zsh', cwdFallback: false }
        }
        if (cmd === 'pty_write') {
          state.inputs.push(a.data)
          return
        }
        if (cmd === 'pty_inspect') {
          if (s === 'term-close') throw Error('inspection failed')
          return { alive: true, hasRunningChildren: s === 'term-cwd', childNames: [] }
        }
        if (cmd === 'pty_detect_session' && s === 'term-collision') {
          state.detection.push(a.claimedIds)
          await new Promise((r) => setTimeout(r, 600))
          return {
            sessionId: 'same-id',
            providerId: 'codex',
            sourcePath: '/demo/same.jsonl',
            title: 'same'
          }
        }
        if (cmd === 'rename_session') {
          state.renames.push(a.args)
          throw Error('rename failed')
        }
        if (cmd === 'check_updates') return { hasUpdate: false }
        return null
      }
    }
  }, scenario)
  await page.goto('https://sm.test/')
  return { page, errors }
}
const wait = (p) => p.waitForTimeout(470)
const savedPanes = (p) =>
  p.evaluate(() => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes)
const pane = (p) => p.locator('[data-pane-card-id=a]')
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
})
test('preview', async (p) => {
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
  await input.press('F2')
  await edit.fill('新标题')
  await edit.press('Enter')
  await pane(p).getByText('新标题', { exact: true }).waitFor()

  // The handlers installed during boot must use the current title even after a layout change.
  await p.setViewportSize({ width: 1060, height: 720 })
  await input.press('F2')
  assert.equal(await edit.inputValue(), '新标题')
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
