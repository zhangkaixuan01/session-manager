import { historyKey, sessionKey, providerShortLabel } from '../utils'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, type QueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { ProviderAvailability, SessionMeta, TerminalPaneModel, AppInfo } from '@shared/types'
import { api, isTauriRuntime } from '../api'
import { collectLeafIds } from '../terminal/splitTree'
import type { TerminalWorkspace } from '../terminal/useTerminalWorkspace'
import type { ProviderFilter } from '../components/SessionDrawer'
import type { PushToast } from '../components/Toast'

const PINNED_SESSIONS_KEY = 'sm-pinned-sessions-v1'

function loadPinnedKeys(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PINNED_SESSIONS_KEY) ?? '[]')
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // ignore corrupt cache
  }
  return new Set()
}

export function useSessionList({
  previewing,
  setPreviewing,
  push,
  queryClient,
  appInfoQuery,
  workspace
}: {
  previewing: SessionMeta | null
  setPreviewing: React.Dispatch<React.SetStateAction<SessionMeta | null>>
  push: PushToast
  queryClient: QueryClient
  appInfoQuery: UseQueryResult<AppInfo>
  workspace: TerminalWorkspace
}) {
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')

  const [pinnedKeys, setPinnedKeys] = useState<Set<string>>(() => loadPinnedKeys())

  const [visible, setVisible] = useState<SessionMeta[]>([])

  // 并行轮询三大引擎本地会话列表（窗口在后台挂机时暂停高频扫描以实现 0 CPU 占用）
  const claudeQuery = useQuery({
    queryKey: ['sessions', 'claude'],
    queryFn: () => api.listSessions('claude', !queryClient.getQueryData(['sessions', 'claude'])),
    refetchInterval: (query) => query.state.data?.pending ? 150 : 10_000,
    refetchIntervalInBackground: false
  })
  const codexQuery = useQuery({
    queryKey: ['sessions', 'codex'],
    queryFn: () => api.listSessions('codex', !queryClient.getQueryData(['sessions', 'codex'])),
    refetchInterval: (query) => query.state.data?.pending ? 150 : 15_000,
    refetchIntervalInBackground: false
  })
  const geminiQuery = useQuery({
    queryKey: ['sessions', 'gemini'],
    queryFn: () => api.listSessions('gemini'),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })

  // 搜索框输入 >=2 个字符时，220ms 防抖触发 Rust 后端流式全文检索对话正文
  useEffect(() => {
    const trimmed = keyword.trim()
    if (trimmed.length < 2) {
      setDebouncedKeyword('')
      return
    }
    const timer = setTimeout(() => setDebouncedKeyword(trimmed), 220)
    return () => clearTimeout(timer)
  }, [keyword])

  const contentSearchQuery = useQuery({
    queryKey: ['session-content-search', 'sidebar', providerFilter, debouncedKeyword],
    queryFn: ({ signal }) =>
      api.searchSessionContents(debouncedKeyword, 'sidebar', providerFilter, signal),
    enabled: debouncedKeyword.length >= 2,
    retry: false,
    staleTime: 0,
    gcTime: 30_000
  })

  const claudeSessions = useMemo(() => claudeQuery.data?.sessions ?? [], [claudeQuery.data])
  const codexSessions = useMemo(() => codexQuery.data?.sessions ?? [], [codexQuery.data])
  const geminiSessions = useMemo(() => geminiQuery.data?.sessions ?? [], [geminiQuery.data])

  useEffect(() => {
    if (!previewing) return
    const query =
      previewing.providerId === 'claude'
        ? claudeQuery
        : previewing.providerId === 'codex'
          ? codexQuery
          : geminiQuery
    if (!query.isSuccess || query.isFetching) return
    const current = query.data.sessions.find(
      (s) => s.sourcePath === previewing.sourcePath && sessionKey(s) === sessionKey(previewing)
    )
    if (!current && query.data.issues.count) return
    if (current === previewing) return
    setPreviewing(current ?? null)
    if (!current) push('info', '会话已从列表移除')
  }, [previewing, claudeQuery, codexQuery, geminiQuery, push])

  const allSessions = useMemo(() => {
    const merged = [...claudeSessions, ...codexSessions, ...geminiSessions]
    const bound = workspace.boundSessionIds
    return merged.sort((a, b) => {
      const aLive = a.running || bound.has(sessionKey(a))
      const bLive = b.running || bound.has(sessionKey(b))
      if (aLive !== bLive) return bLive ? 1 : -1
      const aPinned = pinnedKeys.has(sessionKey(a))
      const bPinned = pinnedKeys.has(sessionKey(b))
      if (aPinned !== bPinned) return bPinned ? 1 : -1
      const ta = a.lastActiveAt ?? a.createdAt ?? 0
      const tb = b.lastActiveAt ?? b.createdAt ?? 0
      return tb - ta
    })
  }, [claudeSessions, codexSessions, geminiSessions, workspace.boundSessionIds, pinnedKeys])

  const togglePinned = useCallback((s: SessionMeta) => {
    setPinnedKeys((prev) => {
      const next = new Set(prev)
      const key = sessionKey(s)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      try {
        localStorage.setItem(PINNED_SESSIONS_KEY, JSON.stringify([...next]))
      } catch {
        // ignore storage quota errors
      }
      return next
    })
  }, [])

  const counts = useMemo(
    () => ({
      all: claudeSessions.length + codexSessions.length + geminiSessions.length,
      claude: claudeSessions.length,
      codex: codexSessions.length,
      gemini: geminiSessions.length
    }),
    [claudeSessions.length, codexSessions.length, geminiSessions.length]
  )

  const openPaneList = useMemo(
    () =>
      collectLeafIds(workspace.layout)
        .map((id) => workspace.panes[id])
        .filter((p): p is TerminalPaneModel => Boolean(p)),
    [workspace.layout, workspace.panes]
  )

  // 三引擎全对称自适应可见度：已安装可执行文件 OR 本地有历史会话 OR 当前已开窗格绑定
  const cachedInstalled = useMemo(() => {
    try {
      const raw = localStorage.getItem('sm-installed-providers-v1')
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<ProviderAvailability['installed']>
      if (
        typeof parsed.claude === 'boolean' &&
        typeof parsed.codex === 'boolean' &&
        typeof parsed.gemini === 'boolean'
      ) {
        return { claude: parsed.claude, codex: parsed.codex, gemini: parsed.gemini }
      }
    } catch {
      // ignore corrupt cache
    }
    return null
  }, [])

  useEffect(() => {
    const detected = appInfoQuery.data?.installedProviders
    if (!detected) return
    try {
      localStorage.setItem('sm-installed-providers-v1', JSON.stringify(detected))
    } catch {
      // ignore storage quota errors
    }
  }, [appInfoQuery.data?.installedProviders])

  const providerAvailability = useMemo<ProviderAvailability>(() => {
    const detected = appInfoQuery.data?.installedProviders ?? cachedInstalled
    const installed = detected ?? {
      claude: !isTauriRuntime() || counts.claude > 0,
      codex: !isTauriRuntime() || counts.codex > 0,
      gemini: counts.gemini > 0
    }
    const openUses = { claude: false, codex: false, gemini: false }
    for (const p of openPaneList) {
      if (p.agentKind !== 'shell') openUses[p.agentKind] = true
      if (p.boundProviderId) openUses[p.boundProviderId] = true
    }
    return {
      installed,
      versions: appInfoQuery.data?.installedVersions,
      visible: {
        claude: installed.claude || counts.claude > 0 || openUses.claude,
        codex: installed.codex || counts.codex > 0 || openUses.codex,
        gemini: installed.gemini || counts.gemini > 0 || openUses.gemini
      },
      detecting: isTauriRuntime() && appInfoQuery.isLoading && !detected
    }
  }, [
    appInfoQuery.data?.installedProviders,
    appInfoQuery.data?.installedVersions,
    appInfoQuery.isLoading,
    cachedInstalled,
    counts,
    openPaneList
  ])

  useEffect(() => {
    if (providerFilter !== 'all' && !providerAvailability.visible[providerFilter]) {
      setProviderFilter('all')
    }
  }, [providerFilter, providerAvailability.visible])

  const refreshContents = useCallback(
    (changed?: Set<string>) => {
      const key = {
        queryKey: ['session-content-search'],
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          !changed ||
          queryKey[1] === 'palette' ||
          queryKey[2] === 'all' ||
          changed.has(String(queryKey[2]))
      }
      void queryClient.cancelQueries(key).then(() => queryClient.invalidateQueries(key))
    },
    [queryClient]
  )

  // Polls can reorder sessions or update their running state without changing any text.
  const previousLists = useRef([claudeSessions, codexSessions, geminiSessions])
  useEffect(() => {
    const next = [claudeSessions, codexSessions, geminiSessions]
    const changed = new Set<string>()
    next.forEach((rows, index) => {
      const before = previousLists.current[index]
      if (rows === before) return
      const provider = (rows[0] ?? before[0])?.providerId
      if (!provider) return
      const versions = new Map(
        before.map((s) => [historyKey(s), s.contentRevision ?? s.lastActiveAt])
      )
      if (
        rows.length !== before.length ||
        rows.some((s) => {
          const key = historyKey(s)
          return !versions.has(key) || versions.get(key) !== (s.contentRevision ?? s.lastActiveAt)
        })
      )
        changed.add(provider)
    })
    if (changed.size) refreshContents(changed)
    previousLists.current = next
  }, [claudeSessions, codexSessions, geminiSessions, refreshContents])

  const handleRefreshSessions = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['sessions'] })
    void queryClient.invalidateQueries({ queryKey: ['appInfo'] })
    void queryClient.invalidateQueries({ queryKey: ['preview'] }, { cancelRefetch: false })
    refreshContents()
  }, [queryClient, refreshContents])

  const handleVisibleListChange = useCallback((list: SessionMeta[]) => {
    setVisible(list)
  }, [])

  const navigatePreview = useCallback(
    (delta: -1 | 1) => {
      if (!previewing) return
      const list = visible
      const idx = list.findIndex(
        (s) => s.sourcePath === previewing.sourcePath && sessionKey(s) === sessionKey(previewing)
      )
      const next = idx < 0 ? list[delta === 1 ? 0 : list.length - 1] : list[idx + delta]
      if (next) setPreviewing(next)
    },
    [previewing, visible]
  )

  const queries = { claude: claudeQuery, codex: codexQuery, gemini: geminiQuery }
  const selected = (['claude', 'codex', 'gemini'] as const).filter(
    (id) => providerFilter === 'all' || id === providerFilter
  )
  const loadingSessions = selected.some((id) => queries[id].isLoading)
  const scanNotes = selected.flatMap((id) => {
    const q = queries[id]
    const label = providerShortLabel(id)
    const issues = q.data?.issues
    if (q.isError)
      return [
        {
          id,
          label: label + ' 读取失败' + (q.data ? '（显示上次结果）' : ''),
          detail: String(q.error)
        }
      ]
    if (issues?.count)
      return [
        { id, label: label + ' 有 ' + issues.count + ' 处未能读取', detail: issues.first ?? '' }
      ]
    return []
  })
  const retrySource = (id: keyof typeof queries) => {
    void queries[id].refetch()
    refreshContents()
  }
  const contentMatches = useMemo(() => {
    const data = contentSearchQuery.data
    if (debouncedKeyword !== keyword.trim() || !data || !debouncedKeyword) return undefined
    const byFile: Record<string, string> = {}
    for (const s of allSessions) {
      const hit = data.bySource ? data.bySource[historyKey(s)] : data.hits[sessionKey(s)]
      if (hit) byFile[historyKey(s)] = hit
    }
    return byFile
  }, [debouncedKeyword, keyword, contentSearchQuery.data, allSessions])
  const previewOutside: 'other' | 'empty' | null =
    previewing && !visible.some((s) => historyKey(s) === historyKey(previewing))
      ? visible.length
        ? 'other'
        : 'empty'
      : null
  const searchingContents =
    keyword.trim().length >= 2 &&
    (debouncedKeyword !== keyword.trim() || contentSearchQuery.isFetching)
  const searchNote = searchingContents
    ? undefined
    : contentSearchQuery.isError
      ? '正文检索失败，请重试'
      : contentSearchQuery.data?.limited
        ? '正文已匹配 120 条，请缩小范围'
        : contentSearchQuery.data?.incomplete
          ? `${contentSearchQuery.data.incomplete} 处未完整检索`
          : undefined
  const isFetchingAny = claudeQuery.isFetching || codexQuery.isFetching || geminiQuery.isFetching
  return {
    providerFilter,
    setProviderFilter,
    keyword,
    setKeyword,
    pinnedKeys,
    loadingSessions,
    scanNotes,
    retrySource,
    contentMatches,
    searchNote,
    searchingContents,
    allSessions,
    togglePinned,
    counts,
    openPaneList,
    providerAvailability,
    handleRefreshSessions,
    handleVisibleListChange,
    navigatePreview,
    previewOutside,
    isFetchingAny
  }
}
