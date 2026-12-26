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
        if (cmd === 'app_info') state.ready = true
        if (cmd === 'app_info')
          return {
            version: '0.9.0',
            os: s.endsWith('-win') ? 'windows' : 'macos',
            homeDir: '/demo',
            installedProviders: { claude: true, codex: true, gemini: true }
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
          ['virtual', 'double-click', 'term-binding', 'pair', 'convert', 'search', 'scan'].includes(
            s
          )
        ) {
          const id = a.providerId
          const empty = { count: 0, first: null }
          if (id !== 'codex' && !(s === 'pair' && id === 'claude'))
            return { sessions: [], issues: empty }
          const rows = Array.from({ length: s === 'virtual' ? 5000 : 1 }, (_, i) => ({
            providerId: id,
            sessionId: i === 0 ? 'abcd' : 'id' + i,
            title: id + '-' + i,
            projectDir: '/demo',
            createdAt: 1,
            lastActiveAt: 10000 - i,
            sourcePath: '/demo/' + id + i,
            archived: false,
            running: false
          }))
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
