import { z } from "zod"
import {
  ChangeSchema,
  DiagramSchema,
  EntityKindSchema,
  IdSchema,
} from "../core/model.ts"
import type { DiagramDiagnostics } from "../core/diagnose.ts"
import type { Diagram, Entity, EntityKind, Id, ValidationIssue } from "../core/model.ts"
import type { SearchHit } from "../core/search.ts"

declare const __WIREBOX_VERSION__: string | undefined

export const APP_VERSION: string =
  typeof __WIREBOX_VERSION__ === "string" ? __WIREBOX_VERSION__ : "1.0.0"

export const APP_RESOURCE_URI = "ui://wirebox/app.html"
export const APP_RESOURCE_MIME = "text/html;profile=mcp-app"

export const RevisionSchema = z.string().regex(/^[0-9a-f]{64}$/)
export type Revision = z.infer<typeof RevisionSchema>

export const RefSchema = z.strictObject({
  root: z.string().min(1).max(64),
  path: z.string().min(1).max(1024),
})
export type Ref = z.infer<typeof RefSchema>

export const ExportFormatSchema = z.enum(["pdf", "svg", "html"])
export type ExportFormat = z.infer<typeof ExportFormatSchema>

export const ExportOptionsSchema = z.strictObject({
  legend: z.boolean().optional(),
  callouts: z.boolean().optional(),
  badges: z.boolean().optional(),
  allowUnresolved: z.boolean().optional(),
  page: z.enum(["auto", "A4", "A3"]).optional(),
})
export type ExportOptions = z.infer<typeof ExportOptionsSchema>

export const LayoutDirectionSchema = z.enum(["left-right", "top-bottom"])
export type LayoutDirection = z.infer<typeof LayoutDirectionSchema>

export const CreateInputSchema = z.union([
  z.strictObject({
    ref: RefSchema,
    title: z.string().min(1).max(256).regex(/^[^\r\n]*$/),
  }),
  z.strictObject({
    ref: RefSchema,
    diagram: DiagramSchema,
    layout: z.boolean().optional(),
    direction: LayoutDirectionSchema.optional(),
  }),
])
export type CreateInput = z.infer<typeof CreateInputSchema>

export const OpenInputSchema = z.strictObject({
  ref: RefSchema.optional(),
})

export const PreviewInputSchema = z.strictObject({
  ref: RefSchema,
  focusId: IdSchema.optional(),
})

export const ListInputSchema = z.strictObject({
  root: z.string().min(1).max(64).optional(),
  cursor: z.string().max(1024).optional(),
})

export const ReadInputSchema = z.strictObject({
  ref: RefSchema,
  offset: z.number().int().min(0).optional(),
  revision: RevisionSchema.optional(),
})

export const InspectInputSchema = z.strictObject({
  ref: RefSchema,
  kind: EntityKindSchema,
  id: IdSchema,
})

export const SearchInputSchema = z.strictObject({
  ref: RefSchema,
  query: z.string().min(1).max(256),
  cursor: z.string().max(64).optional(),
})

export const EditInputSchema = z.strictObject({
  ref: RefSchema,
  expectedRevision: RevisionSchema,
  changes: z.array(ChangeSchema).min(1),
})

export const LayoutInputSchema = z.strictObject({
  ref: RefSchema,
  expectedRevision: RevisionSchema,
  direction: LayoutDirectionSchema.optional(),
  clearWaypoints: z.boolean().optional(),
  optimizePorts: z.boolean().optional(),
  portsOnly: z.boolean().optional(),
})

export const DiagnoseInputSchema = z.strictObject({
  ref: RefSchema,
  badges: z.boolean().optional(),
  callouts: z.boolean().optional(),
})

export const ExportInputSchema = z.strictObject({
  ref: RefSchema,
  expectedRevision: RevisionSchema,
  format: ExportFormatSchema,
  options: ExportOptionsSchema.optional(),
  overwrite: z.boolean().optional(),
})

export const AppLoadInputSchema = z.strictObject({
  ref: RefSchema,
})

export const AppSaveInputSchema = z.strictObject({
  ref: RefSchema,
  expectedRevision: RevisionSchema,
  diagram: DiagramSchema,
})

export const AppBrowseInputSchema = z.strictObject({
  kind: z.enum(["open", "save"]),
  defaultName: z.string().max(256).optional(),
  initialDir: z.string().max(1024).optional(),
})

export interface DocumentSummary {
  ref: Ref
  title: string
  revision: Revision
  blocks: number
  links: number
}

export interface Workspace {
  view?: "editor"
  documents: DocumentSummary[]
  nextCursor?: string
  active?: DocumentSummary
}

export interface PreviewPayload {
  view: "preview"
  document: DocumentSummary
  focusId?: Id
}

export interface LoadedDocument {
  ref: Ref
  revision: Revision
  diagram: Diagram
}

export interface SavedDocument {
  ref: Ref
  revision: Revision
}

export interface BrowseResult {
  cancelled: boolean
  ref?: Ref
}

export interface DocumentChunk {
  ref: Ref
  revision: Revision
  offset: number
  text: string
  nextOffset?: number
}

export interface InspectResult {
  revision: Revision
  entity: Entity
  adjacentLinkIds: Id[]
  oversized?: boolean
}

export interface SearchResult {
  revision: Revision
  hits: SearchHit[]
  nextCursor?: string
}

export interface DiagnoseResult {
  revision: Revision
  diagnostics: DiagramDiagnostics
}

export interface ExportResult {
  path: string
  fileName: string
  format: ExportFormat
  bytes: number
  pages?: number
  warnings: string[]
}

export type ToolErrorCode =
  | "INVALID_DOCUMENT"
  | "INVALID_CHANGE"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "REVISION_CONFLICT"
  | "FILE_BUSY"
  | "PATH_DENIED"
  | "ROUTING_CONFLICT"
  | "FONT_UNAVAILABLE"
  | "EXPORT_FAILED"
  | "IO_ERROR"

export interface ToolFailure {
  code: ToolErrorCode
  message: string
  issues?: ValidationIssue[]
  currentRevision?: Revision
}

export type BootstrapDescriptor =
  | { mode: "mcp" }
  | { mode: "http"; readOnly: boolean; token: string; projectRoot: boolean; initialRef?: Ref }
  | { mode: "embedded"; diagram: Diagram }
  | { mode: "browser"; diagram: Diagram }

export type ApiResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: ToolFailure }

export type { Diagram, Entity, EntityKind, Id, SearchHit, ValidationIssue }
