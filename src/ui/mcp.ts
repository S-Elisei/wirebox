import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps"
import type { McpUiHostContext, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps"
import { APP_VERSION } from "../shared/protocol.ts"
import type {
  BrowseResult,
  CreateInput,
  Diagram,
  DocumentSummary,
  ExportFormat,
  ExportOptions,
  ExportResult,
  LayoutDirection,
  LoadedDocument,
  PreviewPayload,
  Ref,
  Revision,
  SavedDocument,
  ToolFailure,
  Workspace,
} from "../shared/protocol.ts"
import { ToolError } from "./transport.ts"
import type { EditableTransport } from "./transport.ts"

type ToolResult = McpUiToolResultNotification["params"]

function applyHostContext(context?: McpUiHostContext): void {
  if (context?.theme) applyDocumentTheme(context.theme)
  const variables = context?.styles?.variables
  if (variables) applyHostStyleVariables(variables)
}

function readToolResult<T>(result: ToolResult, operation: string): T {
  const data = result.structuredContent
  if (result.isError) {
    const hasFailureFields = typeof data === "object" && data !== null && "code" in data && "message" in data
    const isToolFailure = hasFailureFields && typeof data.code === "string" && typeof data.message === "string"
    if (isToolFailure) throw new ToolError(data as ToolFailure)
    const message = result.content.find(block => block.type === "text")?.text
    throw new ToolError({ code: "IO_ERROR", message: message ?? `${operation} failed.` })
  }
  if (!data) {
    throw new ToolError({ code: "IO_ERROR", message: `${operation} returned no structured result.` })
  }
  return data as T
}

export class McpAppTransport implements EditableTransport {
  readonly mode = "mcp"
  private readonly app = new App({ name: "wirebox", version: APP_VERSION }, {})

  async connect(onLaunch: (payload: Workspace | PreviewPayload) => void, onError: (error: unknown) => void): Promise<void> {
    let connected = false
    let pendingResult: ToolResult | undefined

    const receiveResult = (result: ToolResult) => {
      try {
        const payload = readToolResult<Workspace | PreviewPayload>(result, "Wirebox launch")
        if (payload.view === "preview" && payload.document) onLaunch(payload)
        else if ((payload.view === "editor" || payload.view === undefined) && Array.isArray(payload.documents)) onLaunch(payload)
        else throw new ToolError({ code: "IO_ERROR", message: "Wirebox launch returned an invalid launch result." })
      } catch (error) {
        onError(error)
      }
    }

    this.app.ontoolinput = () => {}
    // Launch handlers can call server tools once the app is initialized.
    this.app.ontoolresult = result => {
      if (connected) receiveResult(result)
      else pendingResult = result
    }
    this.app.onhostcontextchanged = applyHostContext
    await this.app.connect()

    applyHostContext(this.app.getHostContext())
    connected = true
    if (pendingResult) receiveResult(pendingResult)
  }

  private async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const result = await this.app.callServerTool({ name, arguments: args })
    return readToolResult<T>(result, name)
  }

  list(root?: string, cursor?: string): Promise<Workspace> {
    return this.call("list", { root, cursor })
  }

  load(ref: Ref): Promise<LoadedDocument> {
    return this.call("app_load", { ref })
  }

  create(input: CreateInput): Promise<DocumentSummary> {
    return this.call("create", input)
  }

  save(ref: Ref, expectedRevision: Revision, diagram: Diagram): Promise<SavedDocument> {
    return this.call("app_save", { ref, expectedRevision, diagram })
  }

  layout(ref: Ref, expectedRevision: Revision, direction: LayoutDirection, clearWaypoints: boolean): Promise<DocumentSummary> {
    return this.call("layout", { ref, expectedRevision, direction, clearWaypoints })
  }

  export(ref: Ref, expectedRevision: Revision, format: ExportFormat, options: ExportOptions, overwrite: boolean): Promise<ExportResult> {
    return this.call("export", { ref, expectedRevision, format, options, overwrite })
  }

  browse(kind: "open" | "save", defaultName?: string, initialDir?: string): Promise<BrowseResult> {
    const args: Record<string, string> = { kind }
    if (defaultName !== undefined) args.defaultName = defaultName
    if (initialDir !== undefined) args.initialDir = initialDir
    return this.call("app_browse", args)
  }

  canUpdateModelContext(): boolean {
    return Boolean(this.app.getHostCapabilities()?.updateModelContext)
  }

  async sendSelectionToChat(label: string, text: string): Promise<void> {
    await this.app.updateModelContext({
      content: [{ type: "text", text, _meta: { "com.google.antigravity/ui": { label } } }],
    })
  }
}
