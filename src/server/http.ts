import { randomBytes, timingSafeEqual } from "node:crypto"
import { constants } from "node:fs"
import { open, readFile, realpath } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { relative, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { renderAppHtml, resolveAppHtmlPath } from "../export/html.ts"
import type { ApiResponse, BootstrapDescriptor, ExportResult, Ref, ToolErrorCode, ToolFailure } from "../shared/protocol.ts"
import { DocumentError } from "./documents.ts"
import { runTool, toToolFailure } from "./tools.ts"
import type { ToolContext, ToolName } from "./tools.ts"

const API_TOOLS = new Map<string, ToolName>([
  ["/api/list", "list"],
  ["/api/load", "app_load"],
  ["/api/create", "create"],
  ["/api/save", "app_save"],
  ["/api/layout", "layout"],
  ["/api/export", "export"],
  ["/api/browse", "app_browse"],
])

const CONTENT_TYPES = { pdf: "application/pdf", svg: "image/svg+xml", html: "text/html; charset=utf-8" }
const APP_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

function json<T>(response: ServerResponse, status: number, body: ApiResponse<T>): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  response.end(JSON.stringify(body))
}

function fail(response: ServerResponse, status: number, code: ToolErrorCode, message: string): void {
  json(response, status, { ok: false, error: { code, message } })
}

function failureStatus({ code }: ToolFailure): number {
  switch (code) {
    case "PATH_DENIED": return 403
    case "NOT_FOUND": return 404
    case "REVISION_CONFLICT":
    case "ROUTING_CONFLICT":
    case "ALREADY_EXISTS": return 409
    case "FILE_BUSY": return 423
    case "INVALID_CHANGE":
    case "INVALID_DOCUMENT": return 400
    case "FONT_UNAVAILABLE": return 422
    case "IO_ERROR":
    case "EXPORT_FAILED": return 500
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  } catch {
    throw new DocumentError({ code: "INVALID_CHANGE", message: "Expected a JSON request body." })
  }
}

export async function startHttp(
  context: ToolContext,
  options: { port: number; readOnly: boolean; initialRef?: Ref },
): Promise<string> {
  const token = randomBytes(32).toString("base64url")
  const tokenBytes = Buffer.from(token)
  const downloads = new Map<string, ExportResult>()
  const approvedFiles = new Set<string>()
  const bootstrap: BootstrapDescriptor = {
    mode: "http",
    readOnly: options.readOnly,
    token,
    projectRoot: options.initialRef !== undefined,
  }
  if (options.initialRef !== undefined) bootstrap.initialRef = options.initialRef

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    const host = request.headers.host?.toLowerCase()
    const address = server.address()
    const port = typeof address === "object" ? address?.port : undefined
    const localHost = host === "127.0.0.1" || host === "localhost" ||
      host === `127.0.0.1:${port}` || host === `localhost:${port}`
    if (!localHost) {
      fail(response, 403, "PATH_DENIED", "Use the loopback address printed by Wirebox.")
      return
    }
    const pathname = request.url?.split("?", 1)[0] ?? ""
    const origin = request.headers.origin
    if (request.method === "POST" && origin !== undefined && origin !== `http://${host}`) {
      fail(response, 403, "PATH_DENIED", "Cross-origin POST requests are disabled.")
      return
    }

    try {
      if (request.method === "GET" && pathname === "/") {
        const template = await readFile(resolveAppHtmlPath(), "utf8")
        const html = renderAppHtml(template, bootstrap)
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": APP_CSP })
        response.end(html)
        return
      }

      if (pathname.startsWith("/api/")) {
        const header = request.headers["x-wirebox-token"]
        const supplied = typeof header === "string" ? Buffer.from(header) : Buffer.alloc(0)
        if (supplied.length !== tokenBytes.length || !timingSafeEqual(tokenBytes, supplied)) {
          fail(response, 403, "PATH_DENIED", "A valid Wirebox session token is required.")
          return
        }
        const name = API_TOOLS.get(pathname)
        if (request.method !== "POST" || name === undefined) {
          fail(response, 404, "NOT_FOUND", "Unknown Wirebox endpoint.")
          return
        }
        const mutatesDocument = name === "create" || name === "app_save" || name === "layout"
        if (options.readOnly && mutatesDocument) {
          fail(response, 403, "PATH_DENIED", "This Wirebox session is read-only.")
          return
        }
        const raw = await readJson(request)
        // HTTP file access allows managed/project roots plus files explicitly picked via native browse.
        if (raw && typeof raw === "object" && "ref" in raw) {
          const { ref } = raw
          if (ref && typeof ref === "object" && "root" in ref && ref.root === "file") {
            const candidate = "path" in ref && typeof ref.path === "string" ? resolve(ref.path).toLowerCase() : ""
            if (!approvedFiles.has(candidate)) {
              fail(response, 403, "PATH_DENIED", "Choose the file through Open file… or use a managed/project reference.")
              return
            }
          }
        }
        const result = await runTool(context, name, raw)
        if (result.name === "app_browse" && !result.data.cancelled && result.data.ref) {
          approvedFiles.add(resolve(result.data.ref.path).toLowerCase())
        }
        if (result.name === "export") downloads.set(result.data.fileName, result.data)
        const body: ApiResponse<unknown> = { ok: true, data: result.data }
        json(response, 200, body)
        return
      }

      if (request.method === "GET" && pathname.startsWith("/exports/")) {
        const fetchSite = request.headers["sec-fetch-site"]
        if ((origin !== undefined && origin !== `http://${host}`) || fetchSite === "cross-site" || fetchSite === "same-site") {
          fail(response, 403, "PATH_DENIED", "Download this export from the Wirebox session that generated it.")
          return
        }
        let fileName: string
        try {
          fileName = decodeURIComponent(pathname.slice("/exports/".length))
        } catch {
          fail(response, 404, "NOT_FOUND", "Unknown export.")
          return
        }
        const artifact = downloads.get(fileName)
        if (artifact === undefined) {
          fail(response, 404, "NOT_FOUND", "Unknown export.")
          return
        }
        if (relative(artifact.path, await realpath(artifact.path)) !== "") {
          fail(response, 403, "PATH_DENIED", "The export is outside its authorized location.")
          return
        }
        const file = await open(artifact.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        try {
          if (!(await file.stat()).isFile()) {
            fail(response, 404, "NOT_FOUND", "The export is no longer available.")
            return
          }
          const encoded = encodeURIComponent(fileName).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16)}`)
          response.writeHead(200, {
            "Content-Type": CONTENT_TYPES[artifact.format],
            "Content-Disposition": `attachment; filename*=UTF-8''${encoded}`,
          })
          await pipeline(file.createReadStream({ autoClose: false }), response)
        } finally {
          await file.close()
        }
        return
      }

      fail(response, 404, "NOT_FOUND", "Unknown Wirebox endpoint.")
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) {
        response.destroy()
        return
      }
      if (pathname.startsWith("/exports/") && (error as NodeJS.ErrnoException).code === "ENOENT") {
        fail(response, 404, "NOT_FOUND", "The export is no longer available.")
        return
      }
      const failure = toToolFailure(error)
      json(response, failureStatus(failure), { ok: false, error: failure })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const { port } = server.address() as { port: number }
  return `http://127.0.0.1:${port}/`
}
