import assert from 'node:assert/strict'
import { expandProject, test } from './terminal-fixture.mjs'

async function openWorkspace(p, mode = 'paused', provider = 'codex') {
  await p.addInitScript(
    ({ mode, provider }) => {
      // The fixture seeds a layout at document creation. Apply this case before
      // the deferred application module reads it.
      document.addEventListener(
        'readystatechange',
        () => {
          const id = 'linked'
          localStorage.setItem('sm-feishu-connect-v1', mode)
          localStorage.setItem(
            'sm-terminal-workspace-v1',
            JSON.stringify({
              panes: [
                { id, agentKind: provider, launchKind: provider, cwd: '/demo', structured: true }
              ],
              layout: { type: 'leaf', paneId: id },
              activePaneId: id,
              selectedDir: '/demo'
            })
          )
        },
        { once: true }
      )
    },
    { mode, provider }
  )
  await p.reload()
  await p.waitForFunction(() => !!state.channels.linked)
}

const ready = (p) =>
  p.evaluate(() => {
    state.channels.linked.onmessage({
      type: 'agent',
      event: { kind: 'ready', sessionId: '2c16b07a-a9f4-4c1f-b0ca-b22cec3779d7' }
    })
  })

test('term-feishu-workspace-resume-identity-and-draft', async (p) => {
  await openWorkspace(p, 'auto')
  await ready(p)
  const editor = p.getByLabel('联动会话输入')
  await editor.fill('未发出草稿')
  await p.waitForFunction(
    () => JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes[0].boundSessionId
  )
  const snapshot = await p.evaluate(() => localStorage.getItem('sm-terminal-workspace-v1'))
  assert.doesNotMatch(snapshot, /未发出草稿/)
  const [saved] = JSON.parse(snapshot).panes
  assert.equal(saved.boundSessionId, '2c16b07a-a9f4-4c1f-b0ca-b22cec3779d7')
  assert.equal(saved.boundSourcePath, null)
  await p.evaluate(() => {
    state.beforeRestart = state.channels.linked
    state.channels.linked.onmessage({ type: 'exit', code: 1 })
  })
  assert.equal(await p.getByLabel('待恢复的本机草稿').inputValue(), '未发出草稿')
  await p.getByText('重新启动 (Enter)').click()
  await p.waitForFunction(() => state.beforeRestart !== state.channels.linked)
  assert.equal(await p.evaluate(() => state.lastLaunch.resumeSessionId), saved.boundSessionId)
  await ready(p)
  assert.equal(await editor.inputValue(), '未发出草稿')
  assert.equal(await p.evaluate(() => state.local), undefined)
  await editor.press('Enter')
  await p.waitForFunction(() => state.local?.text === '未发出草稿')
  await p.waitForFunction(() => document.querySelector('[aria-label="联动会话输入"]').value === '')
  await p.evaluate(() => {
    state.detect = {
      providerId: 'codex',
      sessionId: state.lastLaunch.resumeSessionId,
      sourcePath: '/demo/attached.jsonl',
      title: null
    }
  })
  await p.waitForFunction(
    () =>
      JSON.parse(localStorage.getItem('sm-terminal-workspace-v1')).panes[0].boundSourcePath ===
      '/demo/attached.jsonl'
  )
})

test('term-feishu-workspace-unverified-draft', async (p) => {
  await openWorkspace(p, 'auto', 'gemini')
  const editor = p.getByLabel('联动会话输入')
  await editor.fill('未确认身份')
  await p.evaluate(() => {
    state.beforeRestart = state.channels.linked
    state.channels.linked.onmessage({ type: 'exit', code: 1 })
  })
  await p.getByText('重新启动 (Enter)').click()
  await p.waitForFunction(() => state.beforeRestart !== state.channels.linked)
  await ready(p)
  assert.equal(await editor.inputValue(), '')
  assert.equal(await p.getByLabel('待恢复的本机草稿').inputValue(), '未确认身份')
  await p.getByRole('button', { name: '丢弃' }).click()
  await p.getByLabel('待恢复的本机草稿').waitFor({ state: 'hidden' })
})

test('term-feishu-workspace-paused', async (p) => {
  await openWorkspace(p, 'paused', 'gemini')
  assert.equal(await p.evaluate(() => state.lastLaunch.structured), false)
  await p.getByText('历史未关联', { exact: true }).waitFor()
  await p.getByTitle('更多终端与会话操作').click()
  await p.getByText('管理会话关联', { exact: true }).waitFor()
  await p.waitForFunction(() => {
    const layout = JSON.parse(localStorage.getItem('sm-terminal-workspace-v1'))
    return layout.version === 1 && layout.panes[0].structured === true
  })
})

async function exposeHistory(p) {
  await p.waitForFunction(() => !!state.channels.a)
  await p.evaluate(() => {
    const api = window.__TAURI_INTERNALS__
    const invoke = api.invoke
    api.invoke = (cmd, a) => {
      if (cmd === 'delete_session') {
        state.deleted = true
        return Promise.resolve({ ok: true })
      }
      if (cmd === 'list_sessions' && a.providerId === 'codex') {
        return Promise.resolve({
          sessions: state.deleted
            ? []
            : [
                {
                  providerId: 'codex',
                  sessionId: 'abcd',
                  sourcePath: '/demo/a.jsonl',
                  title: '测试副本',
                  projectDir: '/demo',
                  lastActiveAt: 1,
                  running: false
                }
              ],
          issues: { count: 0, first: null }
        })
      }
      return invoke(cmd, a)
    }
  })
  await p.getByTitle('刷新会话列表').click()
  await expandProject(p)
  await p.getByText('测试副本', { exact: true }).waitFor()
}

async function removeHistory(p) {
  await p.getByText('测试副本', { exact: true }).click({ button: 'right' })
  await p.getByText('删除', { exact: true }).click()
  await p.getByRole('button', { name: '移入回收站' }).click()
  await p.getByText(/已移入回收站/).waitFor()
}

test('term-workspace-live-owner', async (p) => {
  await exposeHistory(p)
  await p.evaluate(() => state.channels.a.onmessage({ type: 'exit', code: 0 }))
  await p.getByText('重新启动 (Enter)').waitFor()
  await p.getByText('测试副本', { exact: true }).dblclick()
  await p.waitForFunction(() => state.starts === 2)
  // Even if the user clicks the exited copy to read it, keep the live owner.
  await p.locator('[data-pane-card-id=a] .sm-xterm-host').click()
  await p.waitForFunction(() => {
    const layout = JSON.parse(localStorage.getItem('sm-terminal-workspace-v1'))
    return (
      layout.panes.length === 1 &&
      layout.panes[0].id === state.lastLaunch.paneId &&
      layout.layout.paneId === state.lastLaunch.paneId &&
      layout.activePaneId === state.lastLaunch.paneId
    )
  })
})

test('term-workspace-deleted-session', async (p) => {
  await exposeHistory(p)
  await p.getByTitle('关闭窗格').click()
  await removeHistory(p)
  await p.keyboard.press('Meta+Shift+t')
  await p.getByText('没有可恢复的已关闭窗格').waitFor()
  assert.equal(await p.evaluate(() => state.starts), 1)
})

test('term-workspace-deleted-exited-copy', async (p) => {
  await exposeHistory(p)
  await p.evaluate(() => state.channels.a.onmessage({ type: 'exit', code: 0 }))
  await p.getByText('重新启动 (Enter)').waitFor()
  await removeHistory(p)
  await p.getByText('会话已删除，可从系统回收站恢复').waitFor()
  await p.locator('[data-pane-card-id=a] .xterm-helper-textarea').press('Enter')
  await p.waitForFunction(() => {
    const snapshot = JSON.parse(localStorage.getItem('sm-terminal-workspace-v1'))
    return snapshot.panes.length === 0 && snapshot.layout === null
  })
  assert.equal(await p.evaluate(() => state.starts), 1)
})
