import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, test as runTest } from 'node:test'
const root = path.resolve('dist/web')
const browsers = new Map()
after(async () => {
  for (const browser of browsers.values()) await browser.close()
})

export function projectGroup(page, directory) {
  return page.locator('.sm-session-list button[aria-expanded]').and(
    page.getByTitle(directory, { exact: true })
  )
}

export async function expandProject(page, directory = '/demo') {
  const group = projectGroup(page, directory)
  await group.waitFor()
  assert.equal(await group.getAttribute('aria-expanded'), 'false')
  await group.click()
}

export function test(name, run, { webgl = false } = {}) {
  runTest(name, async (t) => {
    if (!browsers.has(webgl)) {
      browsers.set(webgl, await chromium.launch({
        channel: process.env.CI ? undefined : 'chrome',
        args: webgl ? ['--use-angle=swiftshader'] : ['--disable-webgl']
      }))
    }
    const { page, errors } = await setup(browsers.get(webgl), name)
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
      sizes: {},
      inputs: [],
      detection: [],
      channels: {},
      version: 1,
      previewReads: 0,
      notices: [],
      renames: []
    }
    window.state = state
    if (s.startsWith('term') && !(s === 'term-collapse-reload' && localStorage.getItem('sm-terminal-workspace-v1'))) {
      const two = [
        'term-collision',
        'term-split',
        'term-compact',
        'term-feishu-titles-win',
        'term-palette',
        'term-palette-win'
      ].includes(s)
      const agent = s.startsWith('term-feishu') || s === 'term-copy-claude' ? 'claude'
        : s === 'term-copy-gemini' ? 'gemini' : 'codex'
      const pane = (id) => ({
        id,
        cwd: '/demo',
        launchKind: agent,
        agentKind: agent,
        customTitle: 'pane ' + id,
        ...(two || s === 'term-controls' || s === 'term-copy-unbound'
          ? {}
          : {
              boundProviderId: agent,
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
    if (s === 'term-feishu-empty' || s === 'term-feishu-single' || s === 'term-feishu-launch-send' || s === 'term-feishu-history') {
      localStorage.setItem('sm-terminal-workspace-v1',JSON.stringify({panes:[],layout:null,activePaneId:null,selectedDir:'/demo'}))
    }
    if (s === 'term-many' || s === 'term-collapse-many-win' || s === 'term-feishu-current-pages') {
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
    if (s === 'term-project-grid-win') {
      const leaf = (index) => ({ type: 'leaf', paneId: 'grid-' + index })
      const split = (id, ratio, first, second, direction = 'horizontal') =>
        ({ type: 'split', id, direction, ratio, first, second })
      const top = split('top', 0.58, split('tl', 0.6, leaf(0), leaf(1)), split('tr', 0.45, leaf(2), leaf(3)))
      const bottom = split('bottom', 0.32, leaf(4), split('br', 0.5, leaf(5), leaf(6)))
      const panes = Array.from({ length: 7 }, (_, i) => ({
        id: 'grid-' + i, cwd: 'D:\\work', launchKind: 'codex', agentKind: 'codex',
        customTitle: '任务 ' + (i + 1), fontSize: i === 2 ? 15 : 13.5
      }))
      localStorage.setItem('sm-terminal-workspace-v1', JSON.stringify({
        panes, layout: split('rows', 0.47, top, bottom, 'vertical'),
        activePaneId: 'grid-1', selectedDir: 'D:\\work-b'
      }))
    }
    if (s === 'term-feishu-titles-win') {
      const key = 'sm-terminal-workspace-v1'
      const snapshot = JSON.parse(localStorage.getItem(key))
      state.history = snapshot.panes.map((pane, i) => {
        const title = i ? '移动端导航精简' : '登录回调与过期校验'
        const sourcePath = '/demo/' + pane.id + '.jsonl'
        Object.assign(pane, {
          customTitle: title, boundSessionId: pane.id, boundProviderId: 'claude', boundSourcePath: sourcePath
        })
        return {
          providerId: 'claude', sessionId: pane.id, title, sourcePath, projectDir: '/demo',
          lastActiveAt: Date.now(), running: false, archived: false
        }
      })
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
        if (s.startsWith('term-feishu')) {
          if (cmd === 'feishu_remember') {
            state.remembered = (state.remembered || 0) + 1
            if (s === 'term-feishu-save-fails' && !state.allowRetry) throw Error('写入凭证库失败')
            if (!a.link || Object.keys(a).length !== 1) throw Error('unexpected credential')
            return
          }
          if (cmd === 'feishu_disconnect') {
            if (a.forget) {
              if (state.denyForget) throw Error('删除失败')
              state.forgot = true
            }
            return
          }
          if (cmd === 'feishu_connect' || cmd === 'feishu_restore') {
            state.reactions = []
            state.controls = []
            state.receipt = 0
            state.bot = (kind, text = '', input) => a.onEvent.onmessage({
              kind, text, input, createdAt:state.createdAt ?? Date.now(),
              receipt:kind==='text'||input!==undefined?'ref-'+(++state.receipt):undefined,
              update: kind === 'button' ? 'ticket-ref' : undefined
            })
            state.messages = []
            state.sent = []
            if (cmd === 'feishu_restore') {
              state.restores = (state.restores || 0) + 1
              if (s === 'term-feishu-locked' && !state.unlocked) throw Error('请解锁系统凭证库')
              if (s === 'term-feishu-delayed') {
                await new Promise((resolve) => (state.unlock = resolve))
                state.bot('retry', '等待重连')
              } else {
                // The socket can come online before the restore IPC returns.
                state.bot('online')
              }
              await new Promise((resolve) => setTimeout(resolve, 110))
              return { projects: ['/demo'], shareTodos: false, preview: false }
            }
            state.settings = a.settings
            state.bot('online', 'test-code')
            return
          }
          if (cmd === 'feishu_react') {
            state.reactions.push({receipt:a.receipt,status:a.status})
            if(state.delayReaction && a.status==='working')await new Promise(resolve=>state.resumeReaction=resolve)
            if(state.denyReaction)throw Error('飞书接口错误 99991672')
            return
          }
          if (cmd === 'feishu_send') {
            const outgoing = a.card === null ? a.fallback : a.card
            if (a.updateOnly && a.card?.header.title.content.startsWith('我的会话')) {
              state.refreshedList = {update:a.update, card:a.card}
              return
            }
            if (/^(已回复|本轮已结束|终端报错|需要本机确认)/.test(a.card?.header.title.content ?? a.fallback)) {
              if (state.pauseNotice) await new Promise(resolve => state.releaseNotice = resolve)
              if (state.rejectNotice) {
                state.failedNotice = true
                throw Error('飞书通知发送失败')
              }
            }
            state.delivery = {update:a.update, fallback:a.fallback, updateOnly:a.updateOnly}
            state.messages.push(outgoing)
            return
          }
          if (cmd === 'feishu_input') {
            if(state.failPaste)throw Error('终端拒绝输入')
            state.sent.push(a)
            if(a.text?.message){
              const turn='turn-'+state.sent.length
              const emit=event=>state.channels[a.paneId].onmessage({type:'agent',event})
              emit({kind:'start',remote:true,turn,text:a.text.message})
              state.ask=(id,prompt)=>{
                a.onPrompt.onmessage({id,prompt})
                emit(prompt?{kind:'prompt',id,prompt}:{kind:'resolve',id})
              }
              state.finish=(body,failed=false)=>{
                a.onPrompt.onmessage({result:{body,failed}})
                emit({kind:'end',body,failed})
              }
            }
            if(a.text===null)state.prompt = (id,prompt) => a.onPrompt.onmessage({id,prompt})
            return 'turn-'+state.sent.length
          }
          if(cmd==='agent_local'){
            state.local=a.action
            if(a.action.kind==='send') {
              const emit=event=>state.channels[a.paneId].onmessage({type:'agent',event})
              emit({kind:'start',remote:false,turn:'local',text:a.action.text})
              emit({kind:'end',body:'local-only',failed:false})
            }
            return
          }
          if(cmd==='feishu_control'){
            if(!a.link||a.generation!=='test-pty')throw Error('stale')
            state.controls.push(a)
            if(state.rejectDecision && a.action.kind==='answer')throw Error('stale')
            return
          }
          if (s === 'term-feishu-titles-win') {
            if (cmd === 'resolve_git_branch') return 'feature/mobile-navigation'
            if (cmd === 'load_doc_workspace') return { width: 340, tabs: [] }
            if (cmd === 'list_sessions')
              return { sessions: a.providerId === 'claude' ? state.history : [], issues: { count: 0, first: null } }
          }
          if (cmd === 'list_sessions' && s === 'term-feishu-history') {
            return {sessions:a.providerId==='claude' ? [{providerId:'claude',sessionId:'old-claude',sourcePath:'/demo/old.jsonl',projectDir:'/demo',title:'恢复原记录',lastActiveAt:Date.now(),running:false,archived:false}]:[],issues:{count:0,first:null}}
          }
          if (cmd === 'save_todos') {
            if (state.failWrite) throw Error('disk full')
            state.todos = a.items
            return
          }
          if (cmd === 'pty_detect_session' && a.paneId === state.lastLaunch?.paneId && state.detect)
            return state.detect
          if (cmd === 'pty_spawn' && a.args.agentOnly) {
            state.channels[a.args.paneId] = a.onEvent
            state.lastLaunch = a.args
            return { effectiveCwd: a.args.cwd, remoteGeneration: 'test-pty', shellLabel: 'AI', cwdFallback: false }
          }
        }
        if (cmd === 'app_info') state.scans = (state.scans || 0) + 1
        if (cmd === 'list_sessions' && s === 'deferred Codex summaries' && a.providerId === 'codex') {
          state.passes ??= []
          state.passes.push(a.quick)
          if (!a.quick) await new Promise((resolve) => (state.finishList = resolve))
          return {
            sessions: [{
              providerId: 'codex', sessionId: 'example', sourcePath: '/demo/example.jsonl',
              title: '待核实的摘要', projectDir: '/demo', createdAt: 1, lastActiveAt: 2,
              summary: a.quick ? null : '已核实的末轮', archived: false, running: false
            }],
            pending: a.quick, issues: { count: 0, first: null }
          }
        }
        if (cmd === 'list_sessions' && s === 'late-list' && a.providerId === 'claude') {
          if (!state.resolveList) await new Promise((resolve) => (state.resolveList = resolve))
        }
        if (cmd === 'plugin:event|listen' && a.event === 'notification-activated') {
          state.activate = (paneId) =>
            callbacks.get(a.handler)({ event: a.event, payload: { paneId } })
          return 1
        }
        if (cmd === 'notify_desktop') {
          state.notices.push(a.args)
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
        if (cmd === 'load_doc_workspace' && (s === 'term-compact' || s === 'term-project-grid-win'))
          return { width: 700, tabs: [] }
        if (cmd === 'load_todos' || cmd === 'list_project_docs') return []
        if (cmd === 'cancel_session_search') {
          state.cancelledSearch = a
          return
        }
        if (cmd === 'search_session_contents') {
          if (s === 'cancel-search') {
            state.pendingSearch = a
            return new Promise(resolve => { state.finishSearch = () => resolve({ hits: {} }) })
          }
          state.searches = (state.searches ?? 0) + 1
          if (s === 'history-identity') return { hits: { 'codex:abcd': '同名检索' }, bySource: { 'codex:abcd:/demo/B': '同名检索', 'codex:replaced:/demo/codex0': '同名检索' } }
          return {
            hits: state.hit ? { 'codex:abcd': '库存调整' } : {},
            incomplete: 0,
            limited: false
          }
        }
        if (cmd === 'convert_session') {
          if (s.startsWith('term-copy-')) {
            const args = a.args
            ;(state.copies ??= []).push(args)
            if (s === 'term-copy-slow') await new Promise((resolve) => (state.convert = resolve))
            if (s === 'term-copy-failure') throw Error('源会话已变化')
            return {
              ok: true,
              newSessionId: s === 'term-copy-conflict' ? args.sessionId : 'copy-id',
              newSourcePath: '/demo/copy.jsonl',
              projectDir: '/demo',
              targetProvider: args.targetProvider,
              newTitle: args.title + ' · 副本',
              warnings: []
            }
          }
          if (s === 'stale-conversion') {
            state.conversionArgs = a.args
            if (a.args.contentRevision !== 'updated') throw Error('源会话已变化，请刷新列表并重新选择')
          }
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
            'term-collapse-reload',
            'missing-cli',
            'long-hit',
            'history-identity',
            'stale-conversion',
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
              editableTitle: s === 'rename' && i === 0 ? 'a'.repeat(200) + '  结尾' : undefined,
              projectDir:
                s === 'more'
                  ? i % 2
                    ? '/work/internal/mobile'
                    : '/work/customer/mobile'
                  : '/demo',
              createdAt: 1,
              lastActiveAt: 10000 - i + (id === 'claude' && s === 'late-list' ? 100 : 0),
              // The collapsed owner is bound to this file. Duplicate-ID files
              // with a different path are tested by history-identity.
              sourcePath: s === 'term-collapse-reload' ? '/demo/a.jsonl' : '/demo/' + id + i,
              archived: false,
              running: false
            })
          )
          if (s === 'stale-conversion') {
            rows[0].contentRevision = state.edited ? 'updated' : 'original'
          }
          if (s === 'history-identity') {
            rows[0].contentRevision = state.edited ? 'edited' : 'original'
            rows.push({ ...rows[0], sourcePath: '/demo/B', title: '目标 B' })
          }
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
        if (s === 'history-identity' && cmd === 'export_session') {
          state.exported = a.args
          return new Promise(resolve => { state.finishExport = () => resolve(2) })
        }
        if (s === 'history-identity' && cmd === 'preview_session') {
          const text = a.args.sourcePath + '-' + a.args.contentRevision
          return { messages: [{ role: 'user', text }], warning: '记录不完整' }
        }
        if (s === 'stale-conversion' && cmd === 'preview_session') {
          return { messages: [{ role: 'user', text: 'snapshot-' + a.args.contentRevision }] }
        }
        if (cmd === 'preview_session') {
          state.previewReads++
          if (state.reply) return { messages: state.reply }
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
          if ((s === 'term-fail' && state.starts === 1) || (s === 'term-copy-launch' && state.starts === 2))
            throw Error('spawn failed')
          state.channels[a.args.paneId] = a.onEvent
          return { effectiveCwd: a.args.cwd, shellLabel: 'zsh', cwdFallback: false }
        }
        if (cmd === 'pty_kill') {
          ;(state.kills ??= []).push(a.paneId)
          return
        }
        if (cmd === 'pty_resize') {
          state.sizes[a.paneId] = { cols: a.cols, rows: a.rows }
          return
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
