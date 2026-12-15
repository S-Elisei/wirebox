import { computeArrowheadPolygon, rectsOverlap } from "../core/geometry.ts"
import type { Rect } from "../core/geometry.ts"
import { compareIds } from "../core/model.ts"
import type { Diagram, Point } from "../core/model.ts"
import { OPTIONAL_LINK_DASH, TONE_PALETTE } from "../core/presets.ts"
import { buildScene, NOTE_SIZE } from "../core/scene.ts"
import type { Scene, TextMeasurer } from "../core/scene.ts"
import type { ExportOptions } from "../shared/protocol.ts"

const INK = "#182436"
const MUTED = "#526477"
const LIGHT_BORDER = "#CBD5E1"
const measureSvgText: TextMeasurer = (text, size, bold) => Array.from(text).length * size * (bold ? 0.65 : 0.6)
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

interface Stroke {
  color: string
  width: number
  dash?: readonly number[]
}

export type Primitive =
  | { kind: "rect"; rect: Rect; fill: string; stroke?: Stroke; opacity?: number }
  | { kind: "line"; points: readonly Point[]; stroke: Stroke }
  | { kind: "polygon"; points: readonly Point[]; fill: string; stroke?: Stroke }
  | { kind: "circle"; center: Point; radius: number; fill: string; stroke: Stroke }
  | { kind: "text"; x: number; y: number; text: string; size: number; color: string; bold?: boolean }

interface DrawingGroup {
  id?: string
  title?: string
  items: Primitive[]
}

export function fitText(text: string, width: number, size: number, bold: boolean, measure: TextMeasurer): string {
  if (measure(text, size, bold) <= width) return text
  const ending = "…"
  if (measure(ending, size, bold) > width) return ""

  const boundaries = Array.from(graphemes.segment(text), segment => segment.index)
  let low = 0
  let high = boundaries.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const candidate = text.slice(0, boundaries[middle]) + ending
    if (measure(candidate, size, bold) <= width) low = middle
    else high = middle - 1
  }
  return text.slice(0, boundaries[low]).trimEnd() + ending
}

export function buildExportScene(diagram: Diagram, measureText: TextMeasurer, options: ExportOptions): Scene {
  return buildScene(diagram, {
    measureText,
    showInterfaceBadges: options.badges === true,
    showContractCallouts: options.callouts !== false,
  })
}

export function sceneWarnings(scene: Scene): string[] {
  const labels = {
    "blocked-route": "Unresolved route",
    "waypoint-in-block": "Waypoint intersects a block",
    "label-overlap": "Overlapping annotation",
    "text-overflow": "Crowded port labels",
  }
  return scene.issues.map(issue => labels[issue.kind] + " (" + issue.entityId + ").")
}

export interface LegendEntry {
  label: string
  stroke: Stroke
}

export function usedInterfaceLegend(diagram: Diagram, options: ExportOptions): LegendEntry[] {
  if (options.legend === false) return []
  const used = new Set(diagram.links.map(link => link.interfaceId))
  for (const block of diagram.blocks) {
    for (const ports of Object.values(block.ports)) {
      for (const port of ports) {
        if (port.netLabel) used.add(port.netLabel.interfaceId)
      }
    }
  }
  const interfaces = diagram.interfaces.filter(item => used.has(item.id))
  interfaces.sort((a, b) => compareIds(a.name, b.name) || compareIds(a.id, b.id))
  const entries: LegendEntry[] = interfaces.map(({ name, color, width, dash }) => ({
    label: name,
    stroke: { color, width, dash },
  }))
  if (diagram.links.some(link => link.lineStyle === "dashed")) {
    entries.push({ label: "Optional link", stroke: { color: MUTED, width: 1.8, dash: OPTIONAL_LINK_DASH } })
  }
  return entries
}

export function* drawScene(scene: Scene, options: ExportOptions, measure: TextMeasurer): Iterable<DrawingGroup> {
  const diagram = scene.document
  const interfaceById = new Map(diagram.interfaces.map(iface => [iface.id, iface]))
  const blockById = new Map(diagram.blocks.map(block => [block.id, block]))
  const blockIndices = new Map(scene.contracts.blocks.map(({ block, index }) => [block.id, index]))
  const titleRegions = new Map<string, Rect[]>()

  // Frames sit below connectors and components.
  for (const group of diagram.groups) {
    const tone = TONE_PALETTE[group.tone]
    const dash = group.borderStyle === "dashed" ? OPTIONAL_LINK_DASH : []
    const title = fitText(group.label, group.w - 16, 12, true, measure)
    const items: Primitive[] = [
      { kind: "rect", rect: group, fill: tone.fill, opacity: 0.25, stroke: { color: tone.border, width: 1.2, dash } },
    ]
    if (title && group.h >= 19) {
      const y = group.labelPosition === "top-left" ? group.y + 4 : group.y + group.h - 16
      items.push({ kind: "text", x: group.x + 8, y, text: title, size: 12, color: INK, bold: true })
    }
    yield { id: "group-" + group.id, title: group.label, items }
  }

  // Each connector uses the route and arrowhead geometry shared with the editor.
  for (const link of diagram.links) {
    const route = scene.routes.get(link.id)
    if (!route) continue
    const iface = interfaceById.get(link.interfaceId)!
    const points = route.points
    const dash = link.lineStyle === "dashed" ? OPTIONAL_LINK_DASH : iface.dash
    const stroke = { color: iface.color, width: iface.width, dash }
    const items: Primitive[] = [{ kind: "line", points, stroke }]
    if (link.direction !== "none") {
      const arrow = computeArrowheadPolygon(points.at(-1)!, points.at(-2)!)
      items.push({ kind: "polygon", points: arrow, fill: iface.color })
    }
    if (link.direction === "bidirectional") {
      const arrow = computeArrowheadPolygon(points[0]!, points[1]!)
      items.push({ kind: "polygon", points: arrow, fill: iface.color })
    }
    const from = blockById.get(link.from.blockId)!.title
    const to = blockById.get(link.to.blockId)!.title
    const arrow = link.direction === "bidirectional" ? " ↔ " : link.direction === "none" ? " — " : " → "
    const title = [link.label, iface.name, from + arrow + to].filter(Boolean).join(" · ")
    yield { id: "link-" + link.id, title, items }
  }

  // Automatic E3 junction dots on shared multi-branch trunks.
  if (scene.junctions.length) {
    const items: Primitive[] = scene.junctions.map(junction => {
      const color = interfaceById.get(junction.interfaceId)!.color
      return { kind: "circle", center: junction.point, radius: 3.3, fill: color, stroke: { color, width: 0.5 } }
    })
    yield { id: "junctions", items }
  }

  // EDA net-label flags (both connected display:"label" links and unpaired port stubs).
  for (const flag of scene.netFlags) {
    const iface = interfaceById.get(flag.interfaceId)!
    const dash = flag.isStub ? [4, 3] : (flag.lineStyle === "dashed" ? OPTIONAL_LINK_DASH : iface.dash)
    const items: Primitive[] = [
      { kind: "line", points: flag.stub, stroke: { color: iface.color, width: iface.width, dash } },
    ]
    if ((flag.side === "top" || flag.side === "bottom") && flag.direction !== "none") {
      if (flag.role === "in" || flag.direction === "bidirectional") {
        items.push({ kind: "polygon", points: computeArrowheadPolygon(flag.stub[0], flag.stub[1]), fill: iface.color })
      }
      if (flag.role === "out" || flag.direction === "bidirectional") {
        items.push({ kind: "polygon", points: computeArrowheadPolygon(flag.stub[1], flag.stub[0]), fill: iface.color })
      }
    }
    items.push({
      kind: "polygon",
      points: flag.polygon,
      fill: "#FFFFFF",
      stroke: { color: iface.color, width: 1.4, dash: flag.isStub ? [4, 3] : (flag.lineStyle === "dashed" ? OPTIONAL_LINK_DASH : []) },
    })
    const displayText = flag.callout ? `${flag.label} ${flag.callout}` : flag.label
    const textWidth = measure(displayText, 11, true)
    items.push({
      kind: "text",
      x: flag.textCenter.x - textWidth / 2,
      y: flag.textCenter.y - 6,
      text: displayText,
      size: 11,
      color: INK,
      bold: true,
    })
    yield { id: "netflag-" + flag.blockId + "-" + flag.portId, title: `${flag.label} (${iface.name})`, items }
  }

  // Draw each component and reserve its text area before placing port labels.
  for (const block of diagram.blocks) {
    const tone = TONE_PALETTE[block.tone]
    const dash = block.borderStyle === "dashed" ? OPTIONAL_LINK_DASH : []
    const items: Primitive[] = [
      { kind: "rect", rect: block, fill: tone.fill, stroke: { color: tone.border, width: 1.4, dash } },
    ]
    const geometry = scene.portGeometry.get(block.id)!
    for (const { point } of geometry.values()) {
      items.push({ kind: "circle", center: point, radius: 2.5, fill: "#FFFFFF", stroke: { color: tone.border, width: 1.1 } })
    }

    const captionRegions: Rect[] = []
    titleRegions.set(block.id, captionRegions)
    const number = blockIndices.get(block.id)
    const badge = number !== undefined && options.callouts !== false ? "[B" + number + "]" : ""
    const available = block.w - 10
    const badgeWidth = badge ? measure(badge, 10, true) + 6 : 0
    const badgeFits = badgeWidth > 0 && badgeWidth <= available && block.h >= 12
    const title = fitText(block.title, available - (badgeFits ? badgeWidth : 0), 14, true, measure)
    const description = fitText(block.subtitle ?? "", available, 11, false, measure)
    const hasSubtitle = description !== "" && block.h >= 32
    const titleY = block.y + (block.h - (hasSubtitle ? 30 : 16)) / 2
    const titleWidth = title ? measure(title, 14, true) : 0
    const rowWidth = titleWidth + (badgeFits ? badgeWidth : 0)
    const titleX = block.x + (block.w - rowWidth) / 2

    if (title && block.h >= 16) {
      captionRegions.push({ x: titleX - 2, y: titleY, w: titleWidth + 4, h: 16 })
      items.push({ kind: "text", x: titleX, y: titleY, text: title, size: 14, color: INK, bold: true })
    }
    if (badgeFits) {
      const x = titleX + titleWidth + 4
      captionRegions.push({ x: x - 2, y: titleY + 1, w: badgeWidth, h: 13 })
      items.push({ kind: "text", x, y: titleY + 2, text: badge, size: 10, color: MUTED, bold: true })
    }
    if (hasSubtitle) {
      const width = measure(description, 11)
      const x = block.x + (block.w - width) / 2
      captionRegions.push({ x: x - 2, y: titleY + 16, w: width + 4, h: 13 })
      items.push({ kind: "text", x, y: titleY + 16, text: description, size: 11, color: MUTED })
    }
    yield { id: "block-" + block.id, title: [block.title, block.subtitle].filter(Boolean).join(" — "), items }
  }

  // Keep inner labels away from component text, port markers and existing labels.
  for (const block of diagram.blocks) {
    const geometry = scene.portGeometry.get(block.id)!
    const occupied = titleRegions.get(block.id)!
    for (const { point } of geometry.values()) {
      occupied.push({ x: point.x - 4, y: point.y - 4, w: 8, h: 8 })
    }
    const items: Primitive[] = []
    for (const ports of Object.values(block.ports)) {
      for (const port of ports) {
        if (!port.label?.trim()) continue
        const { point, side } = geometry.get(port.id)!
        const w = measure(port.label, 10)
        const h = 10
        let x = point.x - w / 2
        let y = point.y - h / 2
        if (side === "top") y = point.y + 5
        if (side === "bottom") y = point.y - h - 5
        if (side === "left") x = point.x + 5
        if (side === "right") x = point.x - w - 5
        const rect = { x: x - 1, y, w: w + 2, h }
        const fits = rect.x >= block.x && y >= block.y && rect.x + rect.w <= block.x + block.w && y + h <= block.y + block.h
        if (!fits || occupied.some(other => rectsOverlap(rect, other))) continue
        occupied.push(rect)
        items.push({ kind: "text", x, y, text: port.label, size: 10, color: MUTED })
      }
    }
    if (items.length) yield { items }
  }

  for (const annotation of scene.annotations.values()) {
    const items: Primitive[] = []
    if (annotation.leader) {
      items.push({ kind: "line", points: annotation.leader, stroke: { color: MUTED, width: 0.8 } })
    }
    for (const part of annotation.parts) {
      const badge = part.kind !== "label" && part.kind !== "contract"
      const fill = badge ? "#F1F5F9" : "#FFFFFF"
      const stroke = badge ? { color: LIGHT_BORDER, width: 0.7 } : undefined
      if (stroke) items.push({ kind: "rect", rect: part.bounds, fill, stroke })
      else items.push({ kind: "rect", rect: part.bounds, fill })
      items.push({
        kind: "text", x: part.bounds.x + 4, y: part.bounds.y + 4, text: part.text,
        size: part.fontSize, color: part.kind === "label" ? INK : MUTED, bold: part.bold,
      })
    }
    yield { id: "annotation-" + annotation.linkId, items }
  }

  for (const note of diagram.notes) {
    const bounds = scene.noteBounds.get(note.id)!
    const size = NOTE_SIZE[note.size]
    const items: Primitive[] = []
    for (const [index, text] of note.text.split(/\r\n|\r|\n/).entries()) {
      items.push({
        kind: "text", x: bounds.x, y: bounds.y + index * size * 1.25, text, size,
        color: note.tone === "neutral" ? INK : TONE_PALETTE[note.tone].border,
        bold: note.size === "title",
      })
    }
    yield { id: "note-" + note.id, title: note.text, items }
  }
}

function escapeXml(value: string): string {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;")
}

function svgStroke(stroke: Stroke): string {
  const dash = stroke.dash?.length ? ' stroke-dasharray="' + stroke.dash.join(" ") + '"' : ""
  return ' stroke="' + escapeXml(stroke.color) + '" stroke-width="' + stroke.width + '"' + dash
}

function svgRect(rect: Rect, fill: string): string {
  return '<rect x="' + rect.x + '" y="' + rect.y + '" width="' + rect.w + '" height="' + rect.h +
    '" fill="' + escapeXml(fill) + '"'
}

function svgPrimitive(item: Primitive): string {
  switch (item.kind) {
    case "rect": {
      const opacity = item.opacity === undefined ? "" : ' fill-opacity="' + item.opacity + '"'
      const stroke = item.stroke ? svgStroke(item.stroke) : ""
      return svgRect(item.rect, item.fill) + opacity + stroke + "/>"
    }
    case "circle":
      return '<circle cx="' + item.center.x + '" cy="' + item.center.y + '" r="' + item.radius +
        '" fill="' + escapeXml(item.fill) + '"' + svgStroke(item.stroke) + "/>"
    case "line":
    case "polygon": {
      const coordinates = item.points.map(point => point.x + "," + point.y).join(" ")
      if (item.kind === "line") return '<polyline points="' + coordinates + '" fill="none"' + svgStroke(item.stroke) + "/>"
      const stroke = item.stroke ? svgStroke(item.stroke) : ""
      return '<polygon points="' + coordinates + '" fill="' + escapeXml(item.fill) + '"' + stroke + "/>"
    }
    case "text": {
      const weight = item.bold ? ' font-weight="700"' : ""
      return '<text x="' + item.x + '" y="' + (item.y + item.size * 0.85) + '" font-size="' + item.size +
        '" fill="' + escapeXml(item.color) + '"' + weight + "><tspan>" + escapeXml(item.text) + "</tspan></text>"
    }
  }
}

export function renderSvg(diagram: Diagram, options: ExportOptions = {}): { svg: string; warnings: string[] } {
  const scene = buildExportScene(diagram, measureSvgText, options)
  const legend = usedInterfaceLegend(diagram, options)
  const margin = 24
  const legendY = scene.bounds.y + scene.bounds.h + 20
  let legendWidth = 144
  for (const entry of legend) legendWidth = Math.max(legendWidth, 60 + measureSvgText(entry.label, 11))
  const legendHeight = legend.length ? 32 + legend.length * 19 : 0
  const viewBox = {
    x: scene.bounds.x - margin,
    y: scene.bounds.y - margin,
    w: Math.max(scene.bounds.w, legend.length ? legendWidth : 1) + 2 * margin,
    h: Math.max(scene.bounds.h, 1) + 2 * margin + (legend.length ? legendHeight + 20 : 0),
  }

  const { x, y, w, h } = viewBox
  const markup = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + [x, y, w, h].join(" ") +
      '" width="' + w + '" height="' + h + '" role="img" aria-labelledby="diagram-title"' +
      ' font-family="Arial, Liberation Sans, sans-serif" xml:space="preserve">',
    '<title id="diagram-title">' + escapeXml(diagram.title) + '</title>',
    svgRect(viewBox, "#FFFFFF") + "/>",
  ]

  for (const group of drawScene(scene, options, measureSvgText)) {
    if (group.id) markup.push('<g id="' + escapeXml(group.id) + '">')
    if (group.title) markup.push("<title>" + escapeXml(group.title) + "</title>")
    for (const item of group.items) markup.push(svgPrimitive(item))
    if (group.id) markup.push("</g>")
  }

  if (legend.length) {
    const left = scene.bounds.x
    markup.push('<g id="interface-legend">', "<title>Interface legend</title>")
    markup.push(svgPrimitive({
      kind: "rect", rect: { x: left, y: legendY, w: legendWidth, h: legendHeight },
      fill: "#FFFFFF", stroke: { color: LIGHT_BORDER, width: 1 },
    }))
    markup.push(svgPrimitive({ kind: "text", x: left + 10, y: legendY + 8, text: "Interfaces", size: 12, color: INK, bold: true }))
    for (const [index, entry] of legend.entries()) {
      const rowY = legendY + 28 + index * 19
      markup.push(svgPrimitive({
        kind: "line", points: [{ x: left + 10, y: rowY + 5 }, { x: left + 40, y: rowY + 5 }], stroke: entry.stroke,
      }))
      markup.push(svgPrimitive({ kind: "text", x: left + 49, y: rowY, text: entry.label, size: 11, color: INK }))
    }
    markup.push("</g>")
  }
  markup.push("</svg>", "")
  return { svg: markup.join("\n"), warnings: sceneWarnings(scene) }
}
