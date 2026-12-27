import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

const server = await createServer({
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] }
})
const [
  { Launcher },
  { projectLabel, sharedSessionTitle },
  { Controls },
  { publishPaneInfo, forgetPaneInfo },
  { Targets }
] = await Promise.all([
  server.ssrLoadModule('/src/renderer/src/feishu/launch.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/history.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/cards.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/paneInfo.ts'),
  server.ssrLoadModule('/src/renderer/src/feishu/targets.ts')
]).finally(() => server.close())

const a = '/private/team-a/site'
const b = '/private/team-b/site'
const c = '/private/home'
const projects = [a, b, c]
const rows = (card) => card.rows.filter((row) => row.control)
function press(card, label) {
  const controls = card.rows.flatMap((row) => (Array.isArray(row) ? row : row.control || []))
  const control = controls.find((b) => b.label === label)
  assert.ok(control, label + ' missing on ' + card.title)
  return control.action()
}

function fixture() {
  let seq = 0
  function session(projectDir, providerId, title, extra = {}) {
    return {
      projectDir,
      providerId,
      title,
      sessionId: 's' + ++seq,
      sourcePath: 'local-' + seq,
      lastActiveAt: Date.now() - seq * 60_000,
      ...extra
    }
  }
  const allSessions = [
    session(b, 'claude', '文档修复'),
    session(c, 'gemini', '临时记录'),
    session(a, 'codex', '上一轮', { running: true }),
    session(a, 'claude', '讨论 Codex'),
    session(a, 'codex', '隐藏记录', { archived: true }),
    session(a, 'codex', '占用记录', { running: true }),
    session('/secret', 'codex', '未授权'),
    session(a, 'codex', '另外一条'),
    session(a, 'codex', '已移到其他项目')
  ]
  const p = {
    id: 'P',
    status: 'idle',
    cwd: a,
    agentKind: 'codex',
    boundProviderId: 'codex',
    boundSessionId: 'S3',
    incarnation: 2,
    customTitle: '进行中',
    structured: true
  }
  const panes = { P: p, X: { ...p, id: 'X', cwd: '/secret', boundSessionId: 's9' } }
  const state = { current: '空闲', panes, launches: [], routes: [] }
  const data = () => ({
    allSessions,
    workspace: { panes, createPane: (opts) => state.launches.push(opts) },
    providerAvailability: {
      installed: { claude: true, codex: true, gemini: true },
      versions: { codex: '0.180.0' }
    }
  })
  const launcher = new Launcher(
    projects,
    data,
    () => ({}),
    () => ({}),
    (req) => {
      if (req.used) throw Error('已处理')
    },
    (req) => !!req.confirm,
    (pane, req) => state.routes.push({ pane, req }),
    () => ({ number: '#3', state: state.current, canFork: true })
  )
  return { state, launcher, data }
}

test('history shows minimal shared path suffixes, paginates and filters on visible metadata', async () => {
  assert.equal(projectLabel(a, projects), 'team-a/site')
  assert.equal(projectLabel(c, projects), 'home')
  assert.equal(projectLabel('/site', ['/site', b]), '/site')
  assert.equal(projectLabel('D:\\b\\site', ['C:\\b\\site', 'D:\\b\\site']), 'D:/b/site')
  const { launcher } = fixture()
  const history = launcher.history()
  const next = press(history, '下一页')
  assert.equal(rows(history).length, 4)
  assert.equal(rows(next).length, 1)
  const controls = new Controls()
  const view = controls.render(history)
  assert.doesNotMatch(
    JSON.stringify([view, controls.render(next)]),
    /private|secret|local-|未授权|隐藏记录|占用记录|已移到/
  )
  const field = view.card.body.elements.find((el) => el.tag === 'input')
  const result = await controls.click(field.behaviors[0].value.sm, 'team-a CODEX')
  assert.deepEqual(
    rows(result).map((r) => r.title),
    ['#3 进行中', '另外一条']
  )
  assert.match(rows(result)[0].detail, /team-a\/site.*Codex.*已打开.*联动.*空闲.*3m/)
  assert.equal(rows(result.compose.run('Claude Code team-b 文档'))[0].title, '文档修复')
  assert.equal(rows(result.compose.run('Gemini CLI'))[0].title, '临时记录')
  assert.equal(rows(result.compose.run('private')).length, 0)
  assert.equal(rows(press(result, '清除筛选')).length, 4)
})

test('project pins affect both pickers and reset with the connection', () => {
  const { launcher } = fixture()
  let pins = press(launcher.history(), '常用项目')
  pins = press(pins, '置顶')
  assert.equal(rows(press(pins, '返回'))[0].title, '#3 进行中')
  assert.equal(rows(launcher.create())[0].title, '★ team-a/site')
  assert.equal(rows(fixture().launcher.history())[0].title, '文档修复')
  press(pins, '取消置顶')
  assert.equal(rows(launcher.history())[0].title, '文档修复')
})

test('open sessions switch in place and stale state changes never turn checks into submissions', () => {
  const { state, launcher } = fixture()
  const req = { text: '任务' }
  const find = () => launcher.history(req, 0, '进行中')
  const prior = launcher.history(undefined, 0, '上一轮')
  press(prior, '切换')
  assert.deepEqual(state.routes, [{ pane: state.panes.P, req: undefined }])
  assert.equal(state.launches.length, 0)
  for (const [label, status] of [
    ['刷新状态', '运行中'],
    ['接续', '仅查看']
  ]) {
    state.current = status
    const busy = find()
    state.current = '空闲'
    const updated = press(busy, label)
    assert.match(updated.rows[0], /已刷新/)
    assert.equal(rows(updated)[0].control.label, '发送到此')
  }
  req.confirm = true
  const preview = find()
  req.confirm = false
  press(preview, '预览发送')
  assert.equal(state.routes.length, 1)
  const send = find()
  press(send, '发送到此')
  assert.equal(state.routes[1].req, req)
  req.used = true
  assert.throws(() => press(send, '发送到此'), /已处理/)
  state.panes.P = { ...state.panes.P, incarnation: 3 }
  assert.throws(() => press(prior, '切换'), /会话状态/)
})

test('a binding awaiting local review is hidden and cannot be selected by an old card', () => {
  const { state, launcher } = fixture()
  const prior = launcher.history(undefined, 0, '进行中')
  const pane = state.panes.P
  publishPaneInfo(pane, { binding: 'foreign' })
  try {
    assert.equal(rows(launcher.history(undefined, 0, '进行中')).length, 0)
    assert.throws(() => press(prior, '切换'), /会话状态/)
    assert.equal(state.routes.length, 0)
  } finally {
    forgetPaneInfo(pane)
  }
})

test('an old history send cannot target a different turn or a rebound pane', () => {
  const { state, launcher } = fixture()
  const req = { text: '仅本轮' }
  const pane = state.panes.P
  pane.turnSeq = 5
  const old = launcher.history(req, 0, '进行中')
  pane.turnSeq = 6
  const updated = press(old, '发送到此')
  assert.match(updated.rows[0], /新一轮.*未发送/)
  assert.equal(state.routes.length, 0)
  assert.ok(!req.used)
  pane.customTitle = '已改名'
  press(updated, '发送到此')
  assert.equal(state.routes.length, 1)
  assert.equal(state.routes[0].pane.turnSeq, 6)
  assert.equal(state.routes[0].pane.customTitle, '进行中')
  const rebound = launcher.history({ text: '另一条任务' }, 0, '已改名')
  pane.boundSessionId = 's99'
  assert.throws(() => press(rebound, '发送到此'), /会话状态/)
  assert.equal(state.routes.length, 1)
})

test('restore confirmation preserves the exact destination and image label', () => {
  const { state, launcher } = fixture()
  const req = { text: '图片任务', label: '📷 看图', imageId: 'hidden-id', once: true }
  const result = launcher.history(req, 0, '另外一条')
  const confirm = press(result, '恢复')
  assert.doesNotMatch(confirm.title, /并选中/)
  assert.match(JSON.stringify(confirm), /联动窗格.*0\.180\.0.*📷 看图/)
  assert.doesNotMatch(JSON.stringify([result, confirm]), /hidden-id/)
  press(confirm, '确认恢复并发送')
  assert.equal(state.launches.length, 1)
  assert.equal(state.launches[0].boundSessionId, 's8')
  assert.equal(state.launches[0].structured, true)
  const claude = press(launcher.history(undefined, 0, '文档修复'), '恢复')
  assert.match(JSON.stringify(claude), /原生终端.*版本未核验/)
})

test('native image path stays out of labels, filters, restore previews and pane titles after reconnect', () => {
  const { launcher, state, data } = fixture()
  const targets = new Targets({ projects }, data)
  const sessions = data().allSessions
  const path = '/fixture/confidential/sm-feishu-123456789012345678901234.png'
  const prompt = '请查看本机图片「' + path + '」。如果无法读取，请说明原因，不要猜测图片内容。'
  const question = '检查截图的报错'
  const old = prompt + '\n' + question
  const current = question + '\n' + prompt
  assert.equal(sharedSessionTitle(old), question)
  assert.equal(sharedSessionTitle(current), question)
  assert.equal(sharedSessionTitle(current.slice(0, 34)), question)
  assert.equal(sharedSessionTitle(old.slice(0, 29)), '图片任务')
  assert.equal(
    sharedSessionTitle('检查 E:\\Temp\\sm-feishu-123456789012345678901234.jpg'),
    '图片任务'
  )
  assert.equal(sharedSessionTitle('普通标题'), '普通标题')
  assert.equal(sharedSessionTitle('修复 /sm-feishu-tests 构建'), '修复 /sm-feishu-tests 构建')
  assert.equal(sharedSessionTitle('请查看本机图片「相册」'), '请查看本机图片「相册」')
  sessions[0].title = old
  sessions[2].title = current
  const pane = state.panes.P
  pane.customTitle = old
  assert.match(targets.label(pane), /检查截图的报错/)
  assert.doesNotMatch(targets.label(pane), /fixture|confidential|sm-feishu/)
  assert.equal(rows(launcher.history(undefined, 0, 'confidential')).length, 0)
  const found = launcher.history(undefined, 0, '截图')
  assert.deepEqual(
    rows(found).map((r) => r.title),
    [question, '#3 ' + question]
  )
  const confirm = press(found, '恢复')
  assert.doesNotMatch(JSON.stringify([found, confirm]), /fixture|confidential|sm-feishu/)
  press(confirm, '确认恢复')
  assert.equal(state.launches[0].customTitle, question)
  assert.equal(sessions[0].title, old)
})
