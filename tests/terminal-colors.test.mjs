import assert from 'node:assert/strict'
import { test as unit } from 'node:test'
import { createAgentColors } from '../src/renderer/src/terminal/pane/terminalColors.ts'
import { test } from './terminal-fixture.mjs'

const claude = '\x1b[48;2;50;50;50m\x1b[38;2;168;168;168m❯ \x1b[38;2;255;255;255mHello\x1b[39m   \x1b[49m'
const codex = '\x1b[38;2;255;255;255;48;2;49;49;53m› \x1b[2mAsk Codex to do anything\x1b[22m\x1b[0m'

unit('Claude and Codex prompt surfaces follow the palette across arbitrary PTY boundaries', () => {
  const input = claude + '\r\n' + codex
  const expected =
    '\x1b[48;5;236m\x1b[38;2;168;168;168m❯ \x1b[39mHello\x1b[39m   \x1b[49m\r\n' +
    '\x1b[39;48;5;236m› \x1b[2mAsk Codex to do anything\x1b[22m\x1b[0m'
  for (let i = 0; i <= input.length; i++) {
    const adapt = createAgentColors()
    assert.equal(adapt(input.slice(0, i)) + adapt(input.slice(i)), expected)
  }
  const adapt = createAgentColors()
  assert.equal([...input].map(adapt).join(''), expected)
})

unit('light prompts switch too, without changing diffs, cursor attributes or CLI signals', () => {
  const adapt = createAgentColors()
  assert.equal(adapt('\x1b[48;2;240;240;240m\x1b[38;2;0;0;0m你好'), '\x1b[48;5;236m\x1b[39m你好')
  assert.equal(adapt('\x1b[38;2;21;22;26;48;2;244;244;244m'), '\x1b[39;48;5;236m')
  for (const reset of ['0', '', '49', '41', '102', '48;2;215;119;87']) {
    adapt('\x1b[48;5;236m')
    const sample = '\x1b[' + reset + 'm\x1b[38;2;255;255;255m'
    assert.equal(adapt(sample), sample)
  }
  for (const sample of [
    '\x1b[48;2;238;249;240;38;2;28;114;45m+ diff\x1b[m',
    '\x1b[48;2;255;216;220m- diff\x1b[0m',
    '\x1b[38;2;48;2;48;48;48m',
    '\x1b[7m \x1b[27m\x1b[?25l\x1b[48;48H\x1b[2K',
    '\x1b]11;?\x1b\\\x1b]7501;state=working\x07',
    '\x1b[48;2;50m',
    '普通文字 48;2;50;50;50m'
  ]) assert.equal(adapt(sample), sample)
})

test('term-agent-appearance', async (p) => {
  await p.waitForFunction(() => state.channels.a)
  await p.evaluate((text) => {
    state.screen = document.querySelector('.xterm-screen')
    state.channels.a.onmessage({ type: 'output', text })
  }, '\x1b[?25l\x1b[H' + claude + '\r\n' + codex + '\r\n\x1b[38;2;230;232;240mShortcuts\x1b[m')
  // Xterm replaces spans on each draw. Read the complete frame in one task.
  const frame = async (background) => {
    // The palette CSS changes immediately. Inline RGB contrast is recalculated on paint.
    await p.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    ))
    const result = await p.waitForFunction((color) => {
      const cells = [...document.querySelectorAll('.xterm-rows span')]
      const find = (text) => cells.find((cell) => cell.textContent.includes(text))
      const prompt = find('Hello')
      const hint = find('Ask Codex')
      const footer = find('Shortcuts')
      if (!prompt || !hint || !footer || getComputedStyle(prompt).backgroundColor !== color) return
      const rgb = (el) => getComputedStyle(el).color.match(/\d+/g).map(Number)
      return {
        dim: hint.classList.contains('xterm-dim'),
        hintBackground: getComputedStyle(hint).backgroundColor,
        prompt: rgb(prompt),
        footer: rgb(footer)
      }
    }, background)
    return result.jsonValue()
  }
  const dark = await frame('rgb(48, 48, 48)')
  await p.getByTitle('切换为亮色外观').click()
  const light = await frame('rgb(237, 241, 247)')
  assert.ok(light.dim)
  assert.equal(light.hintBackground, 'rgb(237, 241, 247)')
  assert.ok(Math.max(...light.prompt) < 70)
  assert.ok(Math.max(...light.footer) < 130)
  await p.getByTitle('切换为暗色外观').click()
  assert.deepEqual(await frame('rgb(48, 48, 48)'), dark)
  assert.deepEqual(await p.evaluate(() => [state.screen.isConnected, state.starts, state.inputs]), [true, 1, []])
})
