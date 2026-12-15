import {
  computeAllPortGeometry,
  computePortGeometry,
  computeRecommendedBlockSize,
  expandRect,
  pointInRectStrict,
  rectsOverlap,
  segmentIntersectsRectStrict,
} from "./geometry.ts"
import type { PortGeometry, Rect } from "./geometry.ts"
import { compareIds, SideSchema } from "./model.ts"
import type { Block, Diagram, Id, Link, Point, Port, Side } from "./model.ts"
import { BLOCK_OBSTACLE_MARGIN, computeTrunkGroups, routeLinks } from "./router.ts"
import { buildScene, computeGroupHeaderRect } from "./scene.ts"
import type { RoutedLink, Scene, SceneOptions, TextMeasurer } from "./scene.ts"

export interface CrossingFinding {
  linkA: Id
  linkB: Id
  point: Point
}

export type CrossingSuggestion =
  | { kind: "reorder-ports"; crossingsBefore: number; crossingsAfter: number }
  | { kind: "move-port"; blockId: Id; portId: Id; fromSide: Side; toSide: Side; crossingsBefore: number; crossingsAfter: number }

export interface JogFinding {
  linkId: Id
  axis: "x" | "y"
  jogPx: number
  suggestedBlockId: Id
  dx: number
  dy: number
}

export interface PortOrderSuggestion {
  blockId: Id
  side: Side
  currentOrder: Id[]
  suggestedOrder: Id[]
}

export interface LabelOverlapFinding {
  linkId: Id
  label: string
  overlaps: string[]
  labelWidth: number
  availableGap?: number
  suggestion: string
}

export interface GroupHeaderHitFinding {
  linkId: Id
  groupId: Id
  groupLabel: string
}

export interface TruncatedTitleFinding {
  blockId: Id
  title: string
  currentWidth: number
  recommendedWidth: number
}

export interface CrowdedPortsFinding {
  blockId: Id
  currentSize: { w: number; h: number }
  recommendedSize: { w: number; h: number }
}

export interface RouteIssueFinding {
  linkId: Id
  kind: "blocked-route" | "waypoint-in-block"
}

export interface DiagramDiagnosticsSummary {
  clean: boolean
  routeIssues: number
  crossings: number
  avoidableCrossings: number
  forcedCrossings: number
  portOrderSuggestions: number
  labelOverlaps: number
  groupHeaderHits: number
  truncatedTitles: number
  crowdedPorts: number
  minorJogs: number
}

export interface DiagramDiagnostics {
  summary: DiagramDiagnosticsSummary
  routeIssues: RouteIssueFinding[]
  crossings: CrossingFinding[]
  crossingSuggestions: CrossingSuggestion[]
  portSuggestions: PortOrderSuggestion[]
  labelOverlaps: LabelOverlapFinding[]
  groupHeaderHits: GroupHeaderHitFinding[]
  truncatedTitles: TruncatedTitleFinding[]
  crowdedPorts: CrowdedPortsFinding[]
  minorJogs: JogFinding[]
}

const defaultMeasure: TextMeasurer = (text, fontSize, bold) =>
  Array.from(text).length * fontSize * (bold ? 0.68 : 0.6)

const GRID = 8
const EPS = 0.01

function snapUp(value: number): number {
  return Math.ceil(value / GRID) * GRID
}

function simplifyOrthogonal(points: readonly Point[]): Point[] {
  const out: Point[] = []
  for (const point of points) {
    const prev = out.at(-1)
    if (prev && Math.abs(prev.x - point.x) < EPS && Math.abs(prev.y - point.y) < EPS) continue
    const prev2 = out.at(-2)
    if (prev && prev2) {
      const sameX = Math.abs(prev2.x - prev.x) < EPS && Math.abs(prev.x - point.x) < EPS
      const sameY = Math.abs(prev2.y - prev.y) < EPS && Math.abs(prev.y - point.y) < EPS
      if (sameX || sameY) out.pop()
    }
    out.push(point)
  }
  return out
}

function segmentsCrossProperly(a1: Point, a2: Point, b1: Point, b2: Point): Point | undefined {
  const aHoriz = Math.abs(a1.y - a2.y) < EPS
  const bHoriz = Math.abs(b1.y - b2.y) < EPS
  if (aHoriz === bHoriz) return undefined

  const h1 = aHoriz ? a1 : b1
  const h2 = aHoriz ? a2 : b2
  const v1 = aHoriz ? b1 : a1
  const v2 = aHoriz ? b2 : a2

  const minX = Math.min(h1.x, h2.x) + EPS
  const maxX = Math.max(h1.x, h2.x) - EPS
  const minY = Math.min(v1.y, v2.y) + EPS
  const maxY = Math.max(v1.y, v2.y) - EPS
  const x = v1.x
  const y = h1.y
  if (x > minX && x < maxX && y > minY && y < maxY) {
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 }
  }
  return undefined
}

function computeSideOrder(
  block: Block,
  side: Side,
  diagram: Diagram,
  geometry: Map<Id, Map<Id, { point: Point }>>,
): Id[] {
  const ports = block.ports[side]
  if (ports.length <= 1) return ports.map(port => port.id)
  const horizontal = side === "top" || side === "bottom"

  const scores = new Map<Id, { connected: boolean; barycenter: number; originalIndex: number }>()
  for (const [index, port] of ports.entries()) {
    const coords: number[] = []
    for (const link of diagram.links) {
      if (link.display === "label") continue
      let targetPoint: Point | undefined
      if (link.from.blockId === block.id && link.from.portId === port.id) {
        targetPoint = link.waypoints?.[0] ?? geometry.get(link.to.blockId)?.get(link.to.portId)?.point
      } else if (link.to.blockId === block.id && link.to.portId === port.id) {
        targetPoint = link.waypoints?.at(-1) ?? geometry.get(link.from.blockId)?.get(link.from.portId)?.point
      }
      if (!targetPoint) continue
      coords.push(horizontal ? targetPoint.x : targetPoint.y)
    }
    if (coords.length > 0) {
      const avg = coords.reduce((sum, value) => sum + value, 0) / coords.length
      scores.set(port.id, { connected: true, barycenter: avg, originalIndex: index })
    } else {
      scores.set(port.id, { connected: false, barycenter: Infinity, originalIndex: index })
    }
  }

  return [...ports]
    .sort((a, b) => {
      const sa = scores.get(a.id)!
      const sb = scores.get(b.id)!
      if (sa.connected !== sb.connected) return sa.connected ? -1 : 1
      if (sa.connected && Math.abs(sa.barycenter - sb.barycenter) > 1) {
        return sa.barycenter - sb.barycenter
      }
      return sa.originalIndex - sb.originalIndex
    })
    .map(port => port.id)
}

export function optimizePortOrder(
  diagram: Diagram,
): { diagram: Diagram; reorderedSides: Array<{ blockId: Id; side: Side; portIds: Id[] }> } {
  let current = diagram
  // Update port geometry incrementally per block so facing crossed pairs stabilize instead of oscillating.
  for (let pass = 0; pass < 2; pass++) {
    const geometry = computeAllPortGeometry(current.blocks)
    let changed = false
    const nextBlocks = current.blocks.map(block => {
      let blockChanged = false
      const nextPorts = { ...block.ports }
      for (const side of SideSchema.options) {
        const ports = block.ports[side]
        if (ports.length <= 1) continue
        const orderedIds = computeSideOrder(block, side, current, geometry)
        const same = orderedIds.every((id, index) => ports[index]!.id === id)
        if (!same) {
          const byId = new Map<Id, Port>(ports.map(port => [port.id, port]))
          nextPorts[side] = orderedIds.map(id => byId.get(id)!)
          blockChanged = true
          changed = true
        }
      }
      if (!blockChanged) return block
      const updated = { ...block, ports: nextPorts }
      geometry.set(block.id, computePortGeometry(updated))
      return updated
    })
    if (!changed) break
    current = { ...current, blocks: nextBlocks }
  }

  const reorderedSides: Array<{ blockId: Id; side: Side; portIds: Id[] }> = []
  const beforeById = new Map(diagram.blocks.map(block => [block.id, block]))
  for (const block of current.blocks) {
    const before = beforeById.get(block.id)!
    for (const side of SideSchema.options) {
      const prevIds = before.ports[side].map(port => port.id)
      const nextIds = block.ports[side].map(port => port.id)
      if (prevIds.some((id, index) => nextIds[index] !== id)) {
        reorderedSides.push({ blockId: block.id, side, portIds: nextIds })
      }
    }
  }
  return { diagram: current, reorderedSides }
}

function measureCorridorGap(source: Block, target: Block): number | undefined {
  const horizOverlap = Math.min(source.x + source.w, target.x + target.w) - Math.max(source.x, target.x)
  const vertOverlap = Math.min(source.y + source.h, target.y + target.h) - Math.max(source.y, target.y)
  if (vertOverlap > 0 && horizOverlap < 0) return Math.round(-horizOverlap)
  if (horizOverlap > 0 && vertOverlap < 0) return Math.round(-vertOverlap)
  return undefined
}

const MAX_CROSSING_TRIALS = 24
const MAX_CROSSING_STEPS = 4
const MAX_TOTAL_DETOUR_PX = 200
const MIN_JOG_PX = 2
const MAX_JOG_PX = 32
const STRAIGHT_TOL_PX = 2

function findCrossings(
  routes: ReadonlyMap<Id, RoutedLink>,
  trunkGroups?: ReadonlyMap<Id, string>,
): {
  routeList: Array<{ id: Id; points: Point[] }>
  crossings: CrossingFinding[]
} {
  const routeList = [...routes.values()]
    .sort((a, b) => compareIds(a.id, b.id))
    .map(route => ({ id: route.id, points: simplifyOrthogonal(route.points) }))
  const crossings: CrossingFinding[] = []
  for (let i = 0; i < routeList.length; i++) {
    const routeA = routeList[i]!
    const trunkA = trunkGroups?.get(routeA.id)
    for (let j = i + 1; j < routeList.length; j++) {
      const routeB = routeList[j]!
      if (trunkA !== undefined && trunkA === trunkGroups?.get(routeB.id)) continue
      for (let sa = 1; sa < routeA.points.length; sa++) {
        for (let sb = 1; sb < routeB.points.length; sb++) {
          const hit = segmentsCrossProperly(
            routeA.points[sa - 1]!, routeA.points[sa]!,
            routeB.points[sb - 1]!, routeB.points[sb]!,
          )
          if (hit) crossings.push({ linkA: routeA.id, linkB: routeB.id, point: hit })
        }
      }
    }
  }
  return { routeList, crossings }
}

function polylineLength(points: readonly Point[]): number {
  let length = 0
  for (let i = 1; i < points.length; i++) {
    length += Math.abs(points[i]!.x - points[i - 1]!.x) + Math.abs(points[i]!.y - points[i - 1]!.y)
  }
  return length
}

function totalRouteLength(routes: ReadonlyMap<Id, RoutedLink>): number {
  let total = 0
  for (const route of routes.values()) total += polylineLength(route.points)
  return total
}

function findPortSide(block: Block, portId: Id): Side | undefined {
  for (const side of SideSchema.options) {
    if (block.ports[side].some(port => port.id === portId)) return side
  }
  return undefined
}

function movePortToSide(diagram: Diagram, blockId: Id, portId: Id, targetSide: Side): Diagram {
  const nextBlocks = diagram.blocks.map(block => {
    if (block.id !== blockId) return block
    const currentSide = findPortSide(block, portId)
    if (!currentSide || currentSide === targetSide) return block
    const port = block.ports[currentSide].find(item => item.id === portId)!
    return {
      ...block,
      ports: {
        ...block.ports,
        [currentSide]: block.ports[currentSide].filter(item => item.id !== portId),
        [targetSide]: [...block.ports[targetSide], port],
      },
    }
  })
  const nextLinks = diagram.links.map(link => {
    const attached = (link.from.blockId === blockId && link.from.portId === portId) ||
      (link.to.blockId === blockId && link.to.portId === portId)
    if (!attached || !link.waypoints?.length) return link
    const { waypoints: _removed, ...rest } = link
    return rest
  })
  return { ...diagram, blocks: nextBlocks, links: nextLinks }
}

function analyzeCrossings(
  diagram: Diagram,
  baseRoutes: ReadonlyMap<Id, RoutedLink>,
  baseCrossings: readonly CrossingFinding[],
): { avoidableCount: number; forcedCount: number; suggestions: CrossingSuggestion[] } {
  if (baseCrossings.length === 0) {
    return { avoidableCount: 0, forcedCount: 0, suggestions: [] }
  }

  let bestDiagram = diagram
  let bestRoutes = baseRoutes
  let bestCrossings: readonly CrossingFinding[] = baseCrossings
  let bestLength = totalRouteLength(baseRoutes)
  const suggestions: CrossingSuggestion[] = []
  let trials = 0

  // Step 0: test free same-side port reordering first.
  const reordered = optimizePortOrder(diagram)
  if (reordered.reorderedSides.length > 0) {
    trials++
    const trialRoutes = routeLinks(reordered.diagram, computeAllPortGeometry(reordered.diagram.blocks))
    const hasRouteIssue = [...trialRoutes.values()].some(route => route.issue !== undefined)
    if (!hasRouteIssue) {
      const trialCrossings = findCrossings(trialRoutes, computeTrunkGroups(reordered.diagram.links)).crossings
      if (trialCrossings.length < bestCrossings.length) {
        suggestions.push({
          kind: "reorder-ports",
          crossingsBefore: bestCrossings.length,
          crossingsAfter: trialCrossings.length,
        })
        bestDiagram = reordered.diagram
        bestRoutes = trialRoutes
        bestCrossings = trialCrossings
        bestLength = totalRouteLength(trialRoutes)
      }
    }
  }

  // Greedy single-port side moves at fixed block positions (bounded trials).
  for (let step = 0; step < MAX_CROSSING_STEPS && bestCrossings.length > 0 && trials < MAX_CROSSING_TRIALS; step++) {
    const involvedLinks = new Set<Id>()
    for (const crossing of bestCrossings) {
      involvedLinks.add(crossing.linkA)
      involvedLinks.add(crossing.linkB)
    }

    const endpointKeys = new Set<string>()
    const endpoints: Array<{ blockId: Id; portId: Id }> = []
    for (const link of bestDiagram.links) {
      if (!involvedLinks.has(link.id)) continue
      for (const endpoint of [link.from, link.to]) {
        const key = `${endpoint.blockId}\0${endpoint.portId}`
        if (endpointKeys.has(key)) continue
        endpointKeys.add(key)
        endpoints.push(endpoint)
      }
    }
    endpoints.sort((a, b) => compareIds(a.blockId, b.blockId) || compareIds(a.portId, b.portId))

    const blocksById = new Map(bestDiagram.blocks.map(block => [block.id, block]))
    let bestMove: {
      diagram: Diagram
      routes: Map<Id, RoutedLink>
      crossings: CrossingFinding[]
      totalLength: number
      blockId: Id
      portId: Id
      fromSide: Side
      toSide: Side
    } | undefined

    for (const { blockId, portId } of endpoints) {
      if (trials >= MAX_CROSSING_TRIALS) break
      const block = blocksById.get(blockId)
      if (!block) continue
      const fromSide = findPortSide(block, portId)
      if (!fromSide) continue

      const attachedIds = bestDiagram.links
        .filter(link =>
          link.display !== "label" &&
          bestRoutes.has(link.id) &&
          ((link.from.blockId === blockId && link.from.portId === portId) ||
           (link.to.blockId === blockId && link.to.portId === portId)),
        )
        .map(link => link.id)

      for (const toSide of SideSchema.options) {
        if (toSide === fromSide) continue
        if (trials >= MAX_CROSSING_TRIALS) break
        trials++

        const moved = movePortToSide(bestDiagram, blockId, portId, toSide)
        const trialDiagram = optimizePortOrder(moved).diagram
        const trialRoutes = routeLinks(trialDiagram, computeAllPortGeometry(trialDiagram.blocks))
        if ([...trialRoutes.values()].some(route => route.issue !== undefined)) continue

        const trialLength = totalRouteLength(trialRoutes)
        if (trialLength > bestLength + MAX_TOTAL_DETOUR_PX) continue

        let linkDetourTooLarge = false
        for (const linkId of attachedIds) {
          const prevRoute = bestRoutes.get(linkId)
          const nextRoute = trialRoutes.get(linkId)
          if (!prevRoute || !nextRoute) continue
          const prevLen = polylineLength(prevRoute.points)
          const nextLen = polylineLength(nextRoute.points)
          if (nextLen > prevLen + Math.max(120, prevLen * 0.45)) {
            linkDetourTooLarge = true
            break
          }
        }
        if (linkDetourTooLarge) continue

        const trialCrossings = findCrossings(trialRoutes, computeTrunkGroups(trialDiagram.links)).crossings
        if (trialCrossings.length >= bestCrossings.length) continue
        const better = !bestMove ||
          trialCrossings.length < bestMove.crossings.length ||
          (trialCrossings.length === bestMove.crossings.length && trialLength < bestMove.totalLength)
        if (better) {
          bestMove = {
            diagram: trialDiagram,
            routes: trialRoutes,
            crossings: trialCrossings,
            totalLength: trialLength,
            blockId,
            portId,
            fromSide,
            toSide,
          }
        }
      }
    }

    if (!bestMove) break
    suggestions.push({
      kind: "move-port",
      blockId: bestMove.blockId,
      portId: bestMove.portId,
      fromSide: bestMove.fromSide,
      toSide: bestMove.toSide,
      crossingsBefore: bestCrossings.length,
      crossingsAfter: bestMove.crossings.length,
    })
    bestDiagram = bestMove.diagram
    bestRoutes = bestMove.routes
    bestCrossings = bestMove.crossings
    bestLength = bestMove.totalLength
  }

  return {
    avoidableCount: baseCrossings.length - bestCrossings.length,
    forcedCount: bestCrossings.length,
    suggestions,
  }
}

function facingShiftAxis(from: PortGeometry, to: PortGeometry): { axis: "x" | "y"; delta: number } | undefined {
  const horizFacing =
    (from.side === "right" && to.side === "left" && from.point.x < to.point.x) ||
    (from.side === "left" && to.side === "right" && from.point.x > to.point.x)
  if (horizFacing) return { axis: "y", delta: to.point.y - from.point.y }

  const vertFacing =
    (from.side === "bottom" && to.side === "top" && from.point.y < to.point.y) ||
    (from.side === "top" && to.side === "bottom" && from.point.y > to.point.y)
  if (vertFacing) return { axis: "x", delta: to.point.x - from.point.x }

  return undefined
}

function containsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
}

function findMinorJogs(
  diagram: Diagram,
  portGeometry: ReadonlyMap<Id, ReadonlyMap<Id, PortGeometry>>,
  groupHeaders: readonly { group: { id: Id; x: number; y: number; w: number; h: number }; rect: Rect }[],
): JogFinding[] {
  const blocksById = new Map(diagram.blocks.map(block => [block.id, block]))
  const incidentByBlock = new Map<Id, Link[]>()
  for (const block of diagram.blocks) incidentByBlock.set(block.id, [])
  for (const link of diagram.links) {
    if (link.display === "label") continue
    incidentByBlock.get(link.from.blockId)?.push(link)
    if (link.to.blockId !== link.from.blockId) incidentByBlock.get(link.to.blockId)?.push(link)
  }

  function canShiftSafely(block: Block, axis: "x" | "y", shift: number, targetLinkId: Id): boolean {
    const shifted: Rect = axis === "x"
      ? { x: block.x + shift, y: block.y, w: block.w, h: block.h }
      : { x: block.x, y: block.y + shift, w: block.w, h: block.h }

    const shiftedObstacle = expandRect(shifted, BLOCK_OBSTACLE_MARGIN)
    for (const other of diagram.blocks) {
      if (other.id === block.id) continue
      if (rectsOverlap(shiftedObstacle, other)) return false
    }
    for (const { group, rect: headerRect } of groupHeaders) {
      if (containsRect(group, block)) {
        if (!containsRect(group, shifted) || rectsOverlap(shifted, headerRect)) return false
      }
    }
    // Reject shifts whose expanded obstacle box would invalidate any existing manual waypoint or fixed span.
    for (const anyLink of diagram.links) {
      if (!anyLink.waypoints?.length) continue
      for (let i = 0; i < anyLink.waypoints.length; i++) {
        const wp = anyLink.waypoints[i]!
        if (pointInRectStrict(wp, shiftedObstacle)) return false
        const nextWp = anyLink.waypoints[i + 1]
        if (wp.axisToNext && nextWp && segmentIntersectsRectStrict(wp, nextWp, shiftedObstacle)) return false
      }
    }
    for (const otherLink of incidentByBlock.get(block.id) ?? []) {
      if (otherLink.id === targetLinkId || otherLink.from.blockId === otherLink.to.blockId) continue
      const fromGeom = portGeometry.get(otherLink.from.blockId)?.get(otherLink.from.portId)
      const toGeom = portGeometry.get(otherLink.to.blockId)?.get(otherLink.to.portId)
      if (!fromGeom || !toGeom) continue
      const facing = facingShiftAxis(fromGeom, toGeom)
      if (facing && facing.axis === axis && Math.abs(facing.delta) <= STRAIGHT_TOL_PX) return false
    }
    return true
  }

  const findings: JogFinding[] = []
  for (const link of diagram.links) {
    if (link.display === "label" || link.waypoints?.length || link.from.blockId === link.to.blockId) continue
    const fromGeom = portGeometry.get(link.from.blockId)?.get(link.from.portId)
    const toGeom = portGeometry.get(link.to.blockId)?.get(link.to.portId)
    if (!fromGeom || !toGeom) continue

    const facing = facingShiftAxis(fromGeom, toGeom)
    if (!facing) continue
    const absDelta = Math.abs(facing.delta)
    if (absDelta <= MIN_JOG_PX || absDelta > MAX_JOG_PX) continue

    const shift = Math.round(facing.delta)
    const fromBlock = blocksById.get(link.from.blockId)!
    const toBlock = blocksById.get(link.to.blockId)!
    const candidates: Array<{ block: Block; shift: number; degree: number }> = []
    if (canShiftSafely(fromBlock, facing.axis, shift, link.id)) {
      candidates.push({ block: fromBlock, shift, degree: incidentByBlock.get(fromBlock.id)!.length })
    }
    if (canShiftSafely(toBlock, facing.axis, -shift, link.id)) {
      candidates.push({ block: toBlock, shift: -shift, degree: incidentByBlock.get(toBlock.id)!.length })
    }
    if (!candidates.length) continue

    candidates.sort((a, b) => a.degree - b.degree || compareIds(a.block.id, b.block.id))
    const chosen = candidates[0]!
    findings.push({
      linkId: link.id,
      axis: facing.axis,
      jogPx: Math.round(absDelta),
      suggestedBlockId: chosen.block.id,
      dx: facing.axis === "x" ? chosen.shift : 0,
      dy: facing.axis === "y" ? chosen.shift : 0,
    })
  }
  findings.sort((a, b) => compareIds(a.linkId, b.linkId))
  return findings
}

export function diagnoseScene(scene: Scene, measureText: TextMeasurer = defaultMeasure): DiagramDiagnostics {
  const { document: diagram, routes, annotations, contracts, noteBounds, issues } = scene
  const blocksById = new Map(diagram.blocks.map(block => [block.id, block]))
  const linksById = new Map(diagram.links.map(link => [link.id, link]))

  const routeIssues: RouteIssueFinding[] = []
  for (const issue of issues) {
    if (issue.kind === "blocked-route" || issue.kind === "waypoint-in-block") {
      routeIssues.push({ linkId: issue.entityId, kind: issue.kind })
    }
  }

  // 1. Proper orthogonal crossings between distinct links, classified as avoidable vs layout-forced.
  const trunkGroups = computeTrunkGroups(diagram.links)
  const { routeList, crossings } = findCrossings(routes, trunkGroups)
  const crossingAnalysis = analyzeCrossings(diagram, routes, crossings)

  // 2. Port ordering mismatches derived from the incremental optimizer so diagnostics match layout(portsOnly: true).
  const portSuggestions: PortOrderSuggestion[] = optimizePortOrder(diagram).reorderedSides.map(({ blockId, side, portIds }) => ({
    blockId,
    side,
    currentOrder: blocksById.get(blockId)!.ports[side].map(port => port.id),
    suggestedOrder: portIds,
  }))

  // 3. Group header collisions with link polylines.
  const groupHeaders = diagram.groups.map(group => ({
    group,
    rect: computeGroupHeaderRect(group, measureText),
  }))
  const groupHeaderHits: GroupHeaderHitFinding[] = []
  for (const route of routeList) {
    for (const { group, rect } of groupHeaders) {
      let hits = false
      for (let i = 1; i < route.points.length; i++) {
        if (segmentIntersectsRectStrict(route.points[i - 1]!, route.points[i]!, rect)) {
          hits = true
          break
        }
      }
      if (hits) groupHeaderHits.push({ linkId: route.id, groupId: group.id, groupLabel: group.label })
    }
  }

  // 4. Link label overlaps with blocks, group headers, notes, or other link labels.
  const placedAnnotations = [...annotations.values()]
  const labelOverlaps: LabelOverlapFinding[] = []
  for (const annotation of placedAnnotations) {
    const link = linksById.get(annotation.linkId)!
    const overlaps: string[] = []
    for (const block of diagram.blocks) {
      if (rectsOverlap(annotation.bounds, block)) overlaps.push(`block:${block.id}`)
    }
    for (const { group, rect } of groupHeaders) {
      if (rectsOverlap(annotation.bounds, rect)) overlaps.push(`group-header:${group.id}`)
    }
    for (const [noteId, rect] of noteBounds) {
      if (rectsOverlap(annotation.bounds, rect)) overlaps.push(`note:${noteId}`)
    }
    for (const other of placedAnnotations) {
      if (other.linkId === annotation.linkId) continue
      if (rectsOverlap(annotation.bounds, other.bounds)) overlaps.push(`label:${other.linkId}`)
    }
    for (const flag of scene.netFlags) {
      if (rectsOverlap(annotation.bounds, flag.bounds)) overlaps.push(`net-flag:${flag.blockId}.${flag.portId}`)
    }
    if (!overlaps.length) continue

    const source = blocksById.get(link.from.blockId)!
    const target = blocksById.get(link.to.blockId)!
    const availableGap = measureCorridorGap(source, target)
    const labelWidth = Math.ceil(annotation.bounds.w)
    let suggestion = "Shorten the label or move adjacent blocks apart."
    if (availableGap !== undefined && labelWidth + 16 > availableGap) {
      const delta = snapUp(labelWidth + 16 - availableGap)
      suggestion = `Widen gap between ${source.id} and ${target.id} by +${delta} px (label ${labelWidth}px > gap ${availableGap}px) or shorten label.`
    } else if (overlaps.some(hit => hit.startsWith("group-header:"))) {
      suggestion = "Increase top padding inside the group frame by +24..32 px so routes stay below its header."
    }
    const finding: LabelOverlapFinding = {
      linkId: link.id,
      label: link.label,
      overlaps,
      labelWidth,
      suggestion,
    }
    if (availableGap !== undefined) finding.availableGap = availableGap
    labelOverlaps.push(finding)
  }

  // Also check EDA net-label flags for collisions with other blocks, headers, notes, or peer flags.
  for (const flag of scene.netFlags) {
    const overlaps: string[] = []
    for (const block of diagram.blocks) {
      if (block.id === flag.blockId) continue
      if (rectsOverlap(flag.bounds, block)) overlaps.push(`block:${block.id}`)
    }
    for (const { group, rect } of groupHeaders) {
      if (rectsOverlap(flag.bounds, rect)) overlaps.push(`group-header:${group.id}`)
    }
    for (const [noteId, rect] of noteBounds) {
      if (rectsOverlap(flag.bounds, rect)) overlaps.push(`note:${noteId}`)
    }
    for (const other of scene.netFlags) {
      if (other.id === flag.id) continue
      if (rectsOverlap(flag.bounds, other.bounds)) overlaps.push(`net-flag:${other.blockId}.${other.portId}`)
    }
    if (!overlaps.length) continue
    labelOverlaps.push({
      linkId: flag.linkIds[0] ?? `${flag.blockId}:${flag.portId}`,
      label: flag.label,
      overlaps,
      labelWidth: Math.ceil(flag.bounds.w),
      suggestion: `Widen clearance beside ${flag.blockId}.${flag.portId} or shorten net label "${flag.label}".`,
    })
  }

  // 5. Truncated block titles and crowded ports.
  const blockNoteIndices = new Map(contracts.blocks.map(entry => [entry.block.id, entry.index]))
  const overflowBlocks = new Set(issues.filter(issue => issue.kind === "text-overflow").map(issue => issue.entityId))
  const truncatedTitles: TruncatedTitleFinding[] = []
  const crowdedPorts: CrowdedPortsFinding[] = []

  for (const block of diagram.blocks) {
    const noteIndex = blockNoteIndices.get(block.id)
    const badgeWidth = noteIndex !== undefined ? measureText(`[B${noteIndex}]`, 10, true) + 6 : 0
    const titleWidth = measureText(block.title, 14, true)
    const neededWidth = snapUp(titleWidth + badgeWidth + 16)
    if (neededWidth > block.w) {
      truncatedTitles.push({
        blockId: block.id,
        title: block.title,
        currentWidth: block.w,
        recommendedWidth: neededWidth,
      })
    }

    const recommended = computeRecommendedBlockSize(block)
    if (overflowBlocks.has(block.id) || block.w < recommended.minW || block.h < recommended.minH) {
      crowdedPorts.push({
        blockId: block.id,
        currentSize: { w: block.w, h: block.h },
        recommendedSize: { w: snapUp(Math.max(block.w, recommended.minW)), h: snapUp(Math.max(block.h, recommended.minH)) },
      })
    }
  }

  // 6. Small single-block alignment jogs that can be straightened safely.
  const minorJogs = findMinorJogs(diagram, scene.portGeometry, groupHeaders)

  const summary: DiagramDiagnosticsSummary = {
    clean: routeIssues.length === 0 && crossingAnalysis.avoidableCount === 0 && portSuggestions.length === 0 &&
      labelOverlaps.length === 0 && groupHeaderHits.length === 0 && truncatedTitles.length === 0 &&
      crowdedPorts.length === 0 && minorJogs.length === 0,
    routeIssues: routeIssues.length,
    crossings: crossings.length,
    avoidableCrossings: crossingAnalysis.avoidableCount,
    forcedCrossings: crossingAnalysis.forcedCount,
    portOrderSuggestions: portSuggestions.length,
    labelOverlaps: labelOverlaps.length,
    groupHeaderHits: groupHeaderHits.length,
    truncatedTitles: truncatedTitles.length,
    crowdedPorts: crowdedPorts.length,
    minorJogs: minorJogs.length,
  }

  return {
    summary,
    routeIssues,
    crossings,
    crossingSuggestions: crossingAnalysis.suggestions,
    portSuggestions,
    labelOverlaps,
    groupHeaderHits,
    truncatedTitles,
    crowdedPorts,
    minorJogs,
  }
}

export function diagnoseDiagram(diagram: Diagram, options: SceneOptions = {}): DiagramDiagnostics {
  const scene = buildScene(diagram, {
    showInterfaceBadges: options.showInterfaceBadges ?? false,
    showContractCallouts: options.showContractCallouts ?? true,
    ...(options.measureText ? { measureText: options.measureText } : {}),
  })
  return diagnoseScene(scene, options.measureText ?? defaultMeasure)
}

export function formatDiagnosticsOneLine(summary: DiagramDiagnosticsSummary): string {
  if (summary.clean) return "Geometry: clean (0 avoidable crossings, 0 overlaps)."
  const parts: string[] = []
  if (summary.routeIssues) parts.push(`${summary.routeIssues} route issue(s)`)
  if (summary.avoidableCrossings > 0) {
    if (summary.forcedCrossings > 0) {
      parts.push(`${summary.crossings} crossing(s) (${summary.avoidableCrossings} avoidable, >=${summary.forcedCrossings} layout-forced)`)
    } else {
      parts.push(`${summary.avoidableCrossings} crossing(s)`)
    }
  }
  if (summary.portOrderSuggestions) parts.push(`${summary.portOrderSuggestions} port-order hint(s)`)
  if (summary.labelOverlaps) parts.push(`${summary.labelOverlaps} label overlap(s)`)
  if (summary.groupHeaderHits) parts.push(`${summary.groupHeaderHits} group-header hit(s)`)
  if (summary.truncatedTitles) parts.push(`${summary.truncatedTitles} truncated title(s)`)
  if (summary.crowdedPorts) parts.push(`${summary.crowdedPorts} crowded port side(s)`)
  if (summary.minorJogs) parts.push(`${summary.minorJogs} minor jog(s)`)
  return `Geometry: ${parts.join(", ")} (call diagnose for details).`
}

export function formatDiagnosticsDetail(report: DiagramDiagnostics): string {
  if (report.summary.clean) return "Geometry is clean: zero avoidable crossings, label overlaps, group-header hits, truncated titles, or minor jogs."
  const lines: string[] = []
  for (const item of report.routeIssues) {
    lines.push(`- [route] ${item.linkId}: ${item.kind}`)
  }
  for (const item of report.portSuggestions) {
    lines.push(`- [port-order] ${item.blockId}.${item.side}: reorder [${item.currentOrder.join(", ")}] -> [${item.suggestedOrder.join(", ")}]`)
  }
  if (report.summary.avoidableCrossings > 0) {
    if (report.summary.forcedCrossings > 0) {
      lines.push(`Crossings: ${report.summary.crossings} total (${report.summary.avoidableCrossings} avoidable, at least ${report.summary.forcedCrossings} will remain at the current block layout):`)
    }
    for (const item of report.crossings) {
      lines.push(`- [crossing] ${item.linkA} x ${item.linkB} at (${item.point.x}, ${item.point.y})`)
    }
    for (const hint of report.crossingSuggestions) {
      if (hint.kind === "reorder-ports") {
        lines.push(`  -> fix: run layout(portsOnly: true) (crossings ${hint.crossingsBefore} -> ${hint.crossingsAfter})`)
      } else {
        lines.push(`  -> fix: move ${hint.blockId}.${hint.portId} from ${hint.fromSide} to ${hint.toSide} (crossings ${hint.crossingsBefore} -> ${hint.crossingsAfter})`)
      }
    }
  }
  for (const item of report.groupHeaderHits) {
    lines.push(`- [group-header] ${item.linkId} crosses header of ${item.groupId} ("${item.groupLabel}")`)
  }
  for (const item of report.labelOverlaps) {
    lines.push(`- [label-overlap] ${item.linkId} ("${item.label}") overlaps ${item.overlaps.join(", ")}. ${item.suggestion}`)
  }
  for (const item of report.truncatedTitles) {
    lines.push(`- [truncated-title] ${item.blockId} ("${item.title}"): w=${item.currentWidth}, recommend w>=${item.recommendedWidth}`)
  }
  for (const item of report.crowdedPorts) {
    lines.push(`- [crowded-ports] ${item.blockId}: size=${item.currentSize.w}x${item.currentSize.h}, recommend >=${item.recommendedSize.w}x${item.recommendedSize.h}`)
  }
  for (const item of report.minorJogs) {
    const dir = item.axis === "y" ? "vertical" : "horizontal"
    const delta = item.axis === "y" ? `dy=${item.dy > 0 ? `+${item.dy}` : item.dy}` : `dx=${item.dx > 0 ? `+${item.dx}` : item.dx}`
    lines.push(`- [jog] ${item.linkId}: ${item.jogPx}px ${dir} jog (shift ${item.suggestedBlockId} ${delta} to straighten)`)
  }
  return lines.join("\n")
}
