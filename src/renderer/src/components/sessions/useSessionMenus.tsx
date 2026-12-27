import type { SessionDrawerProps } from './drawerTypes'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowRightLeft,
  ArrowUpCircle,
  Bell,
  BellOff,
  MessagesSquare,
  Check,
  Copy,
  FolderOpen,
  GitBranch,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  SquareTerminal,
  Trash2
} from 'lucide-react'
import type { SessionMeta } from '@shared/types'
import { conversionTargetsFor, providerShortLabel } from '../../utils'
import { directoryLabels } from '../paletteLabels'
import { DrawerMenu } from './DrawerMenu'
import { ProviderLogo } from '../ProviderLogo'
import { clampMenuCoords } from './drawerPosition'
import { LinkLaunch } from '../../feishu/LinkLaunch'
import { useProjectShared } from '../../feishu/paneInfo'

function DrawerMenuRow({
  icon,
  label,
  danger,
  onClick
}: {
  icon: React.ReactNode
  label: string
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors ${
        danger ? 'text-red-500 hover:bg-red-500/10' : 'hover:bg-[var(--sm-hover-strong)]'
      }`}
    >
      <span className="opacity-75">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}

export function useSessionMenus({
  availability,
  onCreateTerminal,
  onPickDirAndLaunch,
  onSwitchDefaultDir,
  onSelectRecentDir,
  selectedDir,
  recentDirs,
  version,
  availableUpdateVersion,
  checkingUpdate,
  onCheckUpdates,
  onOpenFeishu,
  feishuStatus,
  desktopNotifyEnabled,
  onToggleDesktopNotify,
  isMac,
  actions
}: SessionDrawerProps) {
  const [rowMenu, setRowMenu] = useState<{
    key: string
    session: SessionMeta
    trigger: HTMLElement
    x: number
    y: number
  } | null>(null)
  const [newMenuPos, setNewMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [linkedDir, setLinkedDir] = useState<string | null>(null)
  const shared = useProjectShared(selectedDir)
  const canLink = shared && (availability.installed.codex || availability.installed.gemini)
  const [dirMenuPos, setDirMenuPos] = useState<{ x: number; y: number } | null>(null)
  const dirBtnRef = useRef<HTMLButtonElement | null>(null)
  const newGroupRef = useRef<HTMLDivElement | null>(null)
  const dirLabels = directoryLabels([...recentDirs, selectedDir])

  const newMenuEstHeight =
    178 +
    ((availability.installed.claude ? 2 : 0) +
      (canLink ? 1 : 0) +
      (availability.installed.codex ? 1 : 0) +
      (availability.installed.gemini ? 1 : 0)) *
      30

  useEffect(() => {
    if (!rowMenu && !newMenuPos && !dirMenuPos) return
    const close = () => {
      setRowMenu(null)
      setNewMenuPos(null)
      setDirMenuPos(null)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [rowMenu, newMenuPos, dirMenuPos])

  const renderNewDropdown = () => {
    if (linkedDir !== null)
      return createPortal(
        <LinkLaunch
          cwd={linkedDir}
          availability={availability}
          onClose={() => setLinkedDir(null)}
          onLaunch={onCreateTerminal}
        />,
        document.body
      )
    return newMenuPos
      ? createPortal(
          <DrawerMenu
            label="新建与设置"
            trigger={newGroupRef.current?.querySelector<HTMLButtonElement>('button:last-of-type')}
            position={newMenuPos}
            width="w-52"
            onDismiss={() => setNewMenuPos(null)}
          >
            <DrawerMenuRow
              icon={<SquareTerminal className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
              label={isMac ? '打开终端 (zsh)' : '打开 PowerShell'}
              onClick={() => {
                setNewMenuPos(null)
                onCreateTerminal('shell')
              }}
            />
            {availability.installed.claude && (
              <>
                <DrawerMenuRow
                  icon={<ProviderLogo provider="claude" decorative />}
                  label="新建 Claude Code"
                  onClick={() => {
                    setNewMenuPos(null)
                    onCreateTerminal('claude')
                  }}
                />
                <DrawerMenuRow
                  icon={<GitBranch className="h-3.5 w-3.5 text-[#c66a4b]" />}
                  label="新建 Claude (-w Worktree)"
                  onClick={() => {
                    setNewMenuPos(null)
                    onCreateTerminal('claude-worktree')
                  }}
                />
              </>
            )}
            {availability.installed.codex && (
              <DrawerMenuRow
                icon={<ProviderLogo provider="codex" decorative />}
                label="新建 Codex"
                onClick={() => {
                  setNewMenuPos(null)
                  onCreateTerminal('codex')
                }}
              />
            )}
            {availability.installed.gemini && (
              <DrawerMenuRow
                icon={<ProviderLogo provider="gemini" decorative />}
                label="新建 Gemini CLI"
                onClick={() => {
                  setNewMenuPos(null)
                  onCreateTerminal('gemini')
                }}
              />
            )}
            {canLink && (
              <DrawerMenuRow
                icon={<MessagesSquare className="h-3.5 w-3.5 text-blue-500" />}
                label="新建飞书联动会话…"
                onClick={() => {
                  setNewMenuPos(null)
                  setLinkedDir(selectedDir)
                }}
              />
            )}
            <div className="my-1 border-t border-[var(--sm-border)]" />
            <DrawerMenuRow
              icon={<FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
              label="选择文件夹并打开终端…"
              onClick={() => {
                setNewMenuPos(null)
                onPickDirAndLaunch()
              }}
            />
            <div className="my-1 border-t border-[var(--sm-border)]" />
            <DrawerMenuRow
              icon={<MessagesSquare className="h-3.5 w-3.5 text-blue-500" />}
              label={feishuStatus ? '飞书联动 · ' + feishuStatus : '飞书联动…'}
              onClick={() => {
                setNewMenuPos(null)
                onOpenFeishu()
              }}
            />
            <DrawerMenuRow
              icon={
                desktopNotifyEnabled ? (
                  <Bell className="h-3.5 w-3.5 text-[var(--sm-muted)]" />
                ) : (
                  <BellOff className="h-3.5 w-3.5 text-[var(--sm-faint)]" />
                )
              }
              label={desktopNotifyEnabled ? '系统通知：已开启' : '系统通知：已关闭'}
              onClick={() => {
                setNewMenuPos(null)
                onToggleDesktopNotify()
              }}
            />
            <DrawerMenuRow
              icon={
                availableUpdateVersion ? (
                  <ArrowUpCircle className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <RefreshCw
                    className={`h-3.5 w-3.5 text-[var(--sm-faint)] ${checkingUpdate ? 'animate-spin' : ''}`}
                  />
                )
              }
              label={
                checkingUpdate
                  ? '正在检查更新…'
                  : availableUpdateVersion
                    ? `发现新版本 v${availableUpdateVersion}（点击更新）`
                    : `检查版本更新 (v${version})`
              }
              onClick={() => {
                setNewMenuPos(null)
                onCheckUpdates()
              }}
            />
          </DrawerMenu>,
          document.body
        )
      : null
  }

  const renderDirDropdown = () =>
    dirMenuPos
      ? createPortal(
          <DrawerMenu
            label="新建终端默认目录"
            trigger={dirBtnRef.current}
            position={dirMenuPos}
            width="w-56"
            onDismiss={() => setDirMenuPos(null)}
          >
            <div className="px-3 py-1 text-[10.5px] text-[var(--sm-faint)]">新建终端默认目录</div>
            {recentDirs.slice(0, 6).map((dir) => {
              const active = isMac
                ? dir === selectedDir
                : dir.toLowerCase() === selectedDir.toLowerCase()
              return (
                <button
                  key={dir}
                  type="button"
                  role="menuitemradio"
                  tabIndex={-1}
                  aria-checked={active}
                  title={dir}
                  onClick={() => {
                    setDirMenuPos(null)
                    onSelectRecentDir(dir)
                  }}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[var(--sm-hover-strong)]"
                >
                  <span className="truncate font-mono text-[11.5px]">{dirLabels.get(dir)}</span>
                  {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--sm-fg)]" />}
                </button>
              )
            })}
            <div className="my-1 border-t border-[var(--sm-border)]" />
            <DrawerMenuRow
              icon={<FolderOpen className="h-3.5 w-3.5 text-[var(--sm-muted)]" />}
              label="选择其他文件夹…"
              onClick={() => {
                setDirMenuPos(null)
                onSwitchDefaultDir()
              }}
            />
          </DrawerMenu>,
          document.body
        )
      : null

  const renderRowDropdown = () => {
    if (!rowMenu) return null
    const convertTargets = conversionTargetsFor(rowMenu.session.providerId, availability)
    return createPortal(
      <DrawerMenu
        label="会话操作"
        trigger={rowMenu.trigger}
        position={rowMenu}
        width="w-44"
        onDismiss={() => setRowMenu(null)}
      >
        {convertTargets.map((tp) => (
          <DrawerMenuRow
            key={tp}
            icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
            label={`转为 ${providerShortLabel(tp)} 打开`}
            onClick={() => {
              const target = rowMenu.session
              setRowMenu(null)
              actions.onConvertToSplit(target, tp)
            }}
          />
        ))}
        <DrawerMenuRow
          icon={
            actions.isPinned(rowMenu.session) ? (
              <PinOff className="h-3.5 w-3.5" />
            ) : (
              <Pin className="h-3.5 w-3.5" />
            )
          }
          label={actions.isPinned(rowMenu.session) ? '取消置顶' : '置顶会话'}
          onClick={() => {
            const target = rowMenu.session
            setRowMenu(null)
            actions.onTogglePin(target)
          }}
        />
        <DrawerMenuRow
          icon={<Pencil className="h-3.5 w-3.5" />}
          label="重命名"
          onClick={() => {
            const target = rowMenu.session
            setRowMenu(null)
            actions.onRename(target)
          }}
        />
        <DrawerMenuRow
          icon={<Copy className="h-3.5 w-3.5" />}
          label="复制恢复命令"
          onClick={() => {
            const target = rowMenu.session
            setRowMenu(null)
            actions.onCopyResumeCommand(target)
          }}
        />
        <div className="my-1 border-t border-[var(--sm-border)]" />
        <DrawerMenuRow
          danger
          icon={<Trash2 className="h-3.5 w-3.5" />}
          label="删除"
          onClick={() => {
            const target = rowMenu.session
            setRowMenu(null)
            actions.onDelete(target)
          }}
        />
      </DrawerMenu>,
      document.body
    )
  }

  const toggleRowMenu = useCallback(
    (
      rowKey: string,
      session: SessionMeta,
      trigger: HTMLElement,
      anchorRect: { left: number; right: number; top: number; bottom: number }
    ) => {
      setDirMenuPos(null)
      setNewMenuPos(null)
      setRowMenu((curr) => {
        if (curr?.key === rowKey) return null
        const targetCount = conversionTargetsFor(session.providerId, availability).length
        const pos = clampMenuCoords(anchorRect, 176, 156 + targetCount * 30, false)
        return { key: rowKey, session, trigger, x: pos.x, y: pos.y }
      })
    },
    [availability]
  )

  return {
    rowMenu,
    setRowMenu,
    setNewMenuPos,
    setDirMenuPos,
    dirBtnRef,
    dirLabels,
    dirMenuPos,
    newMenuPos,
    newGroupRef,
    newMenuEstHeight,
    renderNewDropdown,
    renderDirDropdown,
    renderRowDropdown,
    toggleRowMenu
  }
}
