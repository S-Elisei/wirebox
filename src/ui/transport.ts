import { optimizePortOrder } from "../core/diagnose.ts"
import { layoutDiagram } from "../core/layout.ts"
import { createEmptyDiagram, parseDiagram } from "../core/model.ts"
import { canonicalizeDiagram, serializeDiagram } from "../core/serialize.ts"
import { renderSvg } from "../export/svg.ts"
import type {
  ApiResponse,
  BootstrapDescriptor,
  BrowseResult,
  CreateInput,
  Diagram,
  DocumentSummary,
  ExportFormat,
  ExportOptions,
  ExportResult,
  LayoutDirection,
  LoadedDocument,
  Ref,
  Revision,
  SavedDocument,
  ToolFailure,
  Workspace,
} from "../shared/protocol.ts"

export interface EditableTransport {
  readonly mode: "mcp" | "http" | "browser"
  list(root?: string, cursor?: string): Promise<Workspace>
  load(ref: Ref): Promise<LoadedDocument>
  create(input: CreateInput): Promise<DocumentSummary>
  save(ref: Ref, expectedRevision: Revision, diagram: Diagram): Promise<SavedDocument>
  layout(ref: Ref, expectedRevision: Revision, direction: LayoutDirection, clearWaypoints: boolean): Promise<DocumentSummary>
  export(ref: Ref, expectedRevision: Revision, format: ExportFormat, options: ExportOptions, overwrite: boolean): Promise<ExportResult>
  browse(kind: "open" | "save", defaultName?: string, initialDir?: string): Promise<BrowseResult>
}

export type Transport = EditableTransport | EmbeddedReadOnlyTransport

export class ToolError extends Error {
  readonly code: ToolFailure["code"]
  readonly currentRevision: ToolFailure["currentRevision"]
  readonly issues: ToolFailure["issues"]

  constructor(failure: ToolFailure) {
    super(failure.message)
    this.name = "ToolError"
    this.code = failure.code
    this.currentRevision = failure.currentRevision
    this.issues = failure.issues
  }
}

export function readBootstrap(): BootstrapDescriptor {
  const script = document.querySelector<HTMLScriptElement>("#wirebox-data")!
  return JSON.parse(script.textContent!) as BootstrapDescriptor
}

export class HttpTransport implements EditableTransport {
  readonly mode = "http"

  constructor(private readonly token: string) {}

  private async request<T>(endpoint: string, body: object): Promise<T> {
    const response = await fetch(`/api/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Wirebox-Token": this.token },
      body: JSON.stringify(body),
    })
    let result: ApiResponse<T>
    try {
      result = await response.json() as ApiResponse<T>
      if (typeof result?.ok !== "boolean") throw new TypeError("Missing API response status.")
    } catch {
      throw new ToolError({ code: "IO_ERROR", message: `Invalid response from /api/${endpoint} (HTTP ${response.status}).` })
    }
    if (!result.ok) throw new ToolError(result.error)
    return result.data
  }

  list(root?: string, cursor?: string): Promise<Workspace> {
    return this.request("list", { root, cursor })
  }

  load(ref: Ref): Promise<LoadedDocument> {
    return this.request("load", { ref })
  }

  create(input: CreateInput): Promise<DocumentSummary> {
    return this.request("create", input)
  }

  save(ref: Ref, expectedRevision: Revision, diagram: Diagram): Promise<SavedDocument> {
    return this.request("save", { ref, expectedRevision, diagram })
  }

  layout(ref: Ref, expectedRevision: Revision, direction: LayoutDirection, clearWaypoints: boolean): Promise<DocumentSummary> {
    return this.request("layout", { ref, expectedRevision, direction, clearWaypoints })
  }

  export(ref: Ref, expectedRevision: Revision, format: ExportFormat, options: ExportOptions, overwrite: boolean): Promise<ExportResult> {
    return this.request("export", { ref, expectedRevision, format, options, overwrite })
  }

  browse(kind: "open" | "save", defaultName?: string, initialDir?: string): Promise<BrowseResult> {
    const body: Record<string, string> = { kind }
    if (defaultName !== undefined) body.defaultName = defaultName
    if (initialDir !== undefined) body.initialDir = initialDir
    return this.request("browse", body)
  }
}

export class EmbeddedReadOnlyTransport {
  readonly mode = "embedded"

  constructor(readonly diagram: Diagram) {}
}

const SANDBOX_STORAGE_KEY = "wirebox:sandbox:v1"
const DEMO_PATH = "demo.wirebox.json"

function pseudoRevision(text: string): Revision {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b)
  }
  const part = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
  return part.repeat(4)
}

function downloadBlob(fileName: string, content: string, mime: string): number {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = fileName
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return blob.size
}

export class BrowserSandboxTransport implements EditableTransport {
  readonly mode = "browser"
  private readonly defaultDemo: Diagram
  private docs = new Map<string, Diagram>()

  constructor(demoDiagram: Diagram) {
    this.defaultDemo = canonicalizeDiagram(demoDiagram)
    this.hydrate()
  }

  private readStoredDocs(): Map<string, Diagram> {
    const stored = new Map<string, Diagram>()
    try {
      const raw = window.localStorage.getItem(SANDBOX_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        for (const [path, value] of Object.entries(parsed)) {
          const check = parseDiagram(value)
          if (check.ok) stored.set(path, canonicalizeDiagram(check.diagram))
        }
      }
    } catch {
      // Fall back to in-memory docs if localStorage cannot be read.
      for (const [path, diagram] of this.docs) stored.set(path, diagram)
    }
    if (!stored.has(DEMO_PATH)) stored.set(DEMO_PATH, this.defaultDemo)
    return stored
  }

  private hydrate(): void {
    this.docs = this.readStoredDocs()
  }

  private writeDoc(path: string, diagram: Diagram, expectedRevision?: Revision): Revision {
    const latest = this.readStoredDocs()
    if (expectedRevision !== undefined) {
      const existing = latest.get(path)
      if (existing) {
        const currentRevision = pseudoRevision(serializeDiagram(existing))
        if (currentRevision !== expectedRevision) {
          throw new ToolError({
            code: "REVISION_CONFLICT",
            message: "Diagram was modified in another browser tab.",
            currentRevision,
          })
        }
      }
    }
    latest.set(path, diagram)
    const obj: Record<string, Diagram> = {}
    for (const [key, value] of latest) obj[key] = value
    try {
      window.localStorage.setItem(SANDBOX_STORAGE_KEY, JSON.stringify(obj))
    } catch (error) {
      throw new ToolError({
        code: "IO_ERROR",
        message: error instanceof Error ? `Browser storage failed: ${error.message}` : "Browser storage quota exceeded.",
      })
    }
    this.docs = latest
    return pseudoRevision(serializeDiagram(diagram))
  }

  private summaryOf(path: string, diagram: Diagram): DocumentSummary {
    const text = serializeDiagram(diagram)
    return {
      ref: { root: "data", path },
      revision: pseudoRevision(text),
      title: diagram.title,
      blocks: diagram.blocks.length,
      links: diagram.links.length,
    }
  }

  resetDemo(): LoadedDocument {
    const revision = this.writeDoc(DEMO_PATH, this.defaultDemo)
    return { ref: { root: "data", path: DEMO_PATH }, revision, diagram: this.defaultDemo }
  }

  downloadJson(path: string, diagram: Diagram): string {
    const fileName = path.endsWith(".wirebox.json") ? path : `${path}.wirebox.json`
    downloadBlob(fileName, serializeDiagram(diagram), "application/json;charset=utf-8")
    return fileName
  }

  async list(): Promise<Workspace> {
    this.hydrate()
    const documents = [...this.docs.entries()]
      .sort(([a], [b]) => (a === DEMO_PATH ? -1 : b === DEMO_PATH ? 1 : a.localeCompare(b)))
      .map(([path, diagram]) => this.summaryOf(path, diagram))
    return { view: "editor", documents }
  }

  async load(ref: Ref): Promise<LoadedDocument> {
    this.hydrate()
    const diagram = this.docs.get(ref.path)
    if (!diagram) throw new ToolError({ code: "NOT_FOUND", message: `Diagram '${ref.path}' was not found in browser storage.` })
    const text = serializeDiagram(diagram)
    return { ref, revision: pseudoRevision(text), diagram }
  }

  async create(input: CreateInput): Promise<DocumentSummary> {
    const latest = this.readStoredDocs()
    if (latest.has(input.ref.path)) {
      throw new ToolError({ code: "ALREADY_EXISTS", message: `Diagram '${input.ref.path}' already exists.` })
    }
    const diagram = canonicalizeDiagram("diagram" in input ? input.diagram : createEmptyDiagram(input.title))
    this.writeDoc(input.ref.path, diagram)
    return this.summaryOf(input.ref.path, diagram)
  }

  async save(ref: Ref, expectedRevision: Revision, diagram: Diagram): Promise<SavedDocument> {
    const canonical = canonicalizeDiagram(diagram)
    const revision = this.writeDoc(ref.path, canonical, expectedRevision)
    return { ref, revision }
  }

  async layout(ref: Ref, expectedRevision: Revision, direction: LayoutDirection, clearWaypoints: boolean): Promise<DocumentSummary> {
    this.hydrate()
    const current = this.docs.get(ref.path)
    if (!current) throw new ToolError({ code: "NOT_FOUND", message: `Diagram '${ref.path}' was not found.` })
    const laidOut = layoutDiagram(current, { direction, clearWaypoints })
    if (!laidOut.ok) throw new ToolError({ code: laidOut.code, message: laidOut.message })
    const next = canonicalizeDiagram(optimizePortOrder(laidOut.diagram).diagram)
    this.writeDoc(ref.path, next, expectedRevision)
    return this.summaryOf(ref.path, next)
  }

  async export(ref: Ref, expectedRevision: Revision, format: ExportFormat, options: ExportOptions): Promise<ExportResult> {
    this.hydrate()
    const diagram = this.docs.get(ref.path)
    if (!diagram) throw new ToolError({ code: "NOT_FOUND", message: `Diagram '${ref.path}' was not found.` })
    const currentRevision = pseudoRevision(serializeDiagram(diagram))
    if (currentRevision !== expectedRevision) {
      throw new ToolError({
        code: "REVISION_CONFLICT",
        message: "Diagram was modified in another browser tab.",
        currentRevision,
      })
    }
    const base = ref.path.replace(/\.wirebox\.json$/i, "") || "diagram"
    if (format === "svg") {
      const { svg, warnings } = renderSvg(diagram, options)
      const fileName = `${base}.svg`
      const bytes = downloadBlob(fileName, svg, "image/svg+xml;charset=utf-8")
      return { path: fileName, fileName, format, bytes, warnings }
    }
    if (format === "html") {
      const clone = document.documentElement.cloneNode(true) as HTMLElement
      const dataTag = clone.querySelector("#wirebox-data")
      if (dataTag) dataTag.textContent = JSON.stringify({ mode: "embedded", diagram }).replaceAll("<", "\\u003c")
      const app = clone.querySelector("#app")
      if (app) app.innerHTML = ""
      const html = `<!doctype html>\n${clone.outerHTML}`
      const fileName = `${base}.html`
      const bytes = downloadBlob(fileName, html, "text/html;charset=utf-8")
      return { path: fileName, fileName, format, bytes, warnings: [] }
    }
    throw new ToolError({ code: "EXPORT_FAILED", message: "Multi-page PDF export runs in the local Wirebox CLI or MCP server." })
  }

  browse(kind: "open" | "save", defaultName?: string): Promise<BrowseResult> {
    if (kind === "save") {
      const fileName = defaultName || DEMO_PATH
      return Promise.resolve({ cancelled: false, ref: { root: "data", path: fileName } })
    }
    return new Promise<BrowseResult>((resolve, reject) => {
      const input = document.createElement("input")
      input.type = "file"
      input.accept = ".json,.wirebox.json"
      let settled = false
      const finish = (result: BrowseResult) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      input.addEventListener("change", () => {
        const file = input.files?.[0]
        if (!file) {
          finish({ cancelled: true })
          return
        }
        void file.text().then(text => {
          const parsed = parseDiagram(JSON.parse(text))
          if (!parsed.ok) {
            settled = true
            reject(new ToolError({ code: "INVALID_DOCUMENT", message: "Selected file is not a valid Wirebox diagram.", issues: parsed.issues }))
            return
          }
          const latest = this.readStoredDocs()
          const baseStem = file.name.replace(/\.wirebox\.json$/i, "").replace(/\.json$/i, "") || "imported"
          let name = `${baseStem}.wirebox.json`
          let suffix = 2
          while (latest.has(name)) {
            name = `${baseStem}-${suffix++}.wirebox.json`
          }
          this.writeDoc(name, canonicalizeDiagram(parsed.diagram))
          finish({ cancelled: false, ref: { root: "data", path: name } })
        }).catch(error => {
          settled = true
          reject(error instanceof ToolError ? error : new ToolError({ code: "INVALID_DOCUMENT", message: "Could not parse the selected JSON file." }))
        })
      })
      input.addEventListener("cancel", () => finish({ cancelled: true }))
      input.click()
    })
  }
}
