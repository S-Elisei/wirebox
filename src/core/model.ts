import { z } from "zod"
import { DEFAULT_INTERFACES } from "./presets.ts"

export const IdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)
const Coordinate = z.number().finite()
const Dimension = z.number().finite().positive()
const Text = z.string()
const ShortText = z.string().max(256).regex(/^[^\r\n]*$/)
const RequiredText = ShortText.min(1)

export const SideSchema = z.enum(["top", "right", "bottom", "left"])
export const LineStyleSchema = z.enum(["solid", "dashed"])
export const LinkDisplaySchema = z.enum(["wire", "label"])
export const ToneSchema = z.enum(["neutral", "blue", "teal", "green", "amber", "violet", "rose"])
export const PointSchema = z.strictObject({ x: Coordinate, y: Coordinate })
export const PortNetLabelSchema = z.strictObject({
  name: RequiredText,
  interfaceId: IdSchema,
  role: z.enum(["out", "in", "inout"]),
  lineStyle: LineStyleSchema.optional(),
})
export const PortSchema = z.strictObject({
  id: IdSchema,
  label: ShortText.optional(),
  netLabel: PortNetLabelSchema.optional(),
})
export const PortsSchema = z.strictObject({
  top: z.array(PortSchema),
  right: z.array(PortSchema),
  bottom: z.array(PortSchema),
  left: z.array(PortSchema),
})

const RectangleFields = { id: IdSchema, x: Coordinate, y: Coordinate, w: Dimension, h: Dimension }
export const BlockSchema = z.strictObject({
  ...RectangleFields,
  title: RequiredText,
  subtitle: ShortText.optional(),
  notes: Text.optional(),
  borderStyle: LineStyleSchema,
  tone: ToneSchema,
  ports: PortsSchema,
})
export const GroupSchema = z.strictObject({
  ...RectangleFields,
  label: RequiredText,
  labelPosition: z.enum(["top-left", "bottom-left"]),
  borderStyle: LineStyleSchema,
  tone: ToneSchema,
})
export const NoteSchema = z.strictObject({
  id: IdSchema,
  x: Coordinate,
  y: Coordinate,
  text: Text.min(1),
  size: z.enum(["small", "normal", "title"]),
  tone: ToneSchema,
})
export const EndpointSchema = z.strictObject({ blockId: IdSchema, portId: IdSchema })
export const InterfaceSchema = z.strictObject({
  id: IdSchema,
  name: RequiredText,
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  dash: z.array(z.number().finite().positive()),
  width: z.number().finite().positive(),
})
export const WaypointSchema = z.strictObject({
  x: Coordinate,
  y: Coordinate,
  axisToNext: z.enum(["x", "y"]).optional(),
})
export const LinkSchema = z.strictObject({
  id: IdSchema,
  from: EndpointSchema,
  to: EndpointSchema,
  interfaceId: IdSchema,
  direction: z.enum(["one-way", "bidirectional", "none"]),
  lineStyle: LineStyleSchema,
  display: LinkDisplaySchema.optional(),
  label: ShortText,
  rate: ShortText.optional(),
  msgType: ShortText.optional(),
  frame: ShortText.optional(),
  payload: Text.optional(),
  notes: Text.optional(),
  waypoints: z.array(WaypointSchema).optional(),
})
export const DiagramSchema = z.strictObject({
  version: z.literal(1),
  title: RequiredText,
  interfaces: z.array(InterfaceSchema),
  groups: z.array(GroupSchema),
  blocks: z.array(BlockSchema),
  notes: z.array(NoteSchema),
  links: z.array(LinkSchema),
})

export const EntityKindSchema = z.enum(["block", "group", "note", "link", "interface"])
export const EntitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("block"), value: BlockSchema }),
  z.strictObject({ kind: z.literal("group"), value: GroupSchema }),
  z.strictObject({ kind: z.literal("note"), value: NoteSchema }),
  z.strictObject({ kind: z.literal("link"), value: LinkSchema }),
  z.strictObject({ kind: z.literal("interface"), value: InterfaceSchema }),
])
export const ChangeSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("put"), entity: EntitySchema }),
  z.strictObject({ op: z.literal("remove"), kind: EntityKindSchema, id: IdSchema }),
  z.strictObject({ op: z.literal("title"), value: RequiredText }),
])
export const ValidationIssueSchema = z.strictObject({ path: z.string(), message: z.string() })
export const PortRemovalResolutionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("delete-links") }),
  z.strictObject({ action: z.literal("reassign"), targetPortId: IdSchema }),
])

export type Id = z.infer<typeof IdSchema>
export type Side = z.infer<typeof SideSchema>
export type LineStyle = z.infer<typeof LineStyleSchema>
export type LinkDisplay = z.infer<typeof LinkDisplaySchema>
export type Tone = z.infer<typeof ToneSchema>
export type Point = z.infer<typeof PointSchema>
export type PortNetLabel = z.infer<typeof PortNetLabelSchema>
export type Port = z.infer<typeof PortSchema>
export type Ports = z.infer<typeof PortsSchema>
export type Block = z.infer<typeof BlockSchema>
export type Group = z.infer<typeof GroupSchema>
export type Note = z.infer<typeof NoteSchema>
export type Endpoint = z.infer<typeof EndpointSchema>
export type Interface = z.infer<typeof InterfaceSchema>
export type Waypoint = z.infer<typeof WaypointSchema>
export type Link = z.infer<typeof LinkSchema>
export type Diagram = z.infer<typeof DiagramSchema>
export type EntityKind = z.infer<typeof EntityKindSchema>
export type Entity = z.infer<typeof EntitySchema>
export type Change = z.infer<typeof ChangeSchema>
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>
export type PortRemovalResolution = z.infer<typeof PortRemovalResolutionSchema>

type DiagramSuccess = { ok: true; diagram: Diagram }
type DiagramResult = DiagramSuccess | { ok: false; issues: ValidationIssue[] }
type PortRemovalResult = DiagramSuccess | { ok: false; affectedLinkIds: Id[]; affectedPortIds: Id[] }

export function compareIds(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function sortDiagramEntities(diagram: Diagram): Diagram {
  const byId = (a: { id: Id }, b: { id: Id }) => compareIds(a.id, b.id)
  return {
    ...diagram,
    interfaces: diagram.interfaces.toSorted(byId),
    groups: diagram.groups.toSorted(byId),
    blocks: diagram.blocks.toSorted(byId),
    notes: diagram.notes.toSorted(byId),
    links: diagram.links.toSorted(byId),
  }
}

export function validateDiagram(diagram: Diagram): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const interfaceIds = new Set<Id>()
  const entityIds = new Set<Id>()
  const portsByBlock = new Map<Id, Set<Id>>()

  function checkUnique(ids: Set<Id>, id: Id, path: string): void {
    if (ids.has(id)) issues.push({ path, message: `Duplicate ID '${id}'.` })
    ids.add(id)
  }

  function checkCaption(value: string, path: string): void {
    if (!value.trim()) issues.push({ path, message: "Required text cannot be blank." })
  }

  checkCaption(diagram.title, "title")
  for (const [index, item] of diagram.interfaces.entries()) {
    const path = `interfaces[${index}]`
    checkUnique(interfaceIds, item.id, `${path}.id`)
    checkCaption(item.name, `${path}.name`)
    if (item.dash.length % 2 !== 0) {
      issues.push({ path: `${path}.dash`, message: "Dash patterns require an even number of entries." })
    }
  }
  for (const [index, group] of diagram.groups.entries()) {
    const path = `groups[${index}]`
    checkUnique(entityIds, group.id, `${path}.id`)
    checkCaption(group.label, `${path}.label`)
  }
  for (const [index, block] of diagram.blocks.entries()) {
    const path = `blocks[${index}]`
    checkUnique(entityIds, block.id, `${path}.id`)
    checkCaption(block.title, `${path}.title`)
    const portIds = new Set<Id>()
    for (const side of SideSchema.options) {
      for (const [portIndex, port] of block.ports[side].entries()) {
        const portPath = `${path}.ports.${side}[${portIndex}]`
        checkUnique(portIds, port.id, `${portPath}.id`)
        if (port.netLabel) {
          checkCaption(port.netLabel.name, `${portPath}.netLabel.name`)
          if (!interfaceIds.has(port.netLabel.interfaceId)) {
            issues.push({ path: `${portPath}.netLabel.interfaceId`, message: `Unknown interface '${port.netLabel.interfaceId}'.` })
          }
        }
      }
    }
    portsByBlock.set(block.id, portIds)
  }
  for (const [index, note] of diagram.notes.entries()) {
    const path = `notes[${index}]`
    checkUnique(entityIds, note.id, `${path}.id`)
    checkCaption(note.text, `${path}.text`)
  }
  for (const [index, link] of diagram.links.entries()) {
    const path = `links[${index}]`
    checkUnique(entityIds, link.id, `${path}.id`)
    if (!interfaceIds.has(link.interfaceId)) {
      issues.push({ path: `${path}.interfaceId`, message: `Unknown interface '${link.interfaceId}'.` })
    }
    for (const end of ["from", "to"] as const) {
      const endpoint = link[end]
      const portIds = portsByBlock.get(endpoint.blockId)
      if (!portIds) {
        issues.push({ path: `${path}.${end}.blockId`, message: `Unknown block '${endpoint.blockId}'.` })
      } else if (!portIds.has(endpoint.portId)) {
        issues.push({ path: `${path}.${end}.portId`, message: `Unknown port '${endpoint.portId}'.` })
      }
    }
    if (link.from.blockId === link.to.blockId && link.from.portId === link.to.portId) {
      issues.push({ path: `${path}.to`, message: "Link endpoints must be distinct." })
    }
    const waypoints = link.waypoints ?? []
    for (const [waypointIndex, point] of waypoints.entries()) {
      const axis = point.axisToNext
      if (!axis) continue
      const axisPath = `${path}.waypoints[${waypointIndex}].axisToNext`
      const next = waypoints[waypointIndex + 1]
      if (!next) {
        issues.push({ path: axisPath, message: "The final waypoint cannot fix a segment." })
      } else if (axis === "x" && point.y !== next.y) {
        issues.push({ path: axisPath, message: "A fixed horizontal segment requires equal Y coordinates." })
      } else if (axis === "y" && point.x !== next.x) {
        issues.push({ path: axisPath, message: "A fixed vertical segment requires equal X coordinates." })
      }
    }
  }
  return issues
}

export function parseDiagram(raw: unknown): DiagramResult {
  const parsed = DiagramSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(({ path, message }) => {
      let formattedPath = ""
      for (const part of path) {
        if (typeof part === "number") formattedPath += `[${part}]`
        else formattedPath += `${formattedPath ? "." : ""}${String(part)}`
      }
      if (formattedPath === "version") message = "Expected diagram version 1."
      return { path: formattedPath, message }
    })
    return { ok: false, issues }
  }
  const issues = validateDiagram(parsed.data)
  if (issues.length) return { ok: false, issues }
  return { ok: true, diagram: sortDiagramEntities(parsed.data) }
}

export function createEmptyDiagram(title: string): Diagram {
  return {
    version: 1,
    title,
    interfaces: DEFAULT_INTERFACES.map(item => ({ ...item, dash: [...item.dash] })),
    groups: [],
    blocks: [],
    notes: [],
    links: [],
  }
}

export function getConnectedLinksForBlock(diagram: Diagram, blockId: Id): Link[] {
  return diagram.links.filter(link => link.from.blockId === blockId || link.to.blockId === blockId)
}

export function getConnectedLinksForPort(diagram: Diagram, blockId: Id, portId: Id): Link[] {
  return diagram.links.filter(link => (
    (link.from.blockId === blockId && link.from.portId === portId)
    || (link.to.blockId === blockId && link.to.portId === portId)
  ))
}

function locateBlock(diagram: Diagram, blockId: Id): [number, Block] {
  const index = diagram.blocks.findIndex(block => block.id === blockId)
  if (index === -1) throw new RangeError(`Unknown block '${blockId}'.`)
  return [index, diagram.blocks[index]!]
}

function locatePort(block: Block, portId: Id): [Side, number, Port] {
  for (const side of SideSchema.options) {
    const index = block.ports[side].findIndex(port => port.id === portId)
    if (index !== -1) return [side, index, block.ports[side][index]!]
  }
  throw new RangeError(`Unknown port '${portId}' on block '${block.id}'.`)
}

function createIdAllocator(ids: Set<Id>): (prefix: string) => Id {
  const nextSuffix = new Map<string, number>()
  return prefix => {
    let suffix = nextSuffix.get(prefix) ?? 1
    while (ids.has(`${prefix}-${suffix}`)) suffix++
    const id = `${prefix}-${suffix}`
    ids.add(id)
    nextSuffix.set(prefix, suffix + 1)
    return id
  }
}

export function setSidePortCount(
  diagram: Diagram,
  blockId: Id,
  side: Side,
  count: number,
  options?: { deleteConnectedLinks?: boolean },
): PortRemovalResult {
  const [blockIndex, block] = locateBlock(diagram, blockId)
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Expected a nonnegative port count.")
  const sidePorts = block.ports[side]
  if (sidePorts.length === count) return { ok: true, diagram }

  if (sidePorts.length < count) {
    const usedIds = new Set(SideSchema.options.flatMap(key => block.ports[key].map(port => port.id)))
    const allocateId = createIdAllocator(usedIds)
    const ports = [...sidePorts]
    while (ports.length < count) ports.push({ id: allocateId("port") })
    const updated = { ...block, ports: { ...block.ports, [side]: ports } }
    return { ok: true, diagram: { ...diagram, blocks: diagram.blocks.with(blockIndex, updated) } }
  }

  const connectedLinks = getConnectedLinksForBlock(diagram, blockId)
  const connectedPorts = new Set<Id>()
  for (const { from, to } of connectedLinks) {
    if (from.blockId === blockId) connectedPorts.add(from.portId)
    if (to.blockId === blockId) connectedPorts.add(to.portId)
  }
  const stubOnlyPorts = new Set<Id>()
  for (const port of sidePorts) {
    if (port.netLabel && !connectedPorts.has(port.id)) stubOnlyPorts.add(port.id)
  }

  const removeCount = sidePorts.length - count
  const removed = new Set<Id>()
  const affectedPortIds: Id[] = []
  const reversePorts = sidePorts.toReversed()
  for (const port of reversePorts) {
    if (removed.size === removeCount) break
    if (!connectedPorts.has(port.id) && !stubOnlyPorts.has(port.id)) removed.add(port.id)
  }
  for (const port of reversePorts) {
    if (removed.size === removeCount) break
    if (stubOnlyPorts.has(port.id)) removed.add(port.id)
  }
  for (const port of reversePorts) {
    if (removed.size === removeCount) break
    if (connectedPorts.has(port.id)) {
      removed.add(port.id)
      affectedPortIds.push(port.id)
    }
  }

  let links = diagram.links
  if (affectedPortIds.length) {
    const affectedLinkIds = connectedLinks.filter(({ from, to }) => (
      (from.blockId === blockId && removed.has(from.portId))
      || (to.blockId === blockId && removed.has(to.portId))
    )).map(link => link.id)
    if (options?.deleteConnectedLinks !== true) return { ok: false, affectedLinkIds, affectedPortIds }
    const affected = new Set(affectedLinkIds)
    links = links.filter(link => !affected.has(link.id))
  }

  const ports = sidePorts.filter(port => !removed.has(port.id))
  const updated = { ...block, ports: { ...block.ports, [side]: ports } }
  return { ok: true, diagram: { ...diagram, blocks: diagram.blocks.with(blockIndex, updated), links } }
}

export function insertPort(diagram: Diagram, blockId: Id, side: Side, index: number, port?: Port): Diagram {
  const [blockIndex, block] = locateBlock(diagram, blockId)
  const sidePorts = block.ports[side]
  if (!Number.isInteger(index) || index < 0 || index > sidePorts.length) {
    throw new RangeError("Port insertion index is out of range.")
  }

  const ids = new Set(SideSchema.options.flatMap(key => block.ports[key].map(item => item.id)))
  if (port && ids.has(port.id)) throw new RangeError(`Duplicate port ID '${port.id}'.`)
  const inserted = port ?? { id: createIdAllocator(ids)("port") }
  const updated = { ...block, ports: { ...block.ports, [side]: sidePorts.toSpliced(index, 0, inserted) } }
  return { ...diagram, blocks: diagram.blocks.with(blockIndex, updated) }
}

export function reorderPort(diagram: Diagram, blockId: Id, side: Side, fromIndex: number, toIndex: number): Diagram {
  const [blockIndex, block] = locateBlock(diagram, blockId)
  const ports = block.ports[side]
  const validFrom = Number.isInteger(fromIndex) && fromIndex >= 0 && fromIndex < ports.length
  const validTo = Number.isInteger(toIndex) && toIndex >= 0 && toIndex < ports.length
  if (!validFrom || !validTo) throw new RangeError("Port reorder index is out of range.")
  if (fromIndex === toIndex) return diagram

  const ordered = ports.toSpliced(fromIndex, 1).toSpliced(toIndex, 0, ports[fromIndex]!)
  const updated = { ...block, ports: { ...block.ports, [side]: ordered } }
  return { ...diagram, blocks: diagram.blocks.with(blockIndex, updated) }
}

export function removePort(diagram: Diagram, blockId: Id, portId: Id, resolution?: PortRemovalResolution): PortRemovalResult {
  const [blockIndex, block] = locateBlock(diagram, blockId)
  const [side, index] = locatePort(block, portId)
  const affected = getConnectedLinksForPort(diagram, blockId, portId)
  const affectedLinkIds = affected.map(link => link.id)
  let links = diagram.links

  if (affected.length) {
    if (!resolution) return { ok: false, affectedLinkIds, affectedPortIds: [portId] }

    const affectedIds = new Set(affectedLinkIds)
    if (resolution.action === "delete-links") {
      links = links.filter(link => !affectedIds.has(link.id))
    } else {
      const { targetPortId } = resolution
      locatePort(block, targetPortId)
      const identicalEndpoint = affected.some(({ from, to }) => (
        from.blockId === blockId && to.blockId === blockId
        && (from.portId === targetPortId || to.portId === targetPortId)
      ))
      if (targetPortId === portId || identicalEndpoint) {
        return { ok: false, affectedLinkIds, affectedPortIds: [portId] }
      }
      links = links.map(link => {
        if (!affectedIds.has(link.id)) return link
        if (link.from.blockId === blockId && link.from.portId === portId) {
          return { ...link, from: { blockId, portId: targetPortId } }
        }
        return { ...link, to: { blockId, portId: targetPortId } }
      })
    }
  }

  const ports = { ...block.ports, [side]: block.ports[side].toSpliced(index, 1) }
  return { ok: true, diagram: { ...diagram, blocks: diagram.blocks.with(blockIndex, { ...block, ports }), links } }
}

export function renamePort(diagram: Diagram, blockId: Id, portId: Id, label: string): Diagram {
  const [blockIndex, block] = locateBlock(diagram, blockId)
  const [side, index, port] = locatePort(block, portId)
  const ports = { ...block.ports, [side]: block.ports[side].with(index, { ...port, label }) }
  return { ...diagram, blocks: diagram.blocks.with(blockIndex, { ...block, ports }) }
}

export function applyChanges(diagram: Diagram, changes: readonly Change[]): DiagramResult {
  const entities = {
    interface: new Map(diagram.interfaces.map(item => [item.id, item])),
    group: new Map(diagram.groups.map(item => [item.id, item])),
    block: new Map(diagram.blocks.map(item => [item.id, item])),
    note: new Map(diagram.notes.map(item => [item.id, item])),
    link: new Map(diagram.links.map(item => [item.id, item])),
  }
  let title = diagram.title
  for (const change of changes) {
    if (change.op === "title") {
      title = change.value
    } else if (change.op === "remove") {
      entities[change.kind].delete(change.id)
    } else {
      const { entity } = change
      switch (entity.kind) {
        case "interface":
          entities.interface.set(entity.value.id, entity.value)
          break
        case "group":
          entities.group.set(entity.value.id, entity.value)
          break
        case "block":
          entities.block.set(entity.value.id, entity.value)
          break
        case "note":
          entities.note.set(entity.value.id, entity.value)
          break
        case "link":
          entities.link.set(entity.value.id, entity.value)
          break
      }
    }
  }

  const updated: Diagram = {
    version: diagram.version,
    title,
    interfaces: [...entities.interface.values()],
    groups: [...entities.group.values()],
    blocks: [...entities.block.values()],
    notes: [...entities.note.values()],
    links: [...entities.link.values()],
  }
  const issues = validateDiagram(updated)
  if (issues.length) return { ok: false, issues }
  return { ok: true, diagram: sortDiagramEntities(updated) }
}

export function duplicateSelection(diagram: Diagram, ids: Iterable<Id>, offset: Point): Diagram {
  const selected = new Set(ids)
  const usedIds = new Set<Id>()
  for (const collection of [diagram.blocks, diagram.groups, diagram.notes, diagram.links]) {
    for (const entity of collection) usedIds.add(entity.id)
  }
  for (const block of diagram.blocks) {
    for (const side of SideSchema.options) {
      for (const port of block.ports[side]) usedIds.add(port.id)
    }
  }
  const allocateId = createIdAllocator(usedIds)

  const blocks = [...diagram.blocks]
  const blockIds = new Map<Id, Id>()
  const portIds = new Map<Id, Map<Id, Id>>()
  for (const block of diagram.blocks) {
    if (!selected.has(block.id)) continue
    const id = allocateId("block")
    const remappedPorts = new Map<Id, Id>()
    const ports: Ports = { top: [], right: [], bottom: [], left: [] }
    for (const side of SideSchema.options) {
      for (const port of block.ports[side]) {
        const portId = allocateId("port")
        ports[side].push({ ...port, id: portId })
        remappedPorts.set(port.id, portId)
      }
    }
    blockIds.set(block.id, id)
    portIds.set(block.id, remappedPorts)
    blocks.push({ ...block, id, x: block.x + offset.x, y: block.y + offset.y, ports })
  }

  const groups = [...diagram.groups]
  for (const group of diagram.groups) {
    if (!selected.has(group.id)) continue
    const id = allocateId("group")
    groups.push({ ...group, id, x: group.x + offset.x, y: group.y + offset.y })
  }

  const notes = [...diagram.notes]
  for (const note of diagram.notes) {
    if (!selected.has(note.id)) continue
    const id = allocateId("note")
    notes.push({ ...note, id, x: note.x + offset.x, y: note.y + offset.y })
  }

  const links = [...diagram.links]
  for (const link of diagram.links) {
    const sourceId = blockIds.get(link.from.blockId)
    const targetId = blockIds.get(link.to.blockId)
    if (!sourceId || !targetId) continue
    const cloned: Link = {
      ...link,
      id: allocateId("link"),
      from: { blockId: sourceId, portId: portIds.get(link.from.blockId)!.get(link.from.portId)! },
      to: { blockId: targetId, portId: portIds.get(link.to.blockId)!.get(link.to.portId)! },
    }
    if (link.waypoints) {
      cloned.waypoints = link.waypoints.map(point => ({ ...point, x: point.x + offset.x, y: point.y + offset.y }))
    }
    links.push(cloned)
  }
  return { ...diagram, blocks, groups, notes, links }
}
