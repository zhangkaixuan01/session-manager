// Exercise the production React build. All filesystem, window, update and PTY commands are mocked.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium } from 'playwright'

const os = process.platform === 'win32' ? 'windows' : 'macos'
const modifier = os === 'windows' ? 'Control' : 'Meta'
let browser
before(async () => {
  browser = await chromium.launch({
    channel: process.env.CI ? undefined : 'chrome',
    args: ['--disable-webgl']
  })
})
after(async () => browser?.close())

function scenario(name, run) {
  test(name, async (t) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 880 } })
    t.after(() => page.close())
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.host !== 'workspace.test') return route.abort()
      return route.fulfill({
        path: path.join('dist/web', url.pathname === '/' ? 'index.html' : url.pathname)
      })
    })
    await page.addInitScript(mockDesktop, { name, os })
    await page.goto('https://workspace.test/')
    await run(page, page.locator('textarea.font-mono:visible').first())
    assert.deepEqual(errors, [])
  })
}

function mockDesktop({ name, os }) {
  const file = '/demo/doc.md'
  const tab = { id: file, path: file, unsavedDraft: null }
  const untitled = { id: 'untitled-new', path: null, unsavedDraft: 'B-new' }
  if (['slow', 'unreadable-draft', 'missing'].includes(name)) tab.unsavedDraft = 'local edits'
  if (name === 'empty-draft') tab.unsavedDraft = ''
  let tabs = [tab]
  if (name === 'same-target') tabs = [{ ...tab, unsavedDraft: 'A-local' }, untitled]
  if (name === 'big') tabs = [{ ...untitled, unsavedDraft: '文'.repeat(262145) }]
  if (name === 'new-save') tabs = [untitled]
  if (name === 'new-close')
    tabs = [tab, { ...untitled, id: 'untitled-before', unsavedDraft: 'before' }, untitled]
  localStorage.setItem('sm-doc-drawer-open-v1', 'on')
  if (name === 'update') {
    localStorage.setItem(
      'sm-auto-update-cached-v1',
      JSON.stringify({
        hasUpdate: true,
        latestVersion: '0.10.0',
        installKind: 'macos-dmg'
      })
    )
    localStorage.setItem('sm-auto-update-last-check-v1', String(Date.now()))
  }
  if (!sessionStorage.getItem('initialized')) {
    sessionStorage.setItem('initialized', 'yes')
    localStorage.setItem(
      'sm-doc-workspace-v1',
      JSON.stringify({ tabs, activeTabId: tabs.at(-1).id })
    )
  }
  const state = (window.state = {
    version: sessionStorage.getItem('updated') ? 2 : 1,
    reads: 0,
    writes: [],
    todos: [],
    closed: false,
    workspace: null,
    fail: name === 'no-space' || name === 'update'
  })
  const hold = (key) =>
    new Promise((resolve) => {
      state[key] = resolve
    })
  const callbacks = new Map()
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(fn) {
      const id = callbacks.size + 1
      callbacks.set(id, fn)
      return id
    },
    unregisterCallback() {},
    async invoke(cmd, a) {
      if (cmd === 'plugin:event|listen' && a.event === 'tauri://close-requested') {
        state.close = () => callbacks.get(a.handler)({ event: a.event, id: 1 })
        return 1
      }
      if (cmd === 'plugin:window|destroy') state.closed = true
      if (cmd === 'prepare_update') return { version: '0.10.0' }
      if (cmd === 'apply_update') {
        state.applied = state.workspace
        return { exiting: false }
      }
      if (cmd === 'app_info')
        return {
          version: '0.9.0',
          os,
          homeDir: '/demo',
          installedProviders: { claude: true, codex: true, gemini: true }
        }
      if (cmd === 'list_sessions' || cmd === 'list_project_docs') return []
      if (cmd === 'load_doc_workspace')
        return JSON.parse(sessionStorage.getItem('workspace') || 'null')
      if (cmd === 'save_doc_workspace') {
        if (state.fail) throw Error('no space')
        state.workspace = a.workspace
        sessionStorage.setItem('workspace', JSON.stringify(a.workspace))
        return
      }
      if (cmd === 'load_todos') {
        if (name === 'todo-error' && !state.retry) throw Error('broken JSON')
        if (name === 'todo-slow') await hold('finishLoad')
        return []
      }
      if (cmd === 'save_todos') {
        state.todos.push(a.items)
        if (name === 'todo-race' && a.items.length === 1) await hold('finishSave')
        state.saved = a.items
        return
      }
      if (cmd === 'read_doc_file') {
        state.reads++
        if (['unreadable', 'unreadable-draft', 'empty-draft', 'missing'].includes(name))
          throw Error('read failed')
        if (name === 'slow' || (name === 'reload' && state.reads > 1)) await hold('finishRead')
        return {
          path: file,
          content: 'disk-v' + state.version,
          version: 'v' + state.version,
          lineEnding: 'lf',
          hasBom: false,
          readOnly: name === 'truncated',
          readOnlyReason: name === 'truncated' ? '只读预览' : null,
          mtimeMs: state.version,
          sizeBytes: 7
        }
      }
      if (cmd === 'stat_doc_file')
        return {
          exists: name !== 'missing' && !state.removed && a.path === file,
          mtimeMs: state.version,
          sizeBytes: 7
        }
      if (cmd === 'pick_save_doc_file') return name === 'same-target' ? file : '/demo/new.md'
      if (cmd === 'write_doc_file') {
        state.writes.push(a)
        if (name === 'export-draft' && !a.exportOnly) throw Error('编码后超过 2 MiB')
        if (['save', 'close', 'new-save'].includes(name)) await hold('finishWrite')
        return {
          version: 'v' + ++state.version,
          mtimeMs: state.version,
          exists: true,
          sizeBytes: a.content.length
        }
      }
      if (cmd === 'check_updates') return { hasUpdate: false }
      return null
    }
  }
}

const focusAfterExternalChange = (p) =>
  p.evaluate(() => {
    state.version = 2
    window.dispatchEvent(new Event('focus'))
  })
const flush = (p) => p.evaluate(() => state.close())
const snapshot = (p) => p.evaluate(() => state.workspace.tabs)

for (const name of ['save', 'close', 'new-save'])
  scenario(name, async (p, ed) => {
    await ed.fill('v1')
    if (name === 'close') {
      await ed.press(`${modifier}+w`)
      await p.getByText('保存并关闭', { exact: true }).click()
    } else await ed.press(`${modifier}+s`)
    await p.waitForFunction(() => !!state.finishWrite)
    await ed.fill('v2')
    await p.evaluate(() => state.finishWrite())
    await p.waitForFunction(() => state.workspace?.tabs[0]?.baseVersion === 'v2')
    const [tab] = await snapshot(p)
    assert.equal(tab.unsavedDraft, 'v2')
    assert.equal(await ed.inputValue(), 'v2')
    const [write] = await p.evaluate(() => state.writes)
    assert.equal(write.content, 'v1')
    assert.equal(write.expectedVersion, name === 'new-save' ? null : 'v1')
  })

scenario('new-close', async (p, ed) => {
  await ed.press(`${modifier}+w`)
  await p.getByText('保存并关闭', { exact: true }).click()
  await p.waitForFunction(() => state.workspace?.tabs.length === 2)
  assert.equal(await ed.inputValue(), 'before')
  assert.equal(await p.evaluate(() => state.workspace.activeTabId), 'untitled-before')
})

scenario('truncated', async (p, ed) => {
  await p.getByText('只读预览', { exact: true }).waitFor()
  await p.evaluate(() => {
    state.removed = true
    window.dispatchEvent(new Event('focus'))
  })
  await p.getByText('原文件不存在', { exact: true }).waitFor()
  assert.equal(await p.getByText('重新创建', { exact: true }).count(), 0)
  await ed.press(`${modifier}+s`)
  assert.deepEqual(await p.evaluate(() => state.writes), [])
})

scenario('big', async (p, ed) => {
  await ed.waitFor()
  await flush(p)
  assert.equal((await snapshot(p))[0].unsavedDraft.length, 262145)
  await p.reload()
  await ed.waitFor()
  assert.equal((await ed.inputValue()).length, 262145)
})

for (const [name, draft] of [
  ['unreadable', null],
  ['unreadable-draft', 'local edits'],
  ['empty-draft', '']
])
  scenario(name, async (p, ed) => {
    await ed.waitFor()
    assert.equal(await ed.getAttribute('readonly'), '')
    await ed.press(`${modifier}+s`)
    await flush(p)
    assert.deepEqual(await p.evaluate(() => state.writes), [])
    assert.equal((await snapshot(p))[0].unsavedDraft, draft)
  })

scenario('slow', async (p) => {
  await p.waitForFunction(() => !!state.finishRead)
  await flush(p)
  assert.equal((await snapshot(p))[0].unsavedDraft, 'local edits')
})

scenario('reload', async (p, ed) => {
  await ed.waitFor()
  await focusAfterExternalChange(p)
  await p.waitForFunction(() => !!state.finishRead)
  await ed.fill('keep')
  await p.evaluate(() => state.finishRead())
  await p.getByText('磁盘文件已被外部更新').waitFor()
  assert.equal(await ed.inputValue(), 'keep')
})

scenario('conflict', async (p, ed) => {
  await ed.fill('local')
  await focusAfterExternalChange(p)
  await p.getByText('磁盘文件已被外部更新').waitFor()
  await ed.press(`${modifier}+s`)
  await p.getByText('用草稿覆盖…').click()
  await p.getByText('确认覆盖磁盘文件').waitFor()
  assert.deepEqual(await p.evaluate(() => state.writes), [])
  await p.getByText('确认覆盖磁盘文件').click()
  await p.waitForFunction(() => state.writes.length === 1)
  assert.equal(await p.evaluate(() => state.writes[0].expectedVersion), 'v2')
})

scenario('same-target', async (p, ed) => {
  await ed.press(`${modifier}+s`)
  await p.getByText(/目标文件已在标签/).waitFor()
  await flush(p)
  assert.deepEqual(await p.evaluate(() => state.writes), [])
  assert.deepEqual(
    (await snapshot(p)).map((t) => t.unsavedDraft),
    ['A-local', 'B-new']
  )
})

scenario('no-space', async (p, ed) => {
  await ed.fill('recover me')
  await flush(p)
  await p.getByText(/已取消退出/).waitFor()
  assert.equal(await p.evaluate(() => state.closed), false)
  await p.getByRole('button', { name: '取消', exact: true }).click()
  await p.evaluate(() => {
    state.fail = false
  })
  await flush(p)
  assert.equal(await p.evaluate(() => state.closed), true)
  assert.equal((await snapshot(p))[0].unsavedDraft, 'recover me')
})

scenario('update', async (p, ed) => {
  await ed.fill('draft before update')
  await p
    .getByTitle(/发现新版本 v0.10.0/)
    .first()
    .click()
  await p.getByText('更新并重启', { exact: true }).click()
  await p.getByText('重试一键更新', { exact: true }).waitFor()
  assert.equal(await p.evaluate(() => state.applied), undefined)
  await p.evaluate(() => {
    state.fail = false
  })
  await p.getByText('重试一键更新', { exact: true }).click()
  await p.waitForFunction(() => !!state.applied)
  assert.equal(await p.evaluate(() => state.applied.tabs[0].unsavedDraft), 'draft before update')
})

scenario('todo-error', async (p) => {
  await p.getByText('重试读取待办').waitFor()
  await p.waitForTimeout(400)
  await flush(p)
  assert.deepEqual(await p.evaluate(() => state.todos), [])
  await p.evaluate(() => {
    state.retry = true
  })
  await p.getByText('重试读取待办').click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
})

scenario('todo-slow', async (p) => {
  await p.waitForFunction(() => !!state.finishLoad)
  assert.equal(await p.getByPlaceholder('添加今日待办…').count(), 0)
  await p.evaluate(() => state.finishLoad())
  await p.getByPlaceholder('添加今日待办…').waitFor()
})

scenario('todo-race', async (p, ed) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('one')
  await add.press('Enter')
  await p.waitForFunction(() => !!state.finishSave)
  await add.fill('two')
  await add.press('Enter')
  await p.evaluate(() => {
    void state.close()
  })
  await p.waitForTimeout(360)
  assert.equal(await p.evaluate(() => state.closed), false)
  assert.equal(await p.evaluate(() => state.todos.length), 1)
  await ed.fill('during flush')
  await p.evaluate(() => state.finishSave())
  await p.waitForFunction(() => state.closed)
  assert.equal((await snapshot(p))[0].unsavedDraft, 'during flush')
  assert.deepEqual(await p.evaluate(() => state.saved.map((x) => x.text)), ['one', 'two'])
})

scenario('missing', async (p, ed) => {
  await ed.press(`${modifier}+s`)
  await p.getByText('重新创建', { exact: true }).waitFor()
  assert.deepEqual(await p.evaluate(() => state.writes), [])
  await p.getByText('重新创建', { exact: true }).click()
  await p.waitForFunction(() => state.writes.length === 1)
  const [write] = await p.evaluate(() => state.writes)
  assert.equal(write.expectedVersion, null)
  assert.equal(write.content, 'local edits')
})

scenario('restart-conflict', async (p, ed) => {
  await ed.fill('pending')
  await flush(p)
  await p.evaluate(() => sessionStorage.setItem('updated', 'true'))
  for (let i = 0; i < 2; i++) {
    await p.reload()
    await p.getByText('磁盘文件已被外部更新').waitFor()
    assert.equal(await ed.inputValue(), 'pending')
    await ed.press(`${modifier}+s`)
    await flush(p)
    assert.deepEqual(await p.evaluate(() => state.writes), [])
    assert.equal((await snapshot(p))[0].baseVersion, 'v1')
  }
})

scenario('dialog', async (p, ed) => {
  await ed.fill('draft')
  await p.evaluate(() => {
    state.fail = true
  })
  await flush(p)
  const dialog = p.getByRole('dialog')
  await dialog.waitFor()
  for (const key of ['Tab', 'Tab', 'Shift+Tab', `${modifier}+k`]) {
    await p.keyboard.press(key)
    assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true)
  }
  await p.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await p.evaluate(() => state.closed), false)
  assert.equal(await ed.inputValue(), 'draft')
})

scenario('tab-switch', async (p, ed) => {
  await ed.fill('alpha beta alpha')
  await ed.press(`${modifier}+f`)
  const search = p.getByPlaceholder('查找…', { exact: true })
  await search.fill('beta')
  await p.waitForFunction(() => {
    const input = document.querySelector('textarea.font-mono')
    return input.value.slice(input.selectionStart, input.selectionEnd) === 'beta'
  })
  await search.press('Escape')
  const original = await ed.elementHandle()
  await p.getByTitle('新建或打开文件').click()
  await p.getByText('新建文件', { exact: true }).click()
  await p.waitForFunction(() => document.querySelectorAll('textarea.font-mono').length === 2)
  await ed.fill('second tab')
  await p.getByTitle('/demo/doc.md', { exact: true }).click()
  assert.equal(await ed.evaluate((el, first) => el === first, original), true)
  assert.equal(await ed.inputValue(), 'alpha beta alpha')
  await flush(p)
  assert.deepEqual(
    (await snapshot(p)).map((t) => t.unsavedDraft),
    ['alpha beta alpha', 'second tab']
  )
})

scenario('todo-calendar', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('before')
  await add.press('Enter')
  await p.getByText('before', { exact: true }).dblclick()
  const edit = p.locator('[data-sm-todo-zone] textarea:not([placeholder])')
  await edit.fill('after')
  await edit.press('Enter')
  await p.getByTitle('点击标记完成').click()
  await p.getByTitle('切换查看日期').click()
  await p.getByTitle('上个月').click()
  await p.getByTitle('回到今日').click()
  await p.getByTitle('已完成（点击取消完成）').waitFor()
  await flush(p)
  const [item] = await p.evaluate(() => state.saved)
  assert.equal(item.text, 'after')
  assert.equal(item.completed, true)
  assert.ok(item.completedAt)
})

scenario('todo-inline-exit', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('before')
  await add.press('Enter')
  await p.getByText('before', { exact: true }).dblclick()
  const edit = p.locator('[data-sm-todo-zone] textarea:not([placeholder])')
  await edit.fill('edited without blur')
  assert.ok(await edit.evaluate((el) => el === document.activeElement))
  await flush(p)
  assert.equal(await p.evaluate(() => state.saved[0].text), 'edited without blur')
})
scenario('todo-unsubmitted', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('not submitted')
  await flush(p)
  await p.reload()
  await add.waitFor()
  assert.equal(await add.inputValue(), 'not submitted')
  assert.deepEqual(await p.evaluate(() => state.todos), [])
})
scenario('export-draft', async (p, ed) => {
  await ed.fill('retain these edits')
  await ed.press(modifier + '+s')
  await p.getByText('导出完整副本', { exact: true }).click()
  await p.waitForFunction(() => state.writes.length === 2)
  const [, copy] = await p.evaluate(() => state.writes)
  assert.ok(copy.exportOnly)
  assert.equal(copy.expectedVersion, null)
  assert.equal(copy.path, '/demo/new.md')
  assert.equal(copy.content, 'retain these edits')
  await flush(p)
  assert.equal((await snapshot(p))[0].unsavedDraft, copy.content)
})

scenario('todo-selection', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('original')
  await add.press('Enter')
  // Select as soon as the field appears, before the next animation frame.
  await p.evaluate(() => {
    const observer = new MutationObserver(() => {
      const field = document.querySelector('[data-sm-todo-zone] textarea:not([placeholder])')
      if (!field) return
      observer.disconnect()
      field.focus()
      field.select()
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
  await p.getByText('original', { exact: true }).dblclick()
  await p.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  )
  await p.keyboard.insertText('新内容')
  await flush(p)
  assert.equal(await p.evaluate(() => state.saved[0].text), '新内容')
})
