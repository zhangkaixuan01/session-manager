import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

const newMenu = (p) => p.locator('[title="选择新建终端或 AI 会话类型"]')
const linkedOption = (p) => p.getByText('新建飞书联动会话…', { exact: true })

async function bot(p, kind, body) {
  const before = await p.evaluate(
    ([k, b]) => {
      const n = state.messages.length
      state.bot(k, b)
      return n
    },
    [kind, body]
  )
  await p.waitForFunction((n) => state.messages.length > n, before)
  return p.evaluate(() => state.messages.at(-1))
}

async function pair(p) {
  await newMenu(p).click()
  assert.equal(await linkedOption(p).count(), 0)
  await p.getByText('飞书联动…', { exact: true }).click()
  await p.getByLabel('App ID').fill('cli_fixture')
  await p.getByLabel('App Secret').fill('example-fixture')
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  await p.getByRole('button', { name: '连接飞书' }).click()
  await p.getByText('配对 test-code', { exact: true }).waitFor()
  await p.getByText('关闭窗口', { exact: true }).click()
  await bot(p, 'paired')
}

test('term-feishu-desktop-modes', async (p) => {
  await pair(p)
  for (const [kind, label, structured] of [
    ['codex', 'Codex', true],
    ['gemini', 'Gemini CLI', true],
    ['codex', 'Codex', false]
  ]) {
    const previous = await p.evaluate(() => state.lastLaunch?.paneId)
    await newMenu(p).click()
    await linkedOption(p).click()
    const dialog = p.getByRole('dialog', { name: '新建飞书联动会话' })
    const text = await dialog.innerText()
    assert.match(text, /版本未核验/)
    assert.match(text, /命令执行审批/)
    assert.match(text, /一次性授权/)
    const mode = structured ? '联动会话' : '原生终端'
    await dialog.getByRole('button', { name: '新建 ' + label + ' ' + mode }).click()
    await p.waitForFunction((id) => state.lastLaunch && state.lastLaunch.paneId !== id, previous)
    const args = await p.evaluate(() => state.lastLaunch)
    assert.equal(args.cwd, '/demo')
    assert.equal(args.agentOnly, true)
    assert.equal(args.launchKind, kind)
    assert.equal(args.structured, structured)
  }
})

async function openNative(p) {
  await pair(p)
  await newMenu(p).click()
  await p.getByText('新建 Codex', { exact: true }).click()
  await p.waitForFunction(() => state.lastLaunch?.launchKind === 'codex')
  const id = await p.evaluate(() => {
    const id = state.lastLaunch.paneId
    state.output = (text) => state.channels[id].onmessage({ type: 'output', text })
    state.emptyEditor = () =>
      state.output('\r\x1b[K› \x1b[2mAsk Codex to do anything\x1b[0m\r\x1b[2C')
    state.output('\x1b]7501;state=idle:app=codex\x07\x1b[?2004h\r\n')
    state.emptyEditor()
    return id
  })
  const pane = p.locator('[data-pane-card-id="' + id + '"]')
  await bot(p, 'text', '会话')
  const badge = pane.locator('[aria-label^="飞书 #"]')
  const number = (await badge.getAttribute('aria-label')).match(/#\d+/)[0]
  assert.match(await bot(p, 'text', number), /Codex/)
  assert.match(await badge.getAttribute('aria-label'), /已选中.*本机确认/)
  return pane
}

test('term-feishu-desktop-paste-refused', async (p) => {
  const pane = await openNative(p)
  await p.evaluate(() => {
    const api = window.__TAURI_INTERNALS__
    const original = api.invoke
    api.invoke = async (cmd, args) => {
      if (cmd === 'feishu_input') {
        api.invoke = original
        throw Error('[not-enqueued] 终端繁忙或已断开')
      }
      return original(cmd, args)
    }
  })
  const rejection = await bot(p, 'text', '拒绝入队')
  const retry = rejection.body.elements
    .flatMap((row) => row.columns || [])
    .flatMap((col) => col.elements)
    .find((el) => el.tag === 'button' && /重试/.test(el.text.content))
  assert.ok(retry, JSON.stringify(rejection))
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  assert.equal(await pane.getByText('核对输入').count(), 0)
  await p.evaluate((key) => state.bot('button', key), retry.behaviors[0].value.sm)
  await p.waitForFunction(() => state.sent.length === 2)
  assert.deepEqual(await p.evaluate(() => state.sent.map((x) => x.text)), ['拒绝入队', null])
})

for (const phase of ['paste', 'enter', 'unknown']) {
  test('term-feishu-desktop-input-review-' + phase, async (p) => {
    const pane = await openNative(p)
    await p.evaluate((phase) => {
      const api = window.__TAURI_INTERNALS__
      const original = api.invoke
      api.invoke = async (cmd, args) => {
        if (cmd === 'feishu_input' && (phase === 'paste' || args.text === null)) {
          api.invoke = original
          state.output('\r\x1b[K› 可能已填入')
          if (phase === 'enter') throw Error('[not-enqueued] 终端繁忙或已断开')
          throw Error('response lost')
        }
        return original(cmd, args)
      }
    }, phase)
    await bot(p, 'text', '可能已填入')
    assert.match(JSON.stringify(await bot(p, 'text', '不要重复')), /检查输入|核对输入/)
    await pane.getByText('核对输入', { exact: true }).click()
    const review = p.getByRole('dialog', { name: '恢复飞书收发 · 核对输入' })
    const confirm = review.getByText('已核对，恢复接收')
    await confirm.click()
    await review.getByRole('alert').waitFor()
    await p.evaluate(() => state.emptyEditor())
    await p.waitForTimeout(150)
    await confirm.click()
    await review.waitFor({ state: 'detached' })
    const expected = phase === 'paste' ? [] : ['可能已填入']
    assert.deepEqual(await p.evaluate(() => state.sent.map((x) => x.text)), expected)
    await p.evaluate(() => state.bot('text', '下一轮'))
    await p.waitForFunction((n) => state.sent.length === n, expected.length + 2)
    assert.deepEqual(await p.evaluate(() => state.sent.slice(-2).map((x) => x.text)), [
      '下一轮',
      null
    ])
  })
}

test('term-feishu-desktop-binding', async (p) => {
  const pane = await openNative(p)
  await p.evaluate(() => {
    const api = window.__TAURI_INTERNALS__
    const original = api.invoke
    api.invoke = async (cmd, args) => {
      if (cmd === 'list_sessions' && args.providerId === 'codex')
        return {
          sessions: ['/private', '/demo'].map((projectDir, i) => ({
            providerId: 'codex',
            sessionId: 'session' + i,
            title: '历史记录' + i,
            sourcePath: '/cases/example' + i,
            projectDir,
            createdAt: 1,
            lastActiveAt: 10000 + i,
            archived: false,
            running: false
          })),
          issues: { count: 0, first: null }
        }
      return original(cmd, args)
    }
  })
  await p.getByTitle('刷新会话列表').click()
  const binding = p.getByRole('dialog', { name: '管理会话关联' })
  await pane.getByText('历史未关联', { exact: true }).click()
  await binding.getByText(/Codex · 历史记录0/).click()
  await binding.getByText('确认关联', { exact: true }).click()
  const alert = pane.getByText('重新关联', { exact: true })
  await alert.waitFor()
  const list = JSON.stringify(await bot(p, 'text', '会话'))
  assert.doesNotMatch(list, /历史记录0|private/)
  await bot(p, 'text', '阻止投递')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
  await alert.click()
  await binding.getByText(/Codex · 历史记录1/).click()
  await binding.getByText('确认关联', { exact: true }).click()
  await pane.getByText('核对关联', { exact: true }).click()
  await p.getByRole('dialog').getByText('已核对，恢复接收').click()
  assert.match(JSON.stringify(await bot(p, 'text', '会话')), /历史记录1/)
})

test('term-feishu-desktop-launchpad', async (p) => {
  await p.getByTitle('关闭窗格').click()
  const option = p.getByText('飞书联动会话', { exact: true })
  await p.getByText('新建终端会话', { exact: true }).waitFor()
  assert.equal(await option.count(), 0)
  await p.evaluate(() => {
    const api = window.__TAURI_INTERNALS__
    const original = api.invoke
    api.invoke = async (cmd, args) => {
      const result = await original(cmd, args)
      if (cmd === 'app_info') result.installedVersions = { codex: '1.2.3' }
      return result
    }
  })
  await p.getByTitle('刷新会话列表').click()
  await pair(p)
  await option.click()
  await p.getByRole('dialog').getByText('v1.2.3', { exact: true }).waitFor()
  await p.getByRole('button', { name: '新建 Codex 联动会话' }).click()
  await p.waitForFunction(() => state.lastLaunch?.launchKind === 'codex')
  assert.equal(await p.evaluate(() => state.lastLaunch.structured), true)
})

test('term-feishu-desktop-unavailable-claude-hook', async (p) => {
  await pair(p)
  await p.evaluate(() => {
    const api = window.__TAURI_INTERNALS__
    const original = api.invoke
    api.invoke = async (cmd, args) => {
      const result = await original(cmd, args)
      if (cmd === 'pty_spawn') result.remotePrompts = false
      return result
    }
  })
  await newMenu(p).click()
  await p.getByText('新建 Claude Code', { exact: true }).click()
  await p.waitForFunction(() => state.lastLaunch?.agentOnly)
  await bot(p, 'text', '会话')
  const id = await p.evaluate(() => state.lastLaunch.paneId)
  const badge = p.locator('[data-pane-card-id="' + id + '"] [aria-label^="飞书 #"]')
  assert.match(await badge.getAttribute('aria-label'), /本机确认/)
})
