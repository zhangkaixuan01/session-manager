import type { ProviderAvailability } from '@shared/types'
import { Modal } from '../components/Modal'
import { ProviderLogo } from '../components/ProviderLogo'
import { providerLabel } from '../utils'
import { useProjectShared, usePromptsShared } from './paneInfo'

const integrations = {
  codex: { name: 'App Server', permission: '命令执行审批' },
  gemini: { name: 'ACP', permission: '工具的一次性授权' }
}

export function LinkLaunch({
  cwd,
  availability,
  onLaunch,
  onClose
}: {
  cwd: string
  availability: ProviderAvailability
  onLaunch: (kind: 'codex' | 'gemini', linkedDir?: string) => void
  onClose: () => void
}) {
  const shared = useProjectShared(cwd)
  const prompts = usePromptsShared()
  return (
    <Modal title="新建飞书联动会话" onClose={onClose}>
      <div className="space-y-3 px-5 py-4 text-xs leading-relaxed text-[var(--sm-muted)]">
        <p className="break-all">工作目录 · {cwd}</p>
        {shared ? (
          <>
            <p>两种模式都能收发飞书任务。原生终端保留完整 CLI 界面，在电脑上确认请求。</p>
            {!prompts && <p role="status">未开放飞书确认卡，联动模式下也需回电脑确认。</p>}
            {(['codex', 'gemini'] as const)
              .filter((id) => availability.installed[id])
              .map((id) => {
                const integration = integrations[id]
                const version = availability.versions?.[id]
                const label = providerLabel(id)
                return (
                  <section
                    key={id}
                    className="space-y-2 rounded-lg border border-[var(--sm-border)] p-3"
                  >
                    <div className="flex items-center gap-2">
                      <ProviderLogo provider={id} decorative />
                      <strong className="text-[var(--sm-fg)]">{label}</strong>
                      <span>{version ? 'v' + version : '版本未核验'}</span>
                    </div>
                    <p>
                      {integration.name} 联动{prompts ? '可在飞书处理' : '支持'}
                      {integration.permission}。
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        aria-label={'新建 ' + label + ' 原生终端'}
                        className="flex-1 rounded-md border border-[var(--sm-border-strong)] py-1.5 text-[var(--sm-fg)] hover:bg-[var(--sm-hover)]"
                        onClick={() => {
                          onClose()
                          onLaunch(id)
                        }}
                      >
                        原生终端
                      </button>
                      <button
                        type="button"
                        aria-label={'新建 ' + label + ' 联动会话'}
                        className="flex-1 rounded-md bg-[var(--sm-fg)] py-1.5 text-[var(--sm-surface)] hover:opacity-90"
                        onClick={() => {
                          onClose()
                          onLaunch(id, cwd)
                        }}
                      >
                        飞书联动
                      </button>
                    </div>
                  </section>
                )
              })}
            <p>
              版本来自本机安装信息，实际支持以启动结果为准。首次登录、工作区信任及联动不支持的审批请在原生终端处理。
            </p>
          </>
        ) : (
          <p role="alert">项目授权已变化，请重新配对后再试。</p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            className="rounded-lg px-3 py-1.5 hover:bg-[var(--sm-hover)]"
            onClick={onClose}
          >
            取消
          </button>
        </div>
      </div>
    </Modal>
  )
}
