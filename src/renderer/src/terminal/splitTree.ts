import type { SplitDirection, SplitDropZone, SplitLayoutNode } from '@shared/types'

const MIN_RATIO = 0.14
const MAX_RATIO = 0.86

let splitSeq = 1
function nextSplitId(): string {
  return `split-${Date.now().toString(36)}-${splitSeq++}`
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio))
}

export function collectLeafIds(node: SplitLayoutNode | null): string[] {
  if (!node) return []
  if (node.type === 'leaf') return [node.paneId]
  return [...collectLeafIds(node.first), ...collectLeafIds(node.second)]
}

export function splitLeaf(
  root: SplitLayoutNode | null,
  targetPaneId: string | null,
  newPaneId: string,
  direction: SplitDirection,
  placeFirst = false
): SplitLayoutNode {
  const newLeaf: SplitLayoutNode = { type: 'leaf', paneId: newPaneId }
  if (!root) return newLeaf

  const leaves = collectLeafIds(root)
  const effectiveTarget =
    targetPaneId && leaves.includes(targetPaneId) ? targetPaneId : leaves[leaves.length - 1]
  if (!effectiveTarget) return newLeaf

  const visit = (node: SplitLayoutNode): SplitLayoutNode => {
    if (node.type === 'leaf') {
      if (node.paneId !== effectiveTarget) return node
      return {
        type: 'split',
        id: nextSplitId(),
        direction,
        ratio: 0.5,
        first: placeFirst ? newLeaf : node,
        second: placeFirst ? node : newLeaf
      }
    }
    const nextFirst = visit(node.first)
    if (nextFirst !== node.first) {
      return { ...node, first: nextFirst }
    }
    const nextSecond = visit(node.second)
    if (nextSecond !== node.second) {
      return { ...node, second: nextSecond }
    }
    return node
  }

  return visit(root)
}

export function resolveDropZone(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number
): SplitDropZone {
  const rx = (clientX - rect.left) / Math.max(1, rect.width)
  const ry = (clientY - rect.top) / Math.max(1, rect.height)
  if (rx < 0.26) return 'left'
  if (rx > 0.74) return 'right'
  if (ry < 0.26) return 'top'
  if (ry > 0.74) return 'bottom'
  return 'right'
}

export function dropZoneToSplit(zone: SplitDropZone): {
  direction: SplitDirection
  placeFirst: boolean
} {
  switch (zone) {
    case 'left':
      return { direction: 'horizontal', placeFirst: true }
    case 'right':
      return { direction: 'horizontal', placeFirst: false }
    case 'top':
      return { direction: 'vertical', placeFirst: true }
    case 'bottom':
      return { direction: 'vertical', placeFirst: false }
    case 'center':
    default:
      return { direction: 'horizontal', placeFirst: false }
  }
}

export function removeLeaf(
  root: SplitLayoutNode | null,
  targetPaneId: string
): SplitLayoutNode | null {
  if (!root) return null
  if (root.type === 'leaf') {
    return root.paneId === targetPaneId ? null : root
  }
  const nextFirst = removeLeaf(root.first, targetPaneId)
  const nextSecond = removeLeaf(root.second, targetPaneId)
  if (!nextFirst && !nextSecond) return null
  if (!nextFirst) return nextSecond
  if (!nextSecond) return nextFirst
  if (nextFirst === root.first && nextSecond === root.second) return root
  return { ...root, first: nextFirst, second: nextSecond }
}

export function updateSplitRatio(
  root: SplitLayoutNode | null,
  splitId: string,
  ratio: number
): SplitLayoutNode | null {
  if (!root || root.type === 'leaf') return root
  if (root.id === splitId) {
    return { ...root, ratio: clampRatio(ratio) }
  }
  const nextFirst = updateSplitRatio(root.first, splitId, ratio)
  const nextSecond = updateSplitRatio(root.second, splitId, ratio)
  if (nextFirst === root.first && nextSecond === root.second) return root
  return {
    ...root,
    first: nextFirst ?? root.first,
    second: nextSecond ?? root.second
  }
}

export function equalizeSplits(root: SplitLayoutNode | null): SplitLayoutNode | null {
  if (!root || root.type === 'leaf') return root
  return {
    ...root,
    ratio: 0.5,
    first: equalizeSplits(root.first) ?? root.first,
    second: equalizeSplits(root.second) ?? root.second
  }
}

export function pruneMissingLeaves(
  root: SplitLayoutNode | null,
  validIds: ReadonlySet<string>
): SplitLayoutNode | null {
  if (!root) return null
  if (root.type === 'leaf') {
    return validIds.has(root.paneId) ? root : null
  }
  const first = pruneMissingLeaves(root.first, validIds)
  const second = pruneMissingLeaves(root.second, validIds)
  if (!first) return second
  if (!second) return first
  return { ...root, first, second }
}

export function pickReplacementFocus(
  beforeLayout: SplitLayoutNode | null,
  closingPaneId: string
): string | null {
  const leaves = collectLeafIds(beforeLayout)
  const idx = leaves.indexOf(closingPaneId)
  if (idx === -1) return leaves[0] ?? null
  return leaves[idx + 1] ?? leaves[idx - 1] ?? null
}
