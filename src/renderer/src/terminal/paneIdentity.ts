import type { TerminalPaneModel, SplitLayoutNode } from '@shared/types'
import { sessionKey } from '../utils'

// During restoration the saved preference is known before the actual launch
// mode. Never offer to change the identity of a pending protocol session.
export function canEditBinding(pane: TerminalPaneModel) {
  return (
    !pane.structured &&
    (!pane.preferStructured || !!pane.shellLabel || pane.status === 'exited')
  )
}

export function ownerOf(
  panes: Record<string, TerminalPaneModel>,
  providerId: string | null | undefined,
  sessionId: string | null | undefined,
  except?: string
) {
  if (!providerId || !sessionId) return undefined
  const key = sessionKey({ providerId, sessionId })
  return Object.values(panes).find(
    (p) =>
      p.id !== except &&
      p.status !== 'exited' &&
      p.boundProviderId &&
      p.boundSessionId &&
      sessionKey({ providerId: p.boundProviderId, sessionId: p.boundSessionId }) === key
  )
}

type Split = Extract<SplitLayoutNode, { type: 'split' }>
export type Slot = Pick<Split, 'direction' | 'ratio'> & { placeFirst: boolean; sibling: string }

export function findSlot(node: SplitLayoutNode | null, id: string): Slot | null {
  if (!node || node.type === 'leaf') return null
  const placeFirst = node.first.type === 'leaf' && node.first.paneId === id
  if (placeFirst || (node.second.type === 'leaf' && node.second.paneId === id)) {
    const other = placeFirst ? node.second : node.first
    return {
      direction: node.direction,
      ratio: node.ratio,
      placeFirst,
      sibling: other.type === 'leaf' ? other.paneId : other.id
    }
  }
  return findSlot(node.first, id) ?? findSlot(node.second, id)
}

export function restoreSlot(root: SplitLayoutNode, slot: Slot, id: string): SplitLayoutNode | null {
  if ((root.type === 'leaf' ? root.paneId : root.id) === slot.sibling) {
    const leaf: SplitLayoutNode = { type: 'leaf', paneId: id }
    return {
      type: 'split',
      id: 'split-' + id,
      direction: slot.direction,
      ratio: slot.ratio,
      first: slot.placeFirst ? leaf : root,
      second: slot.placeFirst ? root : leaf
    }
  }
  if (root.type === 'leaf') return null
  const first = restoreSlot(root.first, slot, id)
  if (first) return { ...root, first }
  const second = restoreSlot(root.second, slot, id)
  return second ? { ...root, second } : null
}
