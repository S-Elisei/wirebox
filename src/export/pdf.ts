import { open, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { create as readFont } from "fontkit"
import PDFDocument from "pdfkit"
import type { Block } from "../core/model.ts"
import { collectContracts } from "../core/scene.ts"
import type { Scene, TextMeasurer } from "../core/scene.ts"
import type { Diagram, ExportOptions, Id } from "../shared/protocol.ts"
import { buildExportScene, drawScene, fitText, sceneWarnings, usedInterfaceLegend } from "./svg.ts"
import type { LegendEntry, Primitive } from "./svg.ts"

type PdfOptions = ExportOptions & { fontDir?: string; fallbackFontDir?: string }
type Face = "sans" | "bold" | "mono" | "monoBold"
type Contracts = ReturnType<typeof collectContracts>

const FACE_FILES: Record<Face, readonly string[]> = {
  sans: ["arial.ttf", "Arial.ttf", "LiberationSans-Regular.ttf", "DejaVuSans.ttf", "NotoSans-Regular.ttf"],
  bold: ["arialbd.ttf", "Arial Bold.ttf", "LiberationSans-Bold.ttf", "DejaVuSans-Bold.ttf", "NotoSans-Bold.ttf"],
  mono: ["consola.ttf", "LiberationMono-Regular.ttf", "DejaVuSansMono.ttf", "NotoSansMono-Regular.ttf", "Courier New.ttf"],
  monoBold: ["consolab.ttf", "LiberationMono-Bold.ttf", "DejaVuSansMono-Bold.ttf", "NotoSansMono-Bold.ttf", "Courier New Bold.ttf"],
}

function systemFontDirectories(): string[] {
  if (process.platform === "win32") return ["C:\\Windows\\Fonts"]
  if (process.platform === "darwin") {
    return ["/System/Library/Fonts/Supplemental", "/Library/Fonts", join(homedir(), "Library", "Fonts")]
  }
  return [
    "/usr/share/fonts/truetype/liberation",
    "/usr/share/fonts/truetype/liberation2",
    "/usr/share/fonts/liberation",
    "/usr/share/fonts/truetype/dejavu",
    "/usr/share/fonts/dejavu",
    "/usr/share/fonts/truetype/noto",
    "/usr/share/fonts/noto",
    "/usr/share/fonts/opentype/noto",
    "/usr/local/share/fonts",
    join(homedir(), ".local", "share", "fonts"),
  ]
}
const MARGIN = 28
const TITLE_HEIGHT = 32
const FOOTER_HEIGHT = 16
const LEGEND_GAP = 12
const A4 = { width: 595.28, height: 841.89 }
const A3 = { width: 841.89, height: 1190.55 }
const MIN_SCALE = Math.max(8 / 12, 7 / 10)
const INK = "#182436"
const MUTED = "#526477"
const RULE = "#CBD5E1"
const INTERFACE_SECTION = "Interface & Message Specification"
const COMPONENT_SECTION = "Component Notes"
const PAYLOAD = "Payload"
const NOTES = "Notes"
const CONTINUED = " (continued)"
const RUSSIAN_ALPHABET = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюя"
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export class FontUnavailableError extends Error {
  readonly code = "FONT_UNAVAILABLE"
}

function portName(block: Block, id: Id): string {
  for (const ports of Object.values(block.ports)) {
    const port = ports.find(item => item.id === id)
    if (port) return port.label?.trim() ? port.label : id
  }
  throw new Error("Unknown port " + id)
}

function contractMetadata(entry: Contracts["links"][number]): { caption: string; text: string }[] {
  const { link } = entry
  const direction = { "one-way": "One-way", bidirectional: "Bidirectional", none: "None" }
  const cells = [
    { caption: "Interface", text: entry.interface.name },
    { caption: "Direction", text: direction[link.direction] },
  ]
  if (link.frame?.trim()) cells.push({ caption: "Frame", text: link.frame })
  if (link.rate?.trim()) cells.push({ caption: "Rate", text: link.rate })
  if (link.msgType?.trim()) cells.push({ caption: "Message type", text: link.msgType })
  return cells
}

function contractHeading(entry: Contracts["links"][number]): string {
  return "[L" + entry.index + "] " + (entry.link.label.trim() || entry.link.id)
}

function contractEndpoints(entry: Contracts["links"][number]): string {
  const { link, sourceBlock, targetBlock } = entry
  const arrow = link.direction === "bidirectional" ? " <-> " : link.direction === "none" ? " -- " : " -> "
  return sourceBlock.title + " / " + portName(sourceBlock, link.from.portId) + arrow +
    targetBlock.title + " / " + portName(targetBlock, link.to.portId)
}

function blockHeading(entry: Contracts["blocks"][number]): string {
  return "[B" + entry.index + "] " + entry.block.title
}

function requiredCharacters(diagram: Diagram, options: ExportOptions, legend: LegendEntry[], contracts: Contracts): Record<Face, Set<number>> {
  const required: Record<Face, Set<number>> = { sans: new Set(), bold: new Set(), mono: new Set(), monoBold: new Set() }
  const text: Record<Face, string[]> = {
    sans: [diagram.title, "0123456789…", ...legend.map(entry => entry.label)],
    bold: [diagram.title, "…"],
    mono: [],
    monoBold: [],
  }

  if (legend.length) text.bold.push("Interfaces")
  if (contracts.links.length) text.bold.push(INTERFACE_SECTION, CONTINUED)
  if (contracts.blocks.length) text.bold.push(COMPONENT_SECTION, CONTINUED)
  for (const group of diagram.groups) text.bold.push(group.label)
  for (const block of diagram.blocks) {
    text.bold.push(block.title)
    if (block.subtitle) text.sans.push(block.subtitle)
    for (const ports of Object.values(block.ports)) {
      for (const port of ports) {
        if (port.label?.trim()) text.sans.push(port.label)
        if (port.netLabel?.name?.trim()) text.bold.push(port.netLabel.name)
      }
    }
  }
  for (const note of diagram.notes) text[note.size === "title" ? "bold" : "sans"].push(note.text)
  const interfaces = new Map(diagram.interfaces.map(iface => [iface.id, iface]))
  for (const link of diagram.links) {
    text.sans.push(link.label)
    if (link.display === "label") text.bold.push(link.label)
    if (options.badges) {
      text.bold.push(interfaces.get(link.interfaceId)!.name)
      if (link.rate) text.sans.push(link.rate)
      if (link.frame) text.sans.push(link.frame)
      text.sans.push(" · ")
    }
  }

  for (const entry of contracts.links) {
    text.bold.push(contractHeading(entry), entry.interface.name)
    text.sans.push(contractEndpoints(entry))
    for (const cell of contractMetadata(entry)) {
      text.bold.push(cell.caption)
      text.sans.push(cell.text)
    }
    if (entry.link.payload) {
      text.monoBold.push(PAYLOAD, CONTINUED)
      text.mono.push(entry.link.payload)
    }
    if (entry.link.notes?.trim()) {
      text.bold.push(NOTES, CONTINUED)
      text.sans.push(entry.link.notes)
    }
  }
  for (const entry of contracts.blocks) {
    text.bold.push(blockHeading(entry))
    text.sans.push(entry.block.notes!)
  }

  for (const face of Object.keys(text) as Face[]) {
    for (const value of [...text[face], " " + RUSSIAN_ALPHABET]) {
      for (const char of value) {
        if (/[\r\n\t\p{Default_Ignorable_Code_Point}]/u.test(char)) continue
        required[face].add(char.codePointAt(0)!)
      }
    }
  }
  return required
}

async function loadFonts(required: Record<Face, Set<number>>, options: PdfOptions): Promise<Record<Face, Buffer>> {
  const fonts = {} as Record<Face, Buffer>
  const dirs: string[] = []
  if (options.fontDir) dirs.push(options.fontDir)
  dirs.push(...systemFontDirectories())
  if (options.fallbackFontDir) dirs.push(options.fallbackFontDir)

  for (const face of Object.keys(FACE_FILES) as Face[]) {
    const names = FACE_FILES[face]
    const candidates: string[] = []
    for (const dir of dirs) {
      for (const name of names) candidates.push(join(dir, name))
    }

    const problems: string[] = []
    for (const candidate of candidates) {
      let bytes: Buffer
      try {
        bytes = await readFile(candidate)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        problems.push(candidate + " (" + (code === "ENOENT" ? "missing" : String(code)) + ")")
        continue
      }

      let missing: number[] = []
      try {
        const font = readFont(bytes)
        if (!("hasGlyphForCodePoint" in font)) {
          problems.push(candidate + " (expected a single TTF face)")
          continue
        }
        missing = [...required[face]].filter(codePoint => !font.hasGlyphForCodePoint(codePoint))
      } catch (error) {
        problems.push(candidate + " (" + (error as Error).message + ")")
        continue
      }

      if (missing.length) {
        const sample = missing.slice(0, 8).map(codePoint => "U+" + codePoint.toString(16).toUpperCase().padStart(4, "0"))
        problems.push(candidate + " (missing " + sample.join(", ") + ")")
        continue
      }
      fonts[face] = bytes
      break
    }
    if (!fonts[face]) {
      throw new FontUnavailableError("No usable " + face + " font. " + problems.join("; ") + ".")
    }
  }
  return fonts
}

function putText(pdf: PDFKit.PDFDocument, text: string, x: number, y: number, size: number, face: Face, color = INK): void {
  if (!text) return
  pdf.font(face).fontSize(size).fillColor(color).text(text, x, y, { lineBreak: false })
}

function drawPrimitive(pdf: PDFKit.PDFDocument, item: Primitive): void {
  if (item.kind === "text") {
    putText(pdf, item.text, item.x, item.y, item.size, item.bold ? "bold" : "sans", item.color)
    return
  }
  if (item.kind === "line" || item.kind === "polygon") {
    const [first, ...rest] = item.points
    pdf.moveTo(first!.x, first!.y)
    for (const point of rest) pdf.lineTo(point.x, point.y)
  } else if (item.kind === "rect") {
    const { x, y, w, h } = item.rect
    pdf.rect(x, y, w, h)
  } else {
    pdf.circle(item.center.x, item.center.y, item.radius)
  }

  const stroke = "stroke" in item ? item.stroke : undefined
  if (stroke) {
    pdf.lineWidth(stroke.width)
    if (stroke.dash?.length) pdf.dash([...stroke.dash])
  }
  switch (item.kind) {
    case "line":
      pdf.stroke(item.stroke.color)
      break
    case "polygon":
      pdf.closePath()
      if (item.stroke) pdf.fillAndStroke(item.fill, item.stroke.color)
      else pdf.fill(item.fill)
      break
    case "rect":
      if (item.opacity !== undefined) pdf.fillOpacity(item.opacity)
      if (item.stroke) pdf.fillAndStroke(item.fill, item.stroke.color)
      else pdf.fill(item.fill)
      if (item.opacity !== undefined) pdf.fillOpacity(1)
      break
    case "circle":
      pdf.fillAndStroke(item.fill, item.stroke.color)
      break
  }
  if (stroke?.dash?.length) pdf.undash()
}

function wrapText(text: string, width: number, measure: (text: string) => number, preserve: boolean): string[] {
  const result: string[] = []
  for (let line of text.split(/\r\n|\r|\n/)) {
    if (preserve) {
      let column = 0
      line = line.replace(/[^\t]*\t/g, piece => {
        column += Array.from(piece).length - 1
        const spaces = 4 - column % 4
        column += spaces
        return piece.slice(0, -1) + " ".repeat(spaces)
      })
    } else {
      line = line.trim().replace(/[^\S\r\n]+/g, " ")
    }
    if (measure(line) <= width) {
      result.push(line)
      continue
    }

    const indices = Array.from(segmenter.segment(line), part => part.index)
    indices.push(line.length)
    let start = 0
    const end = indices.length - 1
    while (start < end) {
      // Exponentially bound the prefix before measuring larger substrings.
      let count = 1
      while (start + count < end && measure(line.slice(indices[start], indices[start + count])) <= width) {
        count *= 2
      }
      let low = start + 1
      let high = Math.min(end, start + count)
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (measure(line.slice(indices[start], indices[middle])) <= width) low = middle
        else high = middle - 1
      }

      let boundary = low
      if (!preserve && boundary < end && line[indices[boundary]!] !== " ") {
        const offset = indices[start]!
        const space = line.slice(offset, indices[boundary]).lastIndexOf(" ")
        if (space > 0) {
          while (indices[boundary]! > offset + space) boundary--
        }
      }
      result.push(line.slice(indices[start], indices[boundary]))
      start = boundary
      if (!preserve) {
        while (start < end && line[indices[start]!] === " ") start++
      }
    }
  }
  return result
}

interface PdfLegend {
  width: number
  height: number
  cells: { entry: LegendEntry; lines: string[]; x: number; y: number }[]
}

function layoutLegend(legend: LegendEntry[], measure: TextMeasurer, width: number, columns: number): PdfLegend {
  if (legend.length === 0) return { width: 0, height: 0, cells: [] }
  const columnWidth = (width - 16) / columns
  const cells: PdfLegend["cells"] = []
  let y = 25
  let rowHeight = 0
  for (const [index, entry] of legend.entries()) {
    const column = index % columns
    if (column === 0) {
      y += rowHeight
      rowHeight = 0
    }
    const lines = wrapText(entry.label, columnWidth - 34, value => measure(value, 9), false)
    cells.push({ entry, lines, x: 8 + column * columnWidth, y })
    rowHeight = Math.max(rowHeight, lines.length * 12 + 4)
  }
  return { width, height: y + rowHeight + 6, cells }
}

interface Overview {
  width: number
  height: number
  scale: number
  drawWidth: number
  drawHeight: number
  legend: PdfLegend
  legendPosition: "bottom" | "right"
  legendScale: number
}

function selectOverview(scene: Scene, legend: LegendEntry[], measure: TextMeasurer, page: PdfOptions["page"]): Overview {
  const sceneWidth = Math.max(1, scene.bounds.w)
  const sceneHeight = Math.max(1, scene.bounds.h)
  const verticalSpace = MARGIN * 2 + TITLE_HEIGHT + FOOTER_HEIGHT
  let desiredLegendWidth = 134
  for (const entry of legend) desiredLegendWidth = Math.max(desiredLegendWidth, measure(entry.label, 9) + 50)
  const legendGap = legend.length ? LEGEND_GAP : 0
  const fixed = page === "A4" || page === "A3"
  let best: Overview | undefined

  const paperSizes = page === "A4" ? [A4] : page === "A3" ? [A3] : [A4, A3]
  for (const paper of paperSizes) {
    best = undefined
    let bestCompressed: Overview | undefined
    for (const { width, height } of [paper, { width: paper.height, height: paper.width }]) {
      const bodyWidth = width - 2 * MARGIN
      const bodyHeight = height - verticalSpace

      for (const legendPosition of ["bottom", "right"] as const) {
        const side = legendPosition === "right"
        const legendWidth = side ? Math.min(desiredLegendWidth, bodyWidth * 0.37) : bodyWidth
        const columns = side ? 1 : Math.max(1, Math.floor((bodyWidth - 16) / Math.min(desiredLegendWidth, 260)))
        const layout = layoutLegend(legend, measure, legendWidth, columns)
        const tooTall = layout.height > bodyHeight - (side ? 0 : legendGap + 1)
        if (tooTall && !fixed) continue
        const legendScale = tooTall ? (side ? bodyHeight : bodyHeight / 2) / layout.height : 1
        const drawWidth = bodyWidth - (side ? layout.width * legendScale + legendGap : 0)
        const drawHeight = bodyHeight - (side ? 0 : layout.height * legendScale + legendGap)
        const scale = Math.min(1, drawWidth / sceneWidth, drawHeight / sceneHeight)
        const candidate = { width, height, scale, drawWidth, drawHeight, legend: layout, legendPosition, legendScale }
        if (legendScale < 1) {
          const readability = Math.min(scale / MIN_SCALE, legendScale)
          const previous = bestCompressed && Math.min(bestCompressed.scale / MIN_SCALE, bestCompressed.legendScale)
          if (previous === undefined || readability > previous) bestCompressed = candidate
        } else if (!best || scale > best.scale) {
          best = candidate
        }
      }
    }
    best ??= bestCompressed
    if (best && (fixed || best.scale >= MIN_SCALE)) return best
  }

  if (page === "A4" || page === "A3") {
    throw new Error("The interface legend exceeds the requested " + page + " page.")
  }
  const width = Math.max(A4.width, sceneWidth * MIN_SCALE + 2 * MARGIN)
  const drawWidth = width - 2 * MARGIN
  const drawHeight = Math.max(32, sceneHeight * MIN_SCALE)
  const columns = Math.max(1, Math.floor((drawWidth - 16) / Math.min(desiredLegendWidth, 260)))
  const layout = layoutLegend(legend, measure, drawWidth, columns)
  const height = drawHeight + verticalSpace + layout.height + legendGap
  return { width, height, scale: MIN_SCALE, drawWidth, drawHeight, legend: layout, legendPosition: "bottom", legendScale: 1 }
}

function addPage(pdf: PDFKit.PDFDocument, width: number, height: number, title: string, number: number, measure: TextMeasurer): void {
  pdf.addPage({ size: [width, height], margin: 0 })
  pdf.rect(0, 0, width, height).fill("#FFFFFF")
  const y = height - MARGIN - FOOTER_HEIGHT + 5
  const numberText = String(number)
  const pageX = width - MARGIN - measure(numberText, 8)
  const footerTitle = fitText(title, pageX - MARGIN - 10, 8, false, measure)
  putText(pdf, footerTitle, MARGIN, y, 8, "sans", MUTED)
  putText(pdf, numberText, pageX, y, 8, "sans", MUTED)
}

function drawOverview(pdf: PDFKit.PDFDocument, scene: Scene, layout: Overview, options: PdfOptions, measure: TextMeasurer): void {
  const { width, height, scale, drawWidth, drawHeight, legend, legendPosition, legendScale } = layout
  const title = scene.document.title
  addPage(pdf, width, height, title, 1, measure)
  const titleFit = fitText(title, width - 2 * MARGIN, 18, true, measure)
  putText(pdf, titleFit, MARGIN, MARGIN, 18, "bold")

  const x = MARGIN + (drawWidth - scene.bounds.w * scale) / 2
  const y = MARGIN + TITLE_HEIGHT + (drawHeight - scene.bounds.h * scale) / 2
  pdf.save().translate(x, y).scale(scale).translate(-scene.bounds.x, -scene.bounds.y)
  for (const group of drawScene(scene, options, measure)) {
    for (const item of group.items) drawPrimitive(pdf, item)
  }
  pdf.restore()

  if (legend.cells.length) {
    const legendX = legendPosition === "right" ? MARGIN + drawWidth + LEGEND_GAP : MARGIN
    const legendY = legendPosition === "bottom" ? MARGIN + TITLE_HEIGHT + drawHeight + LEGEND_GAP : MARGIN + TITLE_HEIGHT
    pdf.save().translate(legendX, legendY).scale(legendScale)
    pdf.rect(0, 0, legend.width, legend.height).lineWidth(0.7).stroke(RULE)
    putText(pdf, "Interfaces", 8, 7, 10, "bold")
    for (const { entry, lines, x, y } of legend.cells) {
      const sampleY = y + 5
      drawPrimitive(pdf, {
        kind: "line", points: [{ x, y: sampleY }, { x: x + 25, y: sampleY }], stroke: entry.stroke,
      })
      for (const [index, line] of lines.entries()) {
        putText(pdf, line, x + 32, y + index * 12, 9, "sans")
      }
    }
    pdf.restore()
  }
}

interface SpecEntry {
  interfaceName?: string
  heading: string
  subtitle?: string | undefined
  metadata: { caption: string; text: string }[]
  payload?: string | undefined
  notes?: string | undefined
}

function drawSpecifications(pdf: PDFKit.PDFDocument, scene: Scene, measure: TextMeasurer): number {
  const { links, blocks } = scene.contracts
  const sections: { title: string; entries: SpecEntry[] }[] = [
    {
      title: INTERFACE_SECTION,
      entries: links.map(entry => ({
        interfaceName: entry.interface.name,
        heading: contractHeading(entry),
        subtitle: contractEndpoints(entry),
        metadata: contractMetadata(entry),
        payload: entry.link.payload,
        notes: entry.link.notes,
      })),
    },
    {
      title: COMPONENT_SECTION,
      entries: blocks.map(entry => ({
        heading: blockHeading(entry),
        subtitle: entry.block.subtitle,
        metadata: [],
        notes: entry.block.notes,
      })),
    },
  ]
  const width = A4.width - 2 * MARGIN
  const bottom = A4.height - MARGIN - FOOTER_HEIGHT - 8
  const top = MARGIN + TITLE_HEIGHT
  let pages = 1
  let y = bottom
  let group: string | undefined

  const wrap = (text: string, size: number, face: Face, lineWidth: number, preserve = false) => {
    pdf.font(face).fontSize(size)
    return wrapText(text, lineWidth, value => pdf.widthOfString(value), preserve)
  }
  const lineHeight = (face: Face, size: number) => {
    pdf.font(face).fontSize(size)
    return Math.max(size * 1.26, pdf.currentLineHeight(true))
  }

  for (const section of sections) {
    if (!section.entries.length) continue

    const newPage = () => {
      addPage(pdf, A4.width, A4.height, scene.document.title, ++pages, measure)
      putText(pdf, section.title, MARGIN, MARGIN, 17, "bold")
      y = top
      group = undefined
    }
    newPage()

    for (const entry of section.entries) {
      const groupLines = entry.interfaceName ? wrap(entry.interfaceName, 12, "bold", width) : []
      const heading = wrap(entry.heading, 11, "bold", width)
      const subtitle = entry.subtitle?.trim() ? wrap(entry.subtitle, 9.5, "sans", width) : []
      const weights = entry.metadata.map(cell =>
        cell.caption === "Message type" ? 2.6 : cell.caption === "Frame" ? 1.2 : 1,
      )
      const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1
      let colX = MARGIN
      const meta = entry.metadata.map((cell, i) => {
        const w = width * (weights[i]! / totalWeight)
        const x = colX
        colX += w
        return { caption: cell.caption, x, lines: wrap(cell.text, 9, "sans", w - 10) }
      })
      const payload = entry.payload ? wrap(entry.payload, 8.5, "mono", width - 16, true) : []
      const notes = entry.notes?.trim() ? wrap(entry.notes, 9, "sans", width) : []
      const indentHeight = lineHeight("sans", 9.5)
      const headingHeight = lineHeight("bold", 11)
      const groupLineHeight = lineHeight("bold", 12)
      const bodyHeight = lineHeight("sans", 9)
      const payloadLineHeight = lineHeight("mono", 8.5)
      const labelHeight = Math.max(lineHeight("bold", 9), lineHeight("monoBold", 9)) + 3
      const metaCaptionHeight = lineHeight("bold", 8) + 2
      const groupHeight = groupLines.length ? groupLines.length * groupLineHeight + 9 : 0
      const introHeight = heading.length * headingHeight + subtitle.length * indentHeight + 6
      const metaRows = Math.max(0, ...meta.map(cell => cell.lines.length))
      const metaHeight = meta.length ? metaCaptionHeight + metaRows * bodyHeight + 8 : 0
      const payloadHeight = payload.length ? labelHeight + 12 + payload.length * payloadLineHeight + 8 : 0
      const notesHeight = notes.length ? labelHeight + notes.length * bodyHeight + 8 : 0
      const entryHeight = introHeight + metaHeight + payloadHeight + notesHeight + 8
      let firstContentHeight = 0
      if (meta.length) firstContentHeight = metaCaptionHeight + bodyHeight
      else if (payload.length) firstContentHeight = labelHeight + 12 + payloadLineHeight
      else if (notes.length) firstContentHeight = labelHeight + bodyHeight
      const pendingGroupHeight = entry.interfaceName !== group ? groupHeight : 0
      const fullEntryFitsNextPage = entryHeight + groupHeight <= bottom - top
      const needsFreshPage = fullEntryFitsNextPage && y + entryHeight + pendingGroupHeight > bottom
      const orphanedIntro = y + introHeight + firstContentHeight + pendingGroupHeight > bottom
      if (needsFreshPage || orphanedIntro) newPage()

      const drawGroup = () => {
        if (!groupLines.length) return
        for (const line of groupLines) {
          putText(pdf, line, MARGIN, y, 12, "bold")
          y += groupLineHeight
        }
        pdf.moveTo(MARGIN, y).lineTo(MARGIN + width, y).lineWidth(0.7).stroke(RULE)
        y += 9
        group = entry.interfaceName
      }
      const continuation = () => {
        newPage()
        drawGroup()
        const title = fitText(entry.heading, width - measure(CONTINUED, 9, true), 9, true, measure)
        putText(pdf, title + CONTINUED, MARGIN, y, 9, "bold")
        y += labelHeight + 3
      }

      if (entry.interfaceName !== group) drawGroup()
      for (const line of heading) {
        putText(pdf, line, MARGIN, y, 11, "bold")
        y += headingHeight
      }
      for (const line of subtitle) {
        putText(pdf, line, MARGIN, y, 9.5, "sans", MUTED)
        y += indentHeight
      }
      y += 6

      if (meta.length) {
        let index = 0
        while (index < metaRows) {
          if (y + metaCaptionHeight + bodyHeight > bottom) continuation()
          for (const cell of meta) {
            putText(pdf, cell.caption, cell.x, y, 8, "bold", MUTED)
          }
          y += metaCaptionHeight
          const rows = Math.min(metaRows - index, Math.floor((bottom - y) / bodyHeight))
          for (let row = 0; row < rows; row++) {
            for (const cell of meta) {
              putText(pdf, cell.lines[index + row] ?? "", cell.x, y, 9, "sans")
            }
            y += bodyHeight
          }
          index += rows
        }
        y += 8
      }

      let payloadIndex = 0
      while (payloadIndex < payload.length) {
        const padding = 6
        const minimum = labelHeight + padding * 2 + payloadLineHeight
        if (y + minimum > bottom) continuation()
        const caption = payloadIndex === 0 ? PAYLOAD : PAYLOAD + CONTINUED
        putText(pdf, caption, MARGIN, y, 9, "monoBold")
        y += labelHeight
        const rows = Math.min(payload.length - payloadIndex, Math.floor((bottom - y - padding * 2) / payloadLineHeight))
        const boxHeight = rows * payloadLineHeight + padding * 2
        pdf.rect(MARGIN, y, width, boxHeight).lineWidth(0.7).fillAndStroke("#F8FAFC", RULE)
        for (let row = 0; row < rows; row++) {
          putText(pdf, payload[payloadIndex + row]!, MARGIN + 8, y + padding + row * payloadLineHeight, 8.5, "mono")
        }
        y += boxHeight + 8
        payloadIndex += rows
      }

      let notesIndex = 0
      while (notesIndex < notes.length) {
        if (y + labelHeight + bodyHeight > bottom) continuation()
        putText(pdf, notesIndex === 0 ? NOTES : NOTES + CONTINUED, MARGIN, y, 9, "bold")
        y += labelHeight
        const rows = Math.min(notes.length - notesIndex, Math.floor((bottom - y) / bodyHeight))
        for (let row = 0; row < rows; row++) {
          putText(pdf, notes[notesIndex + row]!, MARGIN, y, 9, "sans")
          y += bodyHeight
        }
        notesIndex += rows
      }
      if (notes.length) y += 8

      if (y + 8 <= bottom) {
        pdf.moveTo(MARGIN, y).lineTo(MARGIN + width, y).lineWidth(0.5).stroke(RULE)
      }
      y += 8
    }
  }
  return pages
}

export async function exportPdfToFile(
  diagram: Diagram,
  outPath: string,
  options: PdfOptions = {},
): Promise<{ bytes: number; pages: number; warnings: string[] }> {
  const legend = usedInterfaceLegend(diagram, options)
  const contracts = collectContracts(diagram)
  const fonts = await loadFonts(requiredCharacters(diagram, options, legend, contracts), options)
  const pdf = new PDFDocument({
    autoFirstPage: false,
    margin: 0,
    font: "",
    info: { Title: diagram.title, Creator: "Wirebox", Subject: "System architecture and interface specification" },
  })
  for (const face of Object.keys(fonts) as Face[]) pdf.registerFont(face, fonts[face])
  pdf.font("sans")
  const measure: TextMeasurer = (text, size, bold) => pdf.font(bold ? "bold" : "sans").fontSize(size).widthOfString(text)
  const scene = buildExportScene(diagram, measure, options)
  const overview = selectOverview(scene, legend, measure, options.page)
  const warnings = sceneWarnings(scene)
  const standardPage = [A4, A3].some(size =>
    (size.width === overview.width && size.height === overview.height) ||
    (size.height === overview.width && size.width === overview.height),
  )
  if (!standardPage) warnings.push("The overview uses a custom page size to keep diagram labels readable.")
  if (overview.scale < MIN_SCALE) warnings.push("Some diagram labels are smaller than the recommended print size.")
  if (overview.legendScale < 1) warnings.push("The interface legend uses reduced text size to fit the requested page.")

  const destination = resolve(outPath)
  const handle = await open(destination, "wx")
  const output = handle.createWriteStream()
  const writing = pipeline(pdf, output)
  let pages: number
  try {
    drawOverview(pdf, scene, overview, options, measure)
    pages = drawSpecifications(pdf, scene, measure)
    pdf.end()
  } catch (error) {
    pdf.destroy()
    await writing.catch(() => undefined)
    throw error
  }
  await writing
  return { bytes: output.bytesWritten, pages, warnings }
}
