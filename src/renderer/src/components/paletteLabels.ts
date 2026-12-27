import type { PaletteEntry } from './usePaletteEntries'
import { baseName, cleanDirectory } from '../utils'

type Task = { key: string; path: string; id: string }

// Sort once. The closest alternatives for a distinguishing suffix are its
// two neighbours in reversed order, even for thousands of identical titles.
function suffixes(values: string[], separator: string, min: number) {
  const segments = (value: string) => (separator ? value.split(separator) : Array.from(value))
  const sorted = [...new Set(values)]
    .map((value) => ({ value, parts: segments(value).reverse() }))
    .sort((a, b) => {
      for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
        if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1
      }
      return a.parts.length - b.parts.length
    })
  const result = new Map<string, string>()
  sorted.forEach(({ value, parts }, i) => {
    let length = min
    for (const other of [sorted[i - 1], sorted[i + 1]]) {
      if (!other) continue
      let n = 0
      while (n < parts.length && parts[n] === other.parts[n]) n++
      length = Math.max(length, n + 1)
    }
    result.set(value, parts.slice(0, length).reverse().join(separator))
  })
  return result
}

// Index by the original directory. The shortened label is for display only.
export function directoryLabels(dirs: string[]) {
  const paths = new Map<string, string>()
  for (const dir of dirs) {
    if (dir && !paths.has(dir)) paths.set(dir, cleanDirectory(dir).replaceAll('\\', '/'))
  }
  const labels = suffixes([...paths.values()], '/', 1)
  const result = new Map<string, string>()
  for (const [dir, path] of paths) result.set(dir, labels.get(path) || baseName(dir))
  return result
}

export function paletteLabels(entries: PaletteEntry[]) {
  const groups = new Map<string, Task[]>()
  const labels = new Map<string, string>()
  for (const entry of entries) {
    if (entry.kind === 'command') continue
    const pane = entry.kind === 'pane' ? entry.pane : null
    const session = entry.kind === 'session' ? entry.session : null
    const dir = pane?.cwd || session?.projectDir || '~'
    const title = pane ? pane.customTitle || baseName(dir) : session?.title
    const key = JSON.stringify([pane?.agentKind || session?.providerId, title, baseName(dir)])
    const group = groups.get(key) || []
    group.push({
      key: entry.id,
      path: dir.replaceAll('\\', '/'),
      id: pane?.boundSessionId || session?.sessionId || entry.id
    })
    groups.set(key, group)
  }
  for (const tasks of groups.values()) {
    if (tasks.length < 2) continue
    const paths = suffixes(
      tasks.map((t) => t.path),
      '/',
      1
    )
    const counts = new Map<string, number>()
    for (const task of tasks) counts.set(task.path, (counts.get(task.path) ?? 0) + 1)
    const ids = suffixes(
      tasks.map((t) => t.id),
      '',
      6
    )
    for (const task of tasks) {
      const id = counts.get(task.path)! > 1 ? ' · ' + ids.get(task.id) : ''
      labels.set(task.key, paths.get(task.path) + id)
    }
  }
  return labels
}
