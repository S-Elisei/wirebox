import { computeAllPortGeometry, computeArrowheadPolygon, expandRect, polylineBounds, rectsOverlap, segmentIntersectsRectStrict } from "../core/geometry.ts"
import type { PortGeometry, Rect } from "../core/geometry.ts"
import { SideSchema } from "../core/model.ts"
import type { Block, Diagram, Endpoint, Id, Link, Point, Port, Waypoint } from "../core/model.ts"
import { OPTIONAL_LINK_DASH, TONE_PALETTE } from "../core/presets.ts"
import { BLOCK_OBSTACLE_MARGIN, routeLinks } from "../core/router.ts"
import { buildScene, computeJunctions, NOTE_SIZE } from "../core/scene.ts"
import type { RoutedLink, Scene } from "../core/scene.ts"
import { containsRect, GRID, moveSelection } from "./editor.ts"
import type { Editor, Target } from "./editor.ts"

const NS = "http://www.w3.org/2000/svg"
const LAYERS = ["frames", "links", "blocks", "port-labels", "link-labels", "notes", "selection", "interaction"] as const
type Layer = (typeof LAYERS)[number]
type Attrs = Record<string, string | number>
type ResizeEdge = readonly [number, number]
const RESIZE_EDGES: ResizeEdge[] = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]]

function attrs(element: Element, values: Attrs): void {
  for (const [name, value] of Object.entries(values)) {
    const text = String(value)
    if (element.getAttribute(name) !== text) element.setAttribute(name, text)
  }
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Attrs = {}): SVGElementTagNameMap[K] {
  const element = document.createElementNS(NS, tag)
  attrs(element, attributes)
  return element
}

class DrawingGroup {
  private index = 0
  constructor(readonly element: SVGGElement) {}

  draw(tag: keyof SVGElementTagNameMap, attributes: Attrs, content?: string): SVGElement {
    const current = this.element.children[this.index++] as SVGElement | undefined
    let element = current
    if (current?.localName !== tag) {
      element = svg(tag)
      if (current) current.replaceWith(element)
      else this.element.append(element)
    }
    for (const name of element!.getAttributeNames()) {
      if (!(name in attributes)) element!.removeAttribute(name)
    }
    attrs(element!, attributes)
    if (content !== undefined && element!.textContent !== content) element!.textContent = content
    return element!
  }

  end(): void {
    while (this.element.children.length > this.index) this.element.lastElementChild!.remove()
    this.index = 0
  }
}

function pointsText(points: readonly Point[]): string {
  return points.map(point => `${point.x},${point.y}`).join(" ")
}

function boxBetween(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

function closeTo(a: Point, b: Point): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) < 0.001
}

function segmentProjection(point: Point, a: Point, b: Point): { distance: number; t: number } {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const squaredLength = dx * dx + dy * dy
  const fraction = squaredLength ? ((point.x - a.x) * dx + (point.y - a.y) * dy) / squaredLength : 0
  const t = Math.min(1, Math.max(0, fraction))
  return { t, distance: Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy) }
}

interface SegmentEdit { link: Link; axis: "x" | "y"; a: Point; b: Point; index: number; existing: boolean }

function findSegmentEdit(link: Link, route: RoutedLink, point: Point, zoom: number): SegmentEdit | undefined {
  const points = route.points
  let closest = 7 / zoom
  let index = -1
  for (let i = 0; i + 1 < points.length; i++) {
    const distance = segmentProjection(point, points[i]!, points[i + 1]!).distance
    if (distance >= closest) continue
    closest = distance
    index = i
  }
  if (index < 0) return undefined
  const a = { ...points[index]! }
  const b = { ...points[index + 1]! }
  if (closeTo(a, b)) return undefined
  const axis = a.y === b.y ? "x" : "y"
  const otherAxis = axis === "x" ? "y" : "x"
  if (a[otherAxis] !== b[otherAxis]) return undefined

  const waypoints = link.waypoints ?? []
  let insertAt = 0
  for (const [i, waypoint] of waypoints.entries()) {
    let at = Infinity
    let best = Infinity
    for (let segment = 0; segment + 1 < points.length; segment++) {
      const match = segmentProjection(waypoint, points[segment]!, points[segment + 1]!)
      if (match.distance < best) {
        best = match.distance
        at = segment + match.t
      }
    }
    const next = waypoints[i + 1]
    if (waypoint.axisToNext === axis && next && segmentProjection(waypoint, a, b).distance < 0.001 &&
        segmentProjection(next, a, b).distance < 0.001) {
      return { link, axis, a: waypoint, b: next, index: i, existing: true }
    }
    if (at <= index + 0.001) insertAt = i + 1
  }

  // Keep new constraints outside the port escape legs.
  if (index === 0 || index === points.length - 2) return undefined
  const sign = Math.sign(b[axis] - a[axis])
  if ((b[axis] - a[axis]) * sign < 4) return undefined
  return { link, axis, a, b, index: insertAt, existing: false }
}

function cleanWaypoints(raw: readonly Waypoint[]): Waypoint[] {
  const list: Waypoint[] = raw.map(point => ({ ...point }))
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    // Merge adjacent duplicate points, keeping any outgoing axis constraint.
    for (let i = list.length - 1; i > 0; i--) {
      if (closeTo(list[i - 1]!, list[i]!)) {
        if (list[i]!.axisToNext) list[i - 1]!.axisToNext = list[i]!.axisToNext
        else delete list[i - 1]!.axisToNext
        list.splice(i, 1)
        changed = true
      }
    }
    // Snap detached collinear corner between two perpendicular fixed spans into one corner point.
    for (let i = 0; i + 2 < list.length; i++) {
      const a = list[i]!
      const b = list[i + 1]!
      const c = list[i + 2]!
      if (a.axisToNext === "x" && b.axisToNext === undefined && c.axisToNext === "y" && Math.abs(b.x - c.x) < 0.01) {
        c.y = a.y
        list.splice(i + 1, 1)
        changed = true
        break
      }
      if (a.axisToNext === "y" && b.axisToNext === undefined && c.axisToNext === "x" && Math.abs(b.y - c.y) < 0.01) {
        c.x = a.x
        list.splice(i + 1, 1)
        changed = true
        break
      }
    }
    // Merge adjacent collinear fixed segments along the same axis.
    for (let i = 0; i + 2 < list.length; i++) {
      const a = list[i]!
      const b = list[i + 1]!
      if (a.axisToNext && a.axisToNext === b.axisToNext) {
        const cross = a.axisToNext === "x" ? "y" : "x"
        if (Math.abs(a[cross] - b[cross]) < 0.01) {
          list.splice(i + 1, 1)
          changed = true
          break
        }
      }
    }
    if (!changed) break
  }
  if (list.length > 0) delete list.at(-1)!.axisToNext
  return list
}

function shiftSegment(diagram: Diagram, edit: SegmentEdit, offset: number): Diagram {
  const { link, axis, a, b, index, existing } = edit
  const cross = axis === "x" ? "y" : "x"
  const raw: Waypoint[] = (link.waypoints ?? []).map(point => ({ ...point }))
  if (existing) {
    let first = index
    let last = index + 1
    while (first > 0 && raw[first - 1]!.axisToNext === axis) first--
    while (raw[last]!.axisToNext === axis) last++
    for (let i = first; i <= last; i++) raw[i]![cross] += offset
  } else {
    if (index > 0) delete raw[index - 1]!.axisToNext
    raw.splice(index, 0, { ...a, [cross]: a[cross] + offset, axisToNext: axis }, { ...b, [cross]: b[cross] + offset })
  }
  const waypoints = cleanWaypoints(raw)
  return { ...diagram, links: diagram.links.map(item => item.id === link.id ? { ...item, waypoints } : item) }
}

type GestureAction =
  | { kind: "pan"; origin: Point; clearOnTap?: boolean }
  | { kind: "marquee"; extend: boolean }
  | { kind: "move"; ids: ReadonlySet<Id>; origin: Point }
  | { kind: "resize"; id: Id; edge: ResizeEdge; box: Rect }
  | { kind: "create"; tool: "block" | "group" | "note" }
  | { kind: "connect"; endpoint: Endpoint; port: PortGeometry; target?: Endpoint }
  | { kind: "segment"; edit: SegmentEdit }

interface Gesture {
  action: GestureAction
  pointer: number
  screen: Point
  start: Point
  current: Point
  diagram: Diagram
  moved: boolean
  alt: boolean
}

export class Canvas {
  readonly svg = svg("svg", { class: "circuit", "aria-label": "Diagram canvas", tabindex: 0 })
  readonly view = { x: 0, y: 0, zoom: 1 }
  space = false
  private readonly grid = svg("pattern", { id: "wirebox-grid", patternUnits: "userSpaceOnUse" })
  private readonly gridDot = svg("circle", { fill: "#B8C2CF" })
  private readonly gridPlane = svg("rect", { width: "100%", height: "100%", fill: "url(#wirebox-grid)" })
  private readonly viewport = svg("g", { id: "viewport" })
  private readonly layers = new Map<Layer, { element: SVGGElement; entries: Map<Id, DrawingGroup>; used: Set<Id> }>()
  private frame: number | undefined
  private scene!: Scene
  private sceneBadges: boolean | undefined
  private sceneCallouts: boolean | undefined
  private incident = new Map<Id, Link[]>()
  private byInterface = new Map<Id, Link[]>()
  private gesture: Gesture | undefined
  private preview: Diagram | undefined
  private pendingFit = false
  private readonly host: HTMLElement
  private readonly tooltip = document.createElement("div")
  private tooltipTimer: number | undefined
  private tooltipTarget: Target | undefined
  private tooltipPoint: Point = { x: 0, y: 0 }
  private readonly touches = new Map<number, Point>()
  private pinch: { distance: number; midpoint: Point } | undefined

  constructor(host: HTMLElement, private readonly editor: Editor, private readonly onView: () => void,
    private readonly onInspect: (title?: boolean) => void) {
    this.host = host
    this.tooltip.className = "wirebox-tooltip"
    this.tooltip.hidden = true
    const defs = svg("defs")
    this.grid.append(this.gridDot)
    defs.append(this.grid)
    for (const name of LAYERS) {
      const element = svg("g", { id: name })
      this.layers.set(name, { element, entries: new Map(), used: new Set() })
      this.viewport.append(element)
    }
    this.svg.append(defs, this.gridPlane, this.viewport)
    host.append(this.svg, this.tooltip)
    this.svg.addEventListener("wheel", event => {
      event.preventDefault()
      this.hideTooltip()
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.svg.clientHeight : 1
      this.zoom(Math.exp(-0.0015 * event.deltaY * units), this.screenPoint(event))
    }, { passive: false })
    this.svg.addEventListener("pointerdown", event => this.pointerDown(event))
    this.svg.addEventListener("pointermove", event => this.pointerMove(event))
    this.svg.addEventListener("pointerup", event => this.pointerUp(event))
    this.svg.addEventListener("pointercancel", event => {
      this.touches.delete(event.pointerId)
      this.pinch = undefined
      if (this.gesture?.pointer === event.pointerId) this.cancel()
    })
    this.svg.addEventListener("lostpointercapture", event => {
      this.touches.delete(event.pointerId)
      if (this.gesture?.pointer === event.pointerId) this.cancel()
    })
    this.svg.addEventListener("pointerleave", () => {
      this.hideTooltip()
      if (!this.gesture && this.editor.hovered) {
        this.editor.hovered = undefined
        this.editor.notify()
      }
    })
    this.svg.addEventListener("dblclick", event => {
      if (event.button !== 0 || this.editor.tool === "pan" || this.space) return
      const target = this.targetAt(event.target)
      if (!target) {
        this.fit()
        return
      }
      const link = this.editor.diagram.links.find(item => item.id === target.id)
      if (link && this.editor.editable && link.waypoints?.length) {
        this.editor.resetRoute(target.id)
        return
      }
      this.hideTooltip()
      this.editor.select(target.id, false, target.portId)
      this.onInspect(this.editor.editable && !target.portId && !link)
    })
    this.svg.addEventListener("contextmenu", event => {
      const target = this.targetAt(event.target)
      if (!target) return
      event.preventDefault()
      this.hideTooltip()
      this.editor.select(target.id, false, target.portId)
      this.onInspect()
    })
    new ResizeObserver(() => {
      if (this.pendingFit) this.fit()
      else this.invalidate()
    }).observe(host)
    this.invalidate()
  }

  invalidate(): void {
    if (this.gesture && this.gesture.diagram !== this.editor.diagram) this.cancel()
    if (this.frame !== undefined) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      this.render()
    })
  }

  get isInteracting(): boolean { return this.gesture !== undefined || this.pinch !== undefined }

  fit(): void {
    const { clientWidth: w, clientHeight: h } = this.svg
    this.pendingFit = w < 1 || h < 1
    if (this.pendingFit) return
    const bounds = this.getScene().bounds
    const availableWidth = Math.max(1, w - 64)
    const availableHeight = Math.max(1, h - 64)
    const factor = Math.min(availableWidth / Math.max(1, bounds.w), availableHeight / Math.max(1, bounds.h), bounds.w || bounds.h ? 8 : 1)
    this.view.zoom = Math.max(0.05, factor)
    this.center(bounds)
  }

  zoom(factor: number, anchor = { x: this.svg.clientWidth / 2, y: this.svg.clientHeight / 2 }): void {
    const world = this.worldPoint(anchor)
    const next = Math.max(0.05, Math.min(8, this.view.zoom * factor))
    this.view.zoom = next
    this.view.x = anchor.x - world.x * next
    this.view.y = anchor.y - world.y * next
    this.invalidate()
    this.onView()
  }

  focus(id: Id): void {
    const scene = this.getScene()
    const diagram = this.editor.diagram
    const box = diagram.blocks.find(item => item.id === id) ?? diagram.groups.find(item => item.id === id) ?? scene.noteBounds.get(id)
    if (box) this.center(box)
    else {
      const route = scene.routes.get(id)
      if (route) this.center(scene.annotations.get(id)?.bounds ?? polylineBounds(route.points))
      else {
        const flag = scene.netFlags.find(item => item.linkIds.includes(id))
        if (flag) this.center(flag.bounds)
      }
    }
  }

  private center(bounds: Rect): void {
    this.view.x = this.svg.clientWidth / 2 - (bounds.x + bounds.w / 2) * this.view.zoom
    this.view.y = this.svg.clientHeight / 2 - (bounds.y + bounds.h / 2) * this.view.zoom
    this.invalidate()
    this.onView()
  }

  private screenPoint(event: PointerEvent | WheelEvent): Point {
    const rect = this.svg.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private worldPoint(point: Point): Point {
    return { x: (point.x - this.view.x) / this.view.zoom, y: (point.y - this.view.y) / this.view.zoom }
  }

  private targetAt(target: EventTarget | null): Target | undefined {
    if (!(target instanceof Element)) return undefined
    const hit = target.closest<SVGElement>("[data-entity]")
    if (!hit) return undefined
    if (hit.dataset.port) return { id: hit.dataset.entity!, portId: hit.dataset.port }
    return { id: hit.dataset.entity! }
  }

  private getScene(): Scene {
    const { diagram, showBadges, showCallouts } = this.editor
    if (this.scene?.document === diagram && this.sceneBadges === showBadges && this.sceneCallouts === showCallouts) return this.scene
    this.scene = buildScene(diagram, { showInterfaceBadges: showBadges, showContractCallouts: showCallouts })
    this.sceneBadges = showBadges
    this.sceneCallouts = showCallouts
    this.editor.noteBounds = this.scene.noteBounds
    this.incident.clear()
    this.byInterface.clear()
    for (const link of diagram.links) {
      for (const [index, id] of [[this.incident, link.from.blockId], [this.incident, link.to.blockId], [this.byInterface, link.interfaceId]] as const) {
        const links = index.get(id)
        if (!links) index.set(id, [link])
        else if (links.at(-1) !== link) links.push(link)
      }
    }
    return this.scene
  }

  private entry(layerName: Layer, id: Id, attributes: Attrs = {}): DrawingGroup {
    const layer = this.layers.get(layerName)!
    layer.used.add(id)
    let entry = layer.entries.get(id)
    if (!entry) {
      entry = new DrawingGroup(svg("g"))
      layer.element.append(entry.element)
      layer.entries.set(id, entry)
    }
    attrs(entry.element, attributes)
    return entry
  }

  private render(): void {
    const scene = this.getScene()
    const diagram = this.preview ?? this.editor.diagram
    const { x, y, zoom } = this.view
    attrs(this.viewport, { transform: `translate(${x} ${y}) scale(${zoom})` })
    const grid = GRID * (zoom < 0.2 ? 16 : zoom < 0.6 ? 4 : 1) * zoom
    attrs(this.grid, { x: x - grid / 2, y: y - grid / 2, width: grid, height: grid })
    attrs(this.gridDot, { cx: grid / 2, cy: grid / 2, r: 0.7 })
    attrs(this.gridPlane, { visibility: this.editor.snapToGrid ? "visible" : "hidden", "pointer-events": "none" })
    this.svg.dataset.tool = this.space ? "pan" : this.editor.tool
    this.svg.classList.toggle("is-panning", this.gesture?.action.kind === "pan" || this.pinch !== undefined)

    const dragging = this.gesture !== undefined && this.gesture.moved &&
      (this.gesture.action.kind === "move" || this.gesture.action.kind === "resize" || this.gesture.action.kind === "segment")
    const targets = dragging ? [] : [...this.editor.selection].map<Target>(id => ({ id }))
    if (targets.length === 1 && this.editor.selectedPort) targets[0]!.portId = this.editor.selectedPort
    const interfaceId = dragging ? undefined : (this.editor.filteredInterface ?? this.editor.highlightedInterface)
    if (!dragging && !targets.length && !interfaceId && this.editor.traceOnHover && this.editor.hovered) {
      targets.push(this.editor.hovered)
    }
    const hoveredId = !dragging && !this.editor.traceOnHover ? this.editor.hovered?.id : undefined
    const netLinks = new Set<Id>()
    const netBlocks = new Set<Id>()
    const netPorts = new Map<Id, Set<Id>>()
    const netFlagKeys = new Set<string>()
    const primary = new Set(targets.map(target => target.id))
    const linksById = new Map(diagram.links.map(link => [link.id, link]))
    const definitions = new Map(diagram.interfaces.map(item => [item.id, item]))
    const attach = (endpoint: Endpoint) => {
      netBlocks.add(endpoint.blockId)
      let ports = netPorts.get(endpoint.blockId)
      if (!ports) netPorts.set(endpoint.blockId, ports = new Set())
      ports.add(endpoint.portId)
    }
    const labelNetKey = (link: Link) => {
      const iface = definitions.get(link.interfaceId)
      return `${link.interfaceId}\0${(link.label.trim() || iface?.name.trim() || "").toLowerCase()}`
    }
    const addLink = (link: Link) => {
      netLinks.add(link.id)
      attach(link.from)
      attach(link.to)
      if (link.display === "label") netFlagKeys.add(labelNetKey(link))
    }
    if (interfaceId) {
      for (const link of this.byInterface.get(interfaceId) ?? []) addLink(link)
      for (const flag of scene.netFlags) {
        if (flag.interfaceId === interfaceId) {
          netFlagKeys.add(flag.netKey)
          attach({ blockId: flag.blockId, portId: flag.portId })
        }
      }
    }
    if (!this.editor.filteredInterface) {
      for (const target of targets) {
        const link = linksById.get(target.id)
        if (link) addLink(link)
        else {
          netBlocks.add(target.id)
          if (target.portId) {
            attach({ blockId: target.id, portId: target.portId })
            const block = diagram.blocks.find(item => item.id === target.id)
            if (block) {
              for (const side of SideSchema.options) {
                const port = block.ports[side].find(item => item.id === target.portId)
                if (port?.netLabel) {
                  netFlagKeys.add(`${port.netLabel.interfaceId}\0${port.netLabel.name.trim().toLowerCase()}`)
                }
              }
            }
          }
          for (const incident of this.incident.get(target.id) ?? []) {
            const matchesPort = !target.portId || (incident.from.blockId === target.id && incident.from.portId === target.portId) ||
              (incident.to.blockId === target.id && incident.to.portId === target.portId)
            if (matchesPort) addLink(incident)
          }
        }
      }
    }
    // Expand any highlighted net-label key to all paired links, stubs, and endpoints across the diagram.
    if (netFlagKeys.size) {
      for (const link of diagram.links) {
        if (link.display === "label" && netFlagKeys.has(labelNetKey(link))) {
          netLinks.add(link.id)
          attach(link.from)
          attach(link.to)
        }
      }
      for (const flag of scene.netFlags) {
        if (netFlagKeys.has(flag.netKey)) {
          attach({ blockId: flag.blockId, portId: flag.portId })
        }
      }
    }
    const hasNet = !dragging && (interfaceId !== undefined || netLinks.size > 0 || netFlagKeys.size > 0 || diagram.blocks.some(block => primary.has(block.id)))

    let portGeometry = scene.portGeometry
    let routes = scene.routes
    const rerouted = new Set<Id>()
    if (this.preview) {
      const movedBlocks = new Set<Id>()
      const obstacles: Rect[] = []
      for (const [index, block] of diagram.blocks.entries()) {
        const previous = scene.document.blocks[index]!
        if (previous === block) continue
        movedBlocks.add(block.id)
        obstacles.push(expandRect(previous, BLOCK_OBSTACLE_MARGIN), expandRect(block, BLOCK_OBSTACLE_MARGIN))
      }
      for (const [index, link] of diagram.links.entries()) {
        const route = scene.routes.get(link.id)
        if (!route) continue
        const bounds = polylineBounds(route.points)
        const incoming = movedBlocks.has(link.from.blockId) || movedBlocks.has(link.to.blockId)
        const crosses = obstacles.some(box => rectsOverlap(expandRect(bounds, 0.01), box) && route.points.some((point, i) =>
          i > 0 && segmentIntersectsRectStrict(route.points[i - 1]!, point, box)))
        if (incoming || crosses || scene.document.links[index] !== link) rerouted.add(link.id)
      }
      if (movedBlocks.size) portGeometry = computeAllPortGeometry(diagram.blocks)
      routes = new Map(scene.routes)
      if (rerouted.size) for (const [id, route] of routeLinks(diagram, portGeometry, rerouted)) routes.set(id, route)
    }
    const junctions = this.preview ? computeJunctions(diagram, routes) : scene.junctions

    for (const group of diagram.groups) {
      const palette = TONE_PALETTE[group.tone]
      const entry = this.entry("frames", group.id, { "data-entity": group.id, opacity: hasNet && !primary.has(group.id) ? 0.55 : 1 })
      entry.draw("rect", { x: group.x, y: group.y, width: group.w, height: group.h, rx: 4, fill: palette.groupFill,
        stroke: palette.border, "stroke-width": 1.5, "stroke-dasharray": group.borderStyle === "dashed" ? "7 5" : "none", "pointer-events": "stroke" })
      const titleY = group.labelPosition === "top-left" ? group.y + 17 : group.y + group.h - 7
      entry.draw("text", { x: group.x + 8, y: titleY, fill: palette.border, "font-size": 13, "font-weight": 700 }, group.label)
      entry.end()
    }
    for (const link of diagram.links) {
      const route = routes.get(link.id)
      if (!route) continue
      const definition = definitions.get(link.interfaceId)!
      const net = netLinks.has(link.id)
      const selfHover = hoveredId === link.id
      const emphasized = net || selfHover
      const opacity = hasNet && !net && !selfHover ? 0.18 : 1
      const inFilter = !this.editor.filteredInterface || link.interfaceId === this.editor.filteredInterface
      const entry = this.entry("links", link.id, { class: emphasized ? "link net-primary" : "link", opacity, "data-entity": link.id,
        "pointer-events": inFilter ? "auto" : "none" })
      const points = pointsText(route.points)
      const color = route.issue ? "#D92D20" : definition.color
      const dash = route.issue ? "6 4" : (link.lineStyle === "dashed" ? OPTIONAL_LINK_DASH : definition.dash).join(" ") || "none"
      const width = definition.width + (emphasized ? 0.8 : 0)
      if (emphasized) entry.draw("polyline", { points, fill: "none", stroke: color, "stroke-width": width + 4, opacity: 0.19, "pointer-events": "none" })
      entry.draw("polyline", { points, fill: "none", stroke: color, "stroke-width": width, "stroke-dasharray": dash,
        "stroke-linejoin": "round", "pointer-events": "none" })
      if (link.direction !== "none") {
        entry.draw("polygon", { points: pointsText(computeArrowheadPolygon(route.points.at(-1)!, route.points.at(-2)!)), fill: color, "pointer-events": "none" })
      }
      if (link.direction === "bidirectional") {
        entry.draw("polygon", { points: pointsText(computeArrowheadPolygon(route.points[0]!, route.points[1]!)), fill: color, "pointer-events": "none" })
      }
      entry.draw("polyline", { class: "route-hit", points, fill: "none", stroke: "transparent", "stroke-width": 12,
        "vector-effect": "non-scaling-stroke", "pointer-events": inFilter ? "stroke" : "none" })
      if (route.issue) entry.draw("title", {}, route.issue === "blocked" ? "Unresolved route" : "Invalid manual waypoint")
      entry.end()

      const annotation = scene.annotations.get(link.id)
      if (!annotation || rerouted.has(link.id)) continue
      const label = this.entry("link-labels", link.id, { "data-entity": link.id, opacity, "pointer-events": inFilter ? "auto" : "none" })
      if (annotation.leader) label.draw("polyline", { points: pointsText(annotation.leader), fill: "none", stroke: color, "stroke-width": 0.8 })
      for (const part of annotation.parts) {
        const { x, y, w, h } = part.bounds
        const badge = part.kind !== "label"
        const fill = part.kind === "interface" ? `${definition.color}16` : part.kind === "contract" ? "#E8EFFA" : "#FFFFFFF5"
        const stroke = emphasized ? color : (badge ? "#D6DEE8" : "#DDE4ED")
        const padLeft = badge ? 0 : 4
        label.draw("rect", { x: x - padLeft / 2, y, width: w + padLeft, height: h, rx: badge ? 4 : 3, fill,
          stroke, "stroke-width": emphasized ? 1.1 : 0.7, "data-entity": link.id })
        if (!badge) {
          label.draw("rect", { x: x - padLeft / 2 + 0.5, y: y + 0.5, width: 3, height: Math.max(0, h - 1), rx: 1.5,
            fill: color, "pointer-events": "none" })
        }
        label.draw("text", { x: x + w / 2 + (badge ? 0 : 1.5), y: y + h / 2, "dominant-baseline": "central", "text-anchor": "middle",
          fill: "#172235", "font-size": part.fontSize, "font-weight": part.bold || emphasized ? 700 : 400, "pointer-events": "none" }, part.text)
      }
      label.end()
    }

    // Automatic E3 junction dots on shared multi-branch trunks.
    for (const [index, junction] of junctions.entries()) {
      const definition = definitions.get(junction.interfaceId)!
      const inFilter = !this.editor.filteredInterface || junction.interfaceId === this.editor.filteredInterface
      const net = junction.linkIds.some(id => netLinks.has(id))
      const selfHover = junction.linkIds.some(id => hoveredId === id)
      const emphasized = net || selfHover
      const opacity = hasNet && !emphasized ? 0.18 : (inFilter ? 1 : 0.18)
      const entry = this.entry("links", `junction:${index}`, { opacity, "pointer-events": "none" })
      if (emphasized) {
        entry.draw("circle", { cx: junction.point.x, cy: junction.point.y, r: 6.2, fill: definition.color, opacity: 0.2 })
      }
      entry.draw("circle", { cx: junction.point.x, cy: junction.point.y, r: emphasized ? 4 : 3.4, fill: definition.color })
      entry.end()
    }

    // EDA net-label flags (both connected display:"label" links and unpaired port stubs).
    if (!this.preview) {
      for (const flag of scene.netFlags) {
        const definition = definitions.get(flag.interfaceId)!
        const inFilter = !this.editor.filteredInterface || flag.interfaceId === this.editor.filteredInterface
        const net = netFlagKeys.has(flag.netKey) || flag.linkIds.some(id => netLinks.has(id))
        const selfHover = flag.linkIds.some(id => hoveredId === id) ||
          (flag.isStub && hoveredId === flag.blockId && this.editor.hovered?.portId === flag.portId)
        const emphasized = net || selfHover
        const opacity = hasNet && !emphasized ? 0.18 : (inFilter ? 1 : 0.18)
        const entityId = flag.linkIds[0] ?? flag.blockId
        const attrsObj: Attrs = {
          class: emphasized ? "net-flag net-primary" : "net-flag",
          opacity,
          "data-entity": entityId,
          "pointer-events": inFilter ? "auto" : "none",
        }
        if (flag.isStub) attrsObj["data-port"] = flag.portId
        const entry = this.entry("link-labels", `flag:${flag.id}`, attrsObj)
        const color = definition.color
        const dash = flag.isStub ? "4 3" : (flag.lineStyle === "dashed" ? OPTIONAL_LINK_DASH : definition.dash).join(" ") || "none"
        entry.draw("polyline", { points: pointsText(flag.stub), fill: "none", stroke: color,
          "stroke-width": definition.width + (emphasized ? 0.6 : 0), "stroke-dasharray": dash, "pointer-events": "none" })
        if ((flag.side === "top" || flag.side === "bottom") && flag.direction !== "none") {
          if (flag.role === "in" || flag.direction === "bidirectional") {
            entry.draw("polygon", { points: pointsText(computeArrowheadPolygon(flag.stub[0], flag.stub[1])), fill: color, "pointer-events": "none" })
          }
          if (flag.role === "out" || flag.direction === "bidirectional") {
            entry.draw("polygon", { points: pointsText(computeArrowheadPolygon(flag.stub[1], flag.stub[0])), fill: color, "pointer-events": "none" })
          }
        }
        entry.draw("polygon", {
          points: pointsText(flag.polygon),
          fill: emphasized ? `${color}1F` : "#FFFFFFF5",
          stroke: color,
          "stroke-width": emphasized ? 2 : 1.35,
          "stroke-dasharray": flag.isStub ? "4 3" : (flag.lineStyle === "dashed" ? OPTIONAL_LINK_DASH.join(" ") : "none"),
          "stroke-linejoin": "round",
          "data-entity": entityId,
          ...(flag.isStub ? { "data-port": flag.portId } : {}),
        })
        const displayText = flag.callout ? `${flag.label} ${flag.callout}` : flag.label
        entry.draw("text", {
          x: flag.textCenter.x,
          y: flag.textCenter.y,
          "dominant-baseline": "central",
          "text-anchor": "middle",
          fill: emphasized ? color : "#172235",
          "font-size": 11,
          "font-weight": 700,
          "pointer-events": "none",
        }, displayText)
        entry.end()
      }
    }

    const blockIndices = this.editor.showCallouts
      ? new Map(scene.contracts.blocks.map(entry => [entry.block.id, entry.index]))
      : undefined
    for (const block of diagram.blocks) {
      const geometry = portGeometry.get(block.id)!
      const selfHover = hoveredId === block.id
      const opacity = hasNet && !netBlocks.has(block.id) && !selfHover ? 0.52 : 1
      this.drawBlock(block, geometry, opacity, primary.has(block.id) || selfHover, netPorts.get(block.id), blockIndices?.get(block.id))
    }
    for (const note of diagram.notes) {
      const entry = this.entry("notes", note.id, { "data-entity": note.id })
      const bounds = scene.noteBounds.get(note.id)!
      const fontSize = NOTE_SIZE[note.size]
      entry.draw("rect", { x: note.x - 3, y: note.y - 2, width: bounds.w + 6, height: bounds.h + 4, fill: "transparent" })
      for (const [i, line] of note.text.split(/\r\n?|\n/).entries()) {
        entry.draw("text", { x: note.x, y: note.y + fontSize * (1 + i * 1.25), "font-size": fontSize,
          fill: note.tone === "neutral" ? "#27364A" : TONE_PALETTE[note.tone].border, "font-weight": note.size === "title" ? 700 : 400,
          "pointer-events": "none", "xml:space": "preserve" }, line)
      }
      entry.end()
    }
    this.drawOverlays(diagram, scene)

    for (const layer of this.layers.values()) {
      for (const [key, entry] of layer.entries) {
        if (layer.used.has(key)) continue
        entry.element.remove()
        layer.entries.delete(key)
      }
      layer.used.clear()
    }
  }

  private drawBlock(block: Block, geometry: Map<Id, PortGeometry>, opacity: number, primary: boolean,
    netPorts: Set<Id> | undefined, noteIndex: number | undefined): void {
    const { x, y, w, h } = block
    const palette = TONE_PALETTE[block.tone]
    const entry = this.entry("blocks", block.id, { "data-entity": block.id, opacity, class: primary ? "net-primary" : "" })
    entry.draw("rect", { class: "shape", x, y, width: w, height: h, rx: Math.min(5, h / 4, w / 4),
      fill: palette.fill, stroke: palette.border, "stroke-width": primary ? 2.3 : 1.5,
      "stroke-dasharray": block.borderStyle === "dashed" ? "7 5" : "none" })
    const titleSize = Math.min(14, h * 0.35)
    const titleY = y + h / 2 - (block.subtitle ? titleSize * 0.46 : 0)
    const text = this.entry("port-labels", block.id, { opacity, "pointer-events": "none" })
    const clipId = `wirebox-caption-${block.id}`
    const clip = text.draw("clipPath", { id: clipId })
    if (!clip.firstChild) clip.append(svg("rect"))
    attrs(clip.firstElementChild!, { x: x + 3, y: y + 2, width: Math.max(0, w - 6), height: Math.max(0, h - 4) })
    const caption = { "text-anchor": "middle", "dominant-baseline": "central", "clip-path": `url(#${clipId})` }
    text.draw("text", { ...caption, x: x + w / 2, y: titleY, "font-size": titleSize, "font-weight": 700, fill: "#172235" }, block.title)
    if (block.subtitle) text.draw("text", { ...caption, x: x + w / 2, y: titleY + titleSize, "font-size": titleSize * 0.78, fill: "#47566A" }, block.subtitle)
    if (noteIndex !== undefined && w >= 50 && h >= 32) {
      const label = `[B${noteIndex}]`
      const width = label.length * 6 + 8
      text.draw("rect", { x: x + w - width - 4, y: y + 4, width, height: 15, rx: 5, fill: "#FFFFFF", stroke: "#D6DEE8" })
      text.draw("text", { x: x + w - width / 2 - 4, y: y + 12, "dominant-baseline": "central", "font-size": 10,
        "text-anchor": "middle", "font-weight": 700, fill: "#30435F" }, label)
    }

    const zoom = this.view.zoom
    const hovered = this.editor.hovered?.id === block.id
    const connecting = this.gesture?.action.kind === "connect" ? this.gesture.action : undefined
    const handle = (this.editor.editable && (this.editor.tool === "link" || hovered || primary || connecting)) || this.editor.readOnly
    for (const side of SideSchema.options) {
      const ports = block.ports[side]
      const horizontal = side === "top" || side === "bottom"
      const pitch = (horizontal ? w : h) / (ports.length + 1)
      for (const port of ports) {
        const { point, normal } = geometry.get(port.id)!
        const active = netPorts?.has(port.id) ?? false
        const valid = connecting && (connecting.endpoint.blockId !== block.id || connecting.endpoint.portId !== port.id)
        const target = connecting?.target?.blockId === block.id && connecting.target.portId === port.id
        const radius = Math.min(pitch * 0.34, Math.max(2, (handle || active ? 3.5 : 2) / zoom))
        const controls = this.entry("interaction", `port:${block.id}:${port.id}`, { opacity: valid ? 1 : opacity })
        controls.draw("circle", { class: valid ? "port port-target" : "port", cx: point.x, cy: point.y, r: radius,
          fill: target || active ? "#1858A4" : "#FFFFFF", stroke: valid ? "#227C58" : palette.border,
          "stroke-width": valid || active ? 1.8 : 1.1, "vector-effect": "non-scaling-stroke", "pointer-events": "none" })
        controls.draw("circle", { cx: point.x, cy: point.y, r: Math.max(radius, Math.min(pitch * 0.48, 7 / zoom)),
          fill: "transparent", "data-entity": block.id, "data-port": port.id, class: "port-hit" })
        controls.end()
        if (!port.label || zoom < 0.7 || pitch * zoom < 13 || h < 35 || w < 48) continue
        const length = port.label.length * 6
        if ((horizontal && length + 5 > pitch) || (!horizontal && length > w / 3)) continue
        let anchor = "middle"
        if (side === "left") anchor = "start"
        if (side === "right") anchor = "end"
        text.draw("text", { class: "port-label", x: point.x - normal.x * 6, y: point.y - normal.y * 10, "text-anchor": anchor,
          "dominant-baseline": "central", "font-size": 10, fill: active ? "#164E88" : "#47566A" }, port.label)
      }
    }
    text.end()
    entry.end()
  }

  private drawOverlays(diagram: Diagram, scene: Scene): void {
    const z = this.view.zoom
    const selected = this.editor.selection
    for (const item of [...diagram.groups, ...diagram.blocks, ...diagram.notes]) {
      if (!selected.has(item.id)) continue
      const bounds = "w" in item ? item : { ...scene.noteBounds.get(item.id)!, x: item.x, y: item.y }
      const overlay = this.entry("selection", item.id)
      overlay.draw("rect", { x: bounds.x - 2 / z, y: bounds.y - 2 / z, width: bounds.w + 4 / z, height: bounds.h + 4 / z,
        class: "interaction-mark", fill: "none", stroke: "#2563A6", "stroke-width": 1.25, "vector-effect": "non-scaling-stroke", "pointer-events": "none" })
      const single = selected.size === 1 && this.editor.editable && !this.gesture && this.editor.tool === "select"
      if (single && "w" in item) {
        for (const [index, [dx, dy]] of RESIZE_EDGES.entries()) {
          const x = bounds.x + ((dx + 1) * bounds.w / 2) + (dx * 11 - 4) / z
          const y = bounds.y + ((dy + 1) * bounds.h / 2) + (dy * 11 - 4) / z
          const cursor = ["nwse", "ns", "nesw", "ew"][index % 4]!
          overlay.draw("rect", { class: "handle", x, y, width: 8 / z, height: 8 / z, rx: 1 / z, fill: "#FFFFFF",
            stroke: "#2563A6", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke", "data-resize": index,
            "data-entity": item.id, style: `cursor:${cursor}-resize` })
        }
      }
      if (selected.size === 1 && this.editor.editable && !this.gesture && "ports" in item && this.editor.tool !== "link") {
        for (const side of SideSchema.options) {
          let x = bounds.x + bounds.w / 2
          let y = bounds.y + bounds.h / 2
          if (side === "left") x = bounds.x - 38 / z
          if (side === "right") x = bounds.x + bounds.w + 38 / z
          if (side === "top") y = bounds.y - 32 / z
          if (side === "bottom") y = bounds.y + bounds.h + 32 / z
          overlay.draw("rect", { x: x - 30 / z, y: y - 10 / z, width: 60 / z, height: 20 / z, rx: 9 / z,
            fill: "#FFFFFF", stroke: "#A3B7CD", "stroke-width": 1, "vector-effect": "non-scaling-stroke" })
          const count = item.ports[side].length
          for (const step of [-1, 0, 1]) {
            const cx = x + step * 20 / z
            const enabled = step === 1 || (step === -1 && count > 0)
            if (enabled) overlay.draw("rect", { x: cx - 10 / z, y: y - 10 / z, width: 20 / z, height: 20 / z,
              fill: "transparent", "data-step": step, "data-side": side, "data-entity": item.id, style: "cursor:pointer" })
            const caption = step === 0 ? String(count) : step === -1 ? "−" : "+"
            overlay.draw("text", { x: cx, y, "font-size": (step === 0 && count > 99 ? 8 : 12) / z, "font-weight": 700,
              "text-anchor": "middle", "dominant-baseline": "central", "pointer-events": "none", fill: enabled || step === 0 ? "#163659" : "#98A6B7" }, caption)
          }
        }
      }
      overlay.end()
    }
    const gesture = this.gesture
    if (!gesture) return
    if (gesture.action.kind === "connect") {
      const { port, target } = gesture.action
      const start = port.point
      const end = target ? scene.portGeometry.get(target.blockId)!.get(target.portId)!.point : gesture.current
      const escape = { x: start.x + port.normal.x * 14 / z, y: start.y + port.normal.y * 14 / z }
      const bend = port.normal.x ? { x: end.x, y: escape.y } : { x: escape.x, y: end.y }
      const drawing = this.entry("interaction", "gesture")
      drawing.draw("polyline", { points: pointsText([start, escape, bend, end]), fill: "none", stroke: "#1858A4",
        "stroke-width": 2, "stroke-dasharray": "5 4", "vector-effect": "non-scaling-stroke", "pointer-events": "none" })
      drawing.end()
    } else if (gesture.moved && (gesture.action.kind === "marquee" || gesture.action.kind === "create")) {
      const a = this.snapPoint(gesture.start, gesture.alt || gesture.action.kind === "marquee")
      const b = this.snapPoint(gesture.current, gesture.alt || gesture.action.kind === "marquee")
      const { x, y, w, h } = boxBetween(a, b)
      const drawing = this.entry("interaction", "gesture")
      drawing.draw("rect", { x, y, width: w, height: h, fill: "#2563A61C", stroke: "#2563A6", "stroke-width": 1.25,
        "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke", "pointer-events": "none" })
      drawing.end()
    }
  }

  private snapPoint(point: Point, bypass: boolean): Point {
    if (bypass || !this.editor.snapToGrid) return point
    return { x: Math.round(point.x / GRID) * GRID, y: Math.round(point.y / GRID) * GRID }
  }

  private hideTooltip(): void {
    window.clearTimeout(this.tooltipTimer)
    this.tooltipTimer = undefined
    this.tooltipTarget = undefined
    this.tooltip.hidden = true
  }

  private scheduleTooltip(target: Target | undefined, point: Point): void {
    this.tooltipPoint = point
    if (!target) {
      this.hideTooltip()
      return
    }
    const same = this.tooltipTarget?.id === target.id && this.tooltipTarget?.portId === target.portId
    if (same) {
      if (!this.tooltip.hidden) this.positionTooltip()
      return
    }
    this.hideTooltip()
    this.tooltipTarget = target
    this.tooltipTimer = window.setTimeout(() => {
      this.tooltipTimer = undefined
      if (!this.gesture && this.tooltipTarget?.id === target.id) this.showTooltip(target)
    }, 280)
  }

  private positionTooltip(): void {
    const margin = 12
    const offset = 14
    const maxW = Math.max(160, this.host.clientWidth - margin * 2)
    const maxH = Math.max(120, this.host.clientHeight - margin * 2)
    const w = Math.min(this.tooltip.offsetWidth, maxW)
    const h = Math.min(this.tooltip.offsetHeight, maxH)
    let left = this.tooltipPoint.x + offset
    let top = this.tooltipPoint.y + offset
    if (left + w + margin > this.host.clientWidth) left = Math.max(margin, this.tooltipPoint.x - w - offset)
    if (top + h + margin > this.host.clientHeight) top = Math.max(margin, this.tooltipPoint.y - h - offset)
    this.tooltip.style.left = `${Math.round(left)}px`
    this.tooltip.style.top = `${Math.round(top)}px`
  }

  private showTooltip(target: Target): void {
    const diagram = this.editor.diagram
    const link = diagram.links.find(item => item.id === target.id)
    const block = diagram.blocks.find(item => item.id === target.id)
    const children: HTMLElement[] = []
    if (link) {
      const iface = diagram.interfaces.find(item => item.id === link.interfaceId)
      const source = diagram.blocks.find(item => item.id === link.from.blockId)
      const dest = diagram.blocks.find(item => item.id === link.to.blockId)
      const head = document.createElement("div")
      head.className = "tooltip-head"
      const title = document.createElement("strong")
      title.textContent = link.label.trim() || link.id
      head.append(title)
      if (iface) {
        const pill = document.createElement("span")
        pill.className = "tooltip-pill"
        pill.style.borderColor = iface.color
        pill.style.color = iface.color
        pill.textContent = iface.name
        head.append(pill)
      }
      children.push(head)

      const meta = [link.frame?.trim(), link.rate?.trim(), link.msgType?.trim()].filter(Boolean).join(" · ")
      if (meta) {
        const row = document.createElement("div")
        row.className = "tooltip-meta"
        row.textContent = meta
        children.push(row)
      }
      if (source && dest) {
        const portName = (b: Block, id: Id) => {
          for (const side of SideSchema.options) {
            const p = b.ports[side].find(item => item.id === id)
            if (p) return p.label?.trim() || p.id
          }
          return id
        }
        const route = document.createElement("div")
        route.className = "tooltip-route"
        if (link.display === "label") {
          const netName = (link.label.trim() || iface?.name || "").toLowerCase()
          const peers = diagram.links.filter(item =>
            item.display === "label" &&
            item.interfaceId === link.interfaceId &&
            (item.label.trim() || iface?.name || "").toLowerCase() === netName,
          )
          const sources = [...new Set(peers.map(item => {
            const b = diagram.blocks.find(x => x.id === item.from.blockId)
            return b ? `${b.title} / ${portName(b, item.from.portId)}` : item.from.blockId
          }))]
          const targets = [...new Set(peers.map(item => {
            const b = diagram.blocks.find(x => x.id === item.to.blockId)
            return b ? `${b.title} / ${portName(b, item.to.portId)}` : item.to.blockId
          }))]
          const arrow = link.direction === "bidirectional" ? "↔" : link.direction === "none" ? "—" : "→"
          route.textContent = `${sources.join(", ")} ${arrow} ${targets.join(", ")}`
        } else {
          const arrow = link.direction === "bidirectional" ? "↔" : link.direction === "none" ? "—" : "→"
          route.textContent = `${source.title} / ${portName(source, link.from.portId)} ${arrow} ${dest.title} / ${portName(dest, link.to.portId)}`
        }
        children.push(route)
      }
      if (link.payload?.trim()) {
        const pre = document.createElement("pre")
        pre.className = "tooltip-payload"
        pre.textContent = link.payload.trim()
        children.push(pre)
      }
      if (link.notes?.trim()) {
        const notes = document.createElement("div")
        notes.className = "tooltip-notes"
        notes.textContent = link.notes.trim()
        children.push(notes)
      }
    } else if (block && target.portId) {
      let stubPort: Port | undefined
      for (const side of SideSchema.options) {
        const found = block.ports[side].find(item => item.id === target.portId)
        if (found) {
          stubPort = found
          break
        }
      }
      if (stubPort?.netLabel) {
        const iface = diagram.interfaces.find(item => item.id === stubPort!.netLabel!.interfaceId)
        const head = document.createElement("div")
        head.className = "tooltip-head"
        const title = document.createElement("strong")
        title.textContent = stubPort.netLabel.name
        head.append(title)
        if (iface) {
          const pill = document.createElement("span")
          pill.className = "tooltip-pill"
          pill.style.borderColor = iface.color
          pill.style.color = iface.color
          pill.textContent = iface.name
          head.append(pill)
        }
        children.push(head)
        const meta = document.createElement("div")
        meta.className = "tooltip-meta"
        meta.textContent = `Net label (${stubPort.netLabel.role}) · ${block.title} / ${stubPort.label?.trim() || target.portId} · waiting for peer`
        children.push(meta)
      }
    } else if (block && (block.notes?.trim() || block.subtitle?.trim())) {
      const head = document.createElement("div")
      head.className = "tooltip-head"
      const title = document.createElement("strong")
      title.textContent = block.title
      head.append(title)
      children.push(head)
      if (block.subtitle?.trim()) {
        const sub = document.createElement("div")
        sub.className = "tooltip-meta"
        sub.textContent = block.subtitle.trim()
        children.push(sub)
      }
      if (block.notes?.trim()) {
        const notes = document.createElement("div")
        notes.className = "tooltip-notes"
        notes.textContent = block.notes.trim()
        children.push(notes)
      }
    }
    if (!children.length) return
    this.tooltip.replaceChildren(...children)
    this.tooltip.hidden = false
    this.positionTooltip()
  }

  private pointerDown(event: PointerEvent): void {
    this.hideTooltip()
    if (event.button !== 0 && event.button !== 1) return
    const screen = this.screenPoint(event)
    if (event.pointerType === "touch") {
      this.touches.set(event.pointerId, screen)
      if (this.touches.size === 2) {
        this.gesture = this.preview = undefined
        const [a, b] = [...this.touches.values()]
        this.pinch = { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), midpoint: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 } }
        this.svg.setPointerCapture(event.pointerId)
        return
      }
      if (this.touches.size > 2) return
    } else if (this.gesture) return
    const editor = this.editor
    const diagram = editor.diagram
    const point = this.worldPoint(screen)
    const target = this.targetAt(event.target)
    const element = event.target as SVGElement
    const pan = event.button === 1 || this.space || editor.tool === "pan"
    let action: GestureAction | undefined
    const touchPan = event.pointerType === "touch" && editor.readOnly && !target
    if (pan || touchPan) action = { kind: "pan", origin: { x: this.view.x, y: this.view.y }, clearOnTap: touchPan }
    else if (editor.editable && element.dataset.step) {
      const block = diagram.blocks.find(item => item.id === target!.id)!
      const side = SideSchema.parse(element.dataset.side)
      event.preventDefault()
      editor.setPortCount(block.id, side, block.ports[side].length + Number(element.dataset.step))
      return
    } else if (editor.editable && element.dataset.resize) {
      const box = diagram.blocks.find(item => item.id === target!.id) ?? diagram.groups.find(item => item.id === target!.id)!
      action = { kind: "resize", id: target!.id, edge: RESIZE_EDGES[Number(element.dataset.resize)]!, box }
    } else if (editor.editable && !event.shiftKey && target?.portId && (editor.tool === "select" || editor.tool === "link")) {
      const port = this.getScene().portGeometry.get(target.id)!.get(target.portId)!
      action = { kind: "connect", endpoint: { blockId: target.id, portId: target.portId }, port }
    } else if (editor.editable && (editor.tool === "block" || editor.tool === "group" || editor.tool === "note")) {
      action = { kind: "create", tool: editor.tool }
    } else if (target) {
      const wasSelected = editor.selection.has(target.id)
      const link = diagram.links.find(item => item.id === target.id)
      if (event.shiftKey || !wasSelected || (link && editor.selection.size > 1)) editor.select(target.id, event.shiftKey, target.portId)
      else if (editor.selectedPort && !target.portId) editor.select(target.id)
      if (editor.editable && !event.shiftKey && (editor.tool === "select" || editor.tool === "link")) {
        if (link) {
          if (editor.tool === "select" && wasSelected && element.classList.contains("route-hit")) {
            const route = this.getScene().routes.get(link.id)!
            const edit = findSegmentEdit(link, route, point, this.view.zoom)
            if (edit) action = { kind: "segment", edit }
          }
        } else {
          const origin = [...diagram.blocks, ...diagram.groups, ...diagram.notes].find(item => item.id === target.id)!
          action = { kind: "move", ids: new Set(editor.selection), origin }
        }
      }
    } else action = { kind: "marquee", extend: event.shiftKey }

    if (event.pointerType !== "touch") this.svg.focus({ preventScroll: true })
    if (!action) return
    event.preventDefault()
    this.gesture = { action, pointer: event.pointerId, screen, start: point, current: point, diagram, moved: false, alt: event.altKey }
    this.svg.setPointerCapture(event.pointerId)
    this.invalidate()
  }

  private pointerMove(event: PointerEvent): void {
    const screen = this.screenPoint(event)
    if (this.touches.has(event.pointerId)) this.touches.set(event.pointerId, screen)
    if (this.pinch && this.touches.size >= 2) {
      const [a, b] = [...this.touches.values()]
      const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y)
      const midpoint = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }
      this.view.x += midpoint.x - this.pinch.midpoint.x
      this.view.y += midpoint.y - this.pinch.midpoint.y
      this.zoom(distance / Math.max(1, this.pinch.distance), midpoint)
      this.pinch = { distance, midpoint }
      return
    }
    if (!this.gesture) {
      if (event.pointerType === "touch") return
      const hovered = this.targetAt(event.target)
      this.scheduleTooltip(hovered, screen)
      const previous = this.editor.hovered
      if (hovered?.id !== previous?.id || hovered?.portId !== previous?.portId) {
        this.editor.hovered = hovered
        this.editor.notify()
      }
      return
    }
    if (this.gesture.pointer !== event.pointerId) return
    this.updateGesture(event, screen)
    this.invalidate()
  }

  private updateGesture(event: PointerEvent, screen: Point): void {
    const gesture = this.gesture!
    const { action, diagram, start } = gesture
    gesture.current = this.worldPoint(screen)
    gesture.alt = event.altKey
    gesture.moved ||= Math.hypot(screen.x - gesture.screen.x, screen.y - gesture.screen.y) >= 3
    if (!gesture.moved) return
    if (action.kind === "pan") {
      this.view.x = action.origin.x + screen.x - gesture.screen.x
      this.view.y = action.origin.y + screen.y - gesture.screen.y
    } else if (action.kind === "connect") {
      const hit = this.targetAt(document.elementFromPoint(event.clientX, event.clientY))
      const eligible = hit?.portId && (hit.id !== action.endpoint.blockId || hit.portId !== action.endpoint.portId)
      if (eligible && hit.portId) action.target = { blockId: hit.id, portId: hit.portId }
      else delete action.target
    } else if (action.kind === "move") {
      const { origin, ids } = action
      const next = this.snapPoint({ x: origin.x + gesture.current.x - start.x, y: origin.y + gesture.current.y - start.y }, gesture.alt)
      const delta = { x: next.x - origin.x, y: next.y - origin.y }
      this.preview = delta.x || delta.y ? moveSelection(diagram, ids, delta) : undefined
    } else if (action.kind === "resize") {
      const { box, edge, id } = action
      const left = box.x
      const top = box.y
      const right = box.x + box.w
      const bottom = box.y + box.h
      const [dx, dy] = edge
      const edgeX = dx < 0 ? left : right
      const edgeY = dy < 0 ? top : bottom
      const point = this.snapPoint({ x: edgeX + gesture.current.x - start.x, y: edgeY + gesture.current.y - start.y }, gesture.alt)
      const minW = Math.min(32, box.w)
      const minH = Math.min(24, box.h)
      const x = dx < 0 ? Math.min(point.x, right - minW) : left
      const y = dy < 0 ? Math.min(point.y, bottom - minH) : top
      const w = (dx > 0 ? Math.max(point.x, left + minW) : right) - x
      const h = (dy > 0 ? Math.max(point.y, top + minH) : bottom) - y
      if (closeTo({ x, y }, box) && closeTo({ x: w, y: h }, { x: box.w, y: box.h })) this.preview = undefined
      else this.preview = { ...diagram, blocks: diagram.blocks.map(item => item.id === id ? { ...item, x, y, w, h } : item),
        groups: diagram.groups.map(item => item.id === id ? { ...item, x, y, w, h } : item) }
    } else if (action.kind === "segment") {
      const cross = action.edit.axis === "x" ? "y" : "x"
      if (Math.abs(gesture.current[cross] - start[cross]) < 3 / this.view.zoom) {
        this.preview = undefined
        return
      }
      const local = { ...action.edit.a, [cross]: action.edit.a[cross] + gesture.current[cross] - start[cross] }
      const offset = this.snapPoint(local, gesture.alt)[cross] - action.edit.a[cross]
      this.preview = offset ? shiftSegment(diagram, action.edit, offset) : undefined
    }
  }

  private pointerUp(event: PointerEvent): void {
    this.touches.delete(event.pointerId)
    if (this.pinch) {
      this.pinch = undefined
      this.invalidate()
      return
    }
    const gesture = this.gesture
    if (!gesture || gesture.pointer !== event.pointerId) return
    this.updateGesture(event, this.screenPoint(event))
    this.gesture = undefined
    const preview = this.preview
    this.preview = undefined
    const { action, start, current, moved, alt, diagram } = gesture
    this.invalidate()
    if (diagram !== this.editor.diagram) return
    if (preview) {
      this.editor.commit(preview)
    } else if (action.kind === "pan" && action.clearOnTap && !moved) {
      this.editor.select()
    } else if (action.kind === "marquee") {
      if (!moved) this.editor.select()
      else {
        const box = boxBetween(start, current)
        const ids = action.extend ? new Set(this.editor.selection) : new Set<Id>()
        for (const entity of [...diagram.blocks, ...diagram.groups]) if (containsRect(box, entity)) ids.add(entity.id)
        for (const [id, bounds] of this.getScene().noteBounds) if (containsRect(box, bounds)) ids.add(id)
        this.editor.setSelection(ids)
        this.editor.notify()
      }
    } else if (action.kind === "create") {
      const a = this.snapPoint(start, alt)
      let bounds = { ...a, w: action.tool === "group" ? 256 : 144, h: action.tool === "group" ? 176 : 80 }
      if (moved) {
        const box = boxBetween(a, this.snapPoint(current, alt))
        bounds = { ...box, w: Math.max(32, box.w), h: Math.max(24, box.h) }
      }
      this.editor.create(action.tool, bounds)
      this.onInspect(true)
    } else if (action.kind === "connect") {
      if (action.target) {
        this.editor.connect(action.endpoint, action.target)
        this.onInspect()
      } else if (!moved) this.editor.select(action.endpoint.blockId, false, action.endpoint.portId)
    }
  }

  cancel(): boolean {
    this.hideTooltip()
    const gesture = this.gesture
    const active = gesture !== undefined || this.pinch !== undefined
    this.gesture = this.preview = this.pinch = undefined
    if (gesture && this.svg.hasPointerCapture(gesture.pointer)) this.svg.releasePointerCapture(gesture.pointer)
    if (active) this.invalidate()
    return active
  }
}
