import { readFile } from "node:fs/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { resolveAppHtmlPath } from "../export/html.ts"
import { APP_RESOURCE_MIME, APP_RESOURCE_URI, APP_VERSION } from "../shared/protocol.ts"
import { runTool, TOOL_INPUTS, TOOL_RESULT_BUDGET, toToolFailure } from "./tools.ts"
import type { ToolContext, ToolName } from "./tools.ts"

const RESOURCE = {
  uri: APP_RESOURCE_URI,
  name: "Wirebox",
  description: "Architecture diagram editor and viewer",
  mimeType: APP_RESOURCE_MIME,
  _meta: { ui: { prefersBorder: false } },
}

const UI_RESOURCE = { ui: { resourceUri: APP_RESOURCE_URI } }
const APP_ONLY = { ui: { visibility: ["app"] } }
const TOOL_DESCRIPTIONS: Record<ToolName, Pick<Tool, "description" | "_meta">> = {
  open: {
    description: "Open the Wirebox editor workspace or select a diagram by reference.",
    _meta: {
      ...UI_RESOURCE,
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Wirebox", hideFloatingComposer: true },
          { type: "global", title: "Wirebox" },
        ],
      },
    },
  },
  preview: { description: "View a diagram inline, optionally focused on an entity.", _meta: UI_RESOURCE },
  list: { description: "List diagrams in a storage root, with a cursor for the next page." },
  read: { description: "Read canonical diagram JSON in chunks. Reuse the returned revision and offset." },
  inspect: { description: "Inspect an entity and any adjacent links." },
  search: { description: "Search diagram text, including message payloads and notes." },
  diagnose: { description: "Audit diagram geometry for link crossings, port-order inversions, label overlaps, group-header hits, and truncated block titles." },
  create: { description: "Create a diagram from a title or a complete document, with optional automatic layout." },
  edit: { description: "Apply an ordered batch of changes to one document revision." },
  layout: { description: "Arrange blocks and/or reorder block ports by target barycenter to minimize crossings (set portsOnly: true to keep block positions)." },
  export: { description: "Export a saved diagram revision to PDF, SVG, or standalone HTML." },
  app_load: { description: "Load a complete document into the app.", _meta: APP_ONLY },
  app_save: { description: "Save a complete document from the app.", _meta: APP_ONLY },
  app_browse: { description: "Open a native OS file dialog to pick a .wirebox.json file.", _meta: APP_ONLY },
}

export async function startMcp(context: ToolContext): Promise<void> {
  const server = new Server({ name: "wirebox", version: APP_VERSION }, {
    capabilities: { tools: {}, resources: {} },
  })
  server.onerror = error => console.error(`Wirebox MCP: ${error.message}`)

  const tools: Tool[] = (Object.keys(TOOL_INPUTS) as ToolName[]).map(name => ({
    name,
    ...TOOL_DESCRIPTIONS[name],
    // The create union describes object branches and needs the SDK's required root type.
    inputSchema: { ...z.toJSONSchema(TOOL_INPUTS[name], { io: "input" }), type: "object" } as Tool["inputSchema"],
  }))
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [RESOURCE] }))
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
    if (params.uri !== APP_RESOURCE_URI) throw new McpError(ErrorCode.InvalidParams, `Unknown resource '${params.uri}'.`)
    try {
      const text = await readFile(resolveAppHtmlPath(), "utf8")
      return { contents: [{ uri: RESOURCE.uri, mimeType: RESOURCE.mimeType, _meta: RESOURCE._meta, text }] }
    } catch (error) {
      throw new McpError(ErrorCode.InternalError, `Could not load the Wirebox application. ${toToolFailure(error).message}`)
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async ({ params }): Promise<CallToolResult> => {
    if (!Object.hasOwn(TOOL_INPUTS, params.name)) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool '${params.name}'.`)
    }
    try {
      const result = await runTool(context, params.name as ToolName, params.arguments ?? {})
      const text = result.detail ? `${result.summary}\n\n${result.detail}` : result.summary
      const envelope: CallToolResult = { content: [{ type: "text", text }], structuredContent: { ...result.data } }
      // The app RPC carries a full document independently of model-visible trajectory results.
      if (result.name === "app_load" || Buffer.byteLength(JSON.stringify(envelope)) <= TOOL_RESULT_BUDGET) return envelope
      envelope.content = [{ type: "text", text: result.summary }]
      if (Buffer.byteLength(JSON.stringify(envelope)) <= TOOL_RESULT_BUDGET) return envelope

      if (result.name === "export") {
        const warnings = result.data.warnings.slice(0, 50).map(warning => warning.slice(0, 1024))
        warnings.push("Additional warning details exceed the tool result size budget.")
        envelope.structuredContent = { ...result.data, warnings }
        return envelope
      }
      throw new McpError(ErrorCode.InternalError, "The tool result exceeds the Wirebox result size budget.")
    } catch (error) {
      if (error instanceof McpError) throw error
      const failure = toToolFailure(error)
      const envelope: CallToolResult = {
        isError: true,
        content: [{ type: "text", text: failure.message }],
        structuredContent: { ...failure },
      }
      if (Buffer.byteLength(JSON.stringify(envelope)) <= TOOL_RESULT_BUDGET) return envelope
      const message = `${failure.message.slice(0, 1024)} Additional error details exceed the tool result size budget.`
      const issues = failure.issues?.slice(0, 50).map(issue => ({
        path: issue.path.slice(0, 256), message: issue.message.slice(0, 1024),
      }))
      envelope.content = [{ type: "text", text: message }]
      envelope.structuredContent = { ...failure, message, issues }
      return envelope
    }
  })

  await server.connect(new StdioServerTransport())
}
