// Run only on the disposable CI desktop. Use the shipped executable and the
// normal updater handshake. No test-only IPC or startup switches in the app.
import { chromium } from 'playwright'
import { randomUUID } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, mkdirSync, mkdtempSync, existsSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
const win = process.platform === 'win32'
const root = resolve('src-tauri/target/release')
const temp = mkdtempSync(join(tmpdir(), 'sm-native-'))
const token = randomUUID()
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const updates = join(tmpdir(), 'session-manager', 'updates')
mkdirSync(updates, { recursive: true })
const ack = join(updates, 'ready-' + token)
let exe = join(root, 'bundle/macos/Session Manager.app/Contents/MacOS/session-manager')
const env = { ...process.env }
let endpoint
if (win) {
  const dir = join(root, 'bundle/nsis')
  const installer = join(
    dir,
    readdirSync(dir).find((f) => f.endsWith('-setup.exe'))
  )
  const dest = join(temp, 'installed')
  execFileSync(installer, ['/S', '/D=' + dest], {
    timeout: 120_000,
    windowsVerbatimArguments: true
  })
  exe = join(dest, 'session-manager.exe')
  env.WEBVIEW2_USER_DATA_FOLDER = join(temp, 'webview')
  // WebView2 does not reliably expose a DevToolsActivePort file. Pick a free
  // loopback port for this isolated runner before creating the WebView.
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  endpoint = 'http://127.0.0.1:' + port
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=' + port
}
assert.ok(existsSync(exe), exe)
const child = spawn(exe, ['--sm-update=' + token], { env, stdio: 'inherit' })
async function waitFor(check, what, timeout = 45000) {
  const deadline = Date.now() + timeout
  do {
    if (await check()) return
    if (child.exitCode !== null) throw Error('Unexpected exit ' + child.exitCode)
    await sleep(120)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + what)
}
try {
  await waitFor(() => existsSync(ack), 'native WebView startup')
  assert.equal(readFileSync(ack, 'utf8'), version)
  console.log(process.platform, 'native app_info handshake OK', version)
  if (win) {
    await waitFor(async () => {
      try {
        const res = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(2000) })
        return (await res.json()).some((page) => page.url.includes('tauri.localhost'))
      } catch {
        return false
      }
    }, 'WebView2 page')
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 })
    try {
      const page = browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().includes('tauri.localhost'))
      assert.ok(page, 'missing Tauri WebView2')
      page.setDefaultTimeout(12000)
      const field = page.getByPlaceholder('搜索标题、对话内容或目录…')
      await field.fill('中文输入')
      await field.press('Control+k')
      const box = page.getByRole('combobox')
      await box.waitFor()
      await box.press('Shift+Tab')
      await page.keyboard.insertText('切换')
      assert.equal(await box.inputValue(), '切换')
      await box.press('Escape')
      await page.waitForFunction(() => document.activeElement?.value === '中文输入')
      console.log('WebView2: Chinese text, quick switch, Tab, Esc and focus OK')
    } finally {
      await browser.close()
    }
    if (child.exitCode === null) {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', '(Get-Process -Id ' + child.pid + ').CloseMainWindow()'],
        { timeout: 10000 }
      )
      await waitFor(() => child.exitCode !== null, 'native close', 15000)
      assert.equal(child.exitCode, 0)
    }
  }
} finally {
  if (child.exitCode === null) child.kill()
}
