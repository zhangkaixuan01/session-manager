import type { SplitDirection, SplitDropZone, SplitLayoutNode } from '@shared/types'

const MIN_RATIO = 0.14
const MAX_RATIO = 0.86

let splitSeq = 1
export function nextSplitId(): string {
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

/**
 * 窗格顶栏拖拽 5 区落点判定：
 * - 四周 24% 边缘带按 45° 对角最近边归属为 left / right / top / bottom（重新停靠分屏）；
 * - 中心 52%×52% 区域归属为 center（原地对调互换两个窗格位置，保持原有分屏比例）。
 */
export function resolvePaneMoveZone(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number
): SplitDropZone {
  const rx = (clientX - rect.left) / Math.max(1, rect.width)
  const ry = (clientY - rect.top) / Math.max(1, rect.height)
  const distLeft = rx
  const distRight = 1 - rx
  const distTop = ry
  const distBottom = 1 - ry
  const minEdge = Math.min(distLeft, distRight, distTop, distBottom)
  if (minEdge < 0.24) {
    if (minEdge === distLeft) return 'left'
    if (minEdge === distRight) return 'right'
    if (minEdge === distTop) return 'top'
    return 'bottom'
  }
  return 'center'
}

/** 原地交换布局树中两个叶子窗格的位置，100% 保留原有分屏结构与宽高比例 */
export function swapLeaves(
  root: SplitLayoutNode | null,
  paneA: string,
  paneB: string
): SplitLayoutNode | null {
  if (!root || paneA === paneB) return root
  const leaves = collectLeafIds(root)
  if (!leaves.includes(paneA) || !leaves.includes(paneB)) return root

  const visit = (node: SplitLayoutNode): SplitLayoutNode => {
    if (node.type === 'leaf') {
      if (node.paneId === paneA) return { type: 'leaf', paneId: paneB }
      if (node.paneId === paneB) return { type: 'leaf', paneId: paneA }
      return node
    }
    const nextFirst = visit(node.first)
    const nextSecond = visit(node.second)
    if (nextFirst === node.first && nextSecond === node.second) return node
    return { ...node, first: nextFirst, second: nextSecond }
  }

  return visit(root)
}

/**
 * 窗格拖拽移动或互换：
 * - zone === 'center'：原地对调 source 与 target；
 * - zone 为四边：先摘除 source 叶子，再拆分停靠到 target 的指定边缘。
 */
export function moveLeaf(
  root: SplitLayoutNode | null,
  sourcePaneId: string,
  targetPaneId: string,
  zone: SplitDropZone
): SplitLayoutNode | null {
  if (!root || sourcePaneId === targetPaneId) return root
  if (zone === 'center') {
    return swapLeaves(root, sourcePaneId, targetPaneId)
  }
  const leaves = collectLeafIds(root)
  if (!leaves.includes(sourcePaneId) || !leaves.includes(targetPaneId)) return root
  const withoutSource = removeLeaf(root, sourcePaneId)
  if (!withoutSource) return root
  const { direction, placeFirst } = dropZoneToSplit(zone)
  return splitLeaf(withoutSource, targetPaneId, sourcePaneId, direction, placeFirst)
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
  if (root.first === first && root.second === second) return root
  return { ...root, first, second }
}

export function pickReplacementFocus(
  beforeLayout: SplitLayoutNode | null,
  closingPaneId: string,
  panes?: Record<string, { collapsed?: boolean }>
): string | null {
  const leaves = collectLeafIds(beforeLayout).filter((id) => !panes?.[id]?.collapsed)
  const idx = leaves.indexOf(closingPaneId)
  if (idx === -1) return leaves[0] ?? null
  return leaves[idx + 1] ?? leaves[idx - 1] ?? null
}

/** 按空间方位查找相邻分屏窗格（供 Alt + 方向键无鼠标精准跳转焦点） */
export function findDirectionalNeighbor(
  rects: Record<string, { left: number; top: number; width: number; height: number }>,
  fromPaneId: string,
  dir: 'left' | 'right' | 'up' | 'down'
): string | null {
  const curr = rects[fromPaneId]
  if (!curr || curr.width <= 0 || curr.height <= 0) return null

  const cx = curr.left + curr.width / 2
  const cy = curr.top + curr.height / 2
  let bestId: string | null = null
  let bestScore = Infinity

  for (const [id, r] of Object.entries(rects)) {
    if (id === fromPaneId || r.width <= 0 || r.height <= 0) continue
    const rx = r.left + r.width / 2
    const ry = r.top + r.height / 2

    let primaryGap = 0
    let orthoMiss = 0
    let alignTie = 0

    if (dir === 'left') {
      if (r.left + r.width > curr.left + 8) continue
      primaryGap = Math.max(0, curr.left - (r.left + r.width))
      const overlapY =
        Math.min(curr.top + curr.height, r.top + r.height) - Math.max(curr.top, r.top)
      orthoMiss = overlapY > 0 ? 0 : Math.abs(cy - ry)
      alignTie = Math.abs(cy - ry) * 0.15
    } else if (dir === 'right') {
      if (r.left < curr.left + curr.width - 8) continue
      primaryGap = Math.max(0, r.left - (curr.left + curr.width))
      const overlapY =
        Math.min(curr.top + curr.height, r.top + r.height) - Math.max(curr.top, r.top)
      orthoMiss = overlapY > 0 ? 0 : Math.abs(cy - ry)
      alignTie = Math.abs(cy - ry) * 0.15
    } else if (dir === 'up') {
      if (r.top + r.height > curr.top + 8) continue
      primaryGap = Math.max(0, curr.top - (r.top + r.height))
      const overlapX =
        Math.min(curr.left + curr.width, r.left + r.width) - Math.max(curr.left, r.left)
      orthoMiss = overlapX > 0 ? 0 : Math.abs(cx - rx)
      alignTie = Math.abs(cx - rx) * 0.15
    } else {
      if (r.top < curr.top + curr.height - 8) continue
      primaryGap = Math.max(0, r.top - (curr.top + curr.height))
      const overlapX =
        Math.min(curr.left + curr.width, r.left + r.width) - Math.max(curr.left, r.left)
      orthoMiss = overlapX > 0 ? 0 : Math.abs(cx - rx)
      alignTie = Math.abs(cx - rx) * 0.15
    }

    const score = primaryGap + orthoMiss * 2.5 + alignTie
    if (score < bestScore) {
      bestScore = score
      bestId = id
    }
  }

  return bestId
}
