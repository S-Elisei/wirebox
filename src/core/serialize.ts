import { sortDiagramEntities } from "./model.ts"
import type { Diagram, Endpoint, Point, Port } from "./model.ts"

function roundCoordinate(value: number): number {
  return Number(value.toFixed(3)) + 0
}

function canonicalPoint({ x, y }: Point): Point {
  return { x: roundCoordinate(x), y: roundCoordinate(y) }
}

function canonicalRectangle({ id, x, y, w, h }: Point & { id: string; w: number; h: number }) {
  return {
    id,
    ...canonicalPoint({ x, y }),
    w: Math.max(0.001, roundCoordinate(w)),
    h: Math.max(0.001, roundCoordinate(h)),
  }
}

function normalizeLines(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

function canonicalPort({ id, label, netLabel }: Port): Port {
  return {
    id,
    ...(label ? { label } : {}),
    ...(netLabel ? {
      netLabel: {
        name: netLabel.name,
        interfaceId: netLabel.interfaceId,
        role: netLabel.role,
        ...(netLabel.lineStyle === "dashed" ? { lineStyle: "dashed" as const } : {}),
      },
    } : {}),
  }
}

function canonicalEndpoint({ blockId, portId }: Endpoint): Endpoint {
  return { blockId, portId }
}

export function canonicalizeDiagram(diagram: Diagram): Diagram {
  const { version, title, interfaces, groups, blocks, notes, links } = sortDiagramEntities(diagram)
  return {
    version,
    title,
    interfaces: interfaces.map(({ id, name, color, dash, width }) => ({
      id, name, color, dash: [...dash], width,
    })),
    groups: groups.map(group => ({
      ...canonicalRectangle(group),
      label: group.label,
      labelPosition: group.labelPosition,
      borderStyle: group.borderStyle,
      tone: group.tone,
    })),
    blocks: blocks.map(block => ({
      ...canonicalRectangle(block),
      title: block.title,
      ...(block.subtitle ? { subtitle: block.subtitle } : {}),
      ...(block.notes ? { notes: normalizeLines(block.notes) } : {}),
      borderStyle: block.borderStyle,
      tone: block.tone,
      ports: {
        top: block.ports.top.map(canonicalPort),
        right: block.ports.right.map(canonicalPort),
        bottom: block.ports.bottom.map(canonicalPort),
        left: block.ports.left.map(canonicalPort),
      },
    })),
    notes: notes.map(note => ({
      id: note.id,
      ...canonicalPoint(note),
      text: normalizeLines(note.text),
      size: note.size,
      tone: note.tone,
    })),
    links: links.map(link => ({
      id: link.id,
      from: canonicalEndpoint(link.from),
      to: canonicalEndpoint(link.to),
      interfaceId: link.interfaceId,
      direction: link.direction,
      lineStyle: link.lineStyle,
      ...(link.display === "label" ? { display: "label" as const } : {}),
      label: link.label,
      ...(link.rate ? { rate: link.rate } : {}),
      ...(link.msgType ? { msgType: link.msgType } : {}),
      ...(link.frame ? { frame: link.frame } : {}),
      ...(link.payload ? { payload: normalizeLines(link.payload) } : {}),
      ...(link.notes ? { notes: normalizeLines(link.notes) } : {}),
      ...(link.waypoints?.length ? {
        waypoints: link.waypoints.map(point => ({
          ...canonicalPoint(point),
          ...(point.axisToNext === undefined ? {} : { axisToNext: point.axisToNext }),
        })),
      } : {}),
    })),
  }
}

export function serializeDiagram(diagram: Diagram): string {
  return JSON.stringify(canonicalizeDiagram(diagram), null, 2) + "\n"
}
