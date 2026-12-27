import { useCallback, useEffect, useRef, useState } from 'react'
import type { UpdateCheckResult, AppInfo } from '@shared/types'
import { readPreference } from '../preferences'
import { api, isTauriRuntime } from '../api'
import type { PushToast } from '../components/Toast'
import type { UseQueryResult } from '@tanstack/react-query'

const AUTO_UPDATE_LAST_CHECK_KEY = 'sm-auto-update-last-check-v1'
const AUTO_UPDATE_CACHED_KEY = 'sm-auto-update-cached-v1'
const AUTO_UPDATE_SKIPPED_VER_KEY = 'sm-auto-update-skipped-ver-v1'
const AUTO_UPDATE_COOLDOWN_MS = 12 * 60 * 60 * 1000

function isStrictlyNewerSemver(
  candidateRaw: string | null | undefined,
  currentRaw: string | null | undefined
): boolean {
  if (!candidateRaw || !currentRaw) return false
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const a = parse(candidateRaw)
  const b = parse(currentRaw)
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av > bv
  }
  return false
}

export function useUpdateCheck({
  push,
  appInfoQuery
}: {
  push: PushToast
  appInfoQuery: UseQueryResult<AppInfo>
}) {
  const [availableUpdate, setAvailableUpdate] = useState<UpdateCheckResult | null>(null)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  // A manual check supersedes a slow startup request. A startup timer must
  // never replace a result the user already requested.
  const generation = useRef(0)
  const checkUpdates = useCallback(async (silent = false) => {
    const request = ++generation.current
    if (!silent) setCheckingUpdate(true)
    try {
      const result = await api.checkUpdates()
      if (request !== generation.current) return
      if (result.error) throw new Error(result.error)
      const available = result.hasUpdate && result.latestVersion ? result : null
      try {
        if (available) localStorage.setItem(AUTO_UPDATE_CACHED_KEY, JSON.stringify(available))
        else localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
      } catch {
        // Cache failure does not invalidate a live result.
      }
      const skipped = silent && result.latestVersion === readPreference(AUTO_UPDATE_SKIPPED_VER_KEY)
      setAvailableUpdate(skipped ? null : available)
      setUpdateResult(open => open ? result : silent ? null : available)
      if (!available && !silent) push('success', `当前已是最新版本 v${result.currentVersion}`)
    } catch (err) {
      if (!silent && request === generation.current)
        push('error', err instanceof Error ? err.message : String(err))
    } finally {
      if (!silent && request === generation.current) setCheckingUpdate(false)
    }
  }, [push])

  // 启动后延迟 3.5s 静默检查版本更新（12 小时冷却 + 跳过版本记忆 + 离线 0 报错打扰，不弹模态框抢焦点，仅点亮顶栏微胶囊）
  const currentAppVersion = appInfoQuery.data?.version
  const installKind = appInfoQuery.data?.installKind
  const trial = appInfoQuery.data?.trial
  useEffect(() => {
    if (!isTauriRuntime() || !currentAppVersion) return

    if (generation.current) return
    const skippedVer = readPreference(AUTO_UPDATE_SKIPPED_VER_KEY)

    // 若 12 小时内已缓存过新版本记录，先做本地版本比对（升级完成后自动清理旧缓存，仍需升级且未跳过则立即点亮胶囊）
    try {
      const rawCached = readPreference(AUTO_UPDATE_CACHED_KEY)
      if (rawCached) {
        const cached = JSON.parse(rawCached) as UpdateCheckResult
        if (
          cached?.latestVersion &&
          isStrictlyNewerSemver(cached.latestVersion, currentAppVersion)
        ) {
          if (cached.latestVersion !== skippedVer) {
            setAvailableUpdate({
              ...cached,
              currentVersion: currentAppVersion,
              trial,
              installKind: trial ? 'browser-only' : installKind ?? cached.installKind
            })
          }
        } else {
          localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        }
      }
    } catch {
      // ignore corrupt cache
    }

    if (!import.meta.env.PROD) return
    const lastCheck = Number(readPreference(AUTO_UPDATE_LAST_CHECK_KEY) || '0')
    if (Number.isFinite(lastCheck) && Date.now() - lastCheck < AUTO_UPDATE_COOLDOWN_MS) {
      return
    }

    const timer = setTimeout(() => {
      if (!generation.current) void checkUpdates(true)
    }, 3500)

    return () => clearTimeout(timer)
  }, [currentAppVersion, installKind, trial, checkUpdates])

  const handleOpenAvailableUpdate = useCallback(() => {
    if (availableUpdate) {
      setUpdateResult(availableUpdate)
    }
  }, [availableUpdate])

  const handleSkipUpdateVersion = useCallback(
    (ver: string) => {
      try {
        localStorage.setItem(AUTO_UPDATE_SKIPPED_VER_KEY, ver)
      } catch {
        // ignore
      }
      setAvailableUpdate(null)
      setUpdateResult(null)
      push('info', `已跳过 v${ver} 的自动提醒，您仍可随时从菜单手动检查更新`)
    },
    [push]
  )

  const handleCheckUpdates = useCallback(() => void checkUpdates(), [checkUpdates])
  return {
    availableUpdate,
    updateResult,
    setUpdateResult,
    checkingUpdate,
    handleOpenAvailableUpdate,
    handleSkipUpdateVersion,
    handleCheckUpdates
  }
}
