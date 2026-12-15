import { resolve } from "node:path"
import type { BootstrapDescriptor, Diagram } from "../shared/protocol.ts"

const BOOTSTRAP = /(<script\b(?=[^>]*\sid\s*=\s*["']wirebox-data["'])(?=[^>]*\stype\s*=\s*["']application\/json["'])[^>]*>)[\s\S]*?(<\/script\s*>)/i
const TITLE = /(<title\b[^>]*>)[\s\S]*?(<\/title\s*>)/i
const EMBEDDED_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">'

export function renderAppHtml(templateHtml: string, bootstrap: BootstrapDescriptor, title?: string): string {
  const json = JSON.stringify(bootstrap)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")

  if (!BOOTSTRAP.test(templateHtml)) throw new Error("The application template is missing its bootstrap element.")
  let html = templateHtml.replace(BOOTSTRAP, (_match, opening: string, closing: string) => opening + json + closing)
  if (title !== undefined) {
    const escaped = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    html = html.replace(TITLE, (_match, opening: string, closing: string) => opening + escaped + closing)
  }
  return html
}

export function renderStandaloneHtml(diagram: Diagram, templateHtml: string): string {
  const html = renderAppHtml(templateHtml, { mode: "embedded", diagram }, diagram.title)
  return html.replace(/<head\b[^>]*>/i, opening => opening + "\n" + EMBEDDED_CSP)
}

export function resolveAppHtmlPath(): string {
  const override = process.env.WIREBOX_APP_HTML
  if (override) return resolve(override)
  return resolve(typeof __dirname === "string" ? __dirname : "dist", "app.html")
}
