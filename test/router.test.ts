import assert from "node:assert/strict"
import { test } from "node:test"
import { computeAllPortGeometry, expandRect, segmentIntersectsRectStrict } from "../src/core/geometry.ts"
import { createEmptyDiagram } from "../src/core/model.ts"
import type { Block, Diagram, Link, Point } from "../src/core/model.ts"
import { BLOCK_OBSTACLE_MARGIN, routeLinks } from "../src/core/router.ts"

test("routes around a block and keeps the fixed segment after moving an endpoint", () => {
  const source: Block = {
    id: "source", title: "Source", x: 0, y: 0, w: 80, h: 80, tone: "neutral", borderStyle: "solid",
    ports: { top: [], right: [{ id: "out" }], bottom: [], left: [] },
  }
  const obstacle: Block = {
    id: "obstacle", title: "Obstacle", x: -20, y: 120, w: 160, h: 60, tone: "neutral", borderStyle: "solid",
    ports: { top: [], right: [], bottom: [], left: [] },
  }
  const target: Block = {
    id: "target", title: "Target", x: 40, y: 250, w: 80, h: 80, tone: "neutral", borderStyle: "solid",
    ports: { top: [], right: [], bottom: [], left: [{ id: "in" }] },
  }
  const link: Link = {
    id: "wire", from: { blockId: source.id, portId: "out" }, to: { blockId: target.id, portId: "in" },
    interfaceId: "signal", label: "", direction: "one-way", lineStyle: "solid",
  }
  const diagram: Diagram = { ...createEmptyDiagram("Routing"), blocks: [source, obstacle, target], links: [link] }
  const obstacleMargin = expandRect(obstacle, BLOCK_OBSTACLE_MARGIN)
  const first = { x: 200, y: 90 }
  const second = { x: 200, y: 205 }
  const constrained: Link = { ...link, waypoints: [{ ...first, axisToNext: "y" }, second] }
  const moved = { ...target, x: target.x + 32, y: target.y + 8 }
  const scenarios = [
    diagram,
    { ...diagram, links: [constrained] },
    { ...diagram, blocks: [source, obstacle, moved], links: [constrained] },
  ]

  for (const scenario of scenarios) {
    const geometry = computeAllPortGeometry(scenario.blocks)
    const route = routeLinks(scenario, geometry).get(link.id)
    assert.ok(route)
    assert.equal(route.issue, undefined)
    assert.deepEqual(route.points[0], geometry.get(source.id)?.get("out")?.point)
    assert.deepEqual(route.points.at(-1), geometry.get(target.id)?.get("in")?.point)

    let fixedSegmentFound = false
    for (let i = 1; i < route.points.length; i++) {
      const from: Point = route.points[i - 1]!
      const to: Point = route.points[i]!
      assert.ok(from.x === to.x || from.y === to.y)
      assert.equal(segmentIntersectsRectStrict(from, to, obstacleMargin), false)
      if (from.x === first.x && to.x === second.x &&
          Math.min(from.y, to.y) <= Math.min(first.y, second.y) &&
          Math.max(from.y, to.y) >= Math.max(first.y, second.y)) {
        fixedSegmentFound = true
      }
    }
    if (scenario.links[0]?.waypoints) assert.ok(fixedSegmentFound)
  }
})
