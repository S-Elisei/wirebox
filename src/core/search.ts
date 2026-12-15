import { compareIds, SideSchema } from "./model.ts"
import type { Diagram, EntityKind, Id } from "./model.ts"

export interface SearchHit {
  kind: EntityKind
  id: Id
  field: string
  excerpt: string
  line?: number
}

const EXCERPT_LENGTH = 160

function matchExcerpt(text: string, index: number, queryLength: number): string {
  if (text.length <= EXCERPT_LENGTH) return text

  const context = Math.max(0, Math.floor((EXCERPT_LENGTH - queryLength) / 2))
  let start = Math.max(0, Math.min(index - context, text.length - EXCERPT_LENGTH))
  let end = start + EXCERPT_LENGTH
  // Keep surrogate pairs intact at the excerpt boundaries.
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--
  if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end++
  const prefix = start > 0 ? "…" : ""
  const suffix = end < text.length ? "…" : ""
  return prefix + text.slice(start, end) + suffix
}

export function searchDiagram(
  diagram: Diagram,
  query: string,
  options?: { limit?: number; offset?: number },
): { hits: SearchHit[]; total: number } {
  const needle = query.trim().normalize("NFC").toLowerCase()
  if (needle.length === 0) return { hits: [], total: 0 }

  const matches: { rank: number; hit: SearchHit }[] = []

  function matchField(kind: EntityKind, id: Id, field: string, value?: string, line?: number) {
    if (!value) return
    const text = value.normalize("NFC")
    const normalized = text.toLowerCase()
    const index = normalized.indexOf(needle)
    if (index < 0) return

    let rank = 4
    if (normalized === needle) rank = 0
    else if (index === 0) rank = 1
    else if (field === "msgType" || field === "frame") rank = 2
    else if (field === "payload") rank = 3

    // Lowercasing a character can expand it into multiple code points.
    let excerptIndex = index
    if (text.length > EXCERPT_LENGTH && normalized.length !== text.length) {
      excerptIndex = 0
      let foldedLength = 0
      for (const character of text) {
        foldedLength += character.toLowerCase().length
        if (foldedLength > index) break
        excerptIndex += character.length
      }
    }
    const hit: SearchHit = { kind, id, field, excerpt: matchExcerpt(text, excerptIndex, needle.length) }
    if (line !== undefined) hit.line = line
    matches.push({ rank, hit })
  }

  for (const link of diagram.links) {
    matchField("link", link.id, "label", link.label)
    matchField("link", link.id, "rate", link.rate)
    matchField("link", link.id, "msgType", link.msgType)
    matchField("link", link.id, "frame", link.frame)
    if (link.payload) {
      for (const [index, line] of link.payload.split(/\r\n?|\n/).entries()) {
        matchField("link", link.id, "payload", line, index + 1)
      }
    }
    matchField("link", link.id, "notes", link.notes)
  }

  for (const block of diagram.blocks) {
    matchField("block", block.id, "title", block.title)
    matchField("block", block.id, "subtitle", block.subtitle)
    matchField("block", block.id, "notes", block.notes)
    for (const side of SideSchema.options) {
      for (const port of block.ports[side]) {
        matchField("block", block.id, "port.label", port.label)
      }
    }
  }

  for (const definition of diagram.interfaces) matchField("interface", definition.id, "name", definition.name)
  for (const group of diagram.groups) matchField("group", group.id, "label", group.label)
  for (const note of diagram.notes) matchField("note", note.id, "text", note.text)

  matches.sort((a, b) => a.rank - b.rank || compareIds(a.hit.id, b.hit.id))
  const offset = Math.max(0, Math.trunc(options?.offset ?? 0))
  const limit = Math.max(0, Math.trunc(options?.limit ?? 50))
  const hits = matches.slice(offset, offset + limit).map(({ hit }) => hit)
  return { hits, total: matches.length }
}
