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
export function test(name, run) {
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
      const two = [
        'term-collision',
        'term-split',
        'term-compact',
        'term-palette',
        'term-palette-win'
      ].includes(s)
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
    if (s === 'term-many') {
      const key = 'sm-terminal-workspace-v1'
      const snapshot = JSON.parse(localStorage.getItem(key))
      const layout = (first, last) =>
        last - first === 1
          ? { type: 'leaf', paneId: 'test-' + first }
          : {
              type: 'split',
              id: 'split-' + first + '-' + last,
              ratio: 0.5,
              direction: 'horizontal',
              first: layout(first, (first + last) / 2),
              second: layout((first + last) / 2, last)
            }
      snapshot.layout = layout(0, 8)
      snapshot.activePaneId = 'test-0'
      snapshot.panes = Array.from({ length: 8 }, (_, i) => ({
        ...snapshot.panes[0],
        id: 'test-' + i,
        customTitle: '同一项任务的第几个窗口 id-' + i,
        boundSessionId: 'session-' + i,
        boundSourcePath: '/demo/' + i
      }))
      localStorage.setItem(key, JSON.stringify(snapshot))
    }
    if (s === 'term-compact') {
      localStorage.setItem('sm-drawer-width-v1', '450')
    }
    if (s.startsWith('term-restore')) {
      const key = 'sm-terminal-workspace-v1'
      localStorage.setItem(key + '-backup', localStorage.getItem(key))
      state.damaged =
        s === 'term-restore' ? '{invalid' : JSON.stringify({ version: 42, panes: [], layout: null })
      localStorage.setItem(key, state.damaged)
    }
    let n = 0
    const callbacks = new Map()
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} }
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (fn) => {
        callbacks.set(++n, fn)
        return n
      },
      unregisterCallback: () => {},
      invoke: async (cmd, a) => {
        if (cmd === 'app_info') state.scans = (state.scans || 0) + 1
        if (cmd === 'list_sessions' && s === 'late-list' && a.providerId === 'claude') {
          if (!state.resolveList) await new Promise((resolve) => (state.resolveList = resolve))
        }
        if (cmd === 'plugin:event|listen' && a.event === 'notification-activated') {
          state.activate = (paneId) =>
            callbacks.get(a.handler)({ event: a.event, payload: { paneId } })
          return 1
        }
        if (cmd === 'notify_desktop') {
          state.notice = a.args
          return
        }
        if (cmd === 'app_info') state.ready = true
        if (cmd === 'app_info')
          return {
            version: '1.0.0',
            os: s.endsWith('-win') ? 'windows' : 'macos',
            homeDir: '/demo',
            installedProviders: {
              claude: true,
              codex: s !== 'missing-cli' || state.scans > 1,
              gemini: true
            }
          }
        if (cmd === 'load_doc_workspace' && s === 'term-compact') return { width: 700, tabs: [] }
        if (cmd === 'load_todos' || cmd === 'list_project_docs') return []
        if (cmd === 'search_session_contents') {
          state.searches = (state.searches ?? 0) + 1
          return {
            hits: state.hit ? { 'codex:abcd': '库存调整' } : {},
            incomplete: 0,
            limited: false
          }
        }
        if (cmd === 'convert_session') {
          if (s === 'term-background') await new Promise((resolve) => (state.convert = resolve))
          state.conversions = (state.conversions ?? 0) + 1
          return {
            ok: true,
            newSessionId: 'copy-id',
            newSourcePath: '/demo/copy',
            targetProvider: 'claude',
            warnings: ['已跳过图像', '部分索引未写入']
          }
        }
        if (
          cmd === 'list_sessions' &&
          [
            'late-list',
            'more',
            'rename',
            'term-background',
            'missing-cli',
            'long-hit',
            'virtual',
            'double-click',
            'term-binding',
            'pair',
            'convert',
            'search',
            'scan'
          ].includes(s)
        ) {
          const id = a.providerId
          const empty = { count: 0, first: null }
          if (id !== 'codex' && !(['pair', 'late-list'].includes(s) && id === 'claude'))
            return { sessions: [], issues: empty }
          const rows = Array.from(
            {
              length:
                s === 'virtual'
                  ? 5000
                  : s === 'more'
                    ? 50
                    : ['late-list', 'rename'].includes(s)
                      ? 3
                      : 1
            },
            (_, i) => ({
              providerId: id,
              sessionId: i === 0 ? 'abcd' : 'id' + i,
              title: s === 'more' ? '发布记录' : (s === 'late-list' ? '任务' : '') + id + '-' + i,
              projectDir:
                s === 'more'
                  ? i % 2
                    ? '/work/internal/mobile'
                    : '/work/customer/mobile'
                  : '/demo',
              createdAt: 1,
              lastActiveAt: 10000 - i + (id === 'claude' && s === 'late-list' ? 100 : 0),
              sourcePath: '/demo/' + id + i,
              archived: false,
              running: false
            })
          )
          const broken = s === 'scan' && !state.recovered
          return {
            sessions: broken && !state.partial ? [] : rows,
            issues: broken ? { count: 1, first: 'demo path unreadable' } : empty
          }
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
          if (s === 'long-hit')
            return {
              messages: [
                { role: 'user', text: '库存**调整**' },
                {
                  role: 'assistant',
                  text:
                    '\x60\x60\x60js\n库存调整\n\x60\x60\x60\n\n' +
                    '内容。'.repeat(3500) +
                    '库存调整'
                }
              ],
              truncated: false
            }
          if (s === 'search')
            return {
              messages: [
                { role: 'user', text: '库存调整示例' },
                ...Array.from({ length: 40 }, (_, i) => ({
                  role: 'assistant',
                  text: 'response ' + i
                }))
              ],
              truncated: false
            }
          if (s === 'pair')
            return {
              messages: [{ role: 'user', text: a.args.providerId + ' preview' }],
              truncated: false
            }
          return {
            messages: [{ role: 'assistant', text: 'text-v' + state.version }],
            truncated: false
          }
        }
        if (cmd === 'pty_spawn') {
          state.starts++
          state.lastLaunch = a.args
          if (s.startsWith('term-late')) {
            await new Promise((resolve) => (state.boot = resolve))
            if (s.endsWith('fail')) throw Error('boot error')
          }
          if (s === 'convert') {
            ;(state.resume ??= []).push(a.args.resumeSessionId)
            if (state.starts === 1) throw Error('launch failed')
          }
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
          if (s === 'rename') {
            if (state.renames.length === 1) await new Promise((resolve) => (state.rename = resolve))
            return { ok: true, warnings: [] }
          }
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
