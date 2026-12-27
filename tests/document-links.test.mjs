import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractFileLinkCandidates as extract } from '../src/renderer/src/terminal/terminalFileCandidates.ts'

test('quoted terminal paths keep their full names, line numbers and terminal spans', () => {
  const text = '跳转 "docs/My File.md:12" 以及 “D:\\我的 项目\\a.md”:8:2 和 (notes.md#L5)'
  assert.deepEqual(
    extract(text).map(({ pathPart, line, startIdx, endIdx }) => [
      pathPart,
      line,
      text.slice(startIdx, endIdx)
    ]),
    [
      ['docs/My File.md', 12, 'docs/My File.md:12'],
      ['D:\\我的 项目\\a.md', 8, '“D:\\我的 项目\\a.md”:8:2'],
      ['notes.md', 5, 'notes.md#L5']
    ]
  )
  assert.deepEqual(
    extract("'file:///tmp/My%20File.md#L12' \"a.md \" 'My File.md'").map((item) => item.pathPart),
    ['file:///tmp/My%20File.md', 'a.md ', 'My File.md']
  )
  assert.deepEqual(extract('read "missing with spaces.md:10'), [])
  assert.deepEqual(extract('"https://example.com/My File.md" v1.2.3'), [])
  assert.equal(extract('路径：“docs/My File.md:12”')[0].pathPart, 'docs/My File.md')
  assert.equal(extract('file="docs/My File.md":12')[0].line, 12)
})
