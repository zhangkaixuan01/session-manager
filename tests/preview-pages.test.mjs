import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

test('deferred Codex summaries', async (p) => {
  await expandProject(p)
  await p.getByText('待核实的摘要', { exact: true }).waitFor()
  await p.waitForFunction(() => state.finishList)
  assert.deepEqual(await p.evaluate(() => state.passes), [true, false])
  await p.evaluate(() => state.finishList())
  await p.getByText('已核实的末轮', { exact: true }).waitFor()
})

async function setup(p) {
  const refresh = p.getByTitle('刷新会话列表')
  await refresh.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    state.total = 140
    state.pageRequests = []
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'list_sessions' && args.providerId === 'claude') {
        return [
          {
            providerId: 'claude',
            sessionId: 'example',
            sourcePath: '/demo/demo.jsonl',
            title: '分段回看',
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
          hits: { 'claude:example': args.query },
          bySource: { 'claude:example:/demo/demo.jsonl': args.query },
          incomplete: 0,
          limited: false
        }
      }
      if (cmd === 'cancel_preview') state.cancelled = args.requestId
      if (cmd !== 'preview_session') return invoke(cmd, args)
      const { before, after, resume, revision, keyword, latest } = args.page
      state.pageRequests.push(args.page)
      if (revision && revision !== String(state.version))
        throw new Error('对话已更新，请刷新后继续翻阅')
      if (state.pause && before) {
        await new Promise((resolve) => {
          state.resume = resolve
        })
      }
      const total = state.total
      const hits = keyword === '定位词' ? (state.hits ?? [12, 78, 112]) : []
      const target = hits.length ? 120 : 20
      const start =
        after ?? resume ?? Math.max(0, (before ?? (keyword && !latest ? target : total)) - 20)
      const end = Math.min(start + 20, total)
      return {
        page: {
          start,
          end,
          total,
          revision: String(state.version),
          split: false,
          previousMatch: hits.findLast((n) => n < start),
          nextMatch: hits.find((n) => n >= end)
        },
        truncated: start > 0 || end < total,
        messages: Array.from({ length: end - start }, (_, i) => ({
          role: i % 2 ? 'assistant' : 'user',
          text: '第 ' + (start + i + 1) + ' 条' + (hits.includes(start + i) ? ' 定位词' : ''),
          ts: 2
        }))
      }
    }
  })
  await refresh.click()
  const row = p.locator('.sm-session-list').getByText('分段回看', { exact: true })
  await expandProject(p)
  await row.waitFor()
  const view = p.locator('aside .overflow-y-auto:has([data-preview-message])')
  const msg = (n) => view.getByText('第 ' + n + ' 条', { exact: true })
  return { refresh, view, row, msg }
}

test('preview preserves the visible block while scrolling, bounds the DOM and jumps both ways', async (p) => {
  const { row, view, msg } = await setup(p)
  await row.click()
  await msg(140).waitFor()
  await p.getByText('121–140 / 140 条消息').waitFor()
  assert.ok(await view.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2))
  const expected = await view.evaluate((el) => {
    el.scrollTop = 0
    return el.querySelector('[data-history-start]').getBoundingClientRect().top
  })
  await msg(101).waitFor()
  const after = await view
    .locator('[data-history-start="120"]')
    .evaluate((el) => el.getBoundingClientRect().top)
  assert.ok(Math.abs(after - expected) < 2, 'no jump on prepend')
  for (const n of [81, 61, 41]) {
    await view.evaluate((el) => {
      el.scrollTop = 0
    })
    await msg(n).waitFor()
  }
  assert.equal(await view.locator('[data-preview-message]').count(), 60)
  await view.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await msg(120).waitFor()
  assert.equal(await view.locator('[data-preview-message]').count(), 60)
  await p.getByTitle('回到对话顶部').click()
  await msg(1).waitFor()
  assert.equal(await view.evaluate((el) => el.scrollTop), 0)
  await p.getByTitle('滚到最新消息').click()
  await msg(140).waitFor()
  assert.ok(await view.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2))
})

test('preview checks disk on reopen and rejects an older page after an edit', async (p) => {
  const { row, view, msg } = await setup(p)
  await row.click()
  await msg(140).waitFor()
  await p.getByTitle('关闭预览 (Esc)').click()
  await p.evaluate(() => {
    state.total++
  })
  await row.click()
  await msg(141).waitFor()
  await p.evaluate(() => {
    state.version++
    state.total++
  })
  await view.evaluate((el) => {
    el.scrollTop = 0
  })
  await p.getByText(/对话已更新，请刷新后继续翻阅/).waitFor()
  assert.equal(await view.locator('[data-preview-message]').count(), 20)
  await p.locator('aside').getByRole('button', { name: '刷新', exact: true }).click()
  await p.getByText(/122–141 \/ 142 条消息/).waitFor()
  await p.getByTitle('滚到最新消息').click()
  await msg(142).waitFor()
})

test('an obsolete page cannot replace refreshed history and an old search hit opens directly', async (p) => {
  const { row, view, msg, refresh } = await setup(p)
  await row.click()
  await msg(140).waitFor()
  await p.evaluate(() => {
    state.pause = true
  })
  await view.evaluate((el) => {
    el.scrollTop = 0
  })
  await p.waitForFunction(() => state.resume)
  await p.evaluate(() => {
    state.version++
    state.pause = false
  })
  await refresh.click()
  await p.waitForFunction(() => state.pageRequests.length >= 3)
  await p.evaluate(() => state.resume())
  await p.getByText('121–140 / 140 条消息').waitFor()
  assert.equal(await msg(101).count(), 0)
  await p.getByPlaceholder('搜索标题、对话内容或目录…').fill('第 5 条')
  await p.locator('[data-preview-hit]').waitFor()
  assert.equal(await p.locator('[data-preview-hit]').innerText(), '第 5 条')
  await p.getByText('回到最新 ↓').click()
  await msg(140).waitFor()
})

test('preview follows previous and next search hits outside the rendered range', async (p) => {
  const { row } = await setup(p)
  await p.getByPlaceholder('搜索标题、对话内容或目录…').fill('定位词')
  await row.click()
  const hit = p.locator('[data-preview-hit]')
  await hit.filter({ hasText: '第 113 条 定位词' }).waitFor()
  await p.getByTitle('上一个匹配').click()
  await hit.filter({ hasText: '第 79 条 定位词' }).waitFor()
  await p.getByTitle('上一个匹配').click()
  await hit.filter({ hasText: '第 13 条 定位词' }).waitFor()
  await p.getByTitle('下一个匹配').click()
  await hit.filter({ hasText: '第 79 条 定位词' }).waitFor()
  await p.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  )
  assert.equal(await p.locator('[data-history-start]').count(), 1)
})

test('a late fourth page cannot evict the page the reader returned to', async (p) => {
  const { row, view, msg } = await setup(p)
  await row.click()
  await msg(140).waitFor()
  for (const n of [101, 81]) {
    await view.evaluate((el) => { el.scrollTop = 0 })
    await msg(n).waitFor()
  }
  await p.evaluate(() => { state.pause = true })
  await view.evaluate((el) => { el.scrollTop = 0 })
  await p.waitForFunction(() => !!state.resume)
  await view.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await p.evaluate(() => state.resume())
  await p.getByText(/加载更早的消息/).waitFor()
  await msg(140).waitFor()
  assert.equal(await msg(61).count(), 0)
  assert.ok(await view.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2))
})

test('closing the drawer cancels a pending native page read', async (p) => {
  const { row, view, msg } = await setup(p)
  await row.click()
  await msg(140).waitFor()
  await p.evaluate(() => { state.pause = true })
  await view.evaluate((el) => { el.scrollTop = 0 })
  await p.waitForFunction(() => !!state.resume)
  await p.getByTitle('关闭预览 (Esc)').click()
  await p.waitForFunction(() => !!state.cancelled)
  await p.evaluate(() => state.resume())
  assert.equal(await msg(101).count(), 0)
})

test('last search hit never wraps to another hit on the same page', async (p) => {
  const { row, view } = await setup(p)
  await p.evaluate(() => { state.hits = [12, 78, 104, 112] })
  await p.getByPlaceholder('搜索标题、对话内容或目录…').fill('定位词')
  await row.click()
  const hit = view.locator('[data-preview-hit]')
  await hit.filter({ hasText: '第 113 条 定位词' }).waitFor()
  assert.ok(await p.getByTitle('下一个匹配').isDisabled())
  await p.getByTitle('上一个匹配').click()
  await hit.filter({ hasText: '第 105 条 定位词' }).waitFor()
  assert.ok(await p.getByTitle('下一个匹配').isEnabled())
})

test('copy joins split text exactly without adding blank lines or losing indentation', async (p) => {
  const { row, view } = await setup(p)
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    state.parts = ['X'.repeat(256 * 1024 - 6) + 'BEFORE', '  AFTER' + 'y'.repeat(1024)]
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      if (cmd.includes('clipboard')) {
        state.copy = a.text
        return
      }
      if (cmd === 'preview_session') {
        const n = a.page.before === 1 ? 0 : 1
        return {
          page: {
            start: n, end: n + 1, total: 2, revision: 'sample', split: true,
            continuations: n ? [0] : [], continuesAfter: !n
          },
          truncated: true,
          messages: [{ role: 'assistant', text: state.parts[n], ts: 2 }]
        }
      }
      return invoke(cmd, a)
    }
  })
  await row.click()
  await p.getByText(/加载更早的消息/).click()
  await view.locator('[data-preview-message]').nth(1).waitFor()
  await p.getByTitle('复制当前预览为 Markdown').click()
  await p.waitForFunction(() => typeof state.copy === 'string')
  assert.ok(await p.evaluate(() => state.copy.includes(state.parts.join(''))))
})

test('closing during the first preview request cancels it without opening a stale result', async (p) => {
  const { row, msg } = await setup(p)
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'preview_session' && !state.firstRead) {
        state.firstRead = args.requestId
        await new Promise((finish) => { state.finishRead = finish })
      }
      return invoke(cmd, args)
    }
  })
  await row.click()
  await p.waitForFunction(() => !!state.finishRead)
  await p.getByTitle('关闭预览 (Esc)').click()
  await p.waitForFunction(() => state.firstRead && state.cancelled === state.firstRead)
  await row.click()
  await msg(140).waitFor()
  await p.evaluate(() => state.finishRead())
  assert.equal(await msg(140).count(), 1)
})
