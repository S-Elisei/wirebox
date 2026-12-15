import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { APP_VERSION, ExportFormatSchema, ExportOptionsSchema, LayoutDirectionSchema } from "../shared/protocol.ts"
import type { ExportOptions, Ref } from "../shared/protocol.ts"
import { DocumentStore } from "./documents.ts"
import { startHttp } from "./http.ts"
import { startMcp } from "./mcp.ts"
import { exportDocument, layoutDocument, toToolFailure } from "./tools.ts"

const FONT_FLAGS = {
  "font-dir": { type: "string" },
  "fallback-font-dir": { type: "string" },
} as const

const USAGE = `Wirebox ${APP_VERSION}
  wirebox mcp --data-dir <dir> [--project-root name=dir]... [--font-dir <dir>] [--fallback-font-dir <dir>]
  wirebox serve [file] [--data-dir <dir>] [--port <n>] [--read-only] [--font-dir <dir>] [--fallback-font-dir <dir>]
  wirebox export <file> --format pdf|svg|html [--out <file>] [--overwrite] [--allow-unresolved] [--no-legend] [--no-callouts] [--badges] [--page auto|A4|A3] [--font-dir <dir>] [--fallback-font-dir <dir>]
  wirebox layout <file> [--direction left-right|top-bottom] [--clear-waypoints]`

function fontOptions(values: { "font-dir"?: string | undefined; "fallback-font-dir"?: string | undefined }) {
  const fonts: { fontDir?: string; fallbackFontDir?: string } = {}
  if (values["font-dir"] !== undefined) fonts.fontDir = resolve(values["font-dir"])
  if (values["fallback-font-dir"] !== undefined) fonts.fallbackFontDir = resolve(values["fallback-font-dir"])
  return fonts
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE)
    return
  }
  if (command === "--version") {
    console.log(APP_VERSION)
    return
  }

  const defaultDataDir = join(homedir(), ".wirebox")
  switch (command) {
    case "mcp": {
      const { values } = parseArgs({ args, options: {
        "data-dir": { type: "string" },
        "project-root": { type: "string", multiple: true },
        ...FONT_FLAGS,
      } })
      if (!values["data-dir"]) throw new Error("wirebox mcp requires --data-dir <dir>.")
      const projectRoots = new Map<string, string>()
      for (const setting of values["project-root"] ?? []) {
        const equals = setting.indexOf("=")
        const name = setting.slice(0, equals)
        const directory = setting.slice(equals + 1)
        if (equals <= 0 || !directory || name.length > 64 || name === "data" || name === "file" || projectRoots.has(name)) {
          throw new Error(`Invalid or duplicate project root '${setting}'. Use --project-root name=dir with a unique name.`)
        }
        projectRoots.set(name, resolve(directory))
      }
      const store = new DocumentStore(values["data-dir"], projectRoots)
      await startMcp({ store, fonts: fontOptions(values) })
      return
    }
    case "serve": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        "data-dir": { type: "string" },
        port: { type: "string" },
        "read-only": { type: "boolean" },
        ...FONT_FLAGS,
      } })
      if (positionals.length > 1) throw new Error("wirebox serve accepts at most one diagram file.")
      const port = values.port === undefined ? 0 : Number(values.port)
      if ((values.port !== undefined && !/^\d+$/.test(values.port)) || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error("Use --port with an integer from 0 to 65535.")
      }

      const projectRoots = new Map<string, string>()
      const httpOptions: Parameters<typeof startHttp>[1] = { port, readOnly: values["read-only"] ?? false }
      const file = positionals[0]
      if (file !== undefined) {
        const localPath = resolve(file)
        projectRoots.set("project", dirname(localPath))
        httpOptions.initialRef = { root: "project", path: basename(localPath) }
      }
      const store = new DocumentStore(values["data-dir"] ?? defaultDataDir, projectRoots)
      if (httpOptions.initialRef !== undefined) await store.loadDocument(httpOptions.initialRef)
      const url = await startHttp({ store, fonts: fontOptions(values) }, httpOptions)
      console.log(url)
      return
    }
    case "export": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        format: { type: "string" },
        out: { type: "string" },
        overwrite: { type: "boolean" },
        "allow-unresolved": { type: "boolean" },
        "no-legend": { type: "boolean" },
        "no-callouts": { type: "boolean" },
        badges: { type: "boolean" },
        page: { type: "string" },
        ...FONT_FLAGS,
      } })
      const file = positionals[0]
      if (file === undefined || positionals.length !== 1) throw new Error("wirebox export requires one diagram file.")
      const format = ExportFormatSchema.safeParse(values.format)
      if (!format.success) throw new Error("Use --format pdf, --format svg, or --format html.")
      const options: ExportOptions = {}
      if (values["allow-unresolved"]) options.allowUnresolved = true
      if (values["no-legend"]) options.legend = false
      if (values["no-callouts"]) options.callouts = false
      if (values.badges) options.badges = true
      if (values.page !== undefined) {
        const page = ExportOptionsSchema.shape.page.safeParse(values.page)
        if (!page.success) throw new Error("Use --page auto, --page A4, or --page A3.")
        options.page = page.data
      }

      const store = new DocumentStore(defaultDataDir)
      const document = await store.loadDocument({ root: "file", path: resolve(file) })
      const out = values.out === undefined ? undefined : resolve(values.out)
      const result = await exportDocument({ store, fonts: fontOptions(values) }, document, format.data, options, values.overwrite === true, out)
      console.log(result.path)
      for (const warning of result.warnings) console.error(warning)
      return
    }
    case "layout": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        direction: { type: "string" },
        "clear-waypoints": { type: "boolean" },
      } })
      const file = positionals[0]
      if (file === undefined || positionals.length !== 1) throw new Error("wirebox layout requires one diagram file.")
      const direction = LayoutDirectionSchema.optional().safeParse(values.direction)
      if (!direction.success) throw new Error("Use --direction left-right or --direction top-bottom.")
      const ref: Ref = { root: "file", path: resolve(file) }
      const store = new DocumentStore(defaultDataDir)
      const document = await store.loadDocument(ref)
      const { summary: result } = await layoutDocument(store, document, { direction: direction.data, clearWaypoints: values["clear-waypoints"] })
      console.log(`${result.ref.path} (${result.revision})`)
      return
    }
    default:
      throw new Error(`Unknown Wirebox command '${command}'. Use wirebox --help.`)
  }
}

void main(process.argv.slice(2)).catch(error => {
  const failure = toToolFailure(error)
  console.error(`${failure.code}: ${failure.message}`)
  for (const issue of failure.issues ?? []) console.error(`${issue.path}: ${issue.message}`)
  process.exitCode = 1
})
