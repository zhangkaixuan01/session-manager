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
  if (name === 'keyboard-buttons') tabs = [tab, untitled]
  if (name === 'new-save') tabs = [untitled]
  if (name === 'new-close')
    tabs = [tab, { ...untitled, id: 'untitled-before', unsavedDraft: 'before' }, untitled]
  localStorage.setItem('sm-doc-drawer-open-v1', 'on')
  if (name.startsWith('update')) {
    localStorage.setItem(
      'sm-auto-update-cached-v1',
      JSON.stringify({
        hasUpdate: true,
        latestVersion: '1.2.1',
        installKind: 'macos-dmg'
      })
    )
    if (name !== 'update-newer' && !name.startsWith('update-withdrawn'))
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
    revision: 0,
    fail: name === 'no-space' || name === 'update'
  })
  if (name === 'storage-blocked') {
    const get = Storage.prototype.getItem
    Storage.prototype.getItem = function (key) {
      if (!state.readable) throw Error('storage disabled')
      return get.call(this, key)
    }
  }
  if (name === 'recovery-full') {
    localStorage.setItem('sm-terminal-workspace-v1', '{damaged')
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function(key, value) {
      if (key.includes('-damaged-')) throw Error('quota exceeded')
      return set.call(this, key, value)
    }
  }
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
      if (cmd === 'pty_exit_status') return { busy: !!state.busy, revision: state.revision ?? 0 }
      if (cmd === 'pty_begin_exit') {
        if (name === 'update-withdrawn-exit' && !state.resumeExit) await hold('resumeExit')
        if (name === 'close-cancel-revision' && !state.resumeExit) await hold('resumeExit')
        if (state.race) { state.revision = 1; state.busy = true; state.race = false }
        return (a.confirmed || !state.busy) && a.revision === (state.revision ?? 0)
      }
      if (cmd === 'pty_cancel_exit') return ++state.revision
      if (cmd === 'prepare_update') {
        state.downloads = (state.downloads || 0) + 1
        if (name === 'update-withdrawn-download') await hold('resumeDownload')
        return { version: '1.2.1' }
      }
      if (cmd === 'apply_update') {
        state.applyCount = (state.applyCount || 0) + 1
        state.applied = state.workspace
        return { exiting: false }
      }
      if (cmd === 'app_info')
        return {
          workspaceSaved: name === 'missing-layout' || name === 'reset-layout',
          version: '1.1.1',
          trial: name === 'update-trial',
          os,
          homeDir: '/demo',
          installedProviders: { claude: true, codex: true, gemini: true }
        }
      if (cmd === 'pick_directory') return '/demo/changed'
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
        if (name === 'todo-interrupted') return JSON.parse(sessionStorage.getItem('committed') || '[]')
        if (name === 'todo-invalid-cache') {
          const valid = {
            id: 'first',
            createdAt: 1,
            activeDate: '2026-01-01',
            createdDate: '2026-01-01',
            text: '可读取的行',
            completed: false
          }
          if (!state.cache) {
            state.cache = JSON.stringify([valid, { text: '损坏的行' }])
            localStorage.setItem('sm-daily-todos-v1', state.cache)
          }
          return state.duplicate ? [valid, valid] : null
        }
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
      if (cmd === 'check_updates' && (name === 'update-newer' || name.startsWith('update-withdrawn'))) {
        if (!state.dialogReady) await hold('nextVersion')
        if (name.startsWith('update-withdrawn')) return { currentVersion: '1.1.1', hasUpdate: false }
        return { currentVersion: '1.1.1', latestVersion: '1.2.2', hasUpdate: true, notes: '更新说明已刷新' }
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
    .getByTitle(/发现新版本 v1\.2\.1/)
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
  assert.equal(await p.evaluate(() => state.downloads), 1)
})

scenario('todo-midnight', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.waitFor()
  const at = async (y, m, d, h, s) => {
    const time = await p.evaluate((args) => new Date(...args).getTime(), [y, m, d, h, h ? 59 : 0, s])
    await p.clock.setFixedTime(time)
  }
  await at(2026, 11, 31, 23, 58)
  await p.evaluate(() => window.dispatchEvent(new Event('focus')))
  await add.fill('跨年完成')
  await add.press('Enter')
  await at(2027, 0, 1, 0, 4)
  await p.getByTitle('点击标记完成').click()
  await add.fill('跨年新增')
  await add.press('Enter')
  await p.waitForFunction(() => state.saved?.length === 2)
  const [done, later] = await p.evaluate(() => state.saved)
  assert.equal(done.createdDate, '2026-12-31')
  assert.equal(done.completed, true)
  assert.equal(done.activeDate, '2027-01-01')
  assert.equal(later.activeDate, '2027-01-01')

  // Move the clock backwards. Dates with records remain discoverable.
  await at(2026, 11, 31, 23, 58)
  await p.evaluate(() => window.dispatchEvent(new Event('focus')))
  await p.getByText(/有日期晚于今天的记录/).waitFor()
  await p.getByTitle('切换查看日期').click()
  await p.getByTitle('下个月').click()
  assert.ok(await p.getByTitle('2027-01-02').isDisabled())
  await p.getByTitle(/^2027-01-01/).click()
  await p.getByText('跨年新增', { exact: true }).waitFor()
  await p.getByTitle('前一天').click()
  await p.getByText(/有日期晚于今天的记录/).click()
  await p.getByTitle('点击标记完成').click()
  await flush(p)
  const archived = await p.evaluate(() => state.saved)
  assert.equal(archived[0].activeDate, '2027-01-01')
  assert.equal(archived[1].activeDate, '2026-12-31')
})

for (const kind of ['quota', 'composition']) {
  scenario('todo-during-close-' + kind, async (p, ed) => {
    const add = p.getByPlaceholder('添加今日待办…')
    await add.waitFor()
    await p.evaluate((kind) => {
      const invoke = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
        if (cmd === 'save_doc_workspace' && a.workspace.tabs[0]?.unsavedDraft === 'hold')
          await new Promise((resolve) => (state.releaseDoc = resolve))
        return invoke(cmd, a)
      }
      if (kind === 'quota') {
        const setItem = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (key === 'sm-new-todo-draft-v1') throw Error('quota exceeded')
          return setItem.call(this, key, value)
        }
      }
    }, kind)
    await ed.fill('hold')
    await p.evaluate(() => { void state.close() })
    await p.waitForFunction(() => !!state.releaseDoc)
    if (kind === 'quota') await add.fill('未提交的内容')
    else await add.dispatchEvent('compositionstart')
    await p.evaluate(() => state.releaseDoc())
    await p.getByRole('dialog').waitFor()
    assert.equal(await p.evaluate(() => state.closed), false)
  })
}

scenario('todo-invalid-cache', async (p) => {
  await p.getByText(/已暂停迁移/).waitFor()
  await p.getByText(/可读取的行/).waitFor()
  await p.evaluate(() => { state.duplicate = true })
  await p.getByText('重试读取待办').click()
  await p.getByText(/待办编号重复/).waitFor()
  await flush(p)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-daily-todos-v1') === state.cache), true)
  assert.deepEqual(await p.evaluate(() => state.todos), [])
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

scenario('doc-path-whitespace', async (p, ed) => {
  await ed.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      if (cmd === 'pick_doc_files') return ['/demo/doc.md ']
      if (cmd === 'read_doc_file') return { ...await invoke(cmd, a), path: a.path }
      return invoke(cmd, a)
    }
  })
  await p.getByTitle('新建或打开文件').click()
  await p.getByText('打开本地文件…', { exact: true }).click()
  await p.waitForFunction(() => document.querySelectorAll('textarea.font-mono').length === 2)
  assert.equal(await p.getByRole('tab', { name: /doc\.md␠/ }).count(), 1)
  await ed.fill('second file')
  await ed.press(modifier + '+s')
  await p.waitForFunction(() => state.writes.length === 1)
  assert.equal(await p.evaluate(() => state.writes[0].path), '/demo/doc.md ')
  await p.waitForFunction(() => state.workspace?.tabs[1]?.baseVersion === 'v2')
  assert.deepEqual((await snapshot(p)).map((tab) => tab.path), ['/demo/doc.md', '/demo/doc.md '])
})

scenario('doc-preview-keeps-matching-draft', async (p, ed) => {
  await ed.waitFor()
  await p.waitForFunction(() => state.workspace?.tabs[0]?.baseVersion === 'v1')
  await p.evaluate(() => {
    const path = '/demo/doc.md'
    const tab = { id: path, path, baseVersion: 'v1', unsavedDraft: 'disk-v1' }
    sessionStorage.setItem('workspace', JSON.stringify({ tabs: [tab], activeTabId: path }))
  })
  await p.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'interactive') return
      const invoke = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
        const result = await invoke(cmd, a)
        if (cmd === 'read_doc_file') return { ...result, readOnly: true, truncated: true }
        return result
      }
    })
  })
  for (let i = 0; i < 2; i++) {
    await p.reload()
    await p.getByText(/当前显示的是恢复的草稿/).waitFor()
    await p.getByText('另存为…', { exact: true }).waitFor()
    assert.equal(await ed.inputValue(), 'disk-v1')
    await p.waitForFunction(() => state.workspace?.tabs[0]?.unsavedDraft === 'disk-v1')
  }
})

scenario('doc-focus-version', async (p, ed) => {
  await ed.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      const result = await invoke(cmd, a)
      if (cmd === 'stat_doc_file' || cmd === 'read_doc_file') {
        return { ...result, mtimeMs: 1, sizeBytes: state.version > 2 ? 8 : 7,
          version: a.checkVersion && state.version === 2 ? 'v2' : result.version }
      }
      return result
    }
    state.version = 2
    window.dispatchEvent(new Event('focus'))
  })
  await p.waitForFunction(() => document.querySelector('textarea.font-mono').value === 'disk-v2')
  await ed.fill('unsaved')
  await p.evaluate(() => {
    state.version = 3
    window.dispatchEvent(new Event('focus'))
  })
  await p.getByText('磁盘文件已被外部更新').waitFor()
  assert.equal(await ed.inputValue(), 'unsaved')
})

scenario('doc-hover-keyboard', async (p, ed) => {
  await ed.fill('draft')
  await ed.hover()
  const prevented = await p.evaluate((modifier) => {
    const terminal = document.createElement('textarea')
    terminal.className = 'xterm-helper-textarea'
    document.body.append(terminal)
    terminal.focus()
    const handled = ['KeyS', 'KeyN', 'KeyF'].map((code) => !terminal.dispatchEvent(
      new KeyboardEvent('keydown', {
        code, key: code.at(-1).toLowerCase(), bubbles: true, cancelable: true,
        metaKey: modifier === 'Meta', ctrlKey: modifier === 'Control'
      })
    ))
    terminal.remove()
    return handled
  }, modifier)
  assert.deepEqual(prevented, [false, false, false])
  assert.equal(await p.locator('textarea.font-mono').count(), 1)
  assert.equal(await p.getByPlaceholder('查找…', { exact: true }).count(), 0)
  assert.deepEqual(await p.evaluate(() => state.writes), [])
})

scenario('doc-exclusive-indent', async (_p, ed) => {
  await ed.fill('A\nB\nC')
  await ed.evaluate((input) => input.setSelectionRange(0, 2))
  await ed.press('Tab')
  assert.equal(await ed.inputValue(), '  A\nB\nC')
  await ed.press('Shift+Tab')
  assert.equal(await ed.inputValue(), 'A\nB\nC')
  await ed.fill('\nB')
  await ed.evaluate((input) => input.setSelectionRange(0, 1))
  await ed.press('Tab')
  assert.equal(await ed.inputValue(), '  \nB')
})

scenario('doc-older-menu-request', async (p, ed) => {
  await ed.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      if (cmd !== 'list_project_docs') return invoke(cmd, a)
      const older = !state.releaseOlder
      if (older) await new Promise((resolve) => { state.releaseOlder = resolve })
      const relName = older ? 'old.md' : 'new.md'
      return [{ path: a.dir + '/' + relName, relName, sizeBytes: 12 }]
    }
  })
  const open = p.getByTitle('新建或打开文件')
  await open.click()
  await p.waitForFunction(() => !!state.releaseOlder)
  await p.keyboard.press('Escape')
  await open.click()
  await p.getByText('new.md', { exact: true }).waitFor()
  await p.evaluate(() => {
    state.releaseOlder()
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  assert.equal(await p.getByText('new.md', { exact: true }).count(), 1)
  assert.equal(await p.getByText('old.md', { exact: true }).count(), 0)
})

scenario('storage-blocked', async (p) => {
  await p.getByText('本地存储暂不可用').waitFor()
  assert.equal(await p.evaluate(() => state.workspace), null)
  await p.evaluate(() => { state.readable = true })
  await p.getByText('重新读取工作区').click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
})

scenario('recovery-full', async (p) => {
  await p.getByText('从空布局开始', { exact: true }).click()
  await p.getByText('另存原布局副本并从空布局开始').click()
  await p.getByPlaceholder('添加今日待办…').waitFor()
  assert.deepEqual(await p.evaluate(() => state.writes.map(w => [w.content, w.exportOnly])), [['{damaged', true]])
})

scenario('close-new-activity', async (p, editor) => {
  await editor.fill('before close')
  await p.evaluate(() => { state.race = true })
  await flush(p)
  await p.getByText(/终端有新活动/).waitFor()
  assert.equal(await p.evaluate(() => state.closed), false)
  await p.getByRole('button', { name: '取消', exact: true }).click()
  await editor.fill('still here')
})

scenario('missing-layout', async (p) => {
  await p.getByText('暂未读到上次的工作区').waitFor()
  assert.equal(await p.getByTitle(/^新建默认目录/).count(), 0)
  const old = JSON.stringify({ panes: [], layout: null, activePaneId: null, selectedDir: '/old' })
  await p.evaluate((old) => localStorage.setItem('sm-terminal-workspace-v1', old), old)
  await p.getByText('重新读取工作区').click()
  await p.getByTitle(/^新建默认目录：\/old/).waitFor()
})

scenario('reset-layout', async (p) => {
  await p.getByText('从空布局开始', { exact: true }).click()
  await p.getByTitle(/^新建默认目录/).waitFor()
  await p.reload()
  await p.getByTitle(/^新建默认目录/).waitFor()
})

scenario('blank-layout-exit', async (p, editor) => {
  await editor.waitFor()
  const old = JSON.stringify({ panes: [], layout: null, activePaneId: null, selectedDir: '/old' })
  await p.evaluate((old) => localStorage.setItem('sm-terminal-workspace-v1', old), old)
  await flush(p)
  await p.waitForFunction(() => state.closed)
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-terminal-workspace-v1')), old)
})

scenario('layout-changed-elsewhere', async (p, editor) => {
  await editor.waitFor()
  const old = JSON.stringify({ panes: [], layout: null, activePaneId: null, selectedDir: '/old' })
  await p.evaluate((old) => localStorage.setItem('sm-terminal-workspace-v1', old), old)
  await p.getByTitle(/^新建默认目录/).click()
  await p.getByTitle(/^新建默认目录：\/demo\/changed/).waitFor()
  await flush(p)
  await p.getByRole('dialog').getByText(/存储中的布局已变化/).waitFor()
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-terminal-workspace-v1')), old)
})

scenario('close-layout-fails', async (p, editor) => {
  await editor.waitFor()
  await p.evaluate(() => {
    const key = 'sm-terminal-workspace-v1'
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, value) {
      if (k === key) throw Error('layout quota exceeded')
      return set.call(this, k, value)
    }
  })
  await p.getByTitle(/^新建默认目录/).click()
  await p.getByTitle(/^新建默认目录：\/demo\/changed/).waitFor()
  await editor.fill('save independently from layout')
  await flush(p)
  const dialog = p.getByRole('dialog')
  await dialog.getByText(/已取消退出/).waitFor()
  await dialog.getByText(/终端布局保存失败.*layout quota exceeded/).waitFor()
  assert.equal(await p.evaluate(() => state.closed), false)
  assert.equal((await snapshot(p))[0].unsavedDraft, 'save independently from layout')
})

scenario('close-cancel-revision', async (p, editor) => {
  await editor.fill('first save')
  await p.evaluate(() => { void state.close() })
  await p.waitForFunction(() => !!state.resumeExit)
  assert.equal((await snapshot(p))[0].unsavedDraft, 'first save')
  // The final save sees edits made while native exit approval was pending.
  await p.evaluate(() => { state.fail = true })
  await editor.fill('second save')
  await p.evaluate(() => state.resumeExit())
  await p.getByRole('dialog').getByText(/已取消退出/).waitFor()
  assert.deepEqual(await p.evaluate(() => [state.closed, state.revision]), [false, 1])
  await p.getByRole('button', { name: '放弃未保存内容并退出' }).click()
  await p.waitForFunction(() => state.closed || document.body.innerText.includes('终端有新活动'))
  assert.equal(await p.getByText(/终端有新活动/).count(), 0)
  assert.equal(await p.evaluate(() => state.closed), true)
})

scenario('update-race', async (p, editor) => {
  await editor.fill('before update')
  await p.evaluate(() => { state.race = true })
  await p.getByTitle(/发现新版本 v1\.2\.1/).first().click()
  await p.getByText('更新并重启', { exact: true }).click()
  await p.getByText(/终端有新活动/).waitFor()
  assert.equal(await p.evaluate(() => state.applied), undefined)
  const confirm = p.getByText('保存快照并立即重启更新')
  await p.evaluate(() => { state.revision++ })
  await confirm.click()
  await p.getByText(/终端有新活动/).waitFor()
  assert.equal(await p.evaluate(() => state.applied), undefined)
  await confirm.click()
  await p.waitForFunction(() => !!state.applied)
  assert.equal(await p.evaluate(() => state.downloads), 1)
})

scenario('update-newer', async (p) => {
  await p.getByTitle(/发现新版本 v1\.2\.1/).first().click()
  await p.evaluate(() => { state.dialogReady = true; state.nextVersion?.() })
  await p.getByText('更新说明已刷新').waitFor()
  await p.getByRole('dialog').getByText('v1.2.2', { exact: true }).waitFor()
})

scenario('update-withdrawn', async (p) => {
  await p.getByTitle(/发现新版本 v1\.2\.1/).first().click()
  const dialog = p.getByRole('dialog')
  await dialog.getByText('更新并重启', { exact: true }).waitFor()
  await p.evaluate(() => {
    state.dialogReady = true
    state.nextVersion?.()
  })
  await dialog.getByText(/检查结果已更新，当前没有可用的新版本/).waitFor()
  assert.equal(await dialog.getByText('更新并重启', { exact: true }).count(), 0)
  assert.equal(await p.getByTitle(/发现新版本 v1\.2\.1/).count(), 0)
  assert.deepEqual(await p.evaluate(() => [state.downloads, state.applied]), [undefined, undefined])
})

for (const stage of ['download', 'confirm', 'exit']) {
  scenario('update-withdrawn-' + stage, async (p) => {
    await p.getByTitle(/发现新版本 v1\.2\.1/).first().click()
    const dialog = p.getByRole('dialog')
    if (stage === 'confirm') await p.evaluate(() => { state.busy = true })
    await dialog.getByText('更新并重启', { exact: true }).click()
    if (stage === 'download') await p.waitForFunction(() => !!state.resumeDownload)
    if (stage === 'confirm') await dialog.getByText('保存快照并立即重启更新').waitFor()
    if (stage === 'exit') await p.waitForFunction(() => !!state.resumeExit)
    await p.evaluate(() => {
      state.dialogReady = true
      state.nextVersion?.()
    })
    await dialog.getByText(/检查结果已更新，当前没有可用的新版本/).waitFor()
    assert.equal(await dialog.getByText('保存快照并立即重启更新').count(), 0)
    // A late response must not install the withdrawn package, even after
    // dismissing the dialog. A granted exit lock must also be released.
    await p.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await p.evaluate(() => {
      state.busy = false
      state.resumeDownload?.()
      state.resumeExit?.()
    })
    if (stage === 'exit') await p.waitForFunction(() => state.revision === 1)
    await flush(p)
    assert.deepEqual(await p.evaluate(() => [state.downloads, state.applyCount, state.closed]), [1, undefined, true])
  })
}

scenario('update-trial', async (p) => {
  await p.getByTitle(/发现新版本 v1\.2\.1/).first().click()
  await p.getByText(/固定签名试用版/).waitFor()
  assert.equal(await p.getByText('更新并重启', { exact: true }).count(), 0)
})

scenario('doc-tab-final-position', async (p, ed) => {
  await ed.waitFor()
  await p.getByTitle('新建或打开文件').click()
  await p.getByText('新建文件', { exact: true }).click()
  await p.waitForFunction(() => document.querySelectorAll('textarea.font-mono').length === 2)
  const moveFirstToEnd = (release) => p.evaluate((release) => {
    const [first, second] = document.querySelectorAll('[role="tab"][aria-selected]')
    const from = first.getBoundingClientRect()
    const to = second.getBoundingClientRect()
    const fire = (node, type, clientX) => node.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerId: 11, button: 0, clientX, clientY: from.top + 6
    }))
    fire(first, 'pointerdown', from.left + 4)
    fire(window, 'pointermove', release ? from.left + 12 : to.right - 3)
    if (release) fire(window, 'pointerup', to.right - 3)
  }, release)
  const first = p.locator('[role="tab"][aria-selected]').first()
  await moveFirstToEnd(true)
  await first.filter({ hasText: 'untitled' }).waitFor()
  await moveFirstToEnd(false)
  await first.filter({ hasText: 'doc.md' }).waitFor()
  await p.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 11 })))
  await first.filter({ hasText: 'untitled' }).waitFor()
})

scenario('keyboard-buttons', async (p, ed) => {
  await ed.waitFor()
  const inactive = p.locator('[role=tab][aria-selected=false]')
  await inactive.focus()
  await p.keyboard.press('Tab')
  await p.waitForFunction(() => {
    const el = document.activeElement
    return el.title === '关闭标签' && getComputedStyle(el.querySelector('svg')).opacity === '1'
  })
  await p.keyboard.press('Enter')
  await inactive.waitFor({ state: 'detached' })
  assert.equal(await ed.inputValue(), 'B-new')

  const add = p.getByPlaceholder('添加今日待办…')
  await add.fill('键盘测试')
  await add.press('Enter')
  await p.getByTitle('删除此条').waitFor()
  await add.press('Tab')
  await p.waitForFunction(() => {
    const el = document.activeElement
    return el.title === '删除此条' && getComputedStyle(el).opacity === '1'
  })
  await p.keyboard.press('Tab')
  await p.keyboard.press('Space')
  await p.locator('[role=checkbox][aria-checked=true]').waitFor()
})

scenario('todo-interrupted', async (p) => {
  const add = p.getByPlaceholder('添加今日待办…')
  await add.waitFor()
  await p.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      if (cmd === 'save_todos' && a.items.length) await new Promise((resolve) => {
        state.finish = resolve
        sessionStorage.setItem('committed', JSON.stringify(a.items))
      })
      return invoke(cmd, a)
    }
  })
  await add.fill('已写入但未确认')
  await add.press('Enter')
  await p.waitForFunction(() => !!state.finish)
  await add.fill('尚未写入')
  await add.press('Enter')
  await add.fill('下一条草稿')
  const ids = await p.evaluate(() => JSON.parse(localStorage.getItem('sm-pending-todos-v1')).map(t => t.id))
  await p.reload()
  await p.waitForFunction(() => state.saved?.length === 2)
  assert.deepEqual(await p.evaluate(() => state.saved.map(t => t.id)), ids)
  assert.equal(await add.inputValue(), '下一条草稿')
  assert.equal(await p.evaluate(() => localStorage.getItem('sm-pending-todos-v1')), null)
})

scenario('delayed-doc', async (p, ed) => {
  await ed.waitFor()
  await p.evaluate(() => {
    let n = 0
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, a) => {
      if (cmd === 'pick_doc_files') return [++n === 1 ? '/demo/slow.md' : '/demo/fast.md']
      if (cmd === 'read_doc_file') {
        if (a.path.endsWith('slow.md')) await new Promise((r) => { state.slowDone = r })
        return { ...await invoke(cmd, a), path: a.path, content: a.path }
      }
      return invoke(cmd, a)
    }
  })
  const open = async () => {
    await p.getByTitle('新建或打开文件').click()
    await p.getByText('打开本地文件…', { exact: true }).click()
  }
  await open()
  await p.waitForFunction(() => !!state.slowDone)
  await open()
  await p.waitForFunction(() =>
    [...document.querySelectorAll('textarea.font-mono')].some(x => x.value === '/demo/fast.md')
  )
  await ed.fill('fast work')
  await ed.press('End')
  await p.evaluate(() => state.slowDone())
  await p.getByText('slow.md', { exact: true }).first().waitFor()
  await p.keyboard.type('!')
  assert.equal(await ed.inputValue(), 'fast work!')
})
