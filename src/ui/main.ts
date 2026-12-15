import { layoutDiagram } from "../core/layout.ts"
import { createEmptyDiagram } from "../core/model.ts"
import { canonicalizeDiagram } from "../core/serialize.ts"
import type { DocumentSummary, ExportFormat, ExportOptions, Id, LayoutDirection, LoadedDocument, PreviewPayload, Ref, Revision, SearchHit, Workspace } from "../shared/protocol.ts"
import { Canvas } from "./canvas.ts"
import { Editor, GRID, moveSelection, TOOLS } from "./editor.ts"
import type { Tool } from "./editor.ts"
import { Inspector } from "./inspector.ts"
import { McpAppTransport } from "./mcp.ts"
import { BrowserSandboxTransport, EmbeddedReadOnlyTransport, HttpTransport, readBootstrap, ToolError } from "./transport.ts"
import type { Transport } from "./transport.ts"
import { WorkspaceView } from "./workspace.ts"

const bootstrap = readBootstrap()
let transport: Transport
if (bootstrap.mode === "mcp") transport = new McpAppTransport()
else if (bootstrap.mode === "http") transport = new HttpTransport(bootstrap.token)
else if (bootstrap.mode === "browser") transport = new BrowserSandboxTransport(bootstrap.diagram)
else transport = new EmbeddedReadOnlyTransport(bootstrap.diagram)

const editableTransport = transport.mode === "embedded" ? undefined : transport
const hostReadOnly = bootstrap.mode === "http" && bootstrap.readOnly
const editor = new Editor(editableTransport)
let navigationGeneration = 0
let listGeneration = 0
let navigating = false
let operation: Promise<void> | undefined
let pendingNavigation: (() => Promise<boolean>) | undefined
let previewSurface = false
let lastPendingLink: Editor["pendingLink"]
let inspectorPinned = false

const workspace = new WorkspaceView(document.querySelector<HTMLElement>("#app")!, editor, transport, {
  open: ref => navigate(() => editableTransport!.load(ref)),
  list: cursor => listDocuments(cursor),
  create: (ref, title) => navigate(async () => {
    const created = await editableTransport!.create({ ref, title })
    workspace.rememberDocument(created)
    return { ref: created.ref, revision: created.revision, diagram: canonicalizeDiagram(createEmptyDiagram(created.title)) }
  }),
  export: exportDocument,
  reload: reloadConflict,
  saveAs: saveConflictAs,
  inspectConflict: async () => (await editableTransport!.load(editor.ref!)).diagram,
  fit: () => canvas.fit(),
  zoom: factor => canvas.zoom(factor),
  search: focusSearchHit,
  tool: setTool,
  inspector: () => {
    inspectorPinned = !workspace.isInspectorOpen
    if (inspectorPinned) editor.hovered = undefined
    workspace.setInspector(inspectorPinned)
    inspector.render()
  },
}, editableTransport !== undefined && !hostReadOnly, bootstrap.mode === "mcp" || (bootstrap.mode === "http" && bootstrap.projectRoot))

const canvas = new Canvas(workspace.drawing, editor, () => workspace.setZoom(canvas.view.zoom), inspectSelection)
const inspector = new Inspector(workspace.inspector, editor, {
  focus: id => focusEntity(id),
  layout: layoutDocument,
  canSend: () => transport instanceof McpAppTransport && transport.canUpdateModelContext(),
  send: async (label, text) => {
    await (transport as McpAppTransport).sendSelectionToChat(label, text)
  },
  report: message => workspace.report(message),
  reference: () => editor.ref ? `${editor.ref.root}/${editor.ref.path}` : "Embedded diagram",
  close: () => {
    inspectorPinned = false
    editor.hovered = undefined
    workspace.setInspector(false)
    canvas.svg.focus({ preventScroll: true })
  },
})

editor.onChange = () => {
  if (previewSurface && !editor.selection.size && !editor.searchHit) workspace.setInspector(false)
  else if (inspectorPinned && !workspace.isInspectorOpen) workspace.setInspector(true)
  workspace.render()
  inspector.render()
  canvas.invalidate()
  if (editor.pendingLink && lastPendingLink !== editor.pendingLink) workspace.chooseInterface()
  lastPendingLink = editor.pendingLink
}

function report(error: unknown): void {
  workspace.report(error instanceof Error ? error.message : String(error))
}

function inspectSelection(title = false): void {
  inspectorPinned = !previewSurface
  workspace.setInspector(true)
  inspector.render()
  if (title) inspector.focusTitle()
}

function focusEntity(id: Id): void {
  editor.select(id)
  inspectSelection()
  canvas.focus(id)
}

function focusSearchHit(hit: SearchHit): void {
  const filter = editor.filteredInterface
  editor.clearSelection()
  if (hit.kind === "interface") {
    editor.highlightedInterface = hit.id
    if (filter === hit.id) editor.filteredInterface = filter
  } else {
    editor.selection.add(hit.id)
    const link = editor.diagram.links.find(item => item.id === hit.id)
    if (hit.kind === "link" && link?.interfaceId === filter) editor.filteredInterface = filter
  }
  editor.searchHit = hit
  workspace.setInspector(true)
  editor.notify()
  inspectSelection()
  if (hit.kind !== "interface") canvas.focus(hit.id)
}

function setLocked(): void {
  editor.locked = navigating || operation !== undefined
  editor.notify()
}

function mount(document: LoadedDocument | undefined, preview = false, focusId?: Id): void {
  canvas.cancel()
  previewSurface = preview
  inspectorPinned = Boolean(document && !preview && matchMedia("(min-width: 1120px)").matches && !hostReadOnly)
  workspace.setSurface(preview, true)
  workspace.setInspector(inspectorPinned)
  editor.mount(document?.diagram ?? createEmptyDiagram("Untitled diagram"), !document || preview || hostReadOnly, document)
  canvas.fit()
  if (focusId && document) {
    const diagram = document.diagram
    const focusable = [diagram.blocks, diagram.links, diagram.groups, diagram.notes].some(items => items.some(item => item.id === focusId))
    if (focusable) focusEntity(focusId)
    else if (diagram.interfaces.some(item => item.id === focusId)) {
      editor.highlightedInterface = focusId
      editor.notify()
    }
  }
}

async function navigate(load: () => Promise<LoadedDocument | undefined>, preview = false, focusId?: Id, discard = false): Promise<boolean> {
  const generation = ++navigationGeneration
  listGeneration++
  canvas.cancel()
  navigating = true
  setLocked()
  try {
    if (operation) await operation
    if (generation !== navigationGeneration) return false
    const saved = discard || await editor.flush()
    if (generation !== navigationGeneration) return false
    if (!saved) {
      if (editor.conflict) {
        pendingNavigation = () => navigate(load, preview, focusId)
        workspace.resolveConflict()
      } else workspace.report("Retry saving the current diagram before opening another one.")
      return false
    }
    if (!discard) pendingNavigation = undefined
    const document = await load()
    if (generation !== navigationGeneration) return false
    mount(document, preview, focusId)
    return true
  } catch (error) {
    if (generation === navigationGeneration) {
      workspace.setSurface(previewSurface, true)
      report(error)
    }
    return false
  } finally {
    if (generation === navigationGeneration) {
      navigating = false
      setLocked()
    }
  }
}

async function listDocuments(cursor?: string): Promise<void> {
  const generation = ++listGeneration
  try {
    const payload = await editableTransport!.list("data", cursor)
    if (generation === listGeneration) workspace.setDocuments(payload.documents, payload.nextCursor, cursor !== undefined)
  } catch (error) {
    if (generation === listGeneration) report(error)
  }
}

async function attachLaunch(payload: Workspace | PreviewPayload): Promise<void> {
  if (payload.view === "preview") {
    await navigate(() => editableTransport!.load(payload.document.ref), true, payload.focusId)
  } else {
    workspace.setDocuments(payload.documents, payload.nextCursor)
    const active = payload.active?.ref ?? (!previewSurface ? editor.ref : undefined)
    await navigate(() => active ? editableTransport!.load(active) : Promise.resolve(undefined))
  }
}

async function withDocument(action: (ref: Ref, revision: Revision) => Promise<void>): Promise<void> {
  if (!editor.ref || editor.locked) return
  canvas.cancel()
  const task = Promise.resolve().then(async () => {
    try {
      if (!await editor.flush()) {
        if (editor.conflict) workspace.resolveConflict()
        else workspace.report("Retry saving the current diagram first.")
        return
      }
      await action(editor.ref!, editor.revision!)
    } catch (error) {
      if (error instanceof ToolError && error.code === "REVISION_CONFLICT" && !editor.readOnly) {
        editor.conflict = error
        workspace.resolveConflict()
      } else report(error)
    }
  })
  operation = task
  setLocked()
  try {
    await task
  } finally {
    operation = undefined
    setLocked()
  }
}

async function layoutDocument(direction: LayoutDirection, clearWaypoints: boolean): Promise<void> {
  if (!editor.editable) return
  await withDocument(async (ref, revision) => {
    const check = layoutDiagram(editor.diagram, { direction, clearWaypoints })
    if (!check.ok) {
      workspace.report(check.message)
      return
    }
    const result = await editableTransport!.layout(ref, revision, direction, clearWaypoints)
    const loaded = await editableTransport!.load(result.ref)
    editor.acceptLayout(loaded)
    canvas.fit()
  })
}

async function exportDocument(format: ExportFormat, options: ExportOptions, overwrite: boolean): Promise<void> {
  await withDocument(async (ref, revision) => {
    const result = await editableTransport!.export(ref, revision, format, options, overwrite)
    const location = transport.mode === "http" || transport.mode === "browser" ? result.fileName : result.path
    const message = [location, ...result.warnings].join(" · ")
    workspace.report(message, result)
  })
}

async function reloadConflict(): Promise<boolean> {
  if (editor.locked || !editor.ref) return false
  const ref = editor.ref
  const loaded = await navigate(() => editableTransport!.load(ref), previewSurface, undefined, true)
  if (loaded) resumeNavigation()
  return loaded
}

async function saveConflictAs(ref: Ref): Promise<boolean> {
  if (editor.locked || !editor.conflict) return false
  const diagram = editor.diagram
  let created: DocumentSummary | undefined
  const saved = await navigate(async () => {
    created = await editableTransport!.create({ ref, diagram })
    return { ref: created.ref, revision: created.revision, diagram: canonicalizeDiagram(diagram) }
  }, false, undefined, true)
  if (saved) {
    workspace.rememberDocument(created!)
    resumeNavigation()
  }
  return saved
}

function resumeNavigation(): void {
  const next = pendingNavigation
  pendingNavigation = undefined
  if (next) void next()
}

function setTool(tool: Tool): void {
  if (editor.locked || (editor.readOnly && tool !== "pan" && tool !== "select")) return
  canvas.cancel()
  editor.tool = tool
  editor.notify()
  canvas.svg.focus({ preventScroll: true })
}

function typingTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") !== null
}

function canvasKeyTarget(target: EventTarget | null): boolean {
  return target === document.body || target === document.documentElement || target === canvas.svg ||
    (target instanceof Element && canvas.svg.contains(target))
}

document.addEventListener("keydown", event => {
  if (event.defaultPrevented || typingTarget(event.target) || workspace.hasDialog) return
  const key = event.key.toLowerCase()
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && key === "k") {
    event.preventDefault()
    workspace.openSearch()
    return
  }
  if (key === "escape") {
    event.preventDefault()
    if (workspace.closePopovers() || canvas.cancel()) return
    editor.select()
    editor.pendingLink = undefined
    return
  }
  if (canvas.isInteracting) return
  const onCanvas = canvasKeyTarget(event.target)
  if (!modifier && key === "f" && onCanvas) {
    event.preventDefault()
    canvas.fit()
    return
  }
  if (!modifier && key === "t" && onCanvas) {
    event.preventDefault()
    editor.setViewOption("traceOnHover", !editor.traceOnHover)
    return
  }
  if (key === " " && onCanvas) {
    event.preventDefault()
    canvas.space = true
    canvas.invalidate()
    return
  }
  if (!modifier && editor.readOnly && onCanvas && (key === "h" || key === "v")) {
    event.preventDefault()
    setTool(key === "h" ? "pan" : "select")
    return
  }
  if (!editor.editable) return
  if (modifier && ["z", "y", "s", "d"].includes(key)) {
    event.preventDefault()
    if (key === "z" && !event.shiftKey) editor.undo()
    else if (key === "y" || key === "z") editor.redo()
    else if (key === "d") editor.duplicate()
    else void editor.flush(true)
  } else if (!modifier && onCanvas && (key === "delete" || key === "backspace")) {
    event.preventDefault()
    editor.deleteSelection()
  } else if (!modifier && onCanvas) {
    const tool = TOOLS.find(item => item[2].toLowerCase() === key)?.[0]
    if (tool) {
      event.preventDefault()
      setTool(tool)
    } else if (editor.selection.size && ["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key)) {
      const moving = [editor.diagram.blocks, editor.diagram.groups, editor.diagram.notes].some(items => items.some(item => editor.selection.has(item.id)))
      if (!moving) return
      event.preventDefault()
      const size = GRID * (event.shiftKey ? 10 : 1)
      const x = key === "arrowleft" ? -size : key === "arrowright" ? size : 0
      const y = key === "arrowup" ? -size : key === "arrowdown" ? size : 0
      editor.commit(moveSelection(editor.diagram, editor.selection, { x, y }))
    }
  }
})

window.addEventListener("keyup", event => {
  if (event.code === "Space") {
    canvas.space = false
    canvas.invalidate()
  }
})
window.addEventListener("blur", () => {
  canvas.space = false
  canvas.cancel()
  editor.endTyping()
  canvas.invalidate()
})

if (transport.mode === "embedded") {
  editor.mount(transport.diagram, true)
  workspace.setSurface(false, true)
  canvas.fit()
} else if (bootstrap.mode === "browser") {
  void navigate(() => editableTransport!.load({ root: "data", path: "demo.wirebox.json" }))
  void listDocuments()
} else if (bootstrap.mode === "http") {
  const initialRef = bootstrap.initialRef
  if (initialRef) void navigate(() => editableTransport!.load(initialRef))
  else mount(undefined)
  void listDocuments()
} else if (transport instanceof McpAppTransport) {
  const launchError = (error: unknown) => {
    workspace.setSurface(previewSurface, true)
    report(error)
  }
  void transport.connect(payload => { void attachLaunch(payload) }, launchError).catch(launchError)
}
