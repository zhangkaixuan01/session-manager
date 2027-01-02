import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

async function setupPreview(p) {
  const refresh = p.getByTitle('刷新会话列表')
  await refresh.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'list_sessions' && args.providerId === 'gemini') {
        return [
          {
            providerId: 'gemini',
            sessionId: 'abcd',
            sourcePath: '/demo/gemini.jsonl',
            title: '历史正文',
            projectDir: '/demo',
            createdAt: 1,
            lastActiveAt: 2,
            contentRevision: String(state.version),
            archived: false,
            running: false
          }
        ]
      }
      if (cmd === 'search_session_contents') {
        return {
          hits: { 'gemini:abcd': args.query },
          bySource: { 'gemini:abcd:/demo/gemini.jsonl': args.query },
          incomplete: 0,
          limited: false
        }
      }
      if (cmd === 'preview_session') {
        const version = args.args.contentRevision
        if (version === '2' && !state.resume) {
          await new Promise((resolve) => {
            state.resume = resolve
          })
        }
        const text = (s) => ({ role: 'assistant', text: s, ts: 2 })
        const filler = text('不同段落'.repeat(500))
        return {
          messages: [
            text('目标一 原文'),
            filler,
            text(version === '3' ? '变更' : '目标二'),
            filler,
            text(version === '3' ? '最新 原文' : '目标三 原文'),
            ...(version === '5' ? [filler] : []),
            text('修订版本' + version)
          ]
        }
      }
      return invoke(cmd, args)
    }
  })
  await refresh.click()
  const row = p.locator('.sm-session-list').getByText('历史正文', { exact: true })
  await expandProject(p)
  await row.waitFor()
  const viewport = p.locator('aside .overflow-y-auto:has([data-preview-message])')
  return { row, refresh, viewport }
}

test('Gemini preview keeps the selected hit and manual scroll across a body-only patch', async (p) => {
  const { row, refresh, viewport } = await setupPreview(p)
  const search = p.getByPlaceholder('搜索标题、对话内容或目录…')
  await search.fill('目标')
  await row.click()
  await p.getByText('3 / 3').waitFor()
  await p.getByTitle('上一个匹配').click()
  await p.getByText('2 / 3').waitFor()
  const top = await viewport.evaluate((el) => {
    el.scrollTop -= 150
    return el.scrollTop
  })
  assert.ok(top > 100)
  await p.evaluate(() => {
    state.version = 2
  })
  await refresh.click()
  await p.getByText('正在读取最近对话…').waitFor()
  await p.evaluate(() => state.resume())
  await p.getByText('修订版本2', { exact: true }).waitFor()
  await p.getByText('2 / 3').waitFor()
  assert.equal(await p.locator('[data-preview-hit]').innerText(), '目标二')
  assert.equal(await viewport.evaluate((el) => el.scrollTop), top)

  await p.evaluate(() => {
    state.version = 3
  })
  await refresh.click()
  await p.getByText('修订版本3', { exact: true }).waitFor()
  await p.getByText('1 / 1').waitFor()
  assert.equal(await viewport.evaluate((el) => el.scrollTop), top)
  await search.fill('原文')
  await p.getByText('2 / 2').waitFor()
  assert.equal(await p.locator('[data-preview-hit]').innerText(), '最新 原文')
  assert.ok((await viewport.evaluate((el) => el.scrollTop)) > top)
})

test('Gemini preview follows new text only when reading at the bottom', async (p) => {
  const { row, refresh, viewport } = await setupPreview(p)
  await row.click()
  await p.getByText('修订版本1', { exact: true }).waitFor()
  const distance = () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  assert.ok((await distance()) < 2)
  await viewport.evaluate((el) => {
    el.scrollTop = 320
  })
  await p.evaluate(() => {
    state.version = 4
  })
  await refresh.click()
  await p.getByText('修订版本4', { exact: true }).waitFor()
  assert.equal(await viewport.evaluate((el) => el.scrollTop), 320)
  await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await p.evaluate(() => {
    state.version = 5
  })
  await refresh.click()
  await p.getByText('修订版本5', { exact: true }).waitFor()
  assert.ok((await distance()) < 2)
})
