import {
  computeAllPortGeometry,
  computeArrowheadPolygon,
  expandRect,
  pointInRectStrict,
  polylineBounds,
  rectsOverlap,
  segmentIntersectsRectStrict,
} from "./geometry.ts"
import type { PortGeometry, Rect } from "./geometry.ts"
import { compareIds } from "./model.ts"
import type { Block, Diagram, Id, Interface, LineStyle, Link, Point, Side } from "./model.ts"
import { BLOCK_OBSTACLE_MARGIN, computeTrunkGroups, routeLinks } from "./router.ts"

export type TextMeasurer = (text: string, fontSize: number, bold?: boolean, mono?: boolean) => number

export interface SceneOptions {
  measureText?: TextMeasurer
  showInterfaceBadges?: boolean
  showContractCallouts?: boolean
}

export interface RoutedLink {
  id: Id
  points: Point[]
  labelAnchor: Point
  contractIndex?: number
  issue?: "blocked" | "invalid-waypoint"
}

interface AnnotationText {
  kind: "label" | "interface" | "rate" | "contract"
  text: string
  fontSize: number
  bold: boolean
}

export interface LinkAnnotation {
  linkId: Id
  anchor: Point
  bounds: Rect
  parts: (AnnotationText & { bounds: Rect })[]
  leader?: [Point, Point]
}

export interface SceneIssue {
  entityId: Id
  kind: "blocked-route" | "label-overlap" | "waypoint-in-block" | "text-overflow"
}

export interface ContractEntry {
  index: number
  link: Link
  interface: Interface
  sourceBlock: Block
  targetBlock: Block
}

export interface BlockNoteEntry {
  index: number
  block: Block
}

export interface JunctionDot {
  point: Point
  interfaceId: Id
  linkIds: Id[]
}

export interface NetFlag {
  id: string
  blockId: Id
  portId: Id
  side: Side
  interfaceId: Id
  lineStyle: LineStyle
  direction: Link["direction"]
  role: "out" | "in"
  netKey: string
  label: string
  callout?: string
  linkIds: Id[]
  isStub?: boolean
  stub: [Point, Point]
  polygon: Point[]
  bounds: Rect
  textCenter: Point
}

export interface Scene {
  document: Diagram
  portGeometry: Map<Id, Map<Id, PortGeometry>>
  routes: Map<Id, RoutedLink>
  junctions: JunctionDot[]
  netFlags: NetFlag[]
  annotations: Map<Id, LinkAnnotation>
  contracts: { links: ContractEntry[]; blocks: BlockNoteEntry[] }
  noteBounds: Map<Id, Rect>
  bounds: Rect
  issues: SceneIssue[]
}

const LABEL_CLEARANCE = 6
const ENDPOINT_CLEARANCE = 12
const LABEL_PADDING = 4
const PART_GAP = 4
const PORT_LABEL_SIZE = 10
const PORT_LABEL_PADDING = 5
export const NOTE_SIZE = { small: 10, normal: 14, title: 20 } as const

export function computeGroupHeaderRect(group: { x: number; y: number; h: number; label: string; labelPosition: "top-left" | "bottom-left" }, measureText: TextMeasurer = defaultMeasureText): Rect {
  const fontSize = 13
  const w = measureText(group.label, fontSize, true) + 14
  const h = 20
  const y = group.labelPosition === "top-left" ? group.y + 3 : group.y + group.h - h - 2
  return { x: group.x + 6, y, w, h }
}

const defaultMeasureText: TextMeasurer = (text, fontSize, bold) =>
  Array.from(text).length * fontSize * (bold ? 0.68 : 0.6)

export function collectContracts(diagram: Diagram): { links: ContractEntry[]; blocks: BlockNoteEntry[] } {
  const blocksById = new Map(diagram.blocks.map(block => [block.id, block]))
  const interfaces = new Map(diagram.interfaces.map(iface => [iface.id, iface]))

  const detailedLinks: Omit<ContractEntry, "index">[] = []
  for (const link of diagram.links) {
    const hasDetails = link.msgType?.trim() || link.payload?.trim() || link.notes?.trim()
    if (!hasDetails) continue
    detailedLinks.push({
      link,
      interface: interfaces.get(link.interfaceId)!,
      sourceBlock: blocksById.get(link.from.blockId)!,
      targetBlock: blocksById.get(link.to.blockId)!,
    })
  }
  detailedLinks.sort((a, b) =>
    compareIds(a.interface.name, b.interface.name) ||
    compareIds(a.sourceBlock.title, b.sourceBlock.title) ||
    compareIds(a.targetBlock.title, b.targetBlock.title) ||
    compareIds(a.link.label, b.link.label) ||
    compareIds(a.link.id, b.link.id),
  )
  const links = detailedLinks.map((entry, index) => ({ ...entry, index: index + 1 }))

  const detailedBlocks = diagram.blocks.filter(block => block.notes?.trim())
  detailedBlocks.sort((a, b) => compareIds(a.title, b.title) || compareIds(a.id, b.id))
  const blocks = detailedBlocks.map((block, index) => ({ block, index: index + 1 }))
  return { links, blocks }
}

function unionBounds(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const rect of rects) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.w)
    maxY = Math.max(maxY, rect.y + rect.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function portLabelOverflows(block: Block, geometry: Map<Id, PortGeometry>, measureText: TextMeasurer): boolean {
  const placed: Rect[] = []
  for (const ports of Object.values(block.ports)) {
    for (const port of ports) {
      if (!port.label?.trim()) continue
      const { point, side } = geometry.get(port.id)!
      const w = measureText(port.label, PORT_LABEL_SIZE)
      const h = PORT_LABEL_SIZE
      let x = point.x - w / 2
      let y = point.y - h / 2
      switch (side) {
        case "top": y = point.y + PORT_LABEL_PADDING; break
        case "bottom": y = point.y - PORT_LABEL_PADDING - h; break
        case "left": x = point.x + PORT_LABEL_PADDING; break
        case "right": x = point.x - PORT_LABEL_PADDING - w; break
      }
      const label = { x, y, w, h }
      const outside = x < block.x || y < block.y || x + w > block.x + block.w || y + h > block.y + block.h
      if (outside || placed.some(other => rectsOverlap(label, other))) return true
      placed.push(label)
    }
  }
  return false
}

const FLAG_STUB = 14
const FLAG_HEIGHT = 20
const FLAG_TIP = 7
const FLAG_PAD = 7
const COORD_EPS = 0.05

function pointKey(point: Point): string {
  return `${Math.round(point.x * 20)},${Math.round(point.y * 20)}`
}

export function computeJunctions(
  diagram: Diagram,
  routes: ReadonlyMap<Id, RoutedLink>,
  trunkGroups: ReadonlyMap<Id, string> = computeTrunkGroups(diagram.links),
): JunctionDot[] {
  const byTrunk = new Map<string, { interfaceId: Id; routes: RoutedLink[] }>()
  for (const link of diagram.links) {
    const trunk = trunkGroups.get(link.id)
    if (!trunk) continue
    const route = routes.get(link.id)
    if (!route || route.points.length < 2) continue
    let entry = byTrunk.get(trunk)
    if (!entry) {
      entry = { interfaceId: link.interfaceId, routes: [] }
      byTrunk.set(trunk, entry)
    }
    entry.routes.push(route)
  }

  const junctions: JunctionDot[] = []
  for (const { interfaceId, routes: groupRoutes } of byTrunk.values()) {
    if (groupRoutes.length < 2) continue
    const portKeys = new Set<string>()
    const candidates = new Map<string, Point>()
    const segments: Array<{ linkId: Id; a: Point; b: Point }> = []

    for (const route of groupRoutes) {
      portKeys.add(pointKey(route.points[0]!))
      portKeys.add(pointKey(route.points.at(-1)!))
      for (let i = 1; i < route.points.length; i++) {
        segments.push({ linkId: route.id, a: route.points[i - 1]!, b: route.points[i]! })
      }
      for (let i = 1; i < route.points.length - 1; i++) {
        const pt = route.points[i]!
        const key = pointKey(pt)
        if (!portKeys.has(key) && !candidates.has(key)) candidates.set(key, pt)
      }
    }

    // Include proper perpendicular intersections between same-trunk segments (4-way taps without bends).
    for (let i = 0; i < segments.length; i++) {
      const s1 = segments[i]!
      const h1 = Math.abs(s1.a.y - s1.b.y) < COORD_EPS
      for (let j = i + 1; j < segments.length; j++) {
        const s2 = segments[j]!
        if (s1.linkId === s2.linkId) continue
        const h2 = Math.abs(s2.a.y - s2.b.y) < COORD_EPS
        if (h1 === h2) continue
        const horiz = h1 ? s1 : s2
        const vert = h1 ? s2 : s1
        const minX = Math.min(horiz.a.x, horiz.b.x) + COORD_EPS
        const maxX = Math.max(horiz.a.x, horiz.b.x) - COORD_EPS
        const minY = Math.min(vert.a.y, vert.b.y) + COORD_EPS
        const maxY = Math.max(vert.a.y, vert.b.y) - COORD_EPS
        const x = vert.a.x
        const y = horiz.a.y
        if (x > minX && x < maxX && y > minY && y < maxY) {
          const pt = { x, y }
          const key = pointKey(pt)
          if (!portKeys.has(key) && !candidates.has(key)) candidates.set(key, pt)
        }
      }
    }

    for (const point of candidates.values()) {
      let hasPosX = false
      let hasNegX = false
      let hasPosY = false
      let hasNegY = false
      const touched = new Set<Id>()

      for (const seg of segments) {
        const horiz = Math.abs(seg.a.y - seg.b.y) < COORD_EPS
        const vert = Math.abs(seg.a.x - seg.b.x) < COORD_EPS
        if (horiz && Math.abs(seg.a.y - point.y) < COORD_EPS) {
          const minX = Math.min(seg.a.x, seg.b.x)
          const maxX = Math.max(seg.a.x, seg.b.x)
          if (point.x >= minX - COORD_EPS && point.x <= maxX + COORD_EPS) {
            touched.add(seg.linkId)
            if (point.x > minX + COORD_EPS) hasNegX = true
            if (point.x < maxX - COORD_EPS) hasPosX = true
          }
        } else if (vert && Math.abs(seg.a.x - point.x) < COORD_EPS) {
          const minY = Math.min(seg.a.y, seg.b.y)
          const maxY = Math.max(seg.a.y, seg.b.y)
          if (point.y >= minY - COORD_EPS && point.y <= maxY + COORD_EPS) {
            touched.add(seg.linkId)
            if (point.y > minY + COORD_EPS) hasNegY = true
            if (point.y < maxY - COORD_EPS) hasPosY = true
          }
        }
      }

      const degree = Number(hasPosX) + Number(hasNegX) + Number(hasPosY) + Number(hasNegY)
      if (degree >= 3 && touched.size >= 2) {
        junctions.push({ point, interfaceId, linkIds: [...touched].sort(compareIds) })
      }
    }
  }
  return junctions
}

function buildFlagGeometry(
  port: PortGeometry,
  role: "out" | "in",
  direction: Link["direction"],
  width: number,
  offsetPx: number,
): { stub: [Point, Point]; polygon: Point[]; bounds: Rect; textCenter: Point } {
  const px = port.point.x
  const py = port.point.y
  const h = FLAG_HEIGHT

  if (port.side === "right" || port.side === "left") {
    const sign = port.side === "right" ? 1 : -1
    const sy = py + offsetPx
    const sx = px + sign * FLAG_STUB
    const stub: [Point, Point] = [{ x: px, y: py }, { x: sx, y: sy }]
    const x0 = sign > 0 ? sx : sx - width
    const x1 = sign > 0 ? sx + width : sx
    const y0 = sy - h / 2
    const y1 = sy + h / 2
    const pointLeft = direction === "bidirectional" || (direction === "one-way" && ((sign > 0 && role === "in") || (sign < 0 && role === "out")))
    const pointRight = direction === "bidirectional" || (direction === "one-way" && ((sign > 0 && role === "out") || (sign < 0 && role === "in")))

    const polygon: Point[] = []
    if (pointLeft) {
      polygon.push({ x: x0, y: sy }, { x: x0 + FLAG_TIP, y: y0 })
    } else {
      polygon.push({ x: x0, y: y0 })
    }
    if (pointRight) {
      polygon.push({ x: x1 - FLAG_TIP, y: y0 }, { x: x1, y: sy }, { x: x1 - FLAG_TIP, y: y1 })
    } else {
      polygon.push({ x: x1, y: y0 }, { x: x1, y: y1 })
    }
    if (pointLeft) {
      polygon.push({ x: x0 + FLAG_TIP, y: y1 })
    } else {
      polygon.push({ x: x0, y: y1 })
    }
    const textShift = (pointLeft ? 2 : 0) - (pointRight ? 2 : 0)
    return {
      stub,
      polygon,
      bounds: { x: x0, y: y0, w: width, h },
      textCenter: { x: (x0 + x1) / 2 + textShift, y: sy },
    }
  }

  const sign = port.side === "bottom" ? 1 : -1
  const sx = px + offsetPx
  const sy = py + sign * FLAG_STUB
  const stub: [Point, Point] = [{ x: px, y: py }, { x: sx, y: sy }]
  const x0 = sx - width / 2
  const x1 = sx + width / 2
  const y0 = sign > 0 ? sy : sy - h
  const y1 = sign > 0 ? sy + h : sy
  const polygon: Point[] = [
    { x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 },
  ]
  return {
    stub,
    polygon,
    bounds: { x: x0, y: y0, w: width, h },
    textCenter: { x: sx, y: (y0 + y1) / 2 },
  }
}

function computeNetFlags(
  diagram: Diagram,
  portGeometry: ReadonlyMap<Id, ReadonlyMap<Id, PortGeometry>>,
  linkIndices: ReadonlyMap<Id, number>,
  interfaces: ReadonlyMap<Id, Interface>,
  options: SceneOptions,
  measureText: TextMeasurer,
): NetFlag[] {
  interface FlagGroup {
    id: string
    blockId: Id
    portId: Id
    interfaceId: Id
    lineStyle: LineStyle
    direction: Link["direction"]
    role: "out" | "in"
    netKey: string
    label: string
    linkIds: Id[]
  }

  const groups = new Map<string, FlagGroup>()
  const addEnd = (link: Link, blockId: Id, portId: Id, role: "out" | "in") => {
    const iface = interfaces.get(link.interfaceId)!
    const label = link.label.trim() || iface.name.trim()
    const netKey = `${link.interfaceId}\0${label.toLowerCase()}`
    const id = `${blockId}:${portId}:${role}:${netKey}`
    let group = groups.get(id)
    if (!group) {
      group = {
        id,
        blockId,
        portId,
        interfaceId: link.interfaceId,
        lineStyle: link.lineStyle,
        direction: link.direction,
        role,
        netKey,
        label,
        linkIds: [],
      }
      groups.set(id, group)
    } else if (link.lineStyle === "solid") {
      group.lineStyle = "solid"
    }
    group.linkIds.push(link.id)
  }

  for (const link of diagram.links) {
    if (link.display !== "label") continue
    addEnd(link, link.from.blockId, link.from.portId, "out")
    addEnd(link, link.to.blockId, link.to.portId, "in")
  }

  // Also include unpaired port net-label stubs (created before opposite ends exist).
  for (const block of diagram.blocks) {
    for (const ports of Object.values(block.ports)) {
      for (const port of ports) {
        const stub = port.netLabel
        if (!stub) continue
        const label = stub.name.trim()
        if (!label) continue
        const netKey = `${stub.interfaceId}\0${label.toLowerCase()}`
        const role: "out" | "in" = stub.role === "in" ? "in" : "out"
        const direction: Link["direction"] = stub.role === "inout" ? "bidirectional" : "one-way"
        const id = `${block.id}:${port.id}:${role}:${netKey}`
        if (groups.has(id)) continue
        groups.set(id, {
          id,
          blockId: block.id,
          portId: port.id,
          interfaceId: stub.interfaceId,
          lineStyle: stub.lineStyle ?? "solid",
          direction,
          role,
          netKey,
          label,
          linkIds: [],
        })
      }
    }
  }

  const stackOffsetByPort = new Map<string, number>()
  const flags: NetFlag[] = []
  for (const group of groups.values()) {
    const geom = portGeometry.get(group.blockId)?.get(group.portId)
    if (!geom) continue
    const portKey = `${group.blockId}:${group.portId}`

    let callout: string | undefined
    if (options.showContractCallouts !== false) {
      const indices = group.linkIds
        .map(id => linkIndices.get(id))
        .filter((index): index is number => index !== undefined)
        .sort((a, b) => a - b)
      if (indices.length === 1) callout = `[L${indices[0]}]`
      else if (indices.length === 2) callout = `[L${indices[0]},L${indices[1]}]`
      else if (indices.length > 2) callout = `[L${indices[0]}+${indices.length - 1}]`
    }

    const displayText = callout ? `${group.label} ${callout}` : group.label
    const tipPad = geom.side === "left" || geom.side === "right" ? FLAG_TIP * 2 : 0
    const width = Math.max(44, Math.ceil(measureText(displayText, 11, true) + FLAG_PAD * 2 + tipPad))
    const prevEnd = stackOffsetByPort.get(portKey)
    let offsetPx = 0
    if (geom.side === "left" || geom.side === "right") {
      offsetPx = prevEnd === undefined ? 0 : prevEnd + FLAG_HEIGHT / 2 + 4
      stackOffsetByPort.set(portKey, offsetPx + FLAG_HEIGHT / 2)
    } else {
      offsetPx = prevEnd === undefined ? 0 : prevEnd + width / 2 + 6
      stackOffsetByPort.set(portKey, offsetPx + width / 2)
    }
    const { stub, polygon, bounds, textCenter } = buildFlagGeometry(geom, group.role, group.direction, width, offsetPx)
    const flag: NetFlag = {
      id: group.id,
      blockId: group.blockId,
      portId: group.portId,
      side: geom.side,
      interfaceId: group.interfaceId,
      lineStyle: group.lineStyle,
      direction: group.direction,
      role: group.role,
      netKey: group.netKey,
      label: group.label,
      linkIds: group.linkIds,
      ...(group.linkIds.length === 0 ? { isStub: true } : {}),
      stub,
      polygon,
      bounds,
      textCenter,
    }
    if (callout !== undefined) flag.callout = callout
    flags.push(flag)
  }
  return flags
}

function segmentSharedWithPeers(a: Point, b: Point, peerPoints: readonly (readonly Point[])[]): boolean {
  const horiz = Math.abs(a.y - b.y) < COORD_EPS
  const min = horiz ? Math.min(a.x, b.x) : Math.min(a.y, b.y)
  const max = horiz ? Math.max(a.x, b.x) : Math.max(a.y, b.y)
  const coord = horiz ? a.y : a.x
  const length = max - min
  if (length <= COORD_EPS) return false

  let overlap = 0
  for (const pts of peerPoints) {
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1]!
      const q = pts[i]!
      const pHoriz = Math.abs(p.y - q.y) < COORD_EPS
      if (pHoriz !== horiz) continue
      const pCoord = horiz ? p.y : p.x
      if (Math.abs(pCoord - coord) >= COORD_EPS) continue
      const pMin = horiz ? Math.min(p.x, q.x) : Math.min(p.y, q.y)
      const pMax = horiz ? Math.max(p.x, q.x) : Math.max(p.y, q.y)
      overlap = Math.max(overlap, Math.min(max, pMax) - Math.max(min, pMin))
    }
  }
  return overlap > length * 0.5
}

interface LabelCandidate {
  anchor: Point
  bounds: Rect
  leader?: [Point, Point]
}

function* labelCandidates(points: readonly Point[], w: number, h: number, peerPoints?: readonly (readonly Point[])[]): Iterable<LabelCandidate> {
  const segments = []
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!
    const to = points[i]!
    const dx = to.x - from.x
    const dy = to.y - from.y
    const horizontal = dy === 0
    const shared = peerPoints?.length ? segmentSharedWithPeers(from, to, peerPoints) : false
    segments.push({ from, dx, dy, horizontal, shared, length: Math.hypot(dx, dy) })
  }
  // Prefer unique branch segments before shared trunk segments when links in a trunk have distinct labels.
  segments.sort((a, b) => Number(a.shared) - Number(b.shared) || Number(b.horizontal) - Number(a.horizontal) || b.length - a.length)

  for (const leaderLength of [0, 18, 36]) {
    for (const segment of segments) {
      for (const fraction of [0.5, 1 / 3, 2 / 3]) {
        const point = { x: segment.from.x + segment.dx * fraction, y: segment.from.y + segment.dy * fraction }
        for (const side of [-1, 1]) {
          const gap = side * (LABEL_CLEARANCE + leaderLength)
          const anchor = { ...point }
          const leaderEnd = { ...point }
          if (segment.horizontal) {
            anchor.y += gap + side * h / 2
            leaderEnd.y += gap
          } else {
            anchor.x += gap + side * w / 2
            leaderEnd.x += gap
          }
          const bounds = { x: anchor.x - w / 2, y: anchor.y - h / 2, w, h }
          if (leaderLength > 0) {
            yield { anchor, bounds, leader: [point, leaderEnd] }
          } else {
            yield { anchor, bounds }
          }
        }
      }
    }
  }
}

function countCollisions(candidate: LabelCandidate, obstacles: readonly Rect[]): number {
  const { bounds, leader } = candidate
  let count = 0
  for (const rect of obstacles) {
    const leaderIntersects = leader !== undefined && segmentIntersectsRectStrict(leader[0], leader[1], rect)
    if (leaderIntersects || rectsOverlap(bounds, rect)) count++
  }
  return count
}

function placeLinkAnnotation(
  route: RoutedLink,
  texts: readonly AnnotationText[],
  measureText: TextMeasurer,
  obstacles: readonly Rect[],
  notes: readonly Rect[],
  peerPoints?: readonly (readonly Point[])[],
): { annotation: LinkAnnotation; overlap: boolean } {
  const sizes = texts.map(part => ({
    w: measureText(part.text, part.fontSize, part.bold) + LABEL_PADDING * 2,
    h: part.fontSize + LABEL_PADDING * 2,
  }))
  let width = PART_GAP * (texts.length - 1)
  let height = 0
  for (const size of sizes) {
    width += size.w
    height = Math.max(height, size.h)
  }

  let best: LabelCandidate | undefined
  let fewestHard = Infinity
  let fewestSoft = Infinity
  for (const candidate of labelCandidates(route.points, width, height, peerPoints)) {
    const hard = countCollisions(candidate, obstacles)
    if (hard > fewestHard) continue
    const soft = countCollisions(candidate, notes)
    if (hard === fewestHard && soft >= fewestSoft) continue

    best = candidate
    fewestHard = hard
    fewestSoft = soft
    if (hard === 0 && soft === 0) break
  }

  const { anchor, bounds, leader } = best!
  let x = bounds.x
  const parts = texts.map((text, index) => {
    const { w, h } = sizes[index]!
    const part = { ...text, bounds: { x, y: anchor.y - h / 2, w, h } }
    x += w + PART_GAP
    return part
  })
  const annotation: LinkAnnotation = { linkId: route.id, anchor, bounds, parts }
  if (leader !== undefined) annotation.leader = leader
  return { annotation, overlap: fewestHard > 0 || fewestSoft > 0 }
}

export function buildScene(diagram: Diagram, options: SceneOptions = {}): Scene {
  const measureText = options.measureText ?? defaultMeasureText
  const portGeometry = computeAllPortGeometry(diagram.blocks)
  const trunkGroups = computeTrunkGroups(diagram.links)
  const routes = routeLinks(diagram, portGeometry)
  const junctions = computeJunctions(diagram, routes, trunkGroups)
  const contracts = collectContracts(diagram)
  const linkIndices = new Map(contracts.links.map(entry => [entry.link.id, entry.index]))
  const links = new Map(diagram.links.map(link => [link.id, link]))
  const interfaces = new Map(diagram.interfaces.map(iface => [iface.id, iface]))
  const netFlags = computeNetFlags(diagram, portGeometry, linkIndices, interfaces, options, measureText)
  const annotations = new Map<Id, LinkAnnotation>()
  const noteBounds = new Map<Id, Rect>()
  const issues: SceneIssue[] = []
  const extents: Rect[] = [...diagram.groups, ...diagram.blocks]
  const blockedAreas = diagram.blocks.map(block => expandRect(block, LABEL_CLEARANCE))
  for (const flag of netFlags) {
    blockedAreas.push(expandRect(flag.bounds, LABEL_CLEARANCE))
    extents.push(flag.bounds, polylineBounds(flag.stub))
  }
  const routingObstacles = diagram.blocks.map(block => expandRect(block, BLOCK_OBSTACLE_MARGIN))

  // Measure the notes and reserve link endpoints before placing any link labels.
  for (const note of diagram.notes) {
    const fontSize = NOTE_SIZE[note.size]
    const lines = note.text.split(/\r\n|\r|\n/)
    let w = 0
    for (const line of lines) w = Math.max(w, measureText(line, fontSize, note.size === "title"))
    const h = lines.length * fontSize * 1.25
    const rect = { x: note.x, y: note.y, w, h }
    noteBounds.set(note.id, rect)
    extents.push(rect)
  }
  const noteObstacles = [
    ...noteBounds.values(),
    ...diagram.groups.map(group => computeGroupHeaderRect(group, measureText)),
  ]

  for (const block of diagram.blocks) {
    if (portLabelOverflows(block, portGeometry.get(block.id)!, measureText)) {
      issues.push({ entityId: block.id, kind: "text-overflow" })
    }
  }

  for (const route of routes.values()) {
    const link = links.get(route.id)!
    const start = route.points[0]!
    const end = route.points.at(-1)!
    blockedAreas.push(
      expandRect({ x: start.x, y: start.y, w: 0, h: 0 }, ENDPOINT_CLEARANCE),
      expandRect({ x: end.x, y: end.y, w: 0, h: 0 }, ENDPOINT_CLEARANCE),
    )
    extents.push(polylineBounds(route.points))
    if (link.direction !== "none") {
      extents.push(polylineBounds(computeArrowheadPolygon(end, route.points.at(-2)!)))
    }
    if (link.direction === "bidirectional") {
      extents.push(polylineBounds(computeArrowheadPolygon(start, route.points[1]!)))
    }

    if (route.issue !== undefined) {
      const waypointInBlock = route.issue === "invalid-waypoint" && link.waypoints?.some(waypoint =>
        routingObstacles.some(rect => pointInRectStrict(waypoint, rect)),
      )
      issues.push({ entityId: link.id, kind: waypointInBlock ? "waypoint-in-block" : "blocked-route" })
    }
  }

  // Place complete horizontal label clusters in route order.
  const trunkRoutes = new Map<string, RoutedLink[]>()
  for (const route of routes.values()) {
    const trunk = trunkGroups.get(route.id)
    if (!trunk) continue
    let list = trunkRoutes.get(trunk)
    if (!list) trunkRoutes.set(trunk, list = [])
    list.push(route)
  }
  const seenSharedTrunkLabels = new Set<string>()

  for (const route of routes.values()) {
    const link = links.get(route.id)!
    const contractIndex = linkIndices.get(route.id)
    if (contractIndex !== undefined) route.contractIndex = contractIndex

    const trunk = trunkGroups.get(route.id)
    const trimmedLabel = link.label.trim()
    const hasUniqueCallout = contractIndex !== undefined && options.showContractCallouts !== false
    if (trunk && !hasUniqueCallout && options.showInterfaceBadges === false && trimmedLabel) {
      const shareKey = `${trunk}\0${trimmedLabel}`
      if (seenSharedTrunkLabels.has(shareKey)) continue
      seenSharedTrunkLabels.add(shareKey)
    }

    const texts: AnnotationText[] = []
    if (trimmedLabel) texts.push({ kind: "label", text: link.label, fontSize: 12, bold: false })
    if (options.showInterfaceBadges !== false) {
      const name = interfaces.get(link.interfaceId)!.name
      texts.push({ kind: "interface", text: name, fontSize: 10, bold: true })
      const frameAndRate = [link.frame, link.rate].filter(value => value?.trim()).join(" · ")
      if (frameAndRate) texts.push({ kind: "rate", text: frameAndRate, fontSize: 10, bold: false })
    }
    if (contractIndex !== undefined && options.showContractCallouts !== false) {
      texts.push({ kind: "contract", text: `[L${contractIndex}]`, fontSize: 10, bold: true })
    }
    if (texts.length === 0) continue

    // If branches of the same trunk carry distinct labels, place each label on its own non-shared branch.
    let peerPoints: readonly (readonly Point[])[] | undefined
    if (trunk) {
      const peers = (trunkRoutes.get(trunk) ?? []).filter(other => other.id !== route.id)
      const hasDistinctPeerLabel = peers.some(other => links.get(other.id)!.label.trim() !== trimmedLabel)
      if (hasDistinctPeerLabel) peerPoints = peers.map(other => other.points)
    }

    const { annotation, overlap } = placeLinkAnnotation(route, texts, measureText, blockedAreas, noteObstacles, peerPoints)
    annotations.set(route.id, annotation)
    route.labelAnchor = annotation.anchor
    blockedAreas.push(expandRect(annotation.bounds, LABEL_CLEARANCE))
    extents.push(annotation.bounds)
    if (annotation.leader !== undefined) extents.push(polylineBounds(annotation.leader))
    if (overlap) issues.push({ entityId: link.id, kind: "label-overlap" })
  }

  return { document: diagram, portGeometry, routes, junctions, netFlags, annotations, contracts, noteBounds, bounds: unionBounds(extents), issues }
}
