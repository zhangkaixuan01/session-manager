import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true }
})
after(() => vite.close())
const { restoreTabs, isTabDirty } = await vite.ssrLoadModule(
  '/src/renderer/src/components/docWorkspace.ts'
)

const file = (path, unsavedDraft = null) => ({ id: path, path, unsavedDraft })
const drive = 'C:/demo/file.md'
const extended = '\\\\?\\C:\\demo\\FILE.md'

test('distinct drafts for Windows path aliases recover independently across restarts', () => {
  for (const [first, second, draft] of [
    [drive, extended, 'second'],
    ['\\\\server\\share\\file.md', '\\\\?\\UNC\\server\\share\\file.md', '']
  ]) {
    const tabs = restoreTabs({ tabs: [file(first, 'first'), file(second, draft)] }, false)
    assert.deepEqual(tabs.map((t) => t.draftContent), ['first', draft])
    assert.ok(tabs.every((t) => t.path === null && isTabDirty(t) && !t.readOnly))
    assert.notEqual(tabs[0].id, tabs[1].id)
    const saved = tabs.map((t) => ({ id: t.id, path: t.path, unsavedDraft: t.draftContent }))
    const restored = restoreTabs({ tabs: saved }, false)
    assert.deepEqual(restored.map((t) => t.draftContent), ['first', draft])
    assert.ok(restored.every(isTabDirty))
  }
})

test('clean and identical aliases never hide a single draft or its base version', () => {
  const dirty = { ...file(extended, 'edit'), baseVersion: 'v1' }
  for (const tabs of [[file(drive), dirty], [dirty, file(drive)], [dirty, file(drive, 'edit')]]) {
    const restored = restoreTabs({ tabs }, false)
    assert.equal(restored.length, 1)
    assert.equal(restored[0].draftContent, 'edit')
    assert.equal(restored[0].baseVersion, 'v1')
    assert.equal(restored[0].path, extended)
  }
})

test('macOS keeps distinct case-sensitive paths attached', () => {
  const tabs = restoreTabs({ tabs: [file('/demo/a', 'one'), file('/demo/A', 'two')] }, true)
  assert.deepEqual(tabs.map((t) => t.path), ['/demo/a', '/demo/A'])
})
