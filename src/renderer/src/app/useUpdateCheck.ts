import { useCallback, useEffect, useState } from 'react'
import type { UpdateCheckResult, AppInfo } from '@shared/types'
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

  const checkUpdates = useCallback(async () => {
    setCheckingUpdate(true)
    try {
      const r = await api.checkUpdates()
      if (r.error) {
        push('error', r.error)
      } else if (r.hasUpdate && r.latestVersion) {
        try {
          localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          localStorage.setItem(AUTO_UPDATE_CACHED_KEY, JSON.stringify(r))
        } catch {
          // ignore storage error
        }
        setAvailableUpdate(r)
        setUpdateResult(r)
      } else {
        try {
          localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        } catch {
          // ignore
        }
        setAvailableUpdate(null)
        push('success', `当前已是最新版本 v${r.currentVersion}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      push('error', msg || '检查更新失败')
    } finally {
      setCheckingUpdate(false)
    }
  }, [push])

  // 启动后延迟 3.5s 静默检查版本更新（12 小时冷却 + 跳过版本记忆 + 离线 0 报错打扰，不弹模态框抢焦点，仅点亮顶栏微胶囊）
  const currentAppVersion = appInfoQuery.data?.version
  useEffect(() => {
    if (!isTauriRuntime() || !currentAppVersion) return

    let cancelled = false
    const skippedVer = localStorage.getItem(AUTO_UPDATE_SKIPPED_VER_KEY)

    // 若 12 小时内已缓存过新版本记录，先做本地版本比对（升级完成后自动清理旧缓存，仍需升级且未跳过则立即点亮胶囊）
    try {
      const rawCached = localStorage.getItem(AUTO_UPDATE_CACHED_KEY)
      if (rawCached) {
        const cached = JSON.parse(rawCached) as UpdateCheckResult
        if (
          cached?.latestVersion &&
          isStrictlyNewerSemver(cached.latestVersion, currentAppVersion)
        ) {
          if (cached.latestVersion !== skippedVer) {
            setAvailableUpdate({ ...cached, currentVersion: currentAppVersion })
          }
        } else {
          localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
        }
      }
    } catch {
      // ignore corrupt cache
    }

    if (!import.meta.env.PROD) return
    const lastCheck = Number(localStorage.getItem(AUTO_UPDATE_LAST_CHECK_KEY) || '0')
    if (Number.isFinite(lastCheck) && Date.now() - lastCheck < AUTO_UPDATE_COOLDOWN_MS) {
      return
    }

    const timer = setTimeout(() => {
      void api
        .checkUpdates()
        .then((r) => {
          if (cancelled || r.error) return
          try {
            localStorage.setItem(AUTO_UPDATE_LAST_CHECK_KEY, String(Date.now()))
          } catch {
            // ignore
          }
          if (r.hasUpdate && r.latestVersion) {
            try {
              localStorage.setItem(AUTO_UPDATE_CACHED_KEY, JSON.stringify(r))
            } catch {
              // ignore
            }
            const latestSkipped = localStorage.getItem(AUTO_UPDATE_SKIPPED_VER_KEY)
            if (r.latestVersion !== latestSkipped) {
              setAvailableUpdate(r)
            }
          } else {
            try {
              localStorage.removeItem(AUTO_UPDATE_CACHED_KEY)
            } catch {
              // ignore
            }
            setAvailableUpdate(null)
          }
        })
        .catch(() => {
          // 启动静默检查遇到断网/限流时完全静默，绝不打扰用户
        })
    }, 3500)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [currentAppVersion])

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
