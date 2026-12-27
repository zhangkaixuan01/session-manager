import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'

// Use the renderer's actual card producers and callback registry. Only the
// workspace and user data are synthetic. No live connection or credentials.
async function samples(t) {
  const server = await createServer({
    configFile: false,
    appType: 'custom',
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }
  })
  const load = (name) => server.ssrLoadModule('/src/renderer/src/feishu/' + name + '.ts')
  const [
    { Controls, button },
    { SessionPicker },
    { TaskCards },
    { TodoCards },
    { Targets },
    { registerTarget, shareProjects },
    { Attachments },
    { PromptInbox },
    { getLocalDateKey, addDailyTodo }
  ] = await Promise.all([
    load('cards'),
    load('sessionPicker'),
    load('taskCards'),
    load('todoCards'),
    load('targets'),
    load('terminal'),
    load('attachments'),
    load('prompts'),
    server.ssrLoadModule('/src/renderer/src/components/todos/todoModel.ts')
  ]).finally(() => server.close())

  const settings = { projects: ['/demo/mobile', '/demo/api'], shareTodos: true, preview: true }
  const panes = [
    ['移动端登录', 'codex', '空闲'],
    ['支付回调', 'claude', '待你回答'],
    ['customer-portal-integration-tests', 'gemini', '运行中'],
    ['会员导出', 'codex', '仅查看'],
    ['报表', 'claude', '仅查看']
  ].map(([customTitle, agentKind, state], i) => ({
    id: 'p' + i,
    customTitle,
    agentKind,
    state,
    cwd: settings.projects[i % 2],
    incarnation: 1,
    status: 'idle',
    launchKind: agentKind
  }))
  shareProjects(new Set(settings.projects))
  const unregister = panes.slice(0, 3).map((pane, i) => {
    const agent = { snapshot: () => ({ phase: i === 2 ? 'working' : 'idle' }) }
    return registerTarget({ pane, activity: { phase: 'running', agent } }, 'fixture-' + pane.id, true)
  })
  try {
    const targets = new Targets(settings, () => ({ workspace: { panes }, allSessions: [] }))
    panes.forEach((p) => targets.number(p))
    targets.select(panes[1])
    const jobs = [
      [panes[1], '确认演示环境的支付权限', 'prompt', '待你回答'],
      [panes[0], '检查重试记录', 'pending', '结果待补发 · 已回复'],
      [panes[2], '核对表单校验', 'working', '执行中'],
      [panes[3], '检查英文版登录页', 'done', '已回复'],
      [panes[4], '合并修复', 'done', '已回复']
    ].map(([pane, title, phase, status], i) => ({
      id: 'T' + (21 - i),
      pane,
      title,
      phase,
      status,
      sent: new Date(2026, 1, 1, 10, 25 - i).getTime(),
      canRetry: phase === 'pending',
      canRead: phase === 'pending' || phase === 'done'
    }))
    const date = getLocalDateKey()
    const items = [...jobs.map((job) => job.title), '复核测试用例'].reduce(
      (rows, text, i) => addDailyTodo(rows, text, date, i + 1),
      []
    )
    items.at(-1).completed = true
    const noop = () => {}
    const todos = new TodoCards(() => ({ read: () => items }), noop)
    todos.dispatched(items[0], targets.label(panes[1]), () => true, jobs[0].id)
    const replies = { list: () => jobs, awaiting: (pane) => pane === panes[1] }
    const tasks = new TaskCards(replies, targets, todos, true, () => '')
    const picker = new SessionPicker(settings, targets, replies, tasks, {}, {
      validate: noop,
      needsPreview: () => false,
      state: (p) => p.state,
      canFork: () => true,
      unlink: noop,
      cancel: () => button('取消', noop),
      saveOption: () => []
    })
    const imageExpiresAt = Date.now() + 15 * 60_000
    const image = new Attachments('fixture').compose(
      { text: '', imageId: 'sample', imageExpiresAt },
      targets.label(panes[1]),
      noop,
      noop
    )
    assert.equal(image.imageExpiresAt, imageExpiresAt)
    globalThis.window = { __TAURI_INTERNALS__: { transformCallback: () => 1 } }
    const inbox = new PromptInbox({}, () => true, noop)
    inbox.start('fixture')
    inbox.channel.onmessage({
      id: 'confirm',
      prompt: {
        kind: 'permission',
        tool: 'Bash',
        cwd: panes[1].cwd,
        details: 'pnpm test payment-callback'
      }
    })
    const permission = inbox.next(() => targets.identity(panes[1])).card
    const controls = new Controls()
    const select = picker.list({ text: '复核导出结果' })
    return [picker.list(), tasks.list(), todos.list(), image, permission, select].map((view) => {
      // Render after part of the attachment lifetime has already elapsed.
      const clock = view === image && t.mock.method(Date, 'now', () => imageExpiresAt - 813_000)
      const { card, fallback } = controls.render(view)
      if (clock) {
        clock.mock.restore()
        const time = new Date(imageExpiresAt).toLocaleTimeString('zh-CN', { hour12: false })
        const deadline = `有效至 ${time} · 发出时剩余 813 秒`
        assert.ok(card.body.elements.some((row) => row.text?.content === deadline))
        assert.ok(fallback.includes(deadline))
      }
      assert.equal(card.schema, '2.0')
      return {
        card,
        sensitive: view.sensitive,
        buttons: view.rows.flatMap((r) => (Array.isArray(r) ? r : r.control ?? [])).length
      }
    })
  } finally {
    delete globalThis.window
    unregister.forEach((fn) => fn())
    shareProjects(new Set())
  }
}

// Approximate the mobile chat gutter, column widths, text sizes and spacing.
// This is a geometry check on the generated schema, not the Feishu client.
const shell = `<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}
:root{color-scheme:light dark;--blue:light-dark(#1456ed,#8cbaff);--edge:light-dark(#dadde2,#42464d)}
body{margin:12px 10px 12px 46px;font:15px/1.45 system-ui,sans-serif;overflow-wrap:anywhere;
  color:light-dark(#202328,#eef0f2);background:light-dark(#f6f7f9,#15161a);-webkit-text-size-adjust:none}
article{position:relative;margin-bottom:18px;border:1px solid var(--edge);border-radius:8px;
  background:light-dark(white,#212328)}
article::before{content:'SM';position:absolute;left:-39px;top:0;width:30px;border-radius:50%;
  background:#5268ea;color:white;font:600 11px/30px system-ui;text-align:center}
header{display:flex;align-items:baseline;gap:6px;font-weight:600;color:var(--blue);background:light-dark(#eaf0fe,#243256);
  border-radius:8px 8px 0 0}
header svg{flex:none;width:20px;height:18px;align-self:flex-start;margin-top:.1em;
  stroke:currentColor;fill:none;stroke-width:1.9;stroke-linejoin:round;stroke-linecap:round}
header .notation{white-space:nowrap}
header.orange{background:light-dark(#fff0df,#513022);color:light-dark(#ae4d00,#fdad62)}
header.turquoise{background:light-dark(#ddf5f3,#113e40);color:light-dark(#00776d,#53e0d6)}
header.green,.green-50{background:light-dark(#e7f6e4,#20372b)}
header.green,.green{color:light-dark(#237b16,#74d078)}
.heading-4{font-size:1.06em;font-weight:600}
section,.column,.column_set{display:flex;flex-direction:column;min-width:0}
.column_set{flex-direction:row;align-items:center}
div{white-space:pre-wrap}
.notation{font-size:.86em;color:light-dark(#626870,#b3b8c0);font-weight:400}
hr{margin:1px 0;border:0;border-top:1px solid var(--edge)}
input,button{color:inherit;min-height:32px;font:inherit;font-size:.88em;border:1px solid var(--edge);
  border-radius:6px;padding:4px 8px;background:transparent;white-space:nowrap}
.primary_filled{color:white;background:#1456ed;border-color:#1456ed}
button{line-height:1.2;height:32px}button.large{height:40px}
</style><body></body>`

function render(samples) {
  function node(tag, parent, text = '') {
    const el = document.createElement(tag)
    el.textContent = text
    return parent.appendChild(el)
  }
  function group(parent, spec) {
    const gap = { extra_small: 2, small: 4, medium: 8, large: 12 }
    const spacing = spec.horizontal_spacing ?? spec.vertical_spacing
    parent.style.gap = spacing in gap ? gap[spacing] + 'px' : spacing
    for (const item of spec.elements ?? spec.columns) {
      if (item.tag === 'column_set' || item.tag === 'column') {
        const el = node('div', parent)
        el.className = [item.tag, item.background_style].filter(Boolean).join(' ')
        if (item.padding) el.style.padding = item.padding
        if (item.width === 'weighted') el.style.flex = item.weight + ' 1 0%'
        if (item.width === 'auto') el.style.flex = 'none'
        group(el, item)
      } else if (item.tag === 'button') {
        const el = node('button', parent, item.text.content)
        el.className = item.type + ' ' + item.size
        if (!item.behaviors[0].value.sm) throw Error('Missing callback')
      } else if (item.tag === 'input') node('input', parent).placeholder = item.placeholder.content
      else if (item.tag === 'div') {
        const el = node('div', parent, item.text.content)
        el.className = [item.text.text_size, item.text.text_color].filter(Boolean).join(' ')
      } else if (item.tag === 'hr') node('hr', parent)
      else throw Error('Unsupported card element ' + item.tag)
    }
  }
  // Stand-ins for standard icons occupy the same header slot in each theme.
  const icons = {
    warning_outlined: 'M12 3L2 20H22Z M12 9V13 M12 16V16.2',
    chat_outlined: 'M6 4H18Q21 4 21 7V15Q21 18 18 18H10L5 21V18Q3 18 3 15V7Q3 4 6 4 M8 10H16',
    bell_outlined: 'M5 12V9A7 7 0 0 1 19 9V12L21 17H3Z M9 20Q12 24 15 20',
    done_outlined: 'M4 12L10 18L20 6',
    time_outlined: 'M12 3A9 9 0 1 0 12 21A9 9 0 1 0 12 3 M12 7V12L16 14'
  }
  for (const { card, buttons, sensitive } of samples) {
    const article = node('article', document.body)
    const header = node('header', article)
    header.style.padding = card.header.padding
    header.className = card.header.template
    if (card.header.icon) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('viewBox', '0 0 24 24')
      const path = document.createElementNS(svg.namespaceURI, 'path')
      path.setAttribute('d', icons[card.header.icon.token] ?? '')
      svg.appendChild(path)
      header.appendChild(svg)
    }
    const title = node('div', header, card.header.title.content)
    if (card.header.subtitle) node('div', title, card.header.subtitle.content).className = 'notation'
    const body = node('section', article)
    body.style.padding = card.body.padding
    group(body, card.body)
    if (!buttons || article.querySelectorAll('button').length !== buttons)
      throw Error('Missing controls')
    if (sensitive && article.querySelector('.primary_filled')) throw Error('Preselected permission')
  }
}

test('Feishu card geometry on narrow mobile chat layouts', async (t) => {
  const views = await samples(t)
  const browser = await chromium.launch({ channel: process.env.CI ? undefined : 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ isMobile: true, hasTouch: true })
  await page.route('**/*', (r) => r.abort())
  await page.setContent(shell)
  await page.evaluate(render, views)
  const errors = {}
  for (const width of [320, 375, 430]) {
    await page.setViewportSize({ width, height: 800 })
    for (const font of [15, 19]) {
      await page.evaluate((px) => (document.body.style.fontSize = px + 'px'), font)
      for (const colorScheme of ['light', 'dark']) {
        const name = [width, font, colorScheme].join('-')
        await page.emulateMedia({ colorScheme })
        const problems = await page.evaluate((width) => {
          const failures = []
          if (innerWidth !== width || document.documentElement.scrollWidth > width)
            failures.push('Horizontal scroll in chat')
          for (const el of document.querySelectorAll('article, header, section, div, button, input')) {
            const box = el.getBoundingClientRect()
            const badSize = el.matches('button,input') &&
              (box.width < 32 || box.height < 32 || el.scrollHeight > el.clientHeight + 1)
            if (badSize || box.right > innerWidth || el.scrollWidth > el.clientWidth + 1)
              failures.push(el.tagName + ' ' + el.textContent.slice(0, 24))
          }
          return failures
        }, width)
        if (problems.length) errors[name] = problems
        const dir = process.env.SM_MOBILE_PREVIEW_DIR
        if (dir) {
          if (colorScheme === 'light') {
            const heights = await page
              .locator('article')
              .evaluateAll((rows) => rows.map((r) => r.offsetHeight))
            t.diagnostic(name + ' · card heights in px · ' + heights.join(', '))
          }
          await page.screenshot({ path: join(dir, name + '.png'), fullPage: true })
        }
      }
    }
  }
  assert.deepEqual(errors, {})
})
