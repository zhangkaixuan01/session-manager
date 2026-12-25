import type { ProviderId } from '@shared/types'
import claude from '../assets/providers/claude.svg'
import openai from '../assets/providers/openai.svg'
import gemini from '../assets/providers/gemini.png'
import { providerLabel } from '../utils'

const logos: Record<ProviderId, string> = { claude, codex: openai, gemini }

export function ProviderLogo({
  provider,
  size = 14,
  decorative = false
}: {
  provider: ProviderId
  size?: number
  decorative?: boolean
}) {
  return (
    <img
      src={logos[provider]}
      alt={decorative ? '' : providerLabel(provider)}
      width={size}
      height={size}
      draggable={false}
      className={`pointer-events-none shrink-0 ${provider === 'codex' ? 'dark:invert' : ''}`}
    />
  )
}
