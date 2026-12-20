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

export interface SubtreeProjectInfo {
  /** 当该子树下全部叶子窗格都属于同一个非空项目时为归一化项目 Key，否则为 null */
  pureProjectKey: string | null
  /** 该项目对应的展示根目录路径 */
  projectDir: string
  /** 该子树包含的全部叶子窗格 ID */
  paneIds: string[]
}

/** 自底向上标记每个布局节点是否为「纯同项目子树」，用于渲染同项目分组外框与智能落位 */
export function analyzeProjectSubtrees(
  root: SplitLayoutNode | null,
  getPaneProject: (paneId: string) => { key: string; dir: string }
): Map<SplitLayoutNode, SubtreeProjectInfo> {
  const map = new Map<SplitLayoutNode, SubtreeProjectInfo>()
  if (!root) return map

  const visit = (node: SplitLayoutNode): SubtreeProjectInfo => {
    if (node.type === 'leaf') {
      const { key, dir } = getPaneProject(node.paneId)
      const info: SubtreeProjectInfo = {
        pureProjectKey: key !== '' ? key : null,
        projectDir: dir,
        paneIds: [node.paneId]
      }
      map.set(node, info)
      return info
    }
    const first = visit(node.first)
    const second = visit(node.second)
    const samePure =
      first.pureProjectKey !== null && first.pureProjectKey === second.pureProjectKey
    const info: SubtreeProjectInfo = {
      pureProjectKey: samePure ? first.pureProjectKey : null,
      projectDir: samePure ? first.projectDir : '',
      paneIds: [...first.paneIds, ...second.paneIds]
    }
    map.set(node, info)
    return info
  }

  visit(root)
  return map
}

/** 查找包含指定叶子窗格的「最大纯同项目子树」节点（新开异项目终端时在其外侧分屏，不拆散已有项目组） */
function findMaximalPureSubtreeContaining(
  root: SplitLayoutNode,
  leafId: string,
  infoMap: ReadonlyMap<SplitLayoutNode, SubtreeProjectInfo>
): SplitLayoutNode | null {
  const info = infoMap.get(root)
  if (!info || !info.paneIds.includes(leafId)) return null
  if (info.pureProjectKey !== null || root.type === 'leaf') {
    return root
  }
  return (
    findMaximalPureSubtreeContaining(root.first, leafId, infoMap) ??
    findMaximalPureSubtreeContaining(root.second, leafId, infoMap)
  )
}

function replaceSubtreeNode(
  root: SplitLayoutNode,
  targetNode: SplitLayoutNode,
  replacement: SplitLayoutNode
): SplitLayoutNode {
  if (root === targetNode) return replacement
  if (root.type === 'leaf') return root
  const nextFirst = replaceSubtreeNode(root.first, targetNode, replacement)
  if (nextFirst !== root.first) return { ...root, first: nextFirst }
  const nextSecond = replaceSubtreeNode(root.second, targetNode, replacement)
  if (nextSecond !== root.second) return { ...root, second: nextSecond }
  return root
}

/**
 * 项目感知智能分屏落位：
 * 1. 若舞台上已存在同项目终端，自动并入该项目组（依锚点窗格宽高比自适应左右或上下拆分）；
 * 2. 若是全新项目，在当前焦点所属项目组「整体外侧」并列开启，绝不把新项目插进其他项目框内部。
 */
export function splitProjectAware(
  root: SplitLayoutNode | null,
  newPaneId: string,
  newProjectKey: string,
  activePaneId: string | null,
  getPaneProject: (paneId: string) => { key: string; dir: string },
  paneRects?: Record<string, { left: number; top: number; width: number; height: number }>
): SplitLayoutNode {
  const newLeaf: SplitLayoutNode = { type: 'leaf', paneId: newPaneId }
  if (!root) return newLeaf

  const leaves = collectLeafIds(root)
  if (leaves.length === 0) return newLeaf

  const sameProjectLeaves =
    newProjectKey !== '' ? leaves.filter((id) => getPaneProject(id).key === newProjectKey) : []

  if (sameProjectLeaves.length > 0) {
    const anchorId =
      activePaneId && sameProjectLeaves.includes(activePaneId)
        ? activePaneId
        : sameProjectLeaves[sameProjectLeaves.length - 1]
    const rect = paneRects?.[anchorId]
    let direction: SplitDirection
    if (rect && rect.width > 0 && rect.height > 0) {
      direction = rect.width >= rect.height * 1.15 ? 'horizontal' : 'vertical'
    } else {
      direction =
        leaves.length === 1
          ? 'horizontal'
          : sameProjectLeaves.length % 2 === 1
            ? 'vertical'
            : 'horizontal'
    }
    return splitLeaf(root, anchorId, newPaneId, direction, false)
  }

  // 全新项目：定位参考叶子的最大纯项目子树，在其外侧并列拆分
  const refLeaf =
    activePaneId && leaves.includes(activePaneId) ? activePaneId : leaves[leaves.length - 1]
  const infoMap = analyzeProjectSubtrees(root, getPaneProject)
  const groupNode = findMaximalPureSubtreeContaining(root, refLeaf, infoMap) ?? root
  const groupLeaves = infoMap.get(groupNode)?.paneIds ?? [refLeaf]

  let groupDirection: SplitDirection = 'horizontal'
  if (paneRects && groupLeaves.length > 0) {
    let minL = Infinity
    let minT = Infinity
    let maxR = -Infinity
    let maxB = -Infinity
    let valid = false
    for (const id of groupLeaves) {
      const r = paneRects[id]
      if (r && r.width > 0 && r.height > 0) {
        valid = true
        minL = Math.min(minL, r.left)
        minT = Math.min(minT, r.top)
        maxR = Math.max(maxR, r.left + r.width)
        maxB = Math.max(maxB, r.top + r.height)
      }
    }
    if (valid) {
      const gw = maxR - minL
      const gh = maxB - minT
      groupDirection = gw >= gh * 0.85 ? 'horizontal' : 'vertical'
    }
  }

  const ratio = clampRatio(groupLeaves.length >= 2 ? 0.58 : 0.5)
  const wrapped: SplitLayoutNode = {
    type: 'split',
    id: nextSplitId(),
    direction: groupDirection,
    ratio,
    first: groupNode,
    second: newLeaf
  }
  return replaceSubtreeNode(root, groupNode, wrapped)
}

export interface ProjectGroupBox {
  projectKey: string
  projectDir: string
  paneIds: string[]
  left: number
  top: number
  width: number
  height: number
}

/**
 * 计算所有同项目终端组（>=2 个窗格）的外包矩形框：
 * 不仅识别纯同项目子树，还会自动将视觉相邻、共享完整边线的同项目窗格合并为一个完整外框。
 */
export function computeProjectGroupBoxes(
  root: SplitLayoutNode | null,
  infoMap: ReadonlyMap<SplitLayoutNode, SubtreeProjectInfo>,
  rects: Record<string, { left: number; top: number; width: number; height: number }>
): ProjectGroupBox[] {
  if (!root) return []

  interface RawBox {
    projectKey: string
    projectDir: string
    paneIds: string[]
    left: number
    top: number
    right: number
    bottom: number
  }

  const rawBoxes: RawBox[] = []

  const collectPureNodes = (node: SplitLayoutNode) => {
    const info = infoMap.get(node)
    if (!info) return
    if (info.pureProjectKey !== null) {
      let minL = Infinity
      let minT = Infinity
      let maxR = -Infinity
      let maxB = -Infinity
      const validIds: string[] = []
      for (const id of info.paneIds) {
        const r = rects[id]
        if (r && r.width > 0 && r.height > 0) {
          validIds.push(id)
          minL = Math.min(minL, r.left)
          minT = Math.min(minT, r.top)
          maxR = Math.max(maxR, r.left + r.width)
          maxB = Math.max(maxB, r.top + r.height)
        }
      }
      if (validIds.length > 0) {
        rawBoxes.push({
          projectKey: info.pureProjectKey,
          projectDir: info.projectDir,
          paneIds: validIds,
          left: minL,
          top: minT,
          right: maxR,
          bottom: maxB
        })
      }
      return
    }
    if (node.type === 'split') {
      collectPureNodes(node.first)
      collectPureNodes(node.second)
    }
  }

  collectPureNodes(root)

  // 不动点合并：若两个同项目矩形完整共享一条水平边或垂直边，合并为同一个外包框
  let mergedAny = true
  while (mergedAny) {
    mergedAny = false
    outer: for (let i = 0; i < rawBoxes.length; i++) {
      for (let j = i + 1; j < rawBoxes.length; j++) {
        const a = rawBoxes[i]
        const b = rawBoxes[j]
        if (a.projectKey !== b.projectKey) continue
        const sameVerticalSpan = Math.abs(a.top - b.top) <= 2 && Math.abs(a.bottom - b.bottom) <= 2
        const touchHorizontally =
          Math.abs(a.right - b.left) <= 4 || Math.abs(b.right - a.left) <= 4
        const sameHorizontalSpan =
          Math.abs(a.left - b.left) <= 2 && Math.abs(a.right - b.right) <= 2
        const touchVertically =
          Math.abs(a.bottom - b.top) <= 4 || Math.abs(b.bottom - a.top) <= 4

        if ((sameVerticalSpan && touchHorizontally) || (sameHorizontalSpan && touchVertically)) {
          rawBoxes[i] = {
            projectKey: a.projectKey,
            projectDir: a.projectDir || b.projectDir,
            paneIds: [...a.paneIds, ...b.paneIds],
            left: Math.min(a.left, b.left),
            top: Math.min(a.top, b.top),
            right: Math.max(a.right, b.right),
            bottom: Math.max(a.bottom, b.bottom)
          }
          rawBoxes.splice(j, 1)
          mergedAny = true
          break outer
        }
      }
    }
  }

  return rawBoxes
    .filter((b) => b.paneIds.length >= 2 && b.right > b.left && b.bottom > b.top)
    .map((b) => ({
      projectKey: b.projectKey,
      projectDir: b.projectDir,
      paneIds: b.paneIds,
      left: b.left,
      top: b.top,
      width: b.right - b.left,
      height: b.bottom - b.top
    }))
}

function buildBalancedGroupSubtree(
  paneIds: string[],
  depth = 0,
  singleProjectStage = false
): SplitLayoutNode {
  if (paneIds.length === 1) {
    return { type: 'leaf', paneId: paneIds[0] }
  }
  const mid = Math.ceil(paneIds.length / 2)
  const leftIds = paneIds.slice(0, mid)
  const rightIds = paneIds.slice(mid)
  // 单项目占满整个舞台时首层左右展开；多项目并列成列时组内首层上下叠放，避免窄条挤压
  const direction: SplitDirection = singleProjectStage
    ? depth % 2 === 0
      ? 'horizontal'
      : 'vertical'
    : depth % 2 === 0
      ? 'vertical'
      : 'horizontal'
  return {
    type: 'split',
    id: nextSplitId(),
    direction,
    ratio: clampRatio(leftIds.length / paneIds.length),
    first: buildBalancedGroupSubtree(leftIds, depth + 1, singleProjectStage),
    second: buildBalancedGroupSubtree(rightIds, depth + 1, singleProjectStage)
  }
}

/** 一键将散落在不同分屏位置的同项目终端归拢为纯净项目组子树（不重启任何终端进程） */
export function clusterLayoutByProject(
  root: SplitLayoutNode | null,
  getPaneProject: (paneId: string) => { key: string; dir: string }
): SplitLayoutNode | null {
  if (!root) return null
  const leaves = collectLeafIds(root)
  if (leaves.length <= 1) return root

  const orderedGroups: Array<{ groupKey: string; paneIds: string[] }> = []
  const groupIndexByKey = new Map<string, number>()

  for (const id of leaves) {
    const rawKey = getPaneProject(id).key
    const bucketKey = rawKey !== '' ? `proj:${rawKey}` : `anon:${id}`
    const existingIdx = groupIndexByKey.get(bucketKey)
    if (existingIdx !== undefined) {
      orderedGroups[existingIdx].paneIds.push(id)
    } else {
      groupIndexByKey.set(bucketKey, orderedGroups.length)
      orderedGroups.push({ groupKey: bucketKey, paneIds: [id] })
    }
  }

  const singleProjectStage = orderedGroups.length === 1
  const groupNodes = orderedGroups.map((g) => ({
    node: buildBalancedGroupSubtree(g.paneIds, 0, singleProjectStage),
    weight: g.paneIds.length
  }))

  const combineGroups = (items: Array<{ node: SplitLayoutNode; weight: number }>): SplitLayoutNode => {
    if (items.length === 1) return items[0].node
    const mid = Math.ceil(items.length / 2)
    const left = items.slice(0, mid)
    const right = items.slice(mid)
    const leftWeight = left.reduce((acc, x) => acc + x.weight, 0)
    const totalWeight = leftWeight + right.reduce((acc, x) => acc + x.weight, 0)
    return {
      type: 'split',
      id: nextSplitId(),
      direction: 'horizontal',
      ratio: clampRatio(leftWeight / Math.max(1, totalWeight)),
      first: combineGroups(left),
      second: combineGroups(right)
    }
  }

  return combineGroups(groupNodes)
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
      const overlapY = Math.min(curr.top + curr.height, r.top + r.height) - Math.max(curr.top, r.top)
      orthoMiss = overlapY > 0 ? 0 : Math.abs(cy - ry)
      alignTie = Math.abs(cy - ry) * 0.15
    } else if (dir === 'right') {
      if (r.left < curr.left + curr.width - 8) continue
      primaryGap = Math.max(0, r.left - (curr.left + curr.width))
      const overlapY = Math.min(curr.top + curr.height, r.top + r.height) - Math.max(curr.top, r.top)
      orthoMiss = overlapY > 0 ? 0 : Math.abs(cy - ry)
      alignTie = Math.abs(cy - ry) * 0.15
    } else if (dir === 'up') {
      if (r.top + r.height > curr.top + 8) continue
      primaryGap = Math.max(0, curr.top - (r.top + r.height))
      const overlapX = Math.min(curr.left + curr.width, r.left + r.width) - Math.max(curr.left, r.left)
      orthoMiss = overlapX > 0 ? 0 : Math.abs(cx - rx)
      alignTie = Math.abs(cx - rx) * 0.15
    } else {
      if (r.top < curr.top + curr.height - 8) continue
      primaryGap = Math.max(0, r.top - (curr.top + curr.height))
      const overlapX = Math.min(curr.left + curr.width, r.left + r.width) - Math.max(curr.left, r.left)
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
