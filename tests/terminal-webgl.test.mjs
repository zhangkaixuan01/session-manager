import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

const pane = (page, id) => page.locator('[data-pane-card-id="' + id + '"]')
const output = (page, id, text) =>
  page.evaluate(([id, text]) => state.channels[id].onmessage({ type: 'output', text }), [id, text])

async function split(page, id, keys, count) {
  await pane(page, id).locator('.xterm-helper-textarea').press(keys)
  await page.waitForFunction((n) => state.starts === n, count)
  return page.evaluate(() => state.lastLaunch.paneId)
}

async function changeFont(page, id, deltaY, size) {
  await pane(page, id).locator('.xterm-screen').dispatchEvent('wheel', { ctrlKey: true, deltaY })
  await page.waitForFunction(([id, size]) => {
    const { panes } = JSON.parse(localStorage.getItem('sm-terminal-workspace-v1'))
    return panes.find((p) => p.id === id)?.fontSize === size
  }, [id, size])
}

test('term-webgl-split', async (page) => {
  await page.waitForFunction(() => !!state.channels.a)
  const right = await split(page, 'a', 'Meta+d', 2)
  const screen = pane(page, 'a').locator('.xterm-screen')
  const webgl = await screen.locator('canvas').evaluateAll((canvases) =>
    canvases.some((canvas) => canvas.getContext('webgl2'))
  )
  assert.ok(webgl, 'must exercise the shared WebGL atlas')

  // Compare the same stationary rows within one run, independent of OS fonts.
  // An output update below the crop forces a draw without replacing these glyphs.
  const snapshot = async (tick) => {
    await output(page, 'a', '\x1b[9;1H' + tick)
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    ))
    const { x, y } = await screen.boundingBox()
    return page.screenshot({ clip: { x, y, width: 405, height: 126 } })
  }

  await output(page, 'a', '\x1b[?25l\x1b[2J\x1b[H')
  const blank = await snapshot('0')
  const sample = [
    '\x1b[1mClaude Code 1234\x1b[0m',
    '你好，中文测试 · ABC',
    '─'.repeat(24),
    '❯ English 67890',
    '\x1b[2mThought for 16s · done Friday 2:31 PM\x1b[0m',
    '◉ 多窗格测试  ▸ #5 session manager'
  ].join('\r\n')
  await output(page, 'a', '\x1b[H' + sample)
  const original = await snapshot('1')
  assert.ok(!original.equals(blank), 'reference text must be visible')

  const bottom = await split(page, right, 'Meta+Shift+d', 3)
  await output(page, bottom, '\x1b[HOpenAI Codex\r\n› Ask Codex to do anything')
  assert.ok((await snapshot('2')).equals(original), 'splitting another pane damaged text')

  await changeFont(page, right, -100, 14.5)
  await changeFont(page, right, 100, 13.5)
  assert.ok((await snapshot('3')).equals(original), 'rejoining the same font atlas damaged text')

  await pane(page, right).getByTitle(/临时最大化当前窗格/).click()
  await screen.waitFor({ state: 'hidden' })
  await output(page, right, '\x1b[HResize the other pane only')
  await pane(page, right).getByTitle(/还原分屏网格/).click()
  await screen.waitFor({ state: 'visible' })
  assert.ok((await snapshot('4')).equals(original), 'restoring a hidden pane damaged text')

  await pane(page, 'a').getByRole('button', { name: '折叠窗格' }).click()
  await screen.waitFor({ state: 'hidden' })
  await output(page, 'a', '\x1b[9;1Hbackground output')
  await page.locator('[data-collapsed-pane=a]').click()
  await screen.waitFor({ state: 'visible' })
  assert.ok((await snapshot('4b')).equals(original), 'expanding a folded pane damaged text')

  await page.getByTitle('切换为亮色外观').click()
  const light = await snapshot('5')
  assert.ok(!light.equals(original), 'theme change did not reach the terminal')
  await page.getByTitle('切换为暗色外观').click()
  // A theme change creates a new atlas. Compare to a fresh rendering of
  // the same text in that atlas, not the previous font rasterization.
  const dark = await snapshot('6')
  await output(page, 'a', '\x1b[2J\x1b[H')
  assert.ok((await snapshot('7')).equals(blank), 'dark background was not restored')
  await output(page, 'a', '\x1b[H' + sample)
  assert.ok((await snapshot('8')).equals(dark), 'restoring the theme damaged text')
}, { webgl: true })
