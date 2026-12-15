import { createEmptyDiagram, duplicateSelection, removePort, setSidePortCount, SideSchema } from "../core/model.ts"
import type { Diagram, Endpoint, Group, Id, Link, Point, Port, PortNetLabel, Side } from "../core/model.ts"
import type { Rect } from "../core/geometry.ts"
import type { LoadedDocument, Ref, Revision, SearchHit } from "../shared/protocol.ts"
import { ToolError } from "./transport.ts"
import type { EditableTransport } from "./transport.ts"

export const GRID = 8
export const TOOLS = [
  ["select", "Select", "V"], ["pan", "Pan", "H"], ["block", "Block", "B"],
  ["group", "Group", "G"], ["note", "Note", "N"], ["link", "Link", "L"],
] as const
export type Tool = (typeof TOOLS)[number][0]
export interface Target { id: Id; portId?: Id }

export function makeId(diagram: Diagram, prefix: string): Id {
  const used = new Set<Id>()
  for (const items of [diagram.blocks, diagram.groups, diagram.notes, diagram.links, diagram.interfaces]) {
    for (const item of items) used.add(item.id)
  }
  let index = 1
  while (used.has(`${prefix}-${index}`)) index++
  return `${prefix}-${index}`
}

export function moveSelection(diagram: Diagram, ids: ReadonlySet<Id>, delta: Point): Diagram {
  function move<T extends Point & { id: Id }>(item: T): T {
    if (!ids.has(item.id)) return item
    return { ...item, x: item.x + delta.x, y: item.y + delta.y }
  }
  const links = diagram.links.map(link => {
    const moveRoute = link.waypoints && ids.has(link.from.blockId) && ids.has(link.to.blockId)
    if (!moveRoute) return link
    const waypoints = link.waypoints!.map(point => ({ ...point, x: point.x + delta.x, y: point.y + delta.y }))
    return { ...link, waypoints }
  })
  return { ...diagram, blocks: diagram.blocks.map(move), groups: diagram.groups.map(move), notes: diagram.notes.map(move), links }
}

export function containsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
}

export interface NetLabelOption {
  name: string
  interfaceId: Id
  hasSource: boolean
  hasTarget: boolean
  sourceHint?: string
}

export function listExistingNetLabels(diagram: Diagram): NetLabelOption[] {
  const blocksById = new Map(diagram.blocks.map(block => [block.id, block]))
  const map = new Map<string, NetLabelOption>()
  const touch = (interfaceId: Id, rawName: string): NetLabelOption | undefined => {
    const name = rawName.trim()
    if (!name) return undefined
    const key = `${interfaceId}\0${name.toLowerCase()}`
    let entry = map.get(key)
    if (!entry) {
      entry = { name, interfaceId, hasSource: false, hasTarget: false }
      map.set(key, entry)
    }
    return entry
  }

  for (const link of diagram.links) {
    if (link.display !== "label") continue
    const ifaceName = diagram.interfaces.find(item => item.id === link.interfaceId)?.name ?? ""
    const entry = touch(link.interfaceId, link.label.trim() || ifaceName)
    if (!entry) continue
    entry.hasSource = true
    entry.hasTarget = true
    if (!entry.sourceHint) {
      const title = blocksById.get(link.from.blockId)?.title
      if (title) entry.sourceHint = title
    }
  }
  for (const block of diagram.blocks) {
    for (const side of SideSchema.options) {
      for (const port of block.ports[side]) {
        const stub = port.netLabel
        if (!stub) continue
        const entry = touch(stub.interfaceId, stub.name)
        if (!entry) continue
        if (stub.role === "out" || stub.role === "inout") {
          entry.hasSource = true
          if (!entry.sourceHint) entry.sourceHint = block.title
        }
        if (stub.role === "in" || stub.role === "inout") entry.hasTarget = true
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export class Editor {
  diagram = createEmptyDiagram("Untitled diagram")
  selection = new Set<Id>()
  selectedPort: Id | undefined
  hovered: Target | undefined
  searchHit: SearchHit | undefined
  highlightedInterface: Id | undefined
  filteredInterface: Id | undefined
  lastInterface: Id | undefined
  showBadges = false
  showCallouts = false
  traceOnHover = false
  snapToGrid = true
  tool: Tool = "select"
  readOnly = true
  locked = false
  ref: Ref | undefined
  revision: Revision | undefined
  conflict: ToolError | undefined
  error: string | undefined
  pendingLink: { from: Endpoint; to: Endpoint } | undefined
  noteBounds: ReadonlyMap<Id, Rect> = new Map()
  private undoStack: Diagram[] = []
  private redoStack: Diagram[] = []
  private typingField: string | undefined
  private typingSince = 0
  private editGeneration = 0
  private savedGeneration = 0
  private timer: number | undefined
  private saving: Promise<boolean> | undefined
  onChange = () => {}

  constructor(private readonly transport: EditableTransport | undefined) {}

  get dirty(): boolean { return this.editGeneration !== this.savedGeneration }
  get isSaving(): boolean { return this.saving !== undefined }
  get canUndo(): boolean { return this.undoStack.length > 0 }
  get canRedo(): boolean { return this.redoStack.length > 0 }
  get editable(): boolean { return !this.readOnly && !this.locked }

  notify(): void { this.onChange() }

  mount(diagram: Diagram, readOnly: boolean, document?: LoadedDocument): void {
    window.clearTimeout(this.timer)
    this.timer = undefined
    this.diagram = diagram
    this.readOnly = readOnly
    this.ref = document?.ref
    this.revision = document?.revision
    this.editGeneration = this.savedGeneration = 0
    this.error = this.conflict = undefined
    this.undoStack = []
    this.redoStack = []
    this.typingField = undefined
    this.typingSince = 0
    this.tool = "select"
    this.clearSelection()
    this.notify()
  }

  commit(diagram: Diagram, textField?: string): void {
    if (!this.editable || diagram === this.diagram) return
    if (textField === undefined || textField !== this.typingField) {
      this.pushUndo()
      this.typingSince = performance.now()
    }
    this.typingField = textField
    this.redoStack = []
    this.diagram = diagram
    this.afterEdit(textField !== undefined)
  }

  acceptLayout(document: LoadedDocument): void {
    this.pushUndo()
    this.redoStack = []
    this.typingField = undefined
    this.diagram = document.diagram
    this.revision = document.revision
    this.editGeneration++
    this.savedGeneration = this.editGeneration
    this.pruneSelection()
    this.notify()
  }

  private pushUndo(): void {
    this.undoStack.push(this.diagram)
    if (this.undoStack.length > 100) this.undoStack.shift()
  }

  undo(): void {
    if (!this.editable || !this.canUndo) return
    this.redoStack.push(this.diagram)
    this.diagram = this.undoStack.pop()!
    this.typingField = undefined
    this.afterEdit(false)
  }

  redo(): void {
    if (!this.editable || !this.canRedo) return
    this.pushUndo()
    this.diagram = this.redoStack.pop()!
    this.typingField = undefined
    this.afterEdit(false)
  }

  private pruneSelection(): void {
    const ids = new Set<Id>()
    for (const items of [this.diagram.blocks, this.diagram.groups, this.diagram.notes, this.diagram.links]) {
      for (const item of items) ids.add(item.id)
    }
    this.selection = new Set([...this.selection].filter(id => ids.has(id)))
    if (this.selectedPort) {
      const block = this.diagram.blocks.find(entry => this.selection.has(entry.id))
      const portExists = block && Object.values(block.ports).some(ports => ports.some(port => port.id === this.selectedPort))
      if (!portExists) this.selectedPort = undefined
    }
    const interfaces = this.diagram.interfaces
    if (!interfaces.some(item => item.id === this.highlightedInterface)) this.highlightedInterface = undefined
    if (!interfaces.some(item => item.id === this.filteredInterface)) this.filteredInterface = undefined
    if (this.hovered) {
      const { id, portId } = this.hovered
      if (!ids.has(id)) this.hovered = undefined
      else if (portId) {
        const block = this.diagram.blocks.find(item => item.id === id)!
        if (!Object.values(block.ports).some(ports => ports.some(port => port.id === portId))) this.hovered = { id }
      }
    }
  }

  private afterEdit(typing: boolean): void {
    this.pendingLink = undefined
    this.pruneSelection()
    this.editGeneration++
    window.clearTimeout(this.timer)
    if (typing) {
      const delay = Math.max(0, Math.min(200, 1000 - (performance.now() - this.typingSince)))
      this.timer = window.setTimeout(() => {
        this.typingSince = performance.now()
        void this.flush()
      }, delay)
    } else {
      void this.flush()
    }
    this.notify()
  }

  endTyping(): void {
    this.typingField = undefined
    void this.flush()
  }

  async flush(retry = false): Promise<boolean> {
    window.clearTimeout(this.timer)
    this.timer = undefined
    if (this.saving) return this.saving
    if (this.conflict) return false
    if (!this.dirty) return true
    if (this.error && !retry) return false
    this.error = undefined
    const run = this.saveChanges()
    this.saving = run
    this.notify()
    try {
      return await run
    } finally {
      this.saving = undefined
      this.notify()
    }
  }

  private async saveChanges(): Promise<boolean> {
    while (this.dirty) {
      const diagram = this.diagram
      const generation = this.editGeneration
      try {
        const saved = await this.transport!.save(this.ref!, this.revision!, diagram)
        this.revision = saved.revision
        this.savedGeneration = generation
      } catch (error) {
        if (error instanceof ToolError && error.code === "REVISION_CONFLICT") this.conflict = error
        else this.error = error instanceof Error ? error.message : String(error)
        return false
      }
    }
    return true
  }

  clearSelection(): void {
    this.selection = new Set()
    this.selectedPort = this.hovered = this.searchHit = undefined
    this.highlightedInterface = this.filteredInterface = undefined
    this.pendingLink = undefined
  }

  select(id?: Id, extend = false, portId?: Id): void {
    const ids = extend ? new Set(this.selection) : new Set<Id>()
    if (id !== undefined) {
      if (ids.has(id)) ids.delete(id)
      else ids.add(id)
    }
    this.setSelection(ids)
    if (ids.size === 1 && id !== undefined && ids.has(id)) this.selectedPort = portId
    this.notify()
  }

  setSelection(ids: Set<Id>): void {
    this.clearSelection()
    this.selection = ids
  }

  selectContents(group: Group): void {
    const ids = new Set<Id>()
    for (const block of this.diagram.blocks) if (containsRect(group, block)) ids.add(block.id)
    for (const [id, bounds] of this.noteBounds) if (containsRect(group, bounds)) ids.add(id)
    this.setSelection(ids)
    this.notify()
  }

  setViewOption(option: "snapToGrid" | "showBadges" | "showCallouts" | "traceOnHover", value: boolean): void {
    this[option] = value
    this.notify()
  }

  setPortCount(blockId: Id, side: Side, count: number): void {
    if (!this.editable) return
    const result = setSidePortCount(this.diagram, blockId, side, count, { deleteConnectedLinks: true })
    if (result.ok) this.commit(result.diagram)
  }

  deletePort(blockId: Id, portId: Id): void {
    if (!this.editable) return
    const result = removePort(this.diagram, blockId, portId, { action: "delete-links" })
    if (result.ok) this.commit(result.diagram)
  }

  deleteSelection(): void {
    if (!this.editable || !this.selection.size) return
    const ids = new Set(this.selection)
    for (const link of this.diagram.links) {
      if (ids.has(link.from.blockId) || ids.has(link.to.blockId)) ids.add(link.id)
    }
    const diagram = this.diagram
    this.commit({
      ...diagram,
      blocks: diagram.blocks.filter(item => !ids.has(item.id)),
      groups: diagram.groups.filter(item => !ids.has(item.id)),
      notes: diagram.notes.filter(item => !ids.has(item.id)),
      links: diagram.links.filter(item => !ids.has(item.id)),
    })
  }

  duplicate(): void {
    if (!this.editable || !this.selection.size) return
    const diagram = this.diagram
    const clone = duplicateSelection(diagram, this.selection, { x: 24, y: 24 })
    const ids = new Set<Id>()
    for (const key of ["blocks", "groups", "notes", "links"] as const) {
      for (const item of clone[key].slice(diagram[key].length)) ids.add(item.id)
    }
    if (!ids.size) return
    this.setSelection(ids)
    this.commit(clone)
  }

  resetRoute(id: Id): void {
    const link = this.diagram.links.find(item => item.id === id)
    if (!link?.waypoints?.length) return
    const updated = { ...link }
    delete updated.waypoints
    this.commit({ ...this.diagram, links: this.diagram.links.map(item => item.id === id ? updated : item) })
  }

  create(kind: "block" | "group" | "note", bounds: Rect): void {
    if (!this.editable) return
    const diagram = this.diagram
    const id = makeId(diagram, kind)
    const { x, y } = bounds
    let next: Diagram
    if (kind === "block") {
      const ports = { top: [], right: [{ id: "out" }], bottom: [], left: [{ id: "in" }] }
      next = { ...diagram, blocks: [...diagram.blocks, { ...bounds, id, title: "New block", ports, tone: "neutral", borderStyle: "solid" }] }
    } else if (kind === "group") {
      next = { ...diagram, groups: [...diagram.groups, { ...bounds, id, label: "New group", labelPosition: "top-left", tone: "neutral", borderStyle: "dashed" }] }
    } else {
      next = { ...diagram, notes: [...diagram.notes, { x, y, id, text: "New note", tone: "neutral", size: "normal" }] }
    }
    this.tool = "select"
    this.setSelection(new Set([id]))
    this.commit(next)
  }

  connect(from: Endpoint, to: Endpoint): void {
    const definitions = this.diagram.interfaces
    const preferred = definitions.find(item => item.id === this.lastInterface) ?? definitions.find(item => item.id === "signal")
    this.pendingLink = { from, to }
    if (preferred) this.finishLink(preferred.id)
    else this.notify()
  }

  finishLink(interfaceId: Id): void {
    if (!this.editable || !this.pendingLink) return
    const diagram = this.diagram
    const id = makeId(diagram, "link")
    const link: Link = { id, ...this.pendingLink, interfaceId, label: "", direction: "one-way", lineStyle: "solid" }
    this.tool = "select"
    this.setSelection(new Set([id]))
    this.commit({ ...diagram, links: [...diagram.links, link] })
  }

  attachPortNetLabel(blockId: Id, portId: Id, name: string, interfaceId: Id, role: PortNetLabel["role"]): void {
    if (!this.editable) return
    const trimmed = name.trim()
    if (!trimmed) return
    const norm = trimmed.toLowerCase()
    const diagram = this.diagram
    const selfKey = `${blockId}\0${portId}`

    const ifaceNames = new Map(diagram.interfaces.map(item => [item.id, item.name]))
    const effectiveNetName = (link: Link): string =>
      (link.label.trim() || ifaceNames.get(link.interfaceId)?.trim() || "").toLowerCase()

    const sources = new Map<string, { endpoint: Endpoint; role: "out" | "inout" }>()
    const targets = new Map<string, { endpoint: Endpoint; role: "in" | "inout" }>()
    let template: Link | undefined

    for (const link of diagram.links) {
      if (link.display !== "label" || link.interfaceId !== interfaceId) continue
      if (effectiveNetName(link) !== norm) continue
      if (!template) template = link
      const fk = `${link.from.blockId}\0${link.from.portId}`
      const tk = `${link.to.blockId}\0${link.to.portId}`
      const bidir = link.direction === "bidirectional"
      if (fk !== selfKey) {
        const prevSrc = sources.get(fk)
        sources.set(fk, { endpoint: link.from, role: bidir || prevSrc?.role === "inout" ? "inout" : "out" })
        if (bidir) targets.set(fk, { endpoint: link.from, role: "inout" })
      }
      if (tk !== selfKey) {
        const prevDst = targets.get(tk)
        targets.set(tk, { endpoint: link.to, role: bidir || prevDst?.role === "inout" ? "inout" : "in" })
        if (bidir) sources.set(tk, { endpoint: link.to, role: "inout" })
      }
    }
    for (const block of diagram.blocks) {
      for (const side of SideSchema.options) {
        for (const port of block.ports[side]) {
          const stub = port.netLabel
          if (!stub || stub.interfaceId !== interfaceId || stub.name.trim().toLowerCase() !== norm) continue
          const key = `${block.id}\0${port.id}`
          if (key === selfKey) continue
          const ep: Endpoint = { blockId: block.id, portId: port.id }
          if (stub.role === "out" || stub.role === "inout") {
            sources.set(key, { endpoint: ep, role: stub.role })
          }
          if (stub.role === "in" || stub.role === "inout") {
            targets.set(key, { endpoint: ep, role: stub.role })
          }
        }
      }
    }

    const pairs: Array<{ from: Endpoint; to: Endpoint; direction: Link["direction"] }> = []
    const selfEp: Endpoint = { blockId, portId }
    if (role === "in") {
      for (const src of sources.values()) pairs.push({ from: src.endpoint, to: selfEp, direction: "one-way" })
    } else if (role === "out") {
      for (const dst of targets.values()) pairs.push({ from: selfEp, to: dst.endpoint, direction: "one-way" })
    } else {
      const peerKeys = new Set([...sources.keys(), ...targets.keys()])
      for (const key of peerKeys) {
        const src = sources.get(key)
        const dst = targets.get(key)
        if (src?.role === "inout" || dst?.role === "inout" || (src && dst)) {
          pairs.push({ from: selfEp, to: (src ?? dst)!.endpoint, direction: "bidirectional" })
        } else if (src) {
          pairs.push({ from: src.endpoint, to: selfEp, direction: "one-way" })
        } else if (dst) {
          pairs.push({ from: selfEp, to: dst.endpoint, direction: "one-way" })
        }
      }
    }

    const existingLinks = diagram.links
    const addedLinks: Link[] = []
    let hadExistingMatch = false
    const pairedPorts = new Set<string>()
    let working: Diagram = diagram

    for (const pair of pairs) {
      const alreadyExists = existingLinks.some(link => {
        if (link.display !== "label" || link.interfaceId !== interfaceId || effectiveNetName(link) !== norm) return false
        const sameForward = link.from.blockId === pair.from.blockId && link.from.portId === pair.from.portId &&
          link.to.blockId === pair.to.blockId && link.to.portId === pair.to.portId
        const sameReverse = link.from.blockId === pair.to.blockId && link.from.portId === pair.to.portId &&
          link.to.blockId === pair.from.blockId && link.to.portId === pair.from.portId
        if (pair.direction === "bidirectional") {
          return link.direction === "bidirectional" && (sameForward || sameReverse)
        }
        return (link.direction === "one-way" && sameForward) || (link.direction === "bidirectional" && (sameForward || sameReverse))
      })
      if (alreadyExists) {
        hadExistingMatch = true
        continue
      }
      const id = makeId(working, "link")
      const created: Link = {
        id,
        from: pair.from,
        to: pair.to,
        interfaceId,
        direction: pair.direction,
        lineStyle: template?.lineStyle ?? "solid",
        display: "label",
        label: template && !template.label.trim() ? "" : trimmed,
        ...(template?.rate ? { rate: template.rate } : {}),
        ...(template?.msgType ? { msgType: template.msgType } : {}),
        ...(template?.frame ? { frame: template.frame } : {}),
        ...(template?.payload ? { payload: template.payload } : {}),
        ...(template?.notes ? { notes: template.notes } : {}),
      }
      addedLinks.push(created)
      working = { ...working, links: [...working.links, created] }
      pairedPorts.add(`${pair.from.blockId}\0${pair.from.portId}`)
      pairedPorts.add(`${pair.to.blockId}\0${pair.to.portId}`)
    }

    if (addedLinks.length === 0 && hadExistingMatch) return

    const updatePort = (bId: Id, port: Port): Port => {
      const key = `${bId}\0${port.id}`
      if (addedLinks.length > 0) {
        if (pairedPorts.has(key) && port.netLabel?.interfaceId === interfaceId && port.netLabel.name.trim().toLowerCase() === norm) {
          const { netLabel: _removed, ...rest } = port
          return rest
        }
        return port
      }
      if (key === selfKey) {
        return { ...port, netLabel: { name: trimmed, interfaceId, role } }
      }
      return port
    }

    const nextBlocks = diagram.blocks.map(block => ({
      ...block,
      ports: {
        top: block.ports.top.map(port => updatePort(block.id, port)),
        right: block.ports.right.map(port => updatePort(block.id, port)),
        bottom: block.ports.bottom.map(port => updatePort(block.id, port)),
        left: block.ports.left.map(port => updatePort(block.id, port)),
      },
    }))

    this.lastInterface = interfaceId
    this.commit({ ...diagram, blocks: nextBlocks, links: [...diagram.links, ...addedLinks] })
  }

  removePortNetLabel(blockId: Id, portId: Id): void {
    if (!this.editable) return
    const nextBlocks = this.diagram.blocks.map(block => {
      if (block.id !== blockId) return block
      const strip = (port: Port): Port => {
        if (port.id !== portId || !port.netLabel) return port
        const { netLabel: _removed, ...rest } = port
        return rest
      }
      return {
        ...block,
        ports: {
          top: block.ports.top.map(strip),
          right: block.ports.right.map(strip),
          bottom: block.ports.bottom.map(strip),
          left: block.ports.left.map(strip),
        },
      }
    })
    this.commit({ ...this.diagram, blocks: nextBlocks })
  }
}
