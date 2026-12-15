import { SideSchema } from "./model.ts"
import type { Block, Id, Point, Side } from "./model.ts"

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface PortGeometry {
  point: Point
  normal: Point
  side: Side
  index: number
}

const PORT_NORMALS: Record<Side, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
}

export function computePortGeometry(block: Block): Map<Id, PortGeometry> {
  const geometry = new Map<Id, PortGeometry>()
  for (const side of SideSchema.options) {
    const ports = block.ports[side]
    for (const [index, port] of ports.entries()) {
      const t = (index + 1) / (ports.length + 1)
      let point: Point
      switch (side) {
        case "top":
          point = { x: block.x + t * block.w, y: block.y }
          break
        case "right":
          point = { x: block.x + block.w, y: block.y + t * block.h }
          break
        case "bottom":
          point = { x: block.x + t * block.w, y: block.y + block.h }
          break
        case "left":
          point = { x: block.x, y: block.y + t * block.h }
          break
      }
      geometry.set(port.id, { point, normal: { ...PORT_NORMALS[side] }, side, index })
    }
  }
  return geometry
}

export function computeAllPortGeometry(blocks: readonly Block[]): Map<Id, Map<Id, PortGeometry>> {
  const geometry = new Map<Id, Map<Id, PortGeometry>>()
  for (const block of blocks) {
    geometry.set(block.id, computePortGeometry(block))
  }
  return geometry
}

export function computeRecommendedBlockSize(block: Block): { minW: number; minH: number } {
  const horizontalCount = Math.max(block.ports.top.length, block.ports.bottom.length)
  const verticalCount = Math.max(block.ports.left.length, block.ports.right.length)
  return {
    minW: Math.max(80, 18 * (horizontalCount + 1)),
    minH: Math.max(48, 18 * (verticalCount + 1)),
  }
}

export function computeArrowheadPolygon(tip: Point, from: Point): [Point, Point, Point] {
  const dx = tip.x - from.x
  const dy = tip.y - from.y
  const length = Math.hypot(dx, dy)
  if (length === 0) return [tip, tip, tip]
  const nx = dx / length
  const ny = dy / length
  const baseX = tip.x - 8 * nx
  const baseY = tip.y - 8 * ny
  return [
    tip,
    { x: baseX - 3.5 * ny, y: baseY + 3.5 * nx },
    { x: baseX + 3.5 * ny, y: baseY - 3.5 * nx },
  ]
}

export function expandRect(rect: Rect, margin: number): Rect {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    w: rect.w + 2 * margin,
    h: rect.h + 2 * margin,
  }
}

export function pointInRectStrict(point: Point, rect: Rect): boolean {
  return point.x > rect.x && point.x < rect.x + rect.w &&
    point.y > rect.y && point.y < rect.y + rect.h
}

export function segmentIntersectsRectStrict(from: Point, to: Point, rect: Rect): boolean {
  if (rect.w <= 0 || rect.h <= 0) return false

  // Clip the segment parameter against the open interior on each axis.
  let enter = 0
  let leave = 1
  for (const axis of ["x", "y"] as const) {
    const start = from[axis]
    const delta = to[axis] - start
    const low = rect[axis]
    const high = low + (axis === "x" ? rect.w : rect.h)
    if (delta === 0) {
      if (start <= low || start >= high) return false
      continue
    }
    const a = (low - start) / delta
    const b = (high - start) / delta
    enter = Math.max(enter, Math.min(a, b))
    leave = Math.min(leave, Math.max(a, b))
    if (enter >= leave) return false
  }
  return true
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return Math.max(a.x, b.x) < Math.min(a.x + a.w, b.x + b.w) &&
    Math.max(a.y, b.y) < Math.min(a.y + a.h, b.y + b.h)
}

export function polylineBounds(points: readonly Point[]): Rect {
  if (points.length === 0) return { x: 0, y: 0, w: 0, h: 0 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}
