import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import {
  chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink,
} from "node:fs/promises"
import path from "node:path"
import { compareIds, parseDiagram, validateDiagram } from "../core/model.ts"
import { serializeDiagram } from "../core/serialize.ts"
import type {
  Diagram, DocumentSummary, ExportFormat, LoadedDocument, Ref, Revision,
  SavedDocument, ToolFailure, Workspace,
} from "../shared/protocol.ts"

const SUFFIX = ".wirebox.json"
const LIST_LIMIT = 50

export class DocumentError extends Error {
  constructor(readonly failure: ToolFailure) {
    super(failure.message)
    this.name = "DocumentError"
  }
}

function fsCode(error: unknown): string | undefined {
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code
  return undefined
}

function assertContained(root: string, target: string): void {
  const relative = path.relative(root, target)
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  if (outside) {
    throw new DocumentError({ code: "PATH_DENIED", message: "Path leaves its authorized directory." })
  }
}

function isWindowsAlias(component: string): boolean {
  if (component === "." || component === "..") return false
  return /[. ]$/.test(component) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(component)
}

function normalizeDocumentRef(ref: Ref): Ref {
  const input = ref.path
  const direct = ref.root === "file"
  let withoutDrive = input
  if (direct && process.platform === "win32") {
    withoutDrive = input.replace(/^[a-z]:/i, "")
  }
  const components = withoutDrive.split(/[\\/]/)
  const unc = /^[\\/]{2}/.test(input)
  const relativeDirect = direct && !path.isAbsolute(input)
  const unsafeRelative = !direct && (path.win32.isAbsolute(input) || components.includes(".."))
  const windowsAlias = process.platform === "win32" && components.some(isWindowsAlias)
  if (!input.endsWith(SUFFIX) || withoutDrive.includes(":") || input.includes("\0") ||
      unc || relativeDirect || unsafeRelative || windowsAlias) {
    throw new DocumentError({ code: "PATH_DENIED", message: `Invalid diagram path '${input}'.` })
  }
  if (direct) return { root: ref.root, path: path.resolve(input) }
  return { root: ref.root, path: path.posix.normalize(components.join("/")) }
}

async function existingPath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath)
  } catch (error) {
    if (fsCode(error) === "ENOENT" || fsCode(error) === "ENOTDIR") {
      throw new DocumentError({ code: "NOT_FOUND", message: `Path does not exist: ${filePath}` })
    }
    if (fsCode(error) === "ELOOP") {
      throw new DocumentError({ code: "PATH_DENIED", message: `Path contains a symbolic link cycle: ${filePath}` })
    }
    throw error
  }
}

async function createStorageDirectory(parent: string, name: string): Promise<string> {
  const directory = path.join(parent, name)
  await mkdir(directory, { recursive: true })
  const resolved = await existingPath(directory)
  if (path.relative(directory, resolved) !== "") {
    throw new DocumentError({ code: "PATH_DENIED", message: `The ${name} directory points to another location.` })
  }
  return resolved
}

async function readDocumentBytes(filePath: string): Promise<Buffer> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  try {
    const file = await open(filePath, flags)
    try {
      const info = await file.stat()
      if (!info.isFile()) {
        throw new DocumentError({ code: "PATH_DENIED", message: "A diagram must be a regular file." })
      }
      return await file.readFile()
    } finally {
      await file.close()
    }
  } catch (error) {
    const code = fsCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new DocumentError({ code: "NOT_FOUND", message: `Diagram does not exist: ${filePath}` })
    }
    if (code === "EISDIR" || code === "ELOOP") {
      throw new DocumentError({ code: "PATH_DENIED", message: "A diagram must be a regular file." })
    }
    throw error
  }
}

async function entryExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch (error) {
    if (fsCode(error) === "ENOENT") return false
    throw error
  }
}

function revisionOf(bytes: Buffer): Revision {
  return createHash("sha256").update(bytes).digest("hex")
}

async function removeLockDirectory(directory: string): Promise<void> {
  try {
    await rmdir(directory)
  } catch (error) {
    const code = fsCode(error)
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error
  }
}

async function removeLockOwner(directory: string, owner: string): Promise<void> {
  try {
    await unlink(path.join(directory, owner))
  } catch (error) {
    if (fsCode(error) !== "ENOENT") throw error
  }
  await removeLockDirectory(directory)
}

async function clearStaleLock(directory: string): Promise<void> {
  let owners: string[]
  try {
    const info = await lstat(directory)
    if (!info.isDirectory()) {
      throw new DocumentError({ code: "FILE_BUSY", message: "An unexpected entry occupies the diagram lock path." })
    }
    owners = await readdir(directory)
  } catch (error) {
    if (fsCode(error) === "ENOENT") return
    throw error
  }

  // Removing an empty directory cannot remove a newly published owner file.
  if (owners.length === 0) {
    await removeLockDirectory(directory)
    return
  }
  const owner = owners[0]!
  const match = /^([1-9][0-9]*)-[0-9a-f-]{36}\.lock$/.exec(owner)
  const pid = Number(match?.[1])
  if (owners.length !== 1 || !Number.isSafeInteger(pid) || pid > 2_147_483_647) {
    throw new DocumentError({ code: "FILE_BUSY", message: "Cannot establish the owner of the diagram lock." })
  }
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (fsCode(error) === "ESRCH") {
      // Each generation has its own owner filename.
      await removeLockOwner(directory, owner)
      return
    }
  }
  throw new DocumentError({ code: "FILE_BUSY", message: `Diagram is locked by process ${pid}.` })
}

async function acquireDocumentLock(filePath: string): Promise<{ directory: string; owner: string }> {
  const parent = path.dirname(filePath)
  let fileName = path.basename(filePath)
  if (process.platform === "win32") fileName = fileName.toUpperCase()
  const key = createHash("sha256").update(fileName).digest("hex")
  const directory = path.join(parent, `.wirebox-${key}.lock`)
  const staging = await mkdtemp(path.join(parent, ".wirebox-lock-"))
  const owner = `${process.pid}-${randomUUID()}.lock`
  try {
    // Publish an already populated lock so readers can always identify its owner.
    const marker = await open(path.join(staging, owner), "wx", 0o600)
    await marker.close()
    try {
      await rename(staging, directory)
    } catch (error) {
      const code = fsCode(error)
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") throw error

      await clearStaleLock(directory)
      try {
        await rename(staging, directory)
      } catch (publishError) {
        const code = fsCode(publishError)
        if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EACCES") {
          throw new DocumentError({ code: "FILE_BUSY", message: `Unable to acquire the diagram lock at ${directory}.` })
        }
        throw publishError
      }
    }
  } catch (error) {
    await removeLockOwner(staging, owner)
    throw error
  }
  return { directory, owner }
}

async function listDiagramPaths(directory: string, cursor: string): Promise<string[]> {
  const paths: string[] = []
  const pending = [""]
  while (pending.length > 0) {
    const relative = pending.pop()!
    let entries
    try {
      entries = await readdir(path.join(directory, relative), { withFileTypes: true })
    } catch (error) {
      const code = fsCode(error)
      if (relative && (code === "ENOENT" || code === "ENOTDIR")) continue
      throw error
    }
    for (const entry of entries) {
      const entryPath = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) {
        pending.push(entryPath)
      } else if (entryPath > cursor && entryPath.length <= 1024 && entry.name.endsWith(SUFFIX)) {
        paths.push(entryPath)
      }
    }
  }
  return paths.sort(compareIds)
}

export class DocumentStore {
  readonly #dataDir: string
  readonly #projectRoots: ReadonlyMap<string, string>

  constructor(dataDir: string, projectRoots: ReadonlyMap<string, string> = new Map()) {
    this.#dataDir = path.resolve(dataDir)
    this.#projectRoots = new Map(projectRoots)
  }

  listRoots(): string[] {
    return ["data", ...Array.from(this.#projectRoots.keys()).sort(compareIds)]
  }

  async listDocuments(root = "data", cursor = ""): Promise<Workspace> {
    const directory = await this.#rootPath(root)
    const paths = await listDiagramPaths(directory, cursor)
    const documents: DocumentSummary[] = []
    for (const relative of paths) {
      let loaded: LoadedDocument
      try {
        loaded = await this.loadDocument({ root, path: relative })
      } catch (error) {
        if (error instanceof DocumentError) {
          const code = error.failure.code
          if (code === "NOT_FOUND" || code === "PATH_DENIED" || code === "INVALID_DOCUMENT") continue
        }
        throw error
      }
      if (documents.length === LIST_LIMIT) {
        return { documents, nextCursor: documents[LIST_LIMIT - 1]!.ref.path }
      }
      const { ref, revision, diagram } = loaded
      documents.push({ ref, revision, title: diagram.title, blocks: diagram.blocks.length, links: diagram.links.length })
    }
    return { documents }
  }

  async loadDocument(ref: Ref): Promise<LoadedDocument> {
    const normalized = normalizeDocumentRef(ref)
    const filePath = await this.#documentPath(normalized, false)
    const bytes = await readDocumentBytes(filePath)
    let raw: unknown
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch {
      throw new DocumentError({ code: "INVALID_DOCUMENT", message: "Diagram must contain valid UTF-8 JSON." })
    }
    const parsed = parseDiagram(raw)
    if (!parsed.ok) {
      throw new DocumentError({
        code: "INVALID_DOCUMENT", message: "Diagram validation failed.", issues: parsed.issues,
      })
    }
    return { ref: normalized, diagram: parsed.diagram, revision: revisionOf(bytes) }
  }

  async createDocument(ref: Ref, diagram: Diagram): Promise<SavedDocument> {
    return this.#writeDocument(ref, diagram)
  }

  async saveDocument(ref: Ref, expectedRevision: Revision, diagram: Diagram): Promise<SavedDocument> {
    return this.#writeDocument(ref, diagram, expectedRevision)
  }

  async resolveExportPath(ref: Ref, format: ExportFormat): Promise<string> {
    const normalized = normalizeDocumentRef(ref)
    const documentPath = await this.#documentPath(normalized, false)
    const parent = normalized.root === "data" ? await existingPath(this.#dataDir) : path.dirname(documentPath)
    const directory = await createStorageDirectory(parent, "exports")
    const filePath = path.join(directory, path.basename(documentPath, SUFFIX) + "." + format)
    try {
      const entry = await lstat(filePath)
      if (!entry.isFile()) {
        throw new DocumentError({ code: "PATH_DENIED", message: "An export target must be a regular file." })
      }
    } catch (error) {
      if (fsCode(error) !== "ENOENT") throw error
    }
    return filePath
  }

  async #rootPath(root: string): Promise<string> {
    if (root === "data") {
      await mkdir(this.#dataDir, { recursive: true })
      const parent = await existingPath(this.#dataDir)
      return createStorageDirectory(parent, "diagrams")
    }
    const project = this.#projectRoots.get(root)
    if (project === undefined) {
      throw new DocumentError({ code: "PATH_DENIED", message: `Unknown document root '${root}'.` })
    }
    return existingPath(project)
  }

  async #documentPath(ref: Ref, creating: boolean): Promise<string> {
    const root = ref.root === "file" ? undefined : await this.#rootPath(ref.root)
    const requested = root === undefined ? ref.path : path.resolve(root, ref.path)
    const parent = await existingPath(path.dirname(requested))
    if (root !== undefined) assertContained(root, parent)
    const entry = path.join(parent, path.basename(requested))
    if (creating) return entry

    const resolved = await existingPath(entry)
    if (root !== undefined) assertContained(root, resolved)
    if (!resolved.endsWith(SUFFIX)) {
      throw new DocumentError({ code: "PATH_DENIED", message: "Diagram target must end in .wirebox.json." })
    }
    return resolved
  }

  async #writeDocument(ref: Ref, diagram: Diagram, expectedRevision?: Revision): Promise<SavedDocument> {
    const issues = validateDiagram(diagram)
    if (issues.length > 0) {
      throw new DocumentError({ code: "INVALID_DOCUMENT", message: "Diagram validation failed.", issues })
    }
    const bytes = Buffer.from(serializeDiagram(diagram), "utf8")
    const normalized = normalizeDocumentRef(ref)
    const creating = expectedRevision === undefined
    const filePath = await this.#documentPath(normalized, creating)
    const lock = await acquireDocumentLock(filePath)
    try {
      let existingMode: number | undefined
      if (creating) {
        if (await entryExists(filePath)) {
          throw new DocumentError({ code: "ALREADY_EXISTS", message: `Diagram already exists: ${normalized.path}` })
        }
      } else {
        const info = await lstat(filePath)
        existingMode = info.mode & 0o777
        const currentRevision = revisionOf(await readDocumentBytes(filePath))
        if (currentRevision !== expectedRevision) {
          throw new DocumentError({ code: "REVISION_CONFLICT", message: "Diagram revision changed.", currentRevision })
        }
      }

      // Flush a complete sibling file before replacing the destination.
      const temporaryPath = path.join(path.dirname(filePath), `.wirebox-${randomUUID()}.tmp`)
      const temporary = await open(temporaryPath, "wx", existingMode ?? 0o600)
      try {
        try {
          await temporary.writeFile(bytes)
          await temporary.sync()
        } finally {
          await temporary.close()
        }
        if (existingMode !== undefined && process.platform !== "win32") {
          await chmod(temporaryPath, existingMode)
        }
        await rename(temporaryPath, filePath)
      } catch (error) {
        await unlink(temporaryPath)
        const code = fsCode(error)
        if (code === "EEXIST" && creating) {
          throw new DocumentError({ code: "ALREADY_EXISTS", message: `Diagram already exists: ${normalized.path}` })
        }
        if (code === "EPERM" || code === "EEXIST" || code === "EBUSY" || code === "EACCES") {
          throw new DocumentError({ code: "FILE_BUSY", message: `Unable to replace the diagram at ${filePath}.` })
        }
        throw error
      }
    } finally {
      await removeLockOwner(lock.directory, lock.owner)
    }
    return { ref: normalized, revision: revisionOf(bytes) }
  }
}
