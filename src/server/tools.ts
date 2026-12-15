import { link, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { z } from "zod"
import { diagnoseDiagram, formatDiagnosticsDetail, formatDiagnosticsOneLine, optimizePortOrder } from "../core/diagnose.ts"
import { layoutDiagram } from "../core/layout.ts"
import { applyChanges, createEmptyDiagram, getConnectedLinksForBlock, validateDiagram } from "../core/model.ts"
import { buildScene } from "../core/scene.ts"
import { searchDiagram } from "../core/search.ts"
import { serializeDiagram } from "../core/serialize.ts"
import { renderStandaloneHtml, resolveAppHtmlPath } from "../export/html.ts"
import { exportPdfToFile, FontUnavailableError } from "../export/pdf.ts"
import { renderSvg } from "../export/svg.ts"
import {
  AppBrowseInputSchema, AppLoadInputSchema, AppSaveInputSchema, CreateInputSchema, DiagnoseInputSchema, EditInputSchema,
  ExportInputSchema, InspectInputSchema, LayoutInputSchema, ListInputSchema, OpenInputSchema, PreviewInputSchema,
  ReadInputSchema, SearchInputSchema,
} from "../shared/protocol.ts"
import type {
  BrowseResult, DiagnoseResult, DocumentChunk, DocumentSummary, Entity, ExportFormat, ExportOptions, ExportResult,
  InspectResult, LayoutDirection, LoadedDocument, PreviewPayload, Revision, SavedDocument, SearchResult, ToolFailure,
  Workspace,
} from "../shared/protocol.ts"
import { browseDiagramFile } from "./browse.ts"
import { DocumentError } from "./documents.ts"
import type { DocumentStore } from "./documents.ts"

export const TOOL_INPUTS = {
  open: OpenInputSchema,
  preview: PreviewInputSchema,
  list: ListInputSchema,
  read: ReadInputSchema,
  inspect: InspectInputSchema,
  search: SearchInputSchema,
  diagnose: DiagnoseInputSchema,
  create: CreateInputSchema,
  edit: EditInputSchema,
  layout: LayoutInputSchema,
  export: ExportInputSchema,
  app_load: AppLoadInputSchema,
  app_save: AppSaveInputSchema,
  app_browse: AppBrowseInputSchema,
}

export type ToolName = keyof typeof TOOL_INPUTS
export const TOOL_RESULT_BUDGET = 800 * 1024

export interface ToolContext {
  store: DocumentStore
  fonts?: { fontDir?: string; fallbackFontDir?: string }
}

type ToolOutputs = {
  open: Workspace
  preview: PreviewPayload
  list: Workspace
  read: DocumentChunk
  inspect: InspectResult
  search: SearchResult
  diagnose: DiagnoseResult
  create: DocumentSummary
  edit: DocumentSummary
  layout: DocumentSummary
  export: ExportResult
  app_load: LoadedDocument
  app_save: SavedDocument
  app_browse: BrowseResult
}

type ToolSuccess = {
  [Name in ToolName]: { name: Name; data: ToolOutputs[Name]; summary: string; detail?: string }
}[ToolName]

export function toToolFailure(error: unknown): ToolFailure {
  if (error instanceof DocumentError) return error.failure
  return { code: "IO_ERROR", message: error instanceof Error ? error.message : String(error) }
}

function parseInput<Schema extends z.ZodType>(schema: Schema, raw: unknown): z.output<Schema> {
  const parsed = z.safeParse(schema, raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }))
    throw new DocumentError({ code: "INVALID_CHANGE", message: "Invalid tool arguments.", issues })
  }
  return parsed.data
}

function summarize(document: LoadedDocument): DocumentSummary {
  const { ref, revision, diagram } = document
  return { ref, revision, title: diagram.title, blocks: diagram.blocks.length, links: diagram.links.length }
}

function requireRevision(document: LoadedDocument, expected: Revision): void {
  if (document.revision !== expected) {
    throw new DocumentError({
      code: "REVISION_CONFLICT",
      message: "The document revision has changed. Load the current revision and try again.",
      currentRevision: document.revision,
    })
  }
}

function insideSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

function compactEntity(entity: Entity): Entity {
  switch (entity.kind) {
    case "block": {
      const { id, x, y, w, h, title, borderStyle, tone } = entity.value
      return { kind: "block", value: { id, x, y, w, h, title, borderStyle, tone, ports: { top: [], right: [], bottom: [], left: [] } } }
    }
    case "link": {
      const { id, from, to, interfaceId, direction, lineStyle, label } = entity.value
      return { kind: "link", value: { id, from, to, interfaceId, direction, lineStyle, label } }
    }
    case "note":
      return { kind: "note", value: { ...entity.value, text: "See the paged document read." } }
    case "interface":
      return { kind: "interface", value: { ...entity.value, dash: [] } }
    case "group":
      return { kind: "group", value: entity.value }
  }
}

export async function layoutDocument(
  store: DocumentStore,
  document: LoadedDocument,
  options: {
    direction?: LayoutDirection | undefined
    clearWaypoints?: boolean | undefined
    optimizePorts?: boolean | undefined
    portsOnly?: boolean | undefined
  },
): Promise<{ summary: DocumentSummary; diagram: LoadedDocument["diagram"]; geom: string }> {
  let nextDiagram = document.diagram
  if (options.portsOnly !== true) {
    const layoutOptions: Parameters<typeof layoutDiagram>[1] = {}
    if (options.direction !== undefined) layoutOptions.direction = options.direction
    if (options.clearWaypoints !== undefined) layoutOptions.clearWaypoints = options.clearWaypoints
    const result = layoutDiagram(nextDiagram, layoutOptions)
    if (!result.ok) throw new DocumentError({ code: result.code, message: result.message })
    nextDiagram = result.diagram
  }
  if (options.portsOnly === true || options.optimizePorts !== false) {
    nextDiagram = optimizePortOrder(nextDiagram).diagram
  }
  const geom = formatDiagnosticsOneLine(diagnoseDiagram(nextDiagram).summary)
  const saved = await store.saveDocument(document.ref, document.revision, nextDiagram)
  return { summary: summarize({ ...saved, diagram: nextDiagram }), diagram: nextDiagram, geom }
}

export async function exportDocument(
  context: ToolContext,
  document: LoadedDocument,
  format: ExportFormat,
  options?: ExportOptions,
  overwrite = false,
  outPath?: string,
): Promise<ExportResult> {
  if (format !== "html" && options?.allowUnresolved !== true) {
    const scene = buildScene(document.diagram, { showInterfaceBadges: false, showContractCallouts: false })
    const unresolved = scene.issues.filter(issue => issue.kind === "blocked-route" || issue.kind === "waypoint-in-block")
    if (unresolved.length) {
      const issues = unresolved.map(({ entityId, kind }) => ({ path: `links.${entityId}`, message: kind }))
      throw new DocumentError({ code: "ROUTING_CONFLICT", message: "Resolve the listed routes or set allowUnresolved.", issues })
    }
  }

  let staging: string | undefined
  try {
    const path = outPath ?? await context.store.resolveExportPath(document.ref, format)
    const fileName = basename(path)
    staging = await mkdtemp(join(dirname(path), ".wirebox-export-"))
    const temporary = join(staging, `output.${format}`)
    let output: { bytes: number; pages?: number; warnings: string[] }
    if (format === "pdf") {
      output = await exportPdfToFile(document.diagram, temporary, { ...options, ...context.fonts })
    } else {
      let rendered: string
      let warnings: string[] = []
      if (format === "svg") {
        const result = renderSvg(document.diagram, options)
        rendered = result.svg
        warnings = result.warnings
      } else {
        const template = await readFile(resolveAppHtmlPath(), "utf8")
        rendered = renderStandaloneHtml(document.diagram, template)
      }
      await writeFile(temporary, rendered, { encoding: "utf8", flag: "wx" })
      output = { bytes: Buffer.byteLength(rendered), warnings }
    }

    if (overwrite) await rename(temporary, path)
    else await link(temporary, path)
    return { path, fileName, format, ...output }
  } catch (error) {
    if (error instanceof DocumentError) throw error
    if (error instanceof FontUnavailableError) {
      throw new DocumentError({ code: "FONT_UNAVAILABLE", message: error.message })
    }
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EEXIST") {
      throw new DocumentError({ code: "ALREADY_EXISTS", message: "Export already exists. Choose a different output or enable overwrite." })
    }
    throw new DocumentError({ code: "EXPORT_FAILED", message: toToolFailure(error).message })
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true })
  }
}

export async function runTool(context: ToolContext, name: ToolName, raw: unknown): Promise<ToolSuccess> {
  const { store } = context
  switch (name) {
    case "open": {
      const { ref } = parseInput(TOOL_INPUTS.open, raw)
      const data: Workspace = { view: "editor", ...await store.listDocuments() }
      let summary = `Opened Wirebox with ${data.documents.length} listed diagrams.`
      if (ref !== undefined) {
        data.active = summarize(await store.loadDocument(ref))
        summary = `Opened ${data.active.title}. ${data.active.blocks} blocks, ${data.active.links} links.`
      }
      return { name, data, summary }
    }
    case "preview": {
      const { ref, focusId } = parseInput(TOOL_INPUTS.preview, raw)
      const document = summarize(await store.loadDocument(ref))
      const data: PreviewPayload = { view: "preview", document }
      if (focusId !== undefined) data.focusId = focusId
      return { name, data, summary: `Previewed ${document.title}. ${document.blocks} blocks, ${document.links} links.` }
    }
    case "list": {
      const { root, cursor } = parseInput(TOOL_INPUTS.list, raw)
      const data = await store.listDocuments(root, cursor)
      const detail = data.documents.map(({ ref, title, revision }) => `${ref.root}/${ref.path}  ${title}  ${revision}`).join("\n")
      const summary = `Listed ${data.documents.length} diagrams in ${root ?? "data"}. Roots: ${store.listRoots().join(", ")}.`
      return { name, data, summary, detail }
    }
    case "read": {
      const { ref, offset = 0, revision } = parseInput(TOOL_INPUTS.read, raw)
      const document = await store.loadDocument(ref)
      if (offset > 0 && revision === undefined) {
        throw new DocumentError({ code: "INVALID_CHANGE", message: "Provide the original revision when reading a later chunk." })
      }
      if (revision !== undefined) requireRevision(document, revision)
      const text = serializeDiagram(document.diagram)
      if (offset > text.length || insideSurrogatePair(text, offset)) {
        throw new DocumentError({ code: "INVALID_CHANGE", message: "The offset must be a character boundary inside the canonical JSON or at its end." })
      }
      let end = Math.min(text.length, offset + 64 * 1024)
      if (insideSurrogatePair(text, end)) end--
      const chunk = text.slice(offset, end)
      const data: DocumentChunk = { ref: document.ref, revision: document.revision, offset, text: chunk }
      if (end < text.length) data.nextOffset = end
      const next = data.nextOffset === undefined ? "" : ` Next offset ${data.nextOffset}.`
      return { name, data, summary: `Read ${chunk.length} UTF-16 units at offset ${offset}, revision ${document.revision}.${next}`, detail: chunk }
    }
    case "inspect": {
      const { ref, kind, id } = parseInput(TOOL_INPUTS.inspect, raw)
      const { diagram, revision } = await store.loadDocument(ref)
      let entity: Entity | undefined
      const matchesId = (value: { id: string }) => value.id === id
      switch (kind) {
        case "block": {
          const value = diagram.blocks.find(matchesId)
          if (value) entity = { kind, value }
          break
        }
        case "group": {
          const value = diagram.groups.find(matchesId)
          if (value) entity = { kind, value }
          break
        }
        case "note": {
          const value = diagram.notes.find(matchesId)
          if (value) entity = { kind, value }
          break
        }
        case "link": {
          const value = diagram.links.find(matchesId)
          if (value) entity = { kind, value }
          break
        }
        case "interface": {
          const value = diagram.interfaces.find(matchesId)
          if (value) entity = { kind, value }
          break
        }
      }
      if (!entity) throw new DocumentError({ code: "NOT_FOUND", message: `No ${kind} has ID '${id}'.` })

      let adjacentLinkIds: string[] = []
      if (kind === "block") adjacentLinkIds = getConnectedLinksForBlock(diagram, id).map(item => item.id)
      if (kind === "interface") adjacentLinkIds = diagram.links.filter(item => item.interfaceId === id).map(item => item.id)
      const data: InspectResult = { revision, entity, adjacentLinkIds }
      const detail = JSON.stringify(data)
      const detailBytes = Buffer.byteLength(detail) + Buffer.byteLength(JSON.stringify(detail))
      if (detailBytes > TOOL_RESULT_BUDGET - 1024) {
        data.oversized = true
        data.entity = compactEntity(entity)
        data.adjacentLinkIds = adjacentLinkIds.slice(0, 50)
        return { name, data, summary: `The ${kind} '${id}' exceeds the inspection budget. Use read to retrieve the complete data from revision ${revision}.` }
      }
      return { name, data, summary: `Inspected ${kind} '${id}' at revision ${revision}.`, detail }
    }
    case "search": {
      const { ref, query, cursor } = parseInput(TOOL_INPUTS.search, raw)
      const { diagram, revision } = await store.loadDocument(ref)
      const offset = cursor === undefined ? 0 : Number(cursor)
      if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && String(offset) !== cursor)) {
        throw new DocumentError({ code: "INVALID_CHANGE", message: "Use the cursor returned by the previous search page." })
      }
      const { hits, total } = searchDiagram(diagram, query, { offset, limit: 50 })
      const data: SearchResult = { revision, hits }
      if (offset + hits.length < total) data.nextCursor = String(offset + hits.length)
      const detail = hits.map(hit => `${hit.kind} ${hit.id} · ${hit.field} · ${hit.excerpt}`).join("\n")
      return { name, data, summary: `Found ${total} matching fields. Returned ${hits.length}.`, detail }
    }
    case "diagnose": {
      const { ref, badges, callouts } = parseInput(TOOL_INPUTS.diagnose, raw)
      const { revision, diagram } = await store.loadDocument(ref)
      const diagnostics = diagnoseDiagram(diagram, {
        showInterfaceBadges: badges ?? false,
        showContractCallouts: callouts ?? true,
      })
      const data: DiagnoseResult = { revision, diagnostics }
      const summary = `Revision ${revision}. ${formatDiagnosticsOneLine(diagnostics.summary)}`
      const detail = formatDiagnosticsDetail(diagnostics)
      return { name, data, summary, detail }
    }
    case "create": {
      const input = parseInput(TOOL_INPUTS.create, raw)
      let diagram = "diagram" in input ? input.diagram : createEmptyDiagram(input.title)
      if ("diagram" in input) {
        const issues = validateDiagram(diagram)
        if (issues.length) throw new DocumentError({ code: "INVALID_DOCUMENT", message: "Invalid diagram.", issues })
        if (input.layout === true) {
          const options = input.direction === undefined ? {} : { direction: input.direction }
          const laidOut = layoutDiagram(diagram, options)
          if (!laidOut.ok) throw new DocumentError({ code: laidOut.code, message: laidOut.message })
          diagram = optimizePortOrder(laidOut.diagram).diagram
        }
      }
      const geom = formatDiagnosticsOneLine(diagnoseDiagram(diagram).summary)
      const saved = await store.createDocument(input.ref, diagram)
      const data = summarize({ ...saved, diagram })
      return { name, data, summary: `Created ${data.title}. Revision ${data.revision}. ${geom}` }
    }
    case "edit": {
      const { ref, expectedRevision, changes } = parseInput(TOOL_INPUTS.edit, raw)
      const document = await store.loadDocument(ref)
      requireRevision(document, expectedRevision)
      const updated = applyChanges(document.diagram, changes)
      if (!updated.ok) {
        throw new DocumentError({ code: "INVALID_CHANGE", message: "The changes produce an invalid diagram.", issues: updated.issues })
      }
      const geom = formatDiagnosticsOneLine(diagnoseDiagram(updated.diagram).summary)
      const saved = await store.saveDocument(document.ref, expectedRevision, updated.diagram)
      const data = summarize({ ...saved, diagram: updated.diagram })
      return { name, data, summary: `Saved ${data.title}. Revision ${data.revision}. ${geom}` }
    }
    case "layout": {
      const { ref, expectedRevision, direction, clearWaypoints, optimizePorts, portsOnly } = parseInput(TOOL_INPUTS.layout, raw)
      const document = await store.loadDocument(ref)
      requireRevision(document, expectedRevision)
      const { summary: data, geom } = await layoutDocument(store, document, { direction, clearWaypoints, optimizePorts, portsOnly })
      const verb = portsOnly ? "Optimized port order in" : "Laid out"
      return { name, data, summary: `${verb} ${data.title}. Revision ${data.revision}. ${geom}` }
    }
    case "export": {
      const { ref, expectedRevision, format, options, overwrite } = parseInput(TOOL_INPUTS.export, raw)
      const document = await store.loadDocument(ref)
      requireRevision(document, expectedRevision)
      const data = await exportDocument(context, document, format, options, overwrite)
      return { name, data, summary: `Exported ${data.path} (${data.bytes} bytes).` }
    }
    case "app_load": {
      const { ref } = parseInput(TOOL_INPUTS.app_load, raw)
      const data = await store.loadDocument(ref)
      return { name, data, summary: `Loaded ${data.diagram.title}.` }
    }
    case "app_save": {
      const { ref, expectedRevision, diagram } = parseInput(TOOL_INPUTS.app_save, raw)
      const data = await store.saveDocument(ref, expectedRevision, diagram)
      return { name, data, summary: `Saved ${diagram.title}. Revision ${data.revision}.` }
    }
    case "app_browse": {
      const { kind, defaultName, initialDir } = parseInput(TOOL_INPUTS.app_browse, raw)
      const data = await browseDiagramFile(kind, defaultName, initialDir)
      const summary = data.cancelled ? "File dialog cancelled." : `Selected ${data.ref!.path}.`
      return { name, data, summary }
    }
  }
}
