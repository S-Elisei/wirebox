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
  readonly mode: "mcp" | "http"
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
