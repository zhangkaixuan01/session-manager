import type { DocFilePayload, DocWorkspace } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { baseName } from '../utils'

const LEGACY_KEY = 'sm-doc-workspace-v1'
export const DIRTY_COUNT_KEY = 'sm-doc-dirty-count-v2'

export interface DocTab {
  /** 逻辑唯一标识（文件路径归一化 ID 或 untitled 临时 ID） */
  id: string
  /** 恒定不变的 React DOM key：即使 untitled 按 Ctrl+S 保存落盘重命名也不会卸载 textarea，100% 保留原生 Ctrl+Z 撤销栈 */
  domKey: string
  /** null 表示双击新建、尚未保存到磁盘的 untitled 临时文件 */
  path: string | null
  title: string
  savedContent: string | null
  baseVersion: string | null
  loadFailed?: boolean
  draftContent: string
  mtimeMs: number | null
  sizeBytes: number | null
  lineEnding: string
  hasBom: boolean
  readOnly: boolean
  readOnlyReason: string | null
  externalChanged: boolean
  missingOnDisk: boolean
  loading?: boolean
}

export function normalizeDocId(filePath: string, isMac: boolean): string {
  // The file picker can return a literal trailing space or backslash on macOS.
  if (isMac) return filePath
  return filePath
    .replace(/\//g, '\\')
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
    .toLowerCase()
}

let tabDomSeq = 0
function mintDomKey(): string {
  tabDomSeq += 1
  return `doc-dom-${Date.now()}-${tabDomSeq}`
}

let untitledSeq = 0
export function makeUntitledTab(draftContent = '', fixedId?: string): DocTab {
  untitledSeq += 1
  return {
    id: fixedId ?? `untitled-${Date.now()}-${untitledSeq}`,
    domKey: mintDomKey(),
    path: null,
    title: 'untitled',
    savedContent: '',
    baseVersion: null,
    draftContent,
    mtimeMs: null,
    sizeBytes: null,
    lineEnding: 'lf',
    hasBom: false,
    readOnly: false,
    readOnlyReason: null,
    externalChanged: false,
    missingOnDisk: false
  }
}

export function restoreTabs(initialPersisted: DocWorkspace, isMac: boolean): DocTab[] {
  const savedTabs = Array.isArray(initialPersisted.tabs) ? initialPersisted.tabs : []
  const hydrated: DocTab[] = []
  // 历史快照可能同时记录普通路径和 Windows 扩展路径。先收集草稿，再合并标签。
  const drafts = new Map<string, Set<string>>()
  for (const item of savedTabs) {
    if (item.kind === 'scratch' || item.id === '__scratch__') continue
    if (typeof item.path !== 'string' || item.unsavedDraft == null) continue
    const id = normalizeDocId(item.path, isMac)
    const versions = drafts.get(id) ?? new Set<string>()
    versions.add(item.unsavedDraft)
    drafts.set(id, versions)
  }
  function recoverDraft(text: string, id?: string) {
    const tab = makeUntitledTab(text, id)
    // 清空全文也是一种修改，不能在下次持久化时被当成空白新标签。
    if (text === '') tab.savedContent = null
    hydrated.push(tab)
  }
  const restored = new Set<string>()
  for (const item of savedTabs) {
    if (item.kind === 'scratch' || item.id === '__scratch__') continue
    if (typeof item.path === 'string' && item.path.trim()) {
      const p = item.path
      const id = normalizeDocId(p, isMac)
      const draft = item.unsavedDraft
      const versions = drafts.get(id)
      if (restored.has(id) || (versions && draft == null)) continue
      restored.add(id)
      if (versions && versions.size > 1) {
        // 多份内容冲突时均另存，避免任意一份直接覆盖原文件。
        for (const text of versions) recoverDraft(text)
        continue
      }
      hydrated.push({
        id,
        domKey: mintDomKey(),
        path: p,
        title: baseName(p),
        // 恢复时即使草稿是空字符串，也要标成未保存，直到读到磁盘基线。
        savedContent: draft == null ? '' : null,
        draftContent: draft ?? '',
        baseVersion: item.baseVersion ?? null,
        mtimeMs: null,
        sizeBytes: null,
        lineEnding: 'lf',
        hasBom: false,
        readOnly: true,
        readOnlyReason: null,
        externalChanged: false,
        missingOnDisk: false,
        loading: true
      })
    } else if (item.path === null && typeof item.unsavedDraft === 'string') {
      recoverDraft(
        item.unsavedDraft,
        typeof item.id === 'string' && item.id.startsWith('untitled-') ? item.id : undefined
      )
    }
  }
  return hydrated
}

export function isTabDirty(tab: DocTab) {
  return tab.draftContent !== tab.savedContent
}

export function applyDiskRead(tab: DocTab, file: DocFilePayload, keepDraft: boolean): DocTab {
  // Neither a partial prefix nor lossy UTF-8 is proof of a saved draft.
  const preview = file.readOnly || Boolean(file.truncated)
  const restoring = keepDraft && isTabDirty(tab) && (preview || tab.draftContent !== file.content)
  return {
    ...tab,
    path: file.path,
    title: baseName(file.path),
    savedContent: restoring && preview ? null : file.content,
    draftContent: restoring ? tab.draftContent : file.content,
    baseVersion: restoring ? tab.baseVersion : file.version,
    mtimeMs: file.mtimeMs,
    sizeBytes: file.sizeBytes,
    lineEnding: file.lineEnding,
    hasBom: Boolean(file.hasBom),
    readOnly: preview,
    readOnlyReason: restoring && preview
      ? '磁盘文件只能预览，当前显示的是恢复的草稿。请另存为新文件。'
      : file.readOnlyReason,
    missingOnDisk: false,
    externalChanged: restoring && (preview || tab.baseVersion !== file.version),
    loading: false,
    loadFailed: false
  }
}

export async function loadWorkspace(): Promise<DocWorkspace> {
  const native = isTauriRuntime() ? await api.loadDocWorkspace() : null
  const raw = native == null ? localStorage.getItem(LEGACY_KEY) : null
  const data: DocWorkspace = native ?? (raw ? JSON.parse(raw) : { tabs: [] })
  if (
    !Array.isArray(data?.tabs) ||
    !data.tabs.every(
      (t) =>
        t &&
        (t.kind === 'scratch' ||
          t.id === '__scratch__' ||
          ((t.path === null || (typeof t.path === 'string' && t.path.trim())) &&
            (t.unsavedDraft == null || typeof t.unsavedDraft === 'string')))
    )
  )
    throw new Error('文档工作区格式异常，已保留原内容')
  return data
}

export async function saveWorkspace(workspace: DocWorkspace) {
  if (!isTauriRuntime()) {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(workspace))
    return
  }
  await api.saveDocWorkspace(workspace)
  // 原生快照提交成功才移除旧的浏览器草稿。角标缓存失败不影响磁盘恢复。
  try {
    localStorage.removeItem(LEGACY_KEY)
    localStorage.setItem(
      DIRTY_COUNT_KEY,
      String(workspace.tabs.filter((t) => t.unsavedDraft != null).length)
    )
  } catch {
    // WebView 存储不可用
  }
}
