import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const appHtml = await readFile(join(root, "dist", "app.html"), "utf8")
const demo = JSON.parse(await readFile(join(root, "examples", "demo.wirebox.json"), "utf8"))

const marker = '<script id="wirebox-data" type="application/json">{"mode":"mcp"}</script>'
if (!appHtml.includes(marker)) {
  throw new Error("Expected Wirebox bootstrap script tag in dist/app.html.")
}

const payload = JSON.stringify({ mode: "browser", diagram: demo }).replaceAll("<", "\\u003c")
const pagesHtml = appHtml
  .replace("<title>Wirebox</title>", "<title>Wirebox — Architecture Diagram Editor</title>")
  .replace(marker, () => `<script id="wirebox-data" type="application/json">${payload}</script>`)

const docsDir = join(root, "docs")
await mkdir(docsDir, { recursive: true })
await writeFile(join(docsDir, "index.html"), pagesHtml, "utf8")
console.log(`Built docs/index.html (${Buffer.byteLength(pagesHtml, "utf8")} bytes)`)
