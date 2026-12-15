import { spawnSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = fileURLToPath(new URL("../", import.meta.url))
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
const define = { __WIREBOX_VERSION__: JSON.stringify(version) }

const typecheck = spawnSync("npx tsc --noEmit", {
  cwd: root,
  shell: true,
  stdio: "inherit",
  windowsHide: true,
})
if (typecheck.error) throw typecheck.error
if (typecheck.status !== 0) {
  throw new Error(`TypeScript check failed (${typecheck.signal ?? typecheck.status}).`)
}

const dist = join(root, "dist")
const serverPath = join(dist, "wirebox.cjs")
const server = await build({
  absWorkingDir: root,
  entryPoints: ["src/server/main.ts"],
  outfile: serverPath,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  packages: "external",
  banner: { js: "#!/usr/bin/env node" },
  define,
  write: false,
})

const browser = await build({
  absWorkingDir: root,
  entryPoints: ["src/ui/main.ts"],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "iife",
  minify: true,
  define,
  write: false,
})

const css = await readFile(join(root, "src/ui/style.css"), "utf8")
const template = await readFile(join(root, "src/ui/index.html"), "utf8")
const cssMarker = "/* __WIREBOX_CSS__ */"
const jsMarker = "/* __WIREBOX_JS__ */"
if (!template.includes(cssMarker) || !template.includes(jsMarker)) {
  throw new Error("The UI template must contain the Wirebox CSS and JavaScript markers.")
}
const html = template
  .replace(cssMarker, () => css)
  .replace(jsMarker, () => browser.outputFiles[0].text)
const bytes = Buffer.byteLength(html, "utf8")
if (bytes >= 10 * 1024 * 1024) {
  throw new Error(`app.html is ${bytes} bytes and must be smaller than 10 MiB.`)
}

await mkdir(dist, { recursive: true })
await writeFile(serverPath, server.outputFiles[0].contents, { mode: 0o755 })
await writeFile(join(dist, "app.html"), html, "utf8")
