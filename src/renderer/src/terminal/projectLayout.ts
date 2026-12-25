import type { SplitDirection, SplitLayoutNode } from '@shared/types'
import { nextSplitId, clampRatio, collectLeafIds, splitLeaf } from './splitTree'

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
    const samePure = first.pureProjectKey !== null && first.pureProjectKey === second.pureProjectKey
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
        const touchHorizontally = Math.abs(a.right - b.left) <= 4 || Math.abs(b.right - a.left) <= 4
        const sameHorizontalSpan =
          Math.abs(a.left - b.left) <= 2 && Math.abs(a.right - b.right) <= 2
        const touchVertically = Math.abs(a.bottom - b.top) <= 4 || Math.abs(b.bottom - a.top) <= 4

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

  const combineGroups = (
    items: Array<{ node: SplitLayoutNode; weight: number }>
  ): SplitLayoutNode => {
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
