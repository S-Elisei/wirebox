import { computeRecommendedBlockSize } from "../core/geometry.ts"
import {
  SideSchema, ToneSchema, getConnectedLinksForBlock, insertPort, renamePort, reorderPort,
} from "../core/model.ts"
import type { Block, Diagram, Endpoint, Group, Id, Interface, Link, Note, Port, PortNetLabel, Tone } from "../core/model.ts"
import { TONE_PALETTE } from "../core/presets.ts"
import { collectContracts } from "../core/scene.ts"
import type { SearchHit } from "../core/search.ts"
import { listExistingNetLabels, makeId } from "./editor.ts"
import type { Editor } from "./editor.ts"

type LayoutDirection = "left-right" | "top-bottom"

export interface InspectorActions {
  focus: (id: Id) => void
  layout: (direction: LayoutDirection, clearWaypoints: boolean) => Promise<void>
  canSend: () => boolean
  send: (label: string, text: string) => Promise<void>
  report: (message: string) => void
  reference: () => string
  close: () => void
}

const LINE_STYLES = [["solid", "Solid"], ["dashed", "Dashed"]] as const
const LINK_DISPLAYS = [["wire", "Wire"], ["label", "Net label (EDA)"]] as const
const NET_ROLES = [["out", "Output"], ["in", "Input"], ["inout", "Bidirectional"]] as const
const DIRECTIONS = [["one-way", "One-way"], ["bidirectional", "Bidirectional"], ["none", "None"]] as const
const LAYOUT_DIRECTIONS = [["left-right", "Left-to-right"], ["top-bottom", "Top-to-bottom"]] as const

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(text: string, action: () => void, title?: string): HTMLButtonElement {
  const control = element("button", "", text)
  control.type = "button"
  if (title) {
    control.title = title
    control.setAttribute("aria-label", title)
  }
  control.addEventListener("click", action)
  return control
}

function field(caption: string, control: HTMLElement): HTMLLabelElement {
  const label = element("label", "inspector-field")
  label.append(element("span", "", caption), control)
  return label
}

function select<T extends string>(
  value: T, options: readonly (readonly [T, string])[], change: (value: T) => void,
): HTMLSelectElement {
  const control = element("select")
  for (const [key, label] of options) {
    const option = element("option", "", label)
    option.value = key
    control.append(option)
  }
  control.value = value
  control.addEventListener("change", () => change(control.value as T))
  return control
}

function checkbox(caption: string, value: boolean, change: (value: boolean) => void): HTMLLabelElement {
  const label = element("label", "inspector-check")
  const control = element("input")
  control.type = "checkbox"
  control.checked = value
  control.addEventListener("change", () => change(control.checked))
  label.append(control, element("span", "", caption))
  return label
}

function section(parent: HTMLElement, title: string): HTMLElement {
  const body = element("section", "inspector-section")
  body.append(element("h3", "", title))
  parent.append(body)
  return body
}

function readout(parent: HTMLElement, caption: string, value: string | undefined): void {
  if (!value?.trim()) return
  const row = element("div", "inspector-readout")
  row.append(element("strong", "", caption), element("span", "", value))
  parent.append(row)
}

function toneControls(value: Tone, change: (value: Tone) => void): HTMLElement {
  const controls = element("div", "inspector-swatches")
  controls.setAttribute("role", "group")
  controls.setAttribute("aria-label", "Tone")
  for (const tone of ToneSchema.options) {
    const swatch = button("", () => change(tone), tone[0]!.toUpperCase() + tone.slice(1))
    swatch.className = "inspector-swatch"
    swatch.style.backgroundColor = TONE_PALETTE[tone].fill
    swatch.style.borderColor = TONE_PALETTE[tone].border
    swatch.setAttribute("aria-pressed", String(tone === value))
    controls.append(swatch)
  }
  return controls
}

function endpointDetails(diagram: Diagram, endpoint: Endpoint) {
  const block = diagram.blocks.find(item => item.id === endpoint.blockId)!
  for (const side of SideSchema.options) {
    const port = block.ports[side].find(item => item.id === endpoint.portId)
    if (port) {
      return { blockId: block.id, block: block.title, portId: port.id, port: port.label || port.id }
    }
  }
  throw new RangeError(`Unknown port '${endpoint.portId}' on block '${block.id}'.`)
}

function linkContext(diagram: Diagram, link: Link) {
  const iface = diagram.interfaces.find(item => item.id === link.interfaceId)!
  return {
    id: link.id, label: link.label, source: endpointDetails(diagram, link.from), target: endpointDetails(diagram, link.to),
    interface: { id: iface.id, name: iface.name }, direction: link.direction, lineStyle: link.lineStyle,
    frame: link.frame, rate: link.rate, messageType: link.msgType, payload: link.payload, notes: link.notes,
  }
}

export class Inspector {
  private diagram: Diagram | undefined
  private renderKey = ""
  private searchHit: SearchHit | undefined
  private confirmation: Editor["confirmation"]
  private typedDiagram: Diagram | undefined
  private titleField: HTMLInputElement | HTMLTextAreaElement | undefined
  private badge: { element: HTMLElement; kind: "link" | "block"; id: Id } | undefined
  private layoutDirection: LayoutDirection = "left-right"
  private clearWaypoints = false
  private readonly openInterfaces = new Set<Id>()

  constructor(
    private readonly panel: HTMLElement,
    private readonly editor: Editor,
    private readonly actions: InspectorActions,
  ) {}

  render(): void {
    const { diagram, selection, searchHit, confirmation } = this.editor
    this.panel.inert = this.editor.locked
    const id = selection.values().next().value
    const portId = this.editor.selectedPort
    const canSend = this.actions.canSend()
    const key = JSON.stringify([
      [...selection], id, portId, this.editor.readOnly,
      this.editor.showBadges, this.editor.showCallouts, this.editor.snapToGrid, canSend,
    ])
    const openSearchHit = this.searchHit !== searchHit ? searchHit : undefined
    const sameContext = this.renderKey === key && this.searchHit === searchHit && this.confirmation === confirmation
    if (sameContext && this.diagram === diagram) return
    this.diagram = diagram
    this.renderKey = key
    this.searchHit = searchHit
    this.confirmation = confirmation
    if (sameContext && this.typedDiagram === diagram) {
      this.updateBadge(diagram)
      return
    }

    this.typedDiagram = undefined
    this.titleField = undefined
    this.badge = undefined
    this.panel.removeAttribute("data-peek")
    const editable = !this.editor.readOnly
    const link = diagram.links.find(item => item.id === id)
    const block = diagram.blocks.find(item => item.id === id)
    const group = diagram.groups.find(item => item.id === id)
    const note = diagram.notes.find(item => item.id === id)
    let heading = "Diagram & Interfaces"
    if (selection.size > 1) heading = `${selection.size} selected`
    else if (link) heading = "Link contract"
    else if (block) heading = "Block"
    else if (group) heading = "Group"
    else if (note) heading = "Note"

    const header = element("header", "inspector-header")
    header.append(element("h2", "", heading))
    if (selection.size <= 1 && (link || block)) {
      const badge = element("span", "inspector-badge")
      this.badge = link
        ? { element: badge, kind: "link", id: link.id }
        : { element: badge, kind: "block", id: block!.id }
      this.updateBadge(diagram)
      header.append(badge)
    }
    header.append(button("×", this.actions.close, "Close inspector"))
    const body = element("div", "inspector-body")
    if (confirmation) this.renderConfirmation(body, confirmation)
    let afterMount: (() => void) | undefined
    if (selection.size > 1) {
      if (editable) body.append(button("Delete selection", () => this.editor.deleteSelection()))
    } else if (link) {
      const payloadHit = openSearchHit?.id === link.id && openSearchHit.field === "payload"
      afterMount = this.renderLink(body, link, editable, false, canSend, payloadHit ? openSearchHit.line : undefined)
    } else if (block) {
      this.renderBlock(body, block, editable, false, canSend)
    } else if (group) {
      this.renderGroup(body, group, editable)
    } else if (note) {
      this.renderNote(body, note, editable)
    } else {
      this.renderDiagram(body, editable)
    }
    const previousScroll = this.panel.querySelector(".inspector-body")?.scrollTop ?? 0
    this.panel.replaceChildren(header, body)
    if (sameContext) body.scrollTop = previousScroll
    afterMount?.()
  }

  focusTitle(): void {
    this.titleField?.focus()
    this.titleField?.select()
  }

  private updateBadge(diagram: Diagram): void {
    if (!this.badge) return
    const badge = this.badge
    const contracts = collectContracts(diagram)
    if (badge.kind === "link") {
      const entry = contracts.links.find(item => item.link.id === badge.id)
      badge.element.textContent = entry ? `[L${entry.index}]` : ""
    } else {
      const entry = contracts.blocks.find(item => item.block.id === badge.id)
      badge.element.textContent = entry ? `[B${entry.index}]` : ""
    }
    badge.element.hidden = !badge.element.textContent
  }

  private textField(
    key: string, value: string, change: (value: string) => void,
    options: { multiline?: boolean; required?: boolean; validate?: (value: string) => boolean } = {},
  ): HTMLInputElement | HTMLTextAreaElement {
    const input = options.multiline ? element("textarea") : element("input")
    if (input instanceof HTMLInputElement) input.maxLength = 256
    else input.rows = 3
    input.value = value
    let lastValue = value
    const apply = () => {
      const next = input.value
      const valid = (!options.required || Boolean(next.trim())) && (options.validate?.(next) ?? true)
      if (valid) input.removeAttribute("aria-invalid")
      else input.setAttribute("aria-invalid", "true")
      if (!valid || next === lastValue) return
      lastValue = next
      change(next)
    }
    input.addEventListener("compositionend", apply)
    input.addEventListener("input", event => {
      if (!(event instanceof InputEvent) || !event.isComposing) apply()
    })
    input.addEventListener("blur", () => {
      input.value = lastValue
      input.removeAttribute("aria-invalid")
      this.editor.endTyping()
    })
    input.name = key
    return input
  }

  private numberField(key: string, value: number, change: (value: number) => void): HTMLInputElement {
    const input = this.textField(key, String(value), next => change(Number(next)), {
      required: true,
      validate: next => {
        const number = Number(next)
        return Number.isFinite(number) && number > 0
      },
    }) as HTMLInputElement
    input.type = "number"
    input.step = "any"
    return input
  }

  private update<K extends "blocks" | "groups" | "notes" | "links" | "interfaces">(
    collection: K, id: Id, patch: Partial<Diagram[K][number]>, textField?: string,
  ): void {
    const diagram = this.editor.diagram
    const items = diagram[collection].map(item => item.id === id ? { ...item, ...patch } : item)
    this.commit({ ...diagram, [collection]: items }, textField)
  }

  private commit(diagram: Diagram, textField?: string): void {
    if (textField !== undefined) this.typedDiagram = diagram
    this.editor.commit(diagram, textField)
  }

  private renderConfirmation(body: HTMLElement, confirmation: NonNullable<Editor["confirmation"]>): void {
    const strip = element("section", "inspector-confirmation")
    strip.setAttribute("aria-label", "Confirm deletion")
    const list = element("ul")
    for (const link of confirmation.links) {
      const context = linkContext(this.editor.diagram, link)
      list.append(element("li", "", `${link.label || link.id} · ${context.source.block} / ${context.source.port} → ${context.target.block} / ${context.target.port}`))
    }
    const controls = element("div", "inspector-actions")
    const remove = button("Confirm deletion", () => this.editor.acceptConfirmation())
    remove.className = "danger"
    controls.append(button("Cancel", () => this.editor.dismissConfirmation()), remove)
    strip.append(element("strong", "", confirmation.message), list, controls)
    body.append(strip)
  }

  private renderLink(
    body: HTMLElement, link: Link, editable: boolean, peek: boolean, canSend: boolean, line: number | undefined,
  ): (() => void) | undefined {
    const { diagram } = this.editor
    const context = linkContext(diagram, link)
    const text = (caption: string, key: "label" | "frame" | "rate" | "msgType" | "payload" | "notes", multiline = false) => {
      const fieldKey = `${link.id}:${key}`
      const control = this.textField(fieldKey, link[key] ?? "", value => {
        this.update("links", link.id, { [key]: value }, fieldKey)
      }, { multiline })
      body.append(field(caption, control))
      return control
    }
    if (editable) this.titleField = text("Label", "label")
    else body.append(element("h3", "", link.label || context.interface.name))

    const connection = element("div", "inspector-endpoints")
    readout(connection, "Source", `${context.source.block} / ${context.source.port}`)
    readout(connection, "Target", `${context.target.block} / ${context.target.port}`)
    body.append(connection)

    let afterMount: (() => void) | undefined
    if (editable) {
      const swatch = element("span", "inspector-interface-color")
      swatch.style.backgroundColor = diagram.interfaces.find(item => item.id === link.interfaceId)!.color
      const interfaceControl = element("span", "inspector-row")
      interfaceControl.append(swatch, select(link.interfaceId, diagram.interfaces.map(item => [item.id, item.name] as const), interfaceId => {
        this.editor.lastInterface = interfaceId
        this.update("links", link.id, { interfaceId })
      }))
      body.append(
        field("Interface", interfaceControl),
        field("Display", select(link.display ?? "wire", LINK_DISPLAYS, display => {
          const next = this.editor.diagram.links.map(item => {
            if (item.id !== link.id) return item
            if (display === "label") {
              const { waypoints: _drop, ...rest } = item
              return { ...rest, display: "label" as const }
            }
            const { display: _dropDisplay, ...rest } = item
            return rest
          })
          this.commit({ ...this.editor.diagram, links: next })
        })),
        field("Direction", select(link.direction, DIRECTIONS, direction => this.update("links", link.id, { direction }))),
        field("Line style", select(link.lineStyle, LINE_STYLES, lineStyle => this.update("links", link.id, { lineStyle }))),
      )
      text("Frame", "frame")
      text("Rate", "rate")
      text("Message type", "msgType")
      const payload = text("Payload", "payload", true) as HTMLTextAreaElement
      payload.classList.add("inspector-payload")
      payload.rows = Math.min(12, Math.max(3, payload.value.split("\n").length))
      if (line !== undefined) {
        afterMount = () => {
          const lines = payload.value.split("\n")
          let start = 0
          for (let index = 0; index < line - 1; index++) start += lines[index]!.length + 1
          payload.focus({ preventScroll: true })
          payload.setSelectionRange(start, start + lines[line - 1]!.length)
          const lineHeight = Number.parseFloat(getComputedStyle(payload).lineHeight)
          payload.scrollTop = (line - 1) * lineHeight
          payload.scrollIntoView({ block: "nearest" })
        }
      }
      text("Notes", "notes", true)
    } else {
      readout(body, "Interface", context.interface.name)
      readout(body, "Direction", DIRECTIONS.find(([key]) => key === link.direction)![1])
      readout(body, "Frame", link.frame)
      readout(body, "Rate", link.rate)
      readout(body, "Message type", link.msgType)
      if (!peek && link.payload) {
        const content = section(body, "Payload")
        const payload = element("pre", "inspector-payload")
        if (line === undefined) {
          payload.textContent = link.payload
        } else {
          const lines = link.payload.split(/\r\n?|\n/)
          payload.append(
            lines.slice(0, line - 1).join("\n") + (line > 1 ? "\n" : ""),
            element("mark", "inspector-payload-line", lines[line - 1]),
            (line < lines.length ? "\n" : "") + lines.slice(line).join("\n"),
          )
          const mark = payload.querySelector("mark")!
          afterMount = () => mark.scrollIntoView({ block: "nearest" })
        }
        content.append(payload)
      }
      if (!peek) readout(body, "Notes", link.notes)
    }
    const controls = element("div", "inspector-actions")
    if (editable) {
      if (link.waypoints?.length) controls.append(button("Reset route", () => this.editor.resetRoute(link.id)))
      const remove = button("Delete link", () => this.editor.deleteSelection())
      remove.className = "danger"
      controls.append(remove)
    }
    if (!peek && canSend) {
      controls.append(this.chatButton(link.label || context.interface.name, () => ({
        kind: "link", ...linkContext(this.editor.diagram, this.editor.diagram.links.find(item => item.id === link.id)!),
      })))
    }
    if (controls.childElementCount) body.append(controls)
    return afterMount
  }

  private renderBlock(body: HTMLElement, block: Block, editable: boolean, peek: boolean, canSend: boolean): void {
    if (editable) {
      const titleKey = `${block.id}:title`
      const subtitleKey = `${block.id}:subtitle`
      this.titleField = this.textField(titleKey, block.title, title => this.update("blocks", block.id, { title }, titleKey), { required: true })
      body.append(
        field("Title", this.titleField),
        field("Subtitle", this.textField(subtitleKey, block.subtitle ?? "", subtitle => this.update("blocks", block.id, { subtitle }, subtitleKey))),
        toneControls(block.tone, tone => this.update("blocks", block.id, { tone })),
        field("Border style", select(block.borderStyle, LINE_STYLES, borderStyle => this.update("blocks", block.id, { borderStyle }))),
      )
      const dimensions = element("div", "inspector-row")
      const widthKey = `${block.id}:width`
      const heightKey = `${block.id}:height`
      dimensions.append(
        field("Width", this.numberField(widthKey, block.w, w => this.update("blocks", block.id, { w }, widthKey))),
        field("Height", this.numberField(heightKey, block.h, h => this.update("blocks", block.id, { h }, heightKey))),
        button("Fit to ports", () => {
          const current = this.editor.diagram.blocks.find(item => item.id === block.id)!
          const { minW, minH } = computeRecommendedBlockSize(current)
          if (current.w !== minW || current.h !== minH) this.update("blocks", block.id, { w: minW, h: minH })
        }),
      )
      body.append(dimensions)
    } else {
      body.append(element("h3", "", block.title))
      if (block.subtitle) body.append(element("p", "", block.subtitle))
    }
    if (peek) {
      const portId = this.editor.hovered?.portId
      if (portId) {
        const port = endpointDetails(this.editor.diagram, { blockId: block.id, portId })
        readout(body, "Port", port.port)
      }
      const incident = getConnectedLinksForBlock(this.editor.diagram, block.id)
      if (incident.length) readout(body, "Connected contracts", String(incident.length))
      return
    }
    if (editable && this.editor.selectedPort) {
      let selectedPortObj: Port | undefined
      for (const side of SideSchema.options) {
        const found = block.ports[side].find(item => item.id === this.editor.selectedPort)
        if (found) {
          selectedPortObj = found
          break
        }
      }
      if (selectedPortObj) {
        const portId = selectedPortObj.id
        const portTitle = selectedPortObj.label || portId
        const netSection = section(body, `Net label · ${portTitle}`)
        if (selectedPortObj.netLabel) {
          const stub = selectedPortObj.netLabel
          const iface = this.editor.diagram.interfaces.find(item => item.id === stub.interfaceId)
          const stubRow = element("div", "inspector-row")
          stubRow.append(
            element("span", "inspector-stub-badge", `${stub.name} (${stub.role}${iface ? ` · ${iface.name}` : ""})`),
            button("Remove", () => this.editor.removePortNetLabel(block.id, portId), "Remove unpaired net label"),
          )
          netSection.append(stubRow)
        }

        const existingNets = listExistingNetLabels(this.editor.diagram)
        if (existingNets.length) {
          const list = element("div", "inspector-net-list")
          for (const net of existingNets) {
            const iface = this.editor.diagram.interfaces.find(item => item.id === net.interfaceId)
            const row = element("div", "inspector-net-item")
            const tag = element("span", "inspector-net-name", net.name)
            if (iface) tag.style.borderLeftColor = iface.color
            const defaultRole: PortNetLabel["role"] = net.hasSource && !net.hasTarget ? "in" : !net.hasSource && net.hasTarget ? "out" : "in"
            const inBtn = button("In", () => this.editor.attachPortNetLabel(block.id, portId, net.name, net.interfaceId, "in"), `Attach ${net.name} as input`)
            const outBtn = button("Out", () => this.editor.attachPortNetLabel(block.id, portId, net.name, net.interfaceId, "out"), `Attach ${net.name} as output`)
            if (defaultRole === "in") inBtn.classList.add("is-suggested")
            else outBtn.classList.add("is-suggested")
            row.append(tag, inBtn, outBtn)
            list.append(row)
          }
          netSection.append(list)
        }

        const nameInput = element("input")
        nameInput.placeholder = "New net label (e.g. move_permission)"
        nameInput.maxLength = 256
        const defaultIface = this.editor.lastInterface && this.editor.diagram.interfaces.some(i => i.id === this.editor.lastInterface)
          ? this.editor.lastInterface
          : (this.editor.diagram.interfaces[0]?.id ?? "signal")
        let chosenIface = defaultIface
        let chosenRole: PortNetLabel["role"] = "out"
        const ifaceSelect = select(chosenIface, this.editor.diagram.interfaces.map(item => [item.id, item.name] as const), value => {
          chosenIface = value
        })
        const roleSelect = select(chosenRole, NET_ROLES, value => {
          chosenRole = value
        })
        const addNet = () => {
          if (!nameInput.value.trim()) {
            nameInput.focus()
            return
          }
          this.editor.attachPortNetLabel(block.id, portId, nameInput.value, chosenIface, chosenRole)
        }
        nameInput.addEventListener("keydown", event => {
          if (event.key === "Enter") {
            event.preventDefault()
            addNet()
          }
        })
        const controlsRow = element("div", "inspector-row")
        controlsRow.append(ifaceSelect, roleSelect, button("Attach", addNet, "Attach net label to port"))
        netSection.append(nameInput, controlsRow)
      }
    }
    const ports = section(body, "Ports")
    for (const side of SideSchema.options) {
      const sidePorts = block.ports[side]
      if (!editable && sidePorts.length === 0) continue
      const name = side[0]!.toUpperCase() + side.slice(1)
      const row = element("div", "inspector-row")
      row.append(element("strong", "", name))
      if (editable) {
        const stepper = element("div", "inspector-stepper")
        const decrement = button("−", () => this.editor.setPortCount(block.id, side, sidePorts.length - 1), `Remove a ${side} port`)
        decrement.disabled = sidePorts.length === 0
        stepper.append(
          decrement, element("span", "", String(sidePorts.length)),
          button("+", () => this.editor.setPortCount(block.id, side, sidePorts.length + 1), `Add a ${side} port`),
        )
        row.append(stepper)
      }
      const list = element("ol", "inspector-port-list")
      for (const [index, port] of sidePorts.entries()) {
        const item = element("li")
        const caption = port.label || port.id
        if (port.id === this.editor.selectedPort) item.classList.add("is-highlighted")
        if (editable) {
          const fieldKey = `${block.id}:port:${port.id}`
          const label = this.textField(fieldKey, port.label ?? "", value => {
            this.commit(renamePort(this.editor.diagram, block.id, port.id, value), fieldKey)
          })
          label.setAttribute("aria-label", `${name} port ${index + 1} label`)
          if (label instanceof HTMLInputElement) label.placeholder = port.id
          const up = button("↑", () => {
            this.editor.commit(reorderPort(this.editor.diagram, block.id, side, index, index - 1))
          }, `Move ${caption} up`)
          const down = button("↓", () => {
            this.editor.commit(reorderPort(this.editor.diagram, block.id, side, index, index + 1))
          }, `Move ${caption} down`)
          up.disabled = index === 0
          down.disabled = index === sidePorts.length - 1
          item.append(
            label,
            button("Net", () => {
              this.editor.selectedPort = port.id
              this.editor.notify()
            }, `Attach net label to ${caption}`),
            up, down,
            button("+", () => {
              this.editor.commit(insertPort(this.editor.diagram, block.id, side, index + 1))
            }, `Insert after ${caption}`),
            button("×", () => this.editor.deletePort(block.id, port.id), `Remove ${caption}`),
          )
        } else {
          item.textContent = caption
        }
        list.append(item)
      }
      ports.append(row, list)
    }
    if (!editable && !ports.querySelector("ol")) ports.hidden = true
    if (editable) {
      const notesKey = `${block.id}:notes`
      body.append(field("Notes", this.textField(notesKey, block.notes ?? "", notes => this.update("blocks", block.id, { notes }, notesKey), { multiline: true })))
    } else {
      readout(body, "Notes", block.notes)
    }
    const diagram = this.editor.diagram
    const links = getConnectedLinksForBlock(diagram, block.id)
    if (links.length) {
      const contracts = section(body, "Connected contracts")
      const filter = element("input")
      filter.type = "search"
      filter.placeholder = "Filter contracts"
      filter.setAttribute("aria-label", "Filter connected contracts")
      const list = element("div", "inspector-contracts")
      const entries = links.map(link => {
        const context = linkContext(diagram, link)
        const entry = button(link.label || context.interface.name, () => this.actions.focus(link.id))
        const path = `${context.source.block} / ${context.source.port} → ${context.target.block} / ${context.target.port}`
        entry.append(element("small", "", path))
        list.append(entry)
        const searchText = [link.label, path, context.interface.name, link.msgType, link.frame, link.rate, link.payload, link.notes]
        return { entry, searchText: searchText.join("\n").normalize("NFC").toLowerCase() }
      })
      filter.addEventListener("input", () => {
        const query = filter.value.trim().normalize("NFC").toLowerCase()
        for (const { entry, searchText } of entries) entry.hidden = !searchText.includes(query)
      })
      contracts.append(filter, list)
    }
    const controls = element("div", "inspector-actions")
    if (editable) {
      const remove = button("Delete block", () => this.editor.deleteSelection())
      remove.className = "danger"
      controls.append(remove)
    }
    if (canSend) {
      controls.append(this.chatButton(block.title, () => {
        const current = this.editor.diagram
        const selected = current.blocks.find(item => item.id === block.id)!
        return {
          kind: "block", id: selected.id, title: selected.title, subtitle: selected.subtitle, notes: selected.notes,
          contracts: getConnectedLinksForBlock(current, block.id).map(link => linkContext(current, link)),
        }
      }))
    }
    if (controls.childElementCount) body.append(controls)
  }

  private renderGroup(body: HTMLElement, group: Group, editable: boolean): void {
    if (!editable) {
      body.append(element("h3", "", group.label))
      return
    }
    const key = `${group.id}:label`
    this.titleField = this.textField(key, group.label, label => this.update("groups", group.id, { label }, key), { required: true })
    const actions = element("div", "inspector-actions")
    const remove = button("Delete group", () => this.editor.deleteSelection())
    remove.className = "danger"
    actions.append(button("Select contents", () => this.editor.selectContents(group)), remove)
    body.append(
      field("Label", this.titleField),
      field("Label position", select(group.labelPosition, [["top-left", "Top left"], ["bottom-left", "Bottom left"]], labelPosition => this.update("groups", group.id, { labelPosition }))),
      toneControls(group.tone, tone => this.update("groups", group.id, { tone })),
      field("Border style", select(group.borderStyle, LINE_STYLES, borderStyle => this.update("groups", group.id, { borderStyle }))),
      actions,
    )
  }

  private renderNote(body: HTMLElement, note: Note, editable: boolean): void {
    if (!editable) {
      readout(body, "Text", note.text)
      return
    }
    const key = `${note.id}:text`
    this.titleField = this.textField(key, note.text, text => this.update("notes", note.id, { text }, key), { multiline: true, required: true })
    const remove = button("Delete note", () => this.editor.deleteSelection())
    remove.className = "danger"
    body.append(
      field("Text", this.titleField),
      field("Size", select(note.size, [["small", "Small"], ["normal", "Normal"], ["title", "Title"]], size => this.update("notes", note.id, { size }))),
      toneControls(note.tone, tone => this.update("notes", note.id, { tone })),
      remove,
    )
  }

  private renderDiagram(body: HTMLElement, editable: boolean): void {
    const { diagram } = this.editor
    if (editable) {
      this.titleField = this.textField("diagram:title", diagram.title, title => {
        this.commit({ ...this.editor.diagram, title }, "diagram:title")
      }, { required: true })
      body.append(field("Diagram title", this.titleField))
      const layout = section(body, "Auto-layout")
      layout.append(
        field("Direction", select(this.layoutDirection, LAYOUT_DIRECTIONS, direction => { this.layoutDirection = direction })),
        checkbox("Clear manual waypoints", this.clearWaypoints, clear => { this.clearWaypoints = clear }),
        button("Apply layout", () => {
          void this.actions.layout(this.layoutDirection, this.clearWaypoints).catch(error => this.actions.report(String(error)))
        }),
      )
    } else {
      body.append(element("h3", "", diagram.title))
    }
    const view = section(body, "View")
    view.append(
      checkbox("Interface badges", this.editor.showBadges, value => this.editor.setViewOption("showBadges", value)),
      checkbox("Contract callouts [L1]", this.editor.showCallouts, value => this.editor.setViewOption("showCallouts", value)),
    )
    if (editable) view.append(checkbox("Snap to grid", this.editor.snapToGrid, value => this.editor.setViewOption("snapToGrid", value)))

    const interfaces = section(body, "Interfaces")
    if (editable) {
      interfaces.append(button("Add interface", () => {
        const current = this.editor.diagram
        const id = makeId(current, "interface")
        const definition: Interface = { id, name: "New interface", color: "#526477", dash: [], width: 1.5 }
        this.openInterfaces.add(id)
        this.editor.commit({ ...current, interfaces: [...current.interfaces, definition] })
      }))
    }
    for (const definition of diagram.interfaces) {
      const used = diagram.links.some(link => link.interfaceId === definition.id)
      const swatch = element("span", "inspector-interface-color")
      swatch.style.backgroundColor = definition.color
      if (!editable) {
        const row = element("div", "inspector-row")
        row.append(swatch, element("span", "", definition.name))
        interfaces.append(row)
        continue
      }

      const details = element("details", "inspector-interface")
      const hit = this.searchHit?.kind === "interface" && this.searchHit.id === definition.id
      details.open = hit || this.openInterfaces.has(definition.id)
      details.addEventListener("toggle", () => {
        if (details.open) this.openInterfaces.add(definition.id)
        else this.openInterfaces.delete(definition.id)
      })
      const summary = element("summary")
      const nameText = element("span", "", definition.name)
      summary.append(swatch, nameText)
      const key = `interface:${definition.id}`
      const name = this.textField(`${key}:name`, definition.name, value => {
        this.update("interfaces", definition.id, { name: value }, `${key}:name`)
        nameText.textContent = value
      }, { required: true })
      const color = element("input")
      color.type = "color"
      color.value = definition.color
      color.addEventListener("change", () => this.update("interfaces", definition.id, { color: color.value }))
      const dashPattern = (value: string) => value.trim().split(/[\s,]+/).filter(Boolean).map(Number)
      const dash = this.textField(`${key}:dash`, definition.dash.join(", "), value => {
        this.update("interfaces", definition.id, { dash: dashPattern(value) }, `${key}:dash`)
      }, { validate: value => {
        const pattern = dashPattern(value)
        return pattern.length % 2 === 0 && pattern.every(item => Number.isFinite(item) && item > 0)
      } })
      dash.placeholder = "Solid or e.g. 8, 4"
      const remove = button("Delete interface", () => {
        const current = this.editor.diagram
        this.openInterfaces.delete(definition.id)
        this.editor.commit({ ...current, interfaces: current.interfaces.filter(item => item.id !== definition.id) })
      })
      remove.className = "danger"
      remove.disabled = used
      if (used) remove.title = "This interface is used by one or more links"
      details.append(
        summary, field("Name", name), field("Color", color), field("Dash pattern", dash),
        field("Line width", this.numberField(`${key}:width`, definition.width, width => {
          this.update("interfaces", definition.id, { width }, `${key}:width`)
        })), remove,
      )
      interfaces.append(details)
    }
  }

  private chatButton(label: string, selection: () => { kind: "link" | "block" }): HTMLButtonElement {
    const control = button("Send selection to chat", () => {
      const selected = {
        diagram: { title: this.editor.diagram.title, reference: this.actions.reference() },
        selection: selection(),
      }
      const text = `Wirebox selection\n\n${JSON.stringify(selected, null, 2)}`
      control.disabled = true
      void this.actions.send(label, text).then(
        () => this.actions.report("Selection added to chat context"),
        error => {
          const suggestion = selected.selection.kind === "block" ? " Select a single contract to include less context." : ""
          this.actions.report(`Could not add selection to chat context. ${String(error)}${suggestion}`)
        },
      ).finally(() => { control.disabled = false })
    })
    return control
  }
}
