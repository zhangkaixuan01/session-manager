import assert from 'node:assert/strict'
import { test } from './terminal-fixture.mjs'

const button = (p, name) => p.getByRole('button', { name, exact: true })

async function pair(p, save = false, beforePair) {
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'plugin:clipboard-manager|write_text') {
        state.copied = args.text
        return
      }
      if (cmd === 'feishu_connect') state.firstLink = args.link
      if (cmd === 'feishu_reconfigure') {
        state.oldBot = state.bot
        state.rotation = [args.link, args.nextLink]
        // Exercise an online event arriving before the command resolves.
        return invoke('feishu_connect', { ...args, link: args.nextLink })
      }
      if (cmd === 'feishu_remember' && state.failSave) throw Error('写入凭证库失败')
      if (cmd === 'feishu_send' && state.failSend)
        throw Error('飞书接口错误 99991672 /demo cli_fixture')
      return invoke(cmd, args)
    }
  })
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('飞书联动…', { exact: true }).click()
  await p.getByLabel('App ID').fill('cli_fixture')
  await p.getByLabel('App Secret').fill('example-fixture')
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  if (save) await p.getByLabel('记住配置，启动后自动连接飞书').check()
  await button(p, '连接飞书').click()
  await p.getByText('配对 test-code', { exact: true }).waitFor()
  assert.equal(await button(p, '发送自检卡给自己').count(), 0)
  if (beforePair) await beforePair()
  await p.evaluate(() => state.bot('paired'))
  await p.waitForFunction(() => state.messages.length > 0)
  await button(p, '修改授权').waitFor()
}

test('term-feishu-expired-pairing-code-refresh', async (p) => {
  await pair(p, false, async () => {
    const start = await p.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'feishu_refresh_pairing') {
          if (args.link !== state.firstLink) throw Error('stale link')
          return { kind: 'online', text: 'fresh-code', expiresAt: Date.now() + 42000 }
        }
        return invoke(cmd, args)
      }
      return Date.now()
    })
    await button(p, '复制').click()
    assert.equal(await p.evaluate(() => state.copied), '配对 test-code')
    await p.clock.setFixedTime(new Date(start + 601_000))
    await button(p, '刷新配对码').waitFor()
    assert.equal(await p.getByText('配对 test-code', { exact: true }).count(), 0)
    assert.equal(await button(p, '复制').count(), 0)
    await button(p, '刷新配对码').click()
    await p.getByText('剩余 0:42', { exact: true }).waitFor()
    await button(p, '复制').click()
    assert.equal(await p.evaluate(() => state.copied), '配对 fresh-code')
    assert.doesNotMatch(await p.evaluate(() => JSON.stringify(localStorage)), /fresh-code/)
  })
  assert.equal(await p.getByText(/配对 fresh-code/).count(), 0)
})

test('term-feishu-diagnostics', async (p) => {
  await pair(p)
  const probe = button(p, '发送自检卡给自己')
  assert.doesNotMatch(await p.evaluate(() => JSON.stringify(state.messages)), /飞书联动自检/)
  await p.getByText('底部菜单 · 可选，未收到').waitFor()
  await p.evaluate(() => {
    state.failSend = true
  })
  await probe.click()
  await p.getByText(/自检消息未送达.*99991672/).waitFor()
  await button(p, '复制脱敏诊断').click()
  const report = await p.evaluate(() => state.copied)
  assert.match(report, /99991672/)
  assert.doesNotMatch(report, /cli_fixture|example-fixture|test-code|demo/)
  await p.evaluate(() => {
    state.failSend = false
  })
  await probe.click()
  await p.waitForFunction(() => state.messages.at(-1)?.header?.title?.content === '飞书联动自检')
  await p.evaluate(() => {
    const card = state.messages.at(-1)
    const key = card.body.elements.flatMap((r) => r.columns ?? [])[0].elements[0].behaviors[0].value
      .sm
    state.bot('button', key)
  })
  await p.waitForFunction(() => state.messages.at(-1) === '已收到卡片回调。')
  await p.getByText(/卡片点击 · \d/).waitFor()
  await p.evaluate(() => {
    state.denyReaction = true
    state.bot('text', '联动自检')
  })
  await p.getByText(/表情反馈暂不可用.*99991672/).waitFor()
  await p.evaluate(() => {
    state.denyReaction = false
    state.bot('text', '联动自检')
  })
  await p.getByText(/表情回复 · \d/).waitFor()
  assert.equal(await p.getByText(/表情反馈暂不可用/).count(), 0)
  await p.getByText('卡片回调、文字和表情已验证。').waitFor()
  assert.equal(await p.evaluate(() => state.reactions.at(-1).status), 'done')
  assert.equal(await p.evaluate(() => state.sent.length), 0)
})

test('term-feishu-reconfigure', async (p) => {
  await pair(p, true)
  await button(p, '修改授权').click()
  await p.getByLabel(/回传飞书发起任务/).uncheck()
  assert.equal(await p.getByLabel(/允许在飞书处理提问/).isChecked(), true)
  await p.locator('dialog').getByText('/demo', { exact: true }).click()
  await button(p, '保存授权').click()
  await p.getByText(/开放目录 0 个.*待办已开启.*回复正文已关闭.*提问已开启/).waitFor()
  assert.equal(await p.getByLabel('App Secret').count(), 0)
  assert.deepEqual(await p.evaluate(() => state.settings), {
    projects: [],
    shareTodos: true,
    preview: false,
    allowPrompts: true
  })
  const [old, next] = await p.evaluate(() => state.rotation)
  assert.equal(old, await p.evaluate(() => state.firstLink))
  assert.notEqual(old, next)
  assert.equal(await p.evaluate(() => state.remembered), 2)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'auto')
  await p.evaluate(() => {
    state.oldBot('text', '待办 不可写入')
    state.bot('text', '待办')
  })
  await p.waitForFunction(() => state.messages.length > 0)
  assert.deepEqual(await p.evaluate(() => state.todos), [])
  assert.equal(await p.evaluate(() => state.messages.length), 1)
  await button(p, '修改授权').click()
  await p.getByLabel(/允许查看和修改每日待办/).uncheck()
  await p.getByText(/保存将停止所有项目/).waitFor()
  await button(p, '保存授权').click()
  await p.getByText(/开放目录 0 个.*待办已关闭.*回复正文已关闭.*提问已关闭/).waitFor()
  await p.evaluate(() => state.bot('text', '待办 不应新增'))
  await p.waitForFunction(() => state.messages.length > 0)
  assert.match(JSON.stringify(await p.evaluate(() => state.messages)), /未授权/)
  assert.deepEqual(await p.evaluate(() => state.todos), [])
})

test('term-feishu-reconfigure-write-error', async (p) => {
  await pair(p, true)
  await p.evaluate(() => {
    state.failSave = true
  })
  await button(p, '修改授权').click()
  await p.getByLabel(/允许在飞书处理提问/).uncheck()
  await button(p, '保存授权').click()
  await p.getByText(/自动恢复已关闭/).waitFor()
  assert.equal(await p.evaluate(() => state.settings.allowPrompts), false)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), 'blocked')
  await p.reload()
  await p.waitForFunction(() => state.starts > 0)
  assert.equal(await p.evaluate(() => state.restores || 0), 0)
  await p.locator('[title="选择新建终端或 AI 会话类型"]').click()
  await p.getByText('飞书联动…', { exact: true }).click()
  assert.equal(await button(p, '恢复连接').count(), 0)
  await button(p, '清除旧配置').click()
  await button(p, '确认清除').click()
  await p.waitForFunction(() => state.forgot)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-feishu-connect-v1')), null)
})
