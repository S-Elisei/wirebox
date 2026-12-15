import { OPTIONAL_LINK_DASH } from "../core/presets.ts"
import { searchDiagram } from "../core/search.ts"
import type { Diagram, DocumentSummary, ExportFormat, ExportOptions, ExportResult, Ref, SearchHit } from "../shared/protocol.ts"
import { TOOLS } from "./editor.ts"
import type { Editor, Tool } from "./editor.ts"
import { BrowserSandboxTransport } from "./transport.ts"
import type { Transport } from "./transport.ts"

interface WorkspaceActions {
  open(ref: Ref): Promise<boolean>
  list(cursor?: string): Promise<void>
  create(ref: Ref, title: string): Promise<boolean>
  export(format: ExportFormat, options: ExportOptions, overwrite: boolean): Promise<void>
  reload(): Promise<boolean>
  saveAs(ref: Ref): Promise<boolean>
  inspectConflict(): Promise<Diagram>
  fit(): void
  zoom(factor: number): void
  search(hit: SearchHit): void
  tool(tool: Tool): void
  inspector(): void
}

const SVG_NS = "http://www.w3.org/2000/svg"
const DIAGRAM_SUFFIX = ".wirebox.json"
const TOOL_ICONS: Record<Tool, string> = {
  select: "M4 2l13 10-6 .9-2.5 5z",
  pan: "M10 2v16M2 10h16M7 5l3-3 3 3M7 15l3 3 3-3M5 7l-3 3 3 3M15 7l3 3-3 3",
  block: "M3 5h14v10H3z M1 10h2m14 0h2",
  group: "M2.5 7V3H7m6 0h4.5v4m0 6v4H13m-6 0H2.5v-4",
  note: "M4 2h8l4 4v12H4z M11 2v5h5M7 10h6m-6 4h6",
  link: "M2 14h6V6h10m-4-4 4 4-4 4",
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text) element.textContent = text
  return element
}

function button(text: string, action: () => void, label = text): HTMLButtonElement {
  const control = node("button", "", text)
  control.type = "button"
  control.title = label
  control.setAttribute("aria-label", label)
  control.addEventListener("click", action)
  return control
}

function label(text: string, control: HTMLElement): HTMLLabelElement {
  const element = node("label")
  element.append(node("span", "", text), control)
  return element
}

function textInput(placeholder: string, limit: number): HTMLInputElement {
  const input = node("input")
  input.placeholder = placeholder
  input.required = true
  input.maxLength = limit
  return input
}

function sample(color: string, width: number, dash: readonly number[]): SVGSVGElement {
  const image = document.createElementNS(SVG_NS, "svg")
  image.setAttribute("viewBox", "0 0 24 12")
  image.setAttribute("aria-hidden", "true")
  const line = document.createElementNS(SVG_NS, "line")
  line.setAttribute("x1", "1")
  line.setAttribute("x2", "23")
  line.setAttribute("y1", "6")
  line.setAttribute("y2", "6")
  line.setAttribute("stroke", color)
  line.setAttribute("stroke-width", String(width))
  if (dash.length) line.setAttribute("stroke-dasharray", dash.join(" "))
  image.append(line)
  return image
}

function documentFileName(name: string): string {
  const value = name.trim()
  if (!value) return value
  if (value.toLowerCase().endsWith(DIAGRAM_SUFFIX)) return `${value.slice(0, -DIAGRAM_SUFFIX.length)}${DIAGRAM_SUFFIX}`
  return `${value}${DIAGRAM_SUFFIX}`
}

export class WorkspaceView {
  readonly shell = node("main", "wirebox")
  readonly drawing = node("section", "drawing")
  readonly inspector = node("aside", "inspector")
  private readonly diagramMenu = node("div", "diagram-switcher")
  private readonly documentsPopover = node("div", "popover")
  private readonly documentList = node("div", "document-list")
  private readonly documentTitle = node("span", "document-title")
  private readonly editorControls = node("div", "tool-group")
  private readonly exportMenu = node("div", "popover-anchor")
  private readonly exportPopover = node("div", "popover")
  private readonly searchPopover = node("div", "popover search-popover")
  private readonly searchInput = node("input")
  private readonly searchList = node("div")
  private readonly legend = node("div", "legend")
  private readonly zoomOutput = node("output", "zoom", "100%")
  private readonly status = button("Saved", () => this.openStatus())
  private readonly toast = node("div", "toast")
  private readonly empty = node("div", "empty")
  private readonly dialog = node("dialog", "dialog")
  private readonly rail = node("aside", "tool-rail")
  private readonly toolButtons = new Map<Tool, HTMLButtonElement>()
  private readonly switcher: HTMLButtonElement
  private readonly traceToggle: HTMLButtonElement
  private readonly undo: HTMLButtonElement
  private readonly redo: HTMLButtonElement
  private readonly grid: HTMLButtonElement
  private readonly inspectorToggle: HTMLButtonElement
  private readonly searchButton: HTMLButtonElement
  private readonly createForm: HTMLFormElement
  private readonly openForm: HTMLElement
  private readonly browseOpenButton: HTMLButtonElement | undefined
  private readonly legendButtons = new Map<string, [HTMLButtonElement, HTMLButtonElement]>()
  private legendDiagram: Diagram | undefined
  private searchDiagram: Diagram | undefined
  private hits: SearchHit[] = []
  private hitIndex = 0
  private documents: DocumentSummary[] = []
  private cursor: string | undefined
  private hasList = false
  private toastTimer: number | undefined
  private launchPending = true
  private preview = false
  private inspectorOpen = false

  constructor(root: HTMLElement, private readonly editor: Editor, private readonly transport: Transport,
    private readonly actions: WorkspaceActions, private readonly allowCreate: boolean, allowOpenPath = true) {
    const toolbar = node("header", "toolbar")
    const brand = node("span", "brand", "Wirebox")
    this.switcher = button("Diagrams ▾", () => this.toggleDocuments(), "Switch diagram")
    this.switcher.setAttribute("aria-expanded", "false")
    this.createForm = this.makeCreateForm()
    this.openForm = this.makeOpenForm()
    this.openForm.hidden = !allowOpenPath
    if (this.transport.mode === "browser" && this.transport instanceof BrowserSandboxTransport) {
      const browserTransport = this.transport
      this.browseOpenButton = button("Open .wirebox.json…", () => { void this.browseAndOpen() }, "Load a local .wirebox.json file in browser")
      this.browseOpenButton.className = "browse-button"
      const downloadJson = button("Download .wirebox.json", () => {
        const name = browserTransport.downloadJson(this.editor.ref?.path ?? "diagram.wirebox.json", this.editor.diagram)
        this.closePopovers()
        this.report(`Downloaded ${name}`)
      }, "Save current diagram to disk")
      const resetDemo = button("Reset demo", () => {
        try {
          const doc = browserTransport.resetDemo()
          this.closePopovers()
          void this.actions.open(doc.ref).then(opened => {
            if (opened) this.report("Reset demo diagram")
          })
        } catch (error) {
          this.report(error instanceof Error ? error.message : String(error))
        }
      }, "Restore the default showcase diagram")
      const row = node("div", "button-row")
      row.append(downloadJson, resetDemo)
      this.documentsPopover.append(this.browseOpenButton, row, this.documentList, this.createForm)
    } else if (this.transport.mode !== "embedded") {
      this.browseOpenButton = button("Open file…", () => { void this.browseAndOpen() }, "Choose a .wirebox.json file")
      this.browseOpenButton.className = "browse-button"
      this.documentsPopover.append(this.browseOpenButton, this.documentList, this.createForm, this.openForm)
    } else {
      this.documentsPopover.append(this.documentList, this.createForm, this.openForm)
    }
    this.diagramMenu.append(this.switcher, this.documentsPopover)
    this.undo = button("Undo", () => editor.undo(), "Undo (Ctrl+Z)")
    this.redo = button("Redo", () => editor.redo(), "Redo (Ctrl+Shift+Z)")
    this.editorControls.append(this.undo, this.redo)
    this.traceToggle = button("Trace", () => editor.setViewOption("traceOnHover", !editor.traceOnHover), "Trace connections on hover (T)")
    this.traceToggle.setAttribute("aria-pressed", "false")
    this.searchButton = button("Search", () => this.openSearch(), "Search (Ctrl+K)")
    this.searchButton.setAttribute("aria-expanded", "false")
    this.inspectorToggle = button("Inspector", actions.inspector)
    this.inspectorToggle.setAttribute("aria-expanded", "false")
    const controls = node("div", "toolbar-controls")
    const exportButton = button("Export ▾", () => {
      const opening = this.exportPopover.hidden
      this.closePopovers()
      this.exportPopover.hidden = !opening
      exportButton.setAttribute("aria-expanded", String(opening))
    }, "Export diagram")
    exportButton.setAttribute("aria-expanded", "false")
    this.exportMenu.append(exportButton, this.exportPopover)
    this.makeExportForm()
    controls.append(this.editorControls, this.traceToggle, button("Fit", actions.fit, "Fit to view (F)"), this.searchButton, this.exportMenu, this.inspectorToggle)
    this.status.className = "save-status"
    this.status.setAttribute("aria-live", "polite")
    toolbar.append(brand, this.diagramMenu, this.documentTitle, controls, this.status)

    this.makeSearch()
    this.rail.setAttribute("aria-label", "Diagram tools")
    for (const [tool, name, shortcut] of TOOLS) {
      const control = button(name, () => actions.tool(tool), `${name} (${shortcut})`)
      const image = document.createElementNS(SVG_NS, "svg")
      image.setAttribute("viewBox", "0 0 20 20")
      image.setAttribute("aria-hidden", "true")
      const path = document.createElementNS(SVG_NS, "path")
      path.setAttribute("d", TOOL_ICONS[tool])
      path.setAttribute("fill", "none")
      path.setAttribute("stroke", "currentColor")
      path.setAttribute("stroke-width", "1.4")
      path.setAttribute("stroke-linejoin", "round")
      path.setAttribute("stroke-linecap", "round")
      image.append(path)
      control.prepend(image)
      this.rail.append(control)
      this.toolButtons.set(tool, control)
    }
    this.inspector.setAttribute("aria-label", "Inspector")
    this.empty.setAttribute("role", "status")
    this.drawing.append(this.empty)
    const workarea = node("div", "workarea")
    workarea.append(this.rail, this.drawing, this.inspector)
    const footer = node("footer", "statusbar")
    this.legend.setAttribute("aria-label", "Interface legend")
    const viewControls = node("div", "view-controls")
    this.grid = button("Grid 8", () => editor.setViewOption("snapToGrid", !editor.snapToGrid), "Toggle grid")
    viewControls.append(this.grid, button("−", () => actions.zoom(1 / 1.25), "Zoom out"), this.zoomOutput,
      button("+", () => actions.zoom(1.25), "Zoom in"), button("Fit", actions.fit, "Fit to view (F)"))
    footer.append(this.legend, viewControls)
    this.toast.hidden = true
    this.toast.setAttribute("role", "status")
    this.shell.append(toolbar, workarea, footer, this.searchPopover, this.toast, this.dialog)
    root.replaceChildren(this.shell)
    this.closePopovers()
    this.shell.addEventListener("pointerdown", event => {
      if (!(event.target instanceof Node)) return
      if (!this.diagramMenu.contains(event.target) && !this.searchPopover.contains(event.target) &&
          !this.searchButton.contains(event.target) && !this.exportMenu.contains(event.target)) this.closePopovers()
    })
    this.render()
  }

  setSurface(preview: boolean, launched: boolean): void {
    this.preview = preview
    this.launchPending = !launched
    this.render()
  }

  setInspector(open: boolean): void {
    this.inspectorOpen = open
    this.render()
  }

  get isInspectorOpen(): boolean { return this.inspectorOpen }

  setZoom(zoom: number): void { this.zoomOutput.value = `${Math.round(100 * zoom)}%` }

  setDocuments(documents: DocumentSummary[], cursor?: string, append = false): void {
    this.documents = append ? [...this.documents, ...documents] : documents
    this.cursor = cursor
    this.hasList = true
    this.renderDocuments()
  }

  rememberDocument(document: DocumentSummary): void {
    const documents = this.documents.filter(item => item.ref.root !== document.ref.root || item.ref.path !== document.ref.path)
    this.setDocuments([document, ...documents], this.cursor)
  }

  private renderDocuments(): void {
    const contents: HTMLElement[] = []
    if (this.hasList && !this.documents.length) contents.push(node("p", "muted", "No managed diagrams"))
    for (const entry of this.documents) {
      const control = button(entry.title, () => {
        void this.actions.open(entry.ref).then(opened => { if (opened) this.closePopovers() })
      }, `${entry.title} · ${entry.ref.path}`)
      const active = this.editor.ref?.root === entry.ref.root && this.editor.ref.path === entry.ref.path
      if (active) control.setAttribute("aria-current", "true")
      contents.push(control)
    }
    if (this.cursor !== undefined) contents.push(button("More diagrams", () => { void this.actions.list(this.cursor) }))
    this.documentList.replaceChildren(...contents)
  }

  private toggleDocuments(): void {
    const opening = this.documentsPopover.hidden
    this.closePopovers()
    if (!opening) return
    this.documentsPopover.hidden = false
    this.switcher.setAttribute("aria-expanded", "true")
    void this.actions.list()
  }

  private currentDirectory(): string | undefined {
    if (this.editor.ref?.root !== "file") return undefined
    const index = Math.max(this.editor.ref.path.lastIndexOf("\\"), this.editor.ref.path.lastIndexOf("/"))
    return index > 0 ? this.editor.ref.path.slice(0, index) : undefined
  }

  private async browseAndOpen(): Promise<void> {
    if (this.transport.mode === "embedded" || !this.browseOpenButton) return
    this.browseOpenButton.disabled = true
    try {
      const picked = await this.transport.browse("open", undefined, this.currentDirectory())
      if (picked.cancelled || !picked.ref) return
      const opened = await this.actions.open(picked.ref)
      if (opened) this.closePopovers()
    } catch (error) {
      this.report(error instanceof Error ? error.message : String(error))
    } finally {
      this.browseOpenButton.disabled = false
    }
  }

  private makeCreateForm(): HTMLFormElement {
    const form = node("form", "workspace-form")
    const title = textInput("Diagram title", 256)
    const path = textInput("diagram.wirebox.json", 1011)
    const submit = node("button", "", "Create in workspace")
    const actionsRow = node("div", "button-row")
    actionsRow.append(submit)
    if (this.transport.mode !== "embedded" && this.transport.mode !== "browser") {
      const transport = this.transport
      const saveInFolder = button("Save in folder…", () => {
        const heading = title.value.trim() || "Untitled Diagram"
        const suggested = documentFileName(path.value.trim() || heading.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "diagram")
        saveInFolder.disabled = true
        submit.disabled = true
        void transport.browse("save", suggested, this.currentDirectory())
          .then(async picked => {
            if (picked.cancelled || !picked.ref) return
            const created = await this.actions.create(picked.ref, heading)
            if (created) {
              form.reset()
              this.closePopovers()
            }
          })
          .catch(error => this.report(error instanceof Error ? error.message : String(error)))
          .finally(() => {
            saveInFolder.disabled = false
            submit.disabled = false
          })
      }, "Choose a folder on disk")
      actionsRow.append(saveInFolder)
    }
    form.append(node("h3", "", "New diagram"), label("Title", title), label("File name", path), actionsRow)
    form.addEventListener("submit", event => {
      event.preventDefault()
      const name = documentFileName(path.value)
      if (!name || !title.value.trim()) return
      submit.disabled = true
      void this.actions.create({ root: "data", path: name }, title.value.trim()).then(created => {
        if (created) {
          form.reset()
          this.closePopovers()
        }
      }).finally(() => { submit.disabled = false })
    })
    return form
  }

  private makeOpenForm(): HTMLElement {
    const details = node("details", "open-path-details")
    const http = this.transport.mode === "http"
    details.append(node("summary", "", http ? "Open project file by path" : "Open by path"))
    const form = node("form", "workspace-form")
    const file = textInput(http ? "diagram.wirebox.json" : "D:\\path\\to\\diagram.wirebox.json", 1024)
    const submit = node("button", "", "Open")
    form.append(file, submit)
    form.addEventListener("submit", event => {
      event.preventDefault()
      const path = file.value.trim()
      if (!path.endsWith(DIAGRAM_SUFFIX)) {
        this.report("Enter a .wirebox.json file path.")
        return
      }
      submit.disabled = true
      const root = http ? "project" : "file"
      void this.actions.open({ root, path }).then(opened => { if (opened) this.closePopovers() })
        .finally(() => { submit.disabled = false })
    })
    details.append(form)
    return details
  }

  private makeExportForm(): void {
    const form = node("form")
    const format = node("select")
    const isBrowser = this.transport.mode === "browser"
    const formats = isBrowser
      ? [["svg", "SVG"], ["html", "Interactive HTML"]]
      : [["pdf", "PDF"], ["html", "Interactive HTML"], ["svg", "SVG"]]
    for (const [value, text] of formats) {
      const option = node("option", "", text)
      option.value = value!
      format.append(option)
    }
    const legend = node("input")
    const callouts = node("input")
    const badges = node("input")
    const overwrite = node("input")
    for (const checkbox of [legend, callouts, badges, overwrite]) checkbox.type = "checkbox"
    legend.checked = callouts.checked = true
    badges.checked = false
    const submit = node("button", "", isBrowser ? "Download export" : "Export diagram")
    if (isBrowser) {
      form.append(label("Format", format), label("Legend", legend), label("Callouts", callouts), label("Badges", badges), submit)
      const hint = node("p", "muted", "Vector multi-page PDF export is available in local CLI / MCP.")
      form.append(hint)
    } else {
      form.append(label("Format", format), label("Legend", legend), label("Callouts", callouts), label("Badges", badges), label("Overwrite", overwrite), submit)
    }
    form.addEventListener("submit", event => {
      event.preventDefault()
      this.closePopovers()
      void this.actions.export(format.value as ExportFormat, { legend: legend.checked, callouts: callouts.checked, badges: badges.checked }, overwrite.checked)
    })
    this.exportPopover.append(form)
  }

  private makeSearch(): void {
    const input = this.searchInput
    input.type = "search"
    input.placeholder = "Search titles, topics, frames, payloads…"
    input.setAttribute("aria-label", "Search diagram")
    input.setAttribute("role", "combobox")
    input.setAttribute("aria-controls", "wirebox-search-results")
    input.setAttribute("aria-expanded", "false")
    input.autocomplete = "off"
    this.searchList.id = "wirebox-search-results"
    this.searchList.setAttribute("role", "listbox")
    input.addEventListener("input", () => this.updateSearch())
    input.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        this.closePopovers()
        this.searchButton.focus()
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        if (!this.hits.length) return
        const step = event.key === "ArrowDown" ? 1 : -1
        this.hitIndex = (this.hitIndex + step + this.hits.length) % this.hits.length
        this.paintSearchSelection()
        this.searchList.children[this.hitIndex]?.scrollIntoView({ block: "nearest" })
      } else if (event.key === "Enter" && this.hits[this.hitIndex]) {
        event.preventDefault()
        this.chooseSearch(this.hits[this.hitIndex]!)
      }
    })
    this.searchPopover.append(input, this.searchList)
  }

  openSearch(): void {
    if (this.launchPending) return
    this.closePopovers()
    this.searchPopover.hidden = false
    this.searchButton.setAttribute("aria-expanded", "true")
    this.searchInput.setAttribute("aria-expanded", "true")
    this.updateSearch()
    this.searchInput.focus()
    this.searchInput.select()
  }

  private updateSearch(): void {
    const diagram = this.editor.diagram
    this.searchDiagram = diagram
    this.hits = searchDiagram(diagram, this.searchInput.value, { limit: 40 }).hits
    this.hitIndex = 0
    const rows = this.hits.map((hit, index) => {
      const row = button(hit.excerpt, () => this.chooseSearch(hit))
      row.removeAttribute("aria-label")
      row.setAttribute("role", "option")
      row.id = `wirebox-search-${index}`
      const field = hit.line === undefined ? hit.field : `${hit.field} · line ${hit.line}`
      row.append(node("small", "search-field", `${hit.kind} · ${field}`))
      return row
    })
    this.searchList.replaceChildren(...rows)
    if (this.searchInput.value.trim() && !rows.length) this.searchList.append(node("p", "muted", "No matches"))
    this.paintSearchSelection()
  }

  private paintSearchSelection(): void {
    if (!this.hits.length) {
      this.searchInput.removeAttribute("aria-activedescendant")
      return
    }
    this.searchInput.setAttribute("aria-activedescendant", `wirebox-search-${this.hitIndex}`)
    for (const [index, row] of Array.from(this.searchList.children).entries()) row.setAttribute("aria-selected", String(index === this.hitIndex))
  }

  private chooseSearch(hit: SearchHit): void {
    this.closePopovers()
    this.actions.search(hit)
  }

  closePopovers(): boolean {
    const wasOpen = !this.documentsPopover.hidden || !this.exportPopover.hidden || !this.searchPopover.hidden
    this.documentsPopover.hidden = this.searchPopover.hidden = this.exportPopover.hidden = true
    this.switcher.setAttribute("aria-expanded", "false")
    this.searchButton.setAttribute("aria-expanded", "false")
    this.searchInput.setAttribute("aria-expanded", "false")
    this.exportMenu.firstElementChild!.setAttribute("aria-expanded", "false")
    return wasOpen
  }

  private renderLegend(): void {
    const diagram = this.editor.diagram
    if (diagram !== this.legendDiagram) {
      this.legendDiagram = diagram
      this.legendButtons.clear()
      const counts = new Map<string, number>()
      let dashed = 0
      for (const link of diagram.links) {
        counts.set(link.interfaceId, (counts.get(link.interfaceId) ?? 0) + 1)
        if (link.lineStyle === "dashed") dashed++
      }
      for (const block of diagram.blocks) {
        for (const ports of Object.values(block.ports)) {
          for (const port of ports) {
            if (port.netLabel) {
              counts.set(port.netLabel.interfaceId, (counts.get(port.netLabel.interfaceId) ?? 0) + 1)
            }
          }
        }
      }
      const items: HTMLElement[] = []
      for (const definition of diagram.interfaces) {
        const count = counts.get(definition.id)
        if (!count) continue
        const item = node("span", "legend-item")
        const highlight = button(`${definition.name} ${count}`, () => {
          const active = this.editor.highlightedInterface === definition.id
          this.editor.clearSelection()
          if (!active) this.editor.highlightedInterface = definition.id
          this.editor.notify()
        }, `Highlight ${definition.name} (${count} links)`)
        highlight.prepend(sample(definition.color, definition.width, definition.dash))
        const isolate = button("", () => {
          const active = this.editor.filteredInterface === definition.id
          this.editor.clearSelection()
          if (!active) this.editor.filteredInterface = definition.id
          this.editor.notify()
        }, `Isolate ${definition.name}`)
        const icon = document.createElementNS(SVG_NS, "svg")
        icon.setAttribute("viewBox", "0 0 24 12")
        icon.setAttribute("aria-hidden", "true")
        const path = document.createElementNS(SVG_NS, "path")
        path.setAttribute("d", "M6 2h12l-4.5 4v3l-3 1V6z")
        path.setAttribute("fill", "none")
        path.setAttribute("stroke", "currentColor")
        icon.append(path)
        isolate.append(icon)
        item.append(highlight, isolate)
        items.push(item)
        this.legendButtons.set(definition.id, [highlight, isolate])
      }
      if (dashed) {
        const optional = node("span", "legend-item muted", `Optional ${dashed}`)
        optional.prepend(sample("currentColor", 1.5, OPTIONAL_LINK_DASH))
        items.push(optional)
      }
      this.legend.replaceChildren(...items)
    }
    for (const [id, [highlight, isolate]] of this.legendButtons) {
      highlight.setAttribute("aria-pressed", String(this.editor.highlightedInterface === id))
      isolate.setAttribute("aria-pressed", String(this.editor.filteredInterface === id))
    }
  }

  render(): void {
    const editor = this.editor
    const canChoose = this.transport.mode !== "embedded" && !this.preview
    const hasDocument = this.transport.mode === "embedded" || editor.ref !== undefined
    this.shell.classList.toggle("preview", this.preview)
    this.shell.classList.toggle("readonly", editor.readOnly)
    this.shell.classList.toggle("inspector-open", hasDocument && this.inspectorOpen)
    this.inspectorToggle.setAttribute("aria-expanded", String(this.inspectorOpen))
    this.inspectorToggle.hidden = !hasDocument || this.preview
    this.traceToggle.hidden = !hasDocument
    this.traceToggle.setAttribute("aria-pressed", String(editor.traceOnHover))
    this.diagramMenu.hidden = !canChoose
    this.documentTitle.hidden = canChoose || !hasDocument
    this.documentTitle.textContent = editor.diagram.title
    this.switcher.disabled = this.launchPending || editor.locked
    this.switcher.textContent = editor.ref ? `${editor.diagram.title} ▾` : "Diagrams ▾"
    this.createForm.hidden = !this.allowCreate
    this.editorControls.hidden = editor.readOnly
    this.undo.disabled = !editor.editable || !editor.canUndo
    this.redo.disabled = !editor.editable || !editor.canRedo
    this.exportMenu.hidden = !hasDocument || this.transport.mode === "embedded" || this.preview
    const exportButton = this.exportMenu.firstElementChild as HTMLButtonElement
    exportButton.disabled = editor.locked
    this.searchButton.disabled = !hasDocument
    this.rail.inert = editor.locked
    for (const [tool, control] of this.toolButtons) control.setAttribute("aria-pressed", String(editor.tool === tool))
    this.grid.setAttribute("aria-pressed", String(editor.snapToGrid))

    let state = "saved"
    let status = "Saved"
    if (editor.conflict) {
      state = "conflict"
      status = "Conflict — Reload / Save As"
    } else if (editor.error) {
      state = "failed"
      status = "Save failed — Retry"
    } else if (editor.isSaving) {
      state = "saving"
      status = "Saving…"
    } else if (editor.dirty) {
      state = "unsaved"
      status = "Unsaved"
    }
    this.status.hidden = editor.readOnly || !hasDocument
    this.status.dataset.state = state
    this.status.textContent = status
    this.status.title = editor.conflict?.message ?? editor.error ?? status
    this.status.setAttribute("aria-label", status)
    this.status.setAttribute("aria-disabled", String(state === "saved" || state === "saving"))
    const diagram = editor.diagram
    this.empty.hidden = hasDocument && (diagram.blocks.length + diagram.notes.length + diagram.groups.length > 0)
    if (!hasDocument) this.empty.textContent = this.launchPending ? "Opening Wirebox…" : "Choose a diagram to open."
    else this.empty.textContent = editor.readOnly ? "This diagram is empty." : "Choose Block, Group, or Note to start drawing."
    this.renderLegend()
    if (!this.searchPopover.hidden && this.searchDiagram !== diagram) this.updateSearch()
  }

  report(message: string, result?: ExportResult): void {
    window.clearTimeout(this.toastTimer)
    this.toast.replaceChildren(node("span", "", message))
    if (result && this.transport.mode === "http") {
      const link = node("a", "", `Download ${result.fileName}`)
      link.href = `/exports/${encodeURIComponent(result.fileName)}`
      link.download = result.fileName
      this.toast.append(node("br"), link)
    }
    this.toast.append(" ", button("×", () => { this.toast.hidden = true }, "Dismiss notification"))
    this.toast.hidden = false
    if (!result) this.toastTimer = window.setTimeout(() => { this.toast.hidden = true }, 6500)
  }

  private openStatus(): void {
    if (this.editor.conflict) this.resolveConflict()
    else if (this.editor.dirty) void this.editor.flush(true)
  }

  resolveConflict(): void {
    const title = node("h2", "", "File changed externally")
    const description = node("p", "", "Reload the on-disk revision or keep your edits in a new managed diagram.")
    const form = node("form")
    const path = textInput("copy.wirebox.json", 1011)
    const base = this.editor.ref?.path.split(/[\\/]/).at(-1)?.replace(/\.wirebox\.json$/i, "") ?? "diagram"
    path.value = `${base}-copy.wirebox.json`
    const save = node("button", "", "Save in workspace")
    const saveRow = node("div", "button-row")
    saveRow.append(save)
    if (this.transport.mode === "browser" && this.transport instanceof BrowserSandboxTransport) {
      const browserTransport = this.transport
      const downloadCopy = button("Download .wirebox.json", () => {
        const name = browserTransport.downloadJson(documentFileName(path.value || `${base}-copy`), this.editor.diagram)
        this.report(`Downloaded ${name}`)
      })
      saveRow.append(downloadCopy)
    } else if (this.transport.mode !== "embedded") {
      const transport = this.transport
      const saveFolder = button("Save in folder…", () => {
        saveFolder.disabled = true
        save.disabled = true
        void transport.browse("save", documentFileName(path.value || `${base}-copy`), this.currentDirectory())
          .then(async picked => {
            if (picked.cancelled || !picked.ref) return
            const saved = await this.actions.saveAs(picked.ref)
            if (saved) this.dialog.close()
          })
          .catch(error => this.report(error instanceof Error ? error.message : String(error)))
          .finally(() => {
            saveFolder.disabled = false
            save.disabled = false
          })
      })
      saveRow.append(saveFolder)
    }
    form.append(label("New file name", path), saveRow)
    form.addEventListener("submit", event => {
      event.preventDefault()
      const name = documentFileName(path.value)
      if (!name) return
      save.disabled = true
      void this.actions.saveAs({ root: "data", path: name }).then(saved => { if (saved) this.dialog.close() })
        .finally(() => { save.disabled = false })
    })
    const competing = node("pre", "inspector-payload")
    competing.hidden = true
    const reload = button("Reload file", () => {
      reload.disabled = true
      void this.actions.reload().then(loaded => { if (loaded) this.dialog.close() })
        .finally(() => { reload.disabled = false })
    })
    const inspect = button("Inspect on-disk version", () => {
      inspect.disabled = true
      void this.actions.inspectConflict().then(diagram => {
        competing.textContent = JSON.stringify(diagram, null, 2)
        competing.hidden = false
      }).catch(error => this.report(error instanceof Error ? error.message : String(error)))
        .finally(() => { inspect.disabled = false })
    })
    this.showDialog(title, description, form, reload, inspect, competing, button("Cancel", () => this.dialog.close()))
  }

  chooseInterface(): void {
    const title = node("h2", "", "Choose an interface")
    const select = node("select")
    const form = node("form")
    for (const definition of this.editor.diagram.interfaces) {
      const option = node("option", "", definition.name)
      option.value = definition.id
      select.append(option)
    }
    const close = button("Cancel", () => this.dialog.close())
    this.dialog.addEventListener("close", () => {
      if (this.editor.pendingLink) {
        this.editor.pendingLink = undefined
        this.editor.notify()
      }
    }, { once: true })
    if (!select.options.length) {
      this.showDialog(title, node("p", "", "Add an interface in Diagram & Interfaces before connecting the ports."), close)
      return
    }
    form.append(label("Interface", select), node("button", "", "Create link"))
    form.addEventListener("submit", event => {
      event.preventDefault()
      this.editor.lastInterface = select.value
      this.editor.finishLink(select.value)
      this.dialog.close()
    })
    this.showDialog(title, form, close)
  }

  private showDialog(...content: HTMLElement[]): void {
    this.dialog.replaceChildren(...content)
    if (!this.dialog.open) this.dialog.showModal()
  }

  get hasDialog(): boolean { return this.dialog.open }
}
