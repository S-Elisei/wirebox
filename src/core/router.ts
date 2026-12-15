import { expandRect, pointInRectStrict, segmentIntersectsRectStrict } from "./geometry.ts"
import type { PortGeometry, Rect } from "./geometry.ts"
import { compareIds } from "./model.ts"
import type { Diagram, Id, Point } from "./model.ts"
import type { RoutedLink } from "./scene.ts"

export const BLOCK_OBSTACLE_MARGIN = 12
export const ENDPOINT_ESCAPE = 20
export const LANE_SEPARATION = 8
export const BEND_COST = 24
export const CROSSING_COST = 40
export const COINCIDENT_PENALTY = 6
const SHARED_TRUNK_FACTOR = 0.6

type Axis = "x" | "y"
type Direction = 0 | 1 | 2 | 3
type Interval = { start: number; end: number; trunk?: string }
type Lanes = { coordinates: number[]; intervals: Map<number, Interval[]> }
type Occupancy = Record<Axis, Lanes>

export function computeTrunkGroups(links: readonly Diagram["links"][number][]): Map<Id, string> {
  const wireLinks = links.filter(link => link.display !== "label")
  const parent = new Map<Id, Id>()
  const find = (id: Id): Id => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root)!
    let cur = id
    while (cur !== root) {
      const next = parent.get(cur)!
      parent.set(cur, root)
      cur = next
    }
    return root
  }
  const union = (a: Id, b: Id): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    if (compareIds(ra, rb) < 0) parent.set(rb, ra)
    else parent.set(ra, rb)
  }

  const byPortInterface = new Map<string, Id>()
  for (const link of wireLinks) {
    parent.set(link.id, link.id)
  }
  for (const link of wireLinks) {
    for (const endpoint of [link.from, link.to]) {
      const key = `${link.interfaceId}\0${endpoint.blockId}\0${endpoint.portId}`
      const first = byPortInterface.get(key)
      if (first === undefined) byPortInterface.set(key, link.id)
      else union(first, link.id)
    }
  }

  const counts = new Map<Id, number>()
  for (const link of wireLinks) {
    const root = find(link.id)
    counts.set(root, (counts.get(root) ?? 0) + 1)
  }

  const result = new Map<Id, string>()
  for (const link of wireLinks) {
    const root = find(link.id)
    if ((counts.get(root) ?? 0) >= 2) result.set(link.id, root)
  }
  return result
}

const DIRECTIONS = [
  { axis: "x", step: 1, reverse: 1 },
  { axis: "x", step: -1, reverse: 0 },
  { axis: "y", step: 1, reverse: 3 },
  { axis: "y", step: -1, reverse: 2 },
] as const

function heading(from: Point, to: Point): Direction {
  if (from.x !== to.x) return from.x < to.x ? 0 : 1
  return from.y < to.y ? 2 : 3
}

function samePoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y
}

function manhattan(a: Point, b: Point): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
}

function escape(port: PortGeometry): Point {
  return {
    x: port.point.x + ENDPOINT_ESCAPE * port.normal.x,
    y: port.point.y + ENDPOINT_ESCAPE * port.normal.y,
  }
}

function simplify(points: readonly Point[]): Point[] {
  const simplified: Point[] = []
  for (const point of points) {
    const previous = simplified.at(-1)
    if (previous && samePoint(previous, point)) continue
    const beforePrevious = simplified.at(-2)
    if (previous && beforePrevious && heading(beforePrevious, previous) === heading(previous, point)) {
      simplified.pop()
    }
    simplified.push(point)
  }
  return simplified
}

function lowerBound(values: readonly number[], value: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (values[mid]! < value) low = mid + 1
    else high = mid
  }
  return low
}

function occupy(points: readonly Point[], occupied: Occupancy, trunk?: string): void {
  const segments = simplify(points)
  for (let i = 1; i < segments.length; i++) {
    const from = segments[i - 1]!
    const to = segments[i]!
    const axis = DIRECTIONS[heading(from, to)].axis
    const coordinate = axis === "x" ? from.y : from.x
    const lanes = occupied[axis]
    let intervals = lanes.intervals.get(coordinate)
    if (!intervals) {
      intervals = []
      lanes.intervals.set(coordinate, intervals)
      lanes.coordinates.splice(lowerBound(lanes.coordinates, coordinate), 0, coordinate)
    }
    const entry: Interval = { start: Math.min(from[axis], to[axis]), end: Math.max(from[axis], to[axis]) }
    if (trunk !== undefined) entry.trunk = trunk
    intervals.push(entry)
  }
}

function measureSegment(
  from: Point, to: Point, direction: Direction, occupied: Occupancy,
  incoming: Direction | undefined, outgoing: Direction | undefined, trunk?: string,
) {
  const axis = DIRECTIONS[direction].axis
  const otherAxis = axis === "x" ? "y" : "x"
  const coordinate = from[otherAxis]
  const start = Math.min(from[axis], to[axis])
  const end = Math.max(from[axis], to[axis])
  const length = end - start
  let bends = 0
  if (incoming !== undefined && DIRECTIONS[incoming].axis !== axis) bends++
  if (outgoing !== undefined && DIRECTIONS[outgoing].axis !== axis) bends++

  let overlap = 0
  let sameTrunkOverlap = 0
  for (const interval of occupied[axis].intervals.get(coordinate) ?? []) {
    const piece = Math.max(0, Math.min(end, interval.end) - Math.max(start, interval.start))
    if (piece === 0) continue
    if (trunk !== undefined && interval.trunk === trunk) sameTrunkOverlap = Math.max(sameTrunkOverlap, piece)
    else overlap += piece
  }

  let crossings = 0
  const perpendicular = occupied[otherAxis]
  for (let i = lowerBound(perpendicular.coordinates, start); i < perpendicular.coordinates.length; i++) {
    const lane = perpendicular.coordinates[i]!
    if (lane > end) break
    // A crossing at a graph vertex counts once, on straight continuation.
    if (lane === from[axis] && incoming !== direction) continue
    if (lane === to[axis] && outgoing !== direction) continue
    for (const interval of perpendicular.intervals.get(lane)!) {
      if (trunk !== undefined && interval.trunk === trunk) continue
      if (interval.start < coordinate && coordinate < interval.end) crossings++
    }
  }
  const effectiveLength = (length - sameTrunkOverlap) + sameTrunkOverlap * SHARED_TRUNK_FACTOR
  const cost = effectiveLength + BEND_COST * bends + CROSSING_COST * crossings + COINCIDENT_PENALTY * overlap
  return { cost, length, bends, crossings, overlap }
}

interface Span {
  from: Point
  to: Point
  incoming: Direction | undefined
  outgoing: Direction | undefined
  obstacles: readonly Rect[]
  occupied: Occupancy
  trunk?: string
}

function simpleRoute(span: Span): Point[] | undefined {
  const { from, to, incoming, outgoing, obstacles, occupied, trunk } = span
  const candidates: Point[][] = [
    [from, { x: to.x, y: from.y }, to],
    [from, { x: from.x, y: to.y }, to],
  ]
  const midpointX = from.x + (to.x - from.x) / 2
  const midpointY = from.y + (to.y - from.y) / 2
  candidates.push(
    [from, { x: midpointX, y: from.y }, { x: midpointX, y: to.y }, to],
    [from, { x: from.x, y: midpointY }, { x: to.x, y: midpointY }, to],
  )
  const [nearbyX, nearbyY] = obstacleAxes(obstacles)
  addParallelLanes(nearbyX, occupied.y)
  addParallelLanes(nearbyY, occupied.x)
  for (const x of [...nearbyX].sort((a, b) => a - b)) {
    candidates.push([from, { x, y: from.y }, { x, y: to.y }, to])
  }
  for (const y of [...nearbyY].sort((a, b) => a - b)) {
    candidates.push([from, { x: from.x, y }, { x: to.x, y }, to])
  }

  let best: { points: Point[]; cost: number; bends: number; length: number; crossings: number } | undefined
  for (const [index, candidate] of candidates.entries()) {
    if (index === 4 && best?.crossings === 0) break
    const points = simplify(candidate)
    let cost = 0
    let bends = 0
    let length = 0
    let crossings = 0
    let previous = incoming
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      const direction = heading(a, b)
      const reverse = DIRECTIONS[direction].reverse
      const after = i === points.length - 1 ? outgoing : undefined
      if (previous === reverse || after === reverse ||
          obstacles.some(rect => segmentIntersectsRectStrict(a, b, rect))) {
        cost = Infinity
        break
      }
      const measure = measureSegment(a, b, direction, occupied, previous, after, trunk)
      if (measure.overlap > 0) {
        cost = Infinity
        break
      }
      cost += measure.cost
      bends += measure.bends
      length += measure.length
      crossings += measure.crossings
      previous = direction
    }
    if (cost === Infinity) continue
    if (!best || cost - best.cost < 0 ||
        (cost === best.cost && (bends - best.bends || length - best.length) < 0)) {
      best = { points, cost, bends, length, crossings }
    }
  }
  return best?.points
}

function obstacleAxes(obstacles: readonly Rect[]): [Set<number>, Set<number>] {
  const xs = new Set<number>()
  const ys = new Set<number>()
  for (const rect of obstacles) {
    xs.add(rect.x)
    xs.add(rect.x + rect.w)
    ys.add(rect.y)
    ys.add(rect.y + rect.h)
  }
  return [xs, ys]
}

function addParallelLanes(axis: Set<number>, parallel: Lanes): void {
  for (const coordinate of parallel.coordinates) {
    axis.add(coordinate)
    for (const sign of [-1, 1]) {
      const step = sign * LANE_SEPARATION
      const first = coordinate + step
      let lane = coordinate + 2 * step
      axis.add(first)
      while (parallel.intervals.has(lane) && lane + step !== lane) lane += step
      axis.add(lane)
    }
  }
}

function graphCoordinates(
  axis: Set<number>, from: number, to: number, parallel: Lanes, perpendicular: Lanes,
): number[] {
  axis.add(from)
  axis.add(to)
  addParallelLanes(axis, parallel)
  for (const intervals of perpendicular.intervals.values()) {
    for (const interval of intervals) {
      axis.add(interval.start)
      axis.add(interval.end)
    }
  }
  const sorted = [...axis].sort((a, b) => a - b)
  return [sorted[0]! - BLOCK_OBSTACLE_MARGIN, ...sorted, sorted.at(-1)! + BLOCK_OBSTACLE_MARGIN]
}

function blockedIntervals(axis: Axis, coordinate: number, obstacles: readonly Rect[]): Interval[] {
  const blocked: Interval[] = []
  for (const rect of obstacles) {
    if (axis === "x") {
      if (rect.y < coordinate && coordinate < rect.y + rect.h) {
        blocked.push({ start: rect.x, end: rect.x + rect.w })
      }
    } else if (rect.x < coordinate && coordinate < rect.x + rect.w) {
      blocked.push({ start: rect.y, end: rect.y + rect.h })
    }
  }
  return blocked
}

interface SearchNode {
  point: Point
  ix: number
  iy: number
  direction: Direction | undefined
  previous?: SearchNode
  cost: number
  estimate: number
  bends: number
  length: number
}

function compareNodes(a: SearchNode, b: SearchNode): number {
  return a.estimate - b.estimate || a.bends - b.bends || a.length - b.length ||
    a.point.x - b.point.x || a.point.y - b.point.y || (a.direction ?? -1) - (b.direction ?? -1)
}

class RouteQueue {
  private nodes: SearchNode[] = []

  push(node: SearchNode): void {
    let i = this.nodes.length
    this.nodes.push(node)
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2)
      if (compareNodes(this.nodes[parent]!, node) <= 0) break
      this.nodes[i] = this.nodes[parent]!
      i = parent
    }
    this.nodes[i] = node
  }

  pop(): SearchNode | undefined {
    const head = this.nodes[0]
    const tail = this.nodes.pop()
    if (!tail || this.nodes.length === 0) return head

    let i = 0
    while (2 * i + 1 < this.nodes.length) {
      let child = 2 * i + 1
      const right = this.nodes[child + 1]
      if (right && compareNodes(right, this.nodes[child]!) < 0) child++
      if (compareNodes(tail, this.nodes[child]!) <= 0) break
      this.nodes[i] = this.nodes[child]!
      i = child
    }
    this.nodes[i] = tail
    return head
  }
}

function visibilityRoute(span: Span): Point[] | undefined {
  const { from, to, incoming, outgoing, obstacles, occupied, trunk } = span
  const heuristicScale = trunk !== undefined ? SHARED_TRUNK_FACTOR : 1
  const [xAxis, yAxis] = obstacleAxes(obstacles)
  const xs = graphCoordinates(xAxis, from.x, to.x, occupied.y, occupied.x)
  const ys = graphCoordinates(yAxis, from.y, to.y, occupied.x, occupied.y)
  const rows = new Map<number, Interval[]>()
  const columns = new Map<number, Interval[]>()
  const queue = new RouteQueue()
  const best = new Map<number, SearchNode>()
  const start = {
    point: from,
    ix: xs.indexOf(from.x),
    iy: ys.indexOf(from.y),
    direction: incoming,
    cost: 0,
    estimate: manhattan(from, to) * heuristicScale,
    bends: 0,
    length: 0,
  }
  const startKey = (start.iy * xs.length + start.ix) * 5 + (incoming ?? 4)
  best.set(startKey, start)
  queue.push(start)

  // Discover the neighboring visibility intersections as search reaches each row or column.
  let node = queue.pop()
  while (node) {
    const key = (node.iy * xs.length + node.ix) * 5 + (node.direction ?? 4)
    if (best.get(key) !== node) {
      node = queue.pop()
      continue
    }
    if (samePoint(node.point, to)) {
      const points: Point[] = []
      for (let cursor: SearchNode | undefined = node; cursor; cursor = cursor.previous) {
        points.push(cursor.point)
      }
      return simplify(points.reverse())
    }
    for (const direction of [0, 1, 2, 3] as const) {
      const { axis, step, reverse } = DIRECTIONS[direction]
      if (node.direction === reverse) continue
      const horizontal = axis === "x"
      const ix = horizontal ? node.ix + step : node.ix
      const iy = horizontal ? node.iy : node.iy + step
      const x = xs[ix]
      const y = ys[iy]
      if (x === undefined || y === undefined) continue
      const point = { x, y }
      const after = samePoint(point, to) ? outgoing : undefined
      if (after === reverse) continue

      const lines = horizontal ? rows : columns
      const cross = horizontal ? y : x
      let blocked = lines.get(cross)
      if (!blocked) {
        blocked = blockedIntervals(axis, cross, obstacles)
        lines.set(cross, blocked)
      }
      const low = Math.min(node.point[axis], point[axis])
      const high = Math.max(node.point[axis], point[axis])
      if (blocked.some(interval => interval.start < high && interval.end > low)) continue

      const measure = measureSegment(node.point, point, direction, occupied, node.direction, after, trunk)
      const cost = node.cost + measure.cost
      const neighbor: SearchNode = {
        point, ix, iy, direction, previous: node, cost,
        estimate: cost + manhattan(point, to) * heuristicScale,
        bends: node.bends + measure.bends,
        length: node.length + measure.length,
      }
      const neighborKey = (iy * xs.length + ix) * 5 + direction
      const previousBest = best.get(neighborKey)
      if (!previousBest || compareNodes(neighbor, previousBest) < 0) {
        best.set(neighborKey, neighbor)
        queue.push(neighbor)
      }
    }
    node = queue.pop()
  }
  return undefined
}

function labelAnchor(points: readonly Point[]): Point {
  let anchor = points[0]!
  let bestLength = 0
  let foundHorizontal = false
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!
    const to = points[i]!
    const length = manhattan(from, to)
    if (length === 0) continue
    const horizontal = from.y === to.y
    if ((horizontal && !foundHorizontal) || (horizontal === foundHorizontal && length > bestLength)) {
      anchor = { x: from.x + (to.x - from.x) / 2, y: from.y + (to.y - from.y) / 2 }
      bestLength = length
      foundHorizontal = horizontal
    }
  }
  return anchor
}

export function routeLinks(
  diagram: Diagram, portGeometry: Map<Id, Map<Id, PortGeometry>>, linkIds?: ReadonlySet<Id>,
): Map<Id, RoutedLink> {
  const trunkGroups = computeTrunkGroups(diagram.links)
  const wireLinks = diagram.links.filter(link => link.display !== "label" && (!linkIds || linkIds.has(link.id)))

  const distanceOf = (link: Diagram["links"][number]): number => {
    const s = portGeometry.get(link.from.blockId)!.get(link.from.portId)!.point
    const t = portGeometry.get(link.to.blockId)!.get(link.to.portId)!.point
    return Math.abs(t.x - s.x) + Math.abs(t.y - s.y)
  }

  // Group distance = min link distance in that trunk; inside one trunk route longest spine first so shorter branches tap cleanly.
  const groupMinDist = new Map<string, number>()
  for (const link of wireLinks) {
    const key = trunkGroups.get(link.id) ?? link.id
    const dist = distanceOf(link)
    const prev = groupMinDist.get(key)
    if (prev === undefined || dist < prev) groupMinDist.set(key, dist)
  }

  const links = wireLinks.sort((a, b) => {
    const ga = trunkGroups.get(a.id) ?? a.id
    const gb = trunkGroups.get(b.id) ?? b.id
    if (ga !== gb) {
      return (groupMinDist.get(ga)! - groupMinDist.get(gb)!) || compareIds(ga, gb)
    }
    return (distanceOf(b) - distanceOf(a)) || compareIds(a.id, b.id)
  })
  const obstacleEntries = diagram.blocks.map(block => ({ id: block.id, rect: expandRect(block, BLOCK_OBSTACLE_MARGIN) }))
  const obstacles = obstacleEntries.map(entry => entry.rect)
  const occupied: Occupancy = {
    x: { coordinates: [], intervals: new Map() },
    y: { coordinates: [], intervals: new Map() },
  }
  const routes = new Map<Id, RoutedLink>()
  for (const link of links) {
    const trunk = trunkGroups.get(link.id)
    const source = portGeometry.get(link.from.blockId)!.get(link.from.portId)!
    const target = portGeometry.get(link.to.blockId)!.get(link.to.portId)!
    const start = escape(source)
    const end = escape(target)
    const waypoints = link.waypoints ?? []
    const anchors = [start, ...waypoints.map(({ x, y }) => ({ x, y })), end]
    let issue: RoutedLink["issue"]

    // Check user constraints and endpoint escapes before routing the automatic spans.
    for (const [i, waypoint] of waypoints.entries()) {
      const next = waypoints[i + 1]
      const axis = waypoint.axisToNext
      if (obstacles.some(rect => pointInRectStrict(waypoint, rect))) {
        issue = "invalid-waypoint"
        break
      }
      if (axis !== undefined) {
        const crossAxis = axis === "x" ? "y" : "x"
        if (!next || next[crossAxis] !== waypoint[crossAxis] ||
            obstacles.some(rect => segmentIntersectsRectStrict(waypoint, next, rect))) {
          issue = "invalid-waypoint"
          break
        }
      }
    }
    if (!issue) {
      const sourceBlocked = obstacleEntries.some(({ id, rect }) =>
        id !== link.from.blockId && segmentIntersectsRectStrict(source.point, start, rect))
      const targetBlocked = obstacleEntries.some(({ id, rect }) =>
        id !== link.to.blockId && segmentIntersectsRectStrict(end, target.point, rect))
      if (sourceBlocked || targetBlocked) issue = "blocked"
    }

    const points = [source.point, start]
    for (let i = 1; i < anchors.length; i++) {
      const from = anchors[i - 1]!
      const to = anchors[i]!
      const fixedAxis = waypoints[i - 2]?.axisToNext
      const prevPoint = points.at(-2)!
      const curPoint = points.at(-1)!
      const incoming = !samePoint(prevPoint, curPoint) ? heading(prevPoint, curPoint) : undefined
      let outgoing = i === anchors.length - 1 ? heading(end, target.point) : undefined
      const nextFixed = waypoints[i - 1]?.axisToNext
      const nextAnchor = anchors[i + 1]
      if (outgoing === undefined && nextFixed !== undefined && nextAnchor !== undefined && !samePoint(to, nextAnchor)) {
        outgoing = heading(to, nextAnchor)
      }
      if (!issue && !fixedAxis && !samePoint(from, to)) {
        const span: Span = { from, to, obstacles, occupied, incoming, outgoing, ...(trunk !== undefined ? { trunk } : {}) }
        const path = simpleRoute(span) ?? visibilityRoute(span)
        if (path) {
          points.push(...path.slice(1))
          continue
        }
        issue = "blocked"
      }
      if (from.x !== to.x && from.y !== to.y) {
        const bend = fixedAxis === "y" ? { x: from.x, y: to.y } : { x: to.x, y: from.y }
        points.push(bend)
      }
      if (!samePoint(from, to)) points.push(to)
    }
    points.push(target.point)
    const finalPoints = simplify(points)

    const route: RoutedLink = { id: link.id, points: finalPoints, labelAnchor: labelAnchor(finalPoints) }
    if (issue) route.issue = issue
    else occupy(finalPoints, occupied, trunk)
    routes.set(link.id, route)
  }
  return routes
}
