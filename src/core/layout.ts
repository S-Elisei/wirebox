import { compareIds } from "./model.ts"
import type { Block, Diagram, Id, Point } from "./model.ts"

const RANK_GAP = 144
const NODE_GAP = 64
const COMPONENT_GAP = 128
const MARGIN = 64
const GRID = 8

interface LayoutNode {
  block: Block
  targets: Set<LayoutNode>
}

interface Component {
  blocks: Block[]
  incoming: Set<Component>
  outgoing: Set<Component>
  rank: number
}

interface Visit {
  node: LayoutNode
  edges: IterableIterator<LayoutNode>
  index: number
  lowlink: number
  onStack: boolean
}

function findStrongComponents(nodes: Iterable<LayoutNode>): LayoutNode[][] {
  const visits = new Map<LayoutNode, Visit>()
  const components: LayoutNode[][] = []
  const active: Visit[] = []
  const search: Visit[] = []

  for (const root of nodes) {
    if (visits.has(root)) continue
    let pending: LayoutNode | undefined = root
    while (pending !== undefined || search.length > 0) {
      if (pending !== undefined) {
        const node: LayoutNode = pending
        pending = undefined
        const index = visits.size
        const visit = { node, edges: node.targets.values(), index, lowlink: index, onStack: true }
        visits.set(node, visit)
        active.push(visit)
        search.push(visit)
      }

      const visit = search.at(-1)!
      const edge = visit.edges.next()
      if (!edge.done) {
        const target = visits.get(edge.value)
        if (target === undefined) {
          pending = edge.value
        } else if (target.onStack) {
          visit.lowlink = Math.min(visit.lowlink, target.index)
        }
        continue
      }

      if (visit.lowlink === visit.index) {
        const component: LayoutNode[] = []
        let member: Visit
        do {
          member = active.pop()!
          member.onStack = false
          component.push(member.node)
        } while (member !== visit)
        components.push(component)
      }

      search.pop()
      const parent = search.at(-1)
      if (parent !== undefined) parent.lowlink = Math.min(parent.lowlink, visit.lowlink)
    }
  }

  return components
}

function rankComponents(components: readonly Component[]): void {
  const remainingInputs = new Map<Component, number>()
  const ready: Component[] = []
  for (const component of components) {
    remainingInputs.set(component, component.incoming.size)
    if (component.incoming.size === 0) ready.push(component)
  }

  for (const component of ready) {
    for (const target of component.outgoing) {
      target.rank = Math.max(target.rank, component.rank + 1)
      const remaining = remainingInputs.get(target)! - 1
      remainingInputs.set(target, remaining)
      if (remaining === 0) ready.push(target)
    }
  }
}

function compareComponents(a: Component, b: Component): number {
  return compareIds(a.blocks[0]!.id, b.blocks[0]!.id)
}

function indexRankPositions(rank: readonly Component[], positions: Map<Component, number>): void {
  let start = 0
  for (const component of rank) {
    positions.set(component, start + (component.blocks.length - 1) / 2)
    start += component.blocks.length
  }
}

function orderRanks(ranks: Component[][]): void {
  const positions = new Map<Component, number>()
  for (const rank of ranks) indexRankPositions(rank, positions)

  for (let sweep = 0; sweep < 4; sweep++) {
    const forward = sweep % 2 === 0
    const order = forward ? ranks : ranks.toReversed()
    for (const rank of order) {
      const barycenters = new Map<Component, number>()
      for (const component of rank) {
        const neighbors = forward ? component.incoming : component.outgoing
        let sum = 0
        for (const neighbor of neighbors) sum += positions.get(neighbor)!
        const center = neighbors.size > 0 ? sum / neighbors.size : positions.get(component)!
        barycenters.set(component, center)
      }
      rank.sort((a, b) => barycenters.get(a)! - barycenters.get(b)! || compareComponents(a, b))
      indexRankPositions(rank, positions)
    }
  }
}

export function layoutDiagram(
  diagram: Diagram,
  options: { direction?: "left-right" | "top-bottom"; clearWaypoints?: boolean } = {},
): { ok: true; diagram: Diagram } | { ok: false; code: "ROUTING_CONFLICT"; message: string } {
  const hasWaypoints = diagram.links.some(link => (link.waypoints?.length ?? 0) > 0)
  if (hasWaypoints && options.clearWaypoints !== true) {
    return {
      ok: false,
      code: "ROUTING_CONFLICT",
      message: "Automatic layout requires explicit permission to clear manual waypoints.",
    }
  }

  // Condense directed cycles into components for ranking.
  const nodes = new Map<Id, LayoutNode>()
  for (const block of diagram.blocks) nodes.set(block.id, { block, targets: new Set() })
  for (const link of diagram.links) {
    let from = nodes.get(link.from.blockId)!
    let to = nodes.get(link.to.blockId)!
    const reverse = link.direction !== "one-way" && compareIds(from.block.id, to.block.id) > 0
    if (reverse) [from, to] = [to, from]
    from.targets.add(to)
  }

  const componentFor = new Map<LayoutNode, Component>()
  const components: Component[] = []
  for (const members of findStrongComponents(nodes.values())) {
    const blocks = members.map(node => node.block).sort((a, b) => compareIds(a.id, b.id))
    const component: Component = { blocks, incoming: new Set(), outgoing: new Set(), rank: 0 }
    for (const node of members) componentFor.set(node, component)
    components.push(component)
  }
  components.sort(compareComponents)

  for (const [node, component] of componentFor) {
    for (const target of node.targets) {
      const next = componentFor.get(target)!
      if (next === component) continue
      component.outgoing.add(next)
      next.incoming.add(component)
    }
  }
  rankComponents(components)

  // Order and place each connected part of the condensed graph.
  const placed = new Set<Component>()
  const positions = new Map<Id, Point>()
  const vertical = options.direction === "top-bottom"
  let crossOrigin = MARGIN

  for (const first of components) {
    if (placed.has(first)) continue
    const connected = [first]
    placed.add(first)
    let lastRank = 0
    for (const component of connected) {
      lastRank = Math.max(lastRank, component.rank)
      for (const neighbors of [component.incoming, component.outgoing]) {
        for (const neighbor of neighbors) {
          if (placed.has(neighbor)) continue
          connected.push(neighbor)
          placed.add(neighbor)
        }
      }
    }

    const ranks: Component[][] = Array.from({ length: lastRank + 1 }, () => [])
    for (const component of connected) ranks[component.rank]!.push(component)
    for (const rank of ranks) rank.sort(compareComponents)
    orderRanks(ranks)

    let rankPosition = MARGIN
    let crossEnd = crossOrigin
    for (const rank of ranks) {
      let crossPosition = crossOrigin
      let rankWidth = 0
      for (const component of rank) {
        for (const block of component.blocks) {
          const position = vertical ? { x: crossPosition, y: rankPosition } : { x: rankPosition, y: crossPosition }
          positions.set(block.id, position)
          const width = vertical ? block.h : block.w
          const height = vertical ? block.w : block.h
          rankWidth = Math.max(rankWidth, width)
          crossEnd = Math.max(crossEnd, crossPosition + height)
          crossPosition = Math.ceil((crossPosition + height + NODE_GAP) / GRID) * GRID
        }
      }
      rankPosition = Math.ceil((rankPosition + rankWidth + RANK_GAP) / GRID) * GRID
    }
    crossOrigin = Math.ceil((crossEnd + COMPONENT_GAP) / GRID) * GRID
  }

  const groupMembers = diagram.groups.map(group =>
    diagram.blocks
      .filter(block =>
        block.x >= group.x && block.y >= group.y &&
        block.x + block.w <= group.x + group.w && block.y + block.h <= group.y + group.h,
      )
      .map(block => block.id),
  )

  const blocks = diagram.blocks.map(block => ({ ...block, ...positions.get(block.id)! }))
  const blocksById = new Map(blocks.map(block => [block.id, block]))
  const GROUP_PAD_X = 24
  const GROUP_PAD_TOP = 36
  const GROUP_PAD_BOTTOM = 24
  const groups = diagram.groups.map((group, index) => {
    const members = groupMembers[index]!
    if (members.length === 0) return group
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const id of members) {
      const block = blocksById.get(id)!
      minX = Math.min(minX, block.x)
      minY = Math.min(minY, block.y)
      maxX = Math.max(maxX, block.x + block.w)
      maxY = Math.max(maxY, block.y + block.h)
    }
    const padTop = group.labelPosition === "top-left" ? GROUP_PAD_TOP : GROUP_PAD_BOTTOM
    const padBottom = group.labelPosition === "bottom-left" ? GROUP_PAD_TOP : GROUP_PAD_BOTTOM
    const x = Math.floor((minX - GROUP_PAD_X) / GRID) * GRID
    const y = Math.floor((minY - padTop) / GRID) * GRID
    const right = Math.ceil((maxX + GROUP_PAD_X) / GRID) * GRID
    const bottom = Math.ceil((maxY + padBottom) / GRID) * GRID
    return { ...group, x, y, w: right - x, h: bottom - y }
  })
  let links = diagram.links
  if (options.clearWaypoints === true) {
    links = links.map(link => {
      if (link.waypoints === undefined) return link
      const copy = { ...link }
      delete copy.waypoints
      return copy
    })
  }

  return { ok: true, diagram: { ...diagram, groups, blocks, links } }
}
