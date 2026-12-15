import assert from "node:assert/strict"
import test from "node:test"
import { createEmptyDiagram, parseDiagram } from "../src/core/model.ts"
import type { Block, Diagram, Link } from "../src/core/model.ts"
import { serializeDiagram } from "../src/core/serialize.ts"

test("canonical round-trip preserves Cyrillic and ordered contract data", () => {
  const source: Block = {
    id: "source",
    x: -0,
    y: 4.1234,
    w: 100,
    h: 80,
    title: "Датчик",
    subtitle: "",
    borderStyle: "solid",
    tone: "blue",
    ports: { top: [], right: [{ id: "z", label: "Кадр" }, { id: "a" }], bottom: [], left: [] },
  }
  const target: Block = {
    ...source,
    id: "receiver",
    x: 300,
    title: "Приёмник",
    ports: { top: [], right: [], bottom: [], left: [{ id: "in" }] },
  }
  const link: Link = {
    id: "sample",
    from: { blockId: "source", portId: "z" },
    to: { blockId: "receiver", portId: "in" },
    interfaceId: "ros2",
    direction: "one-way",
    lineStyle: "solid",
    label: "Измерения",
    frame: "base_link",
    payload: "измерение:\r\n  ось: x\r\n    значение: 12  ",
    waypoints: [{ x: 240.1234, y: 96, axisToNext: "x" }, { x: 160, y: 96 }],
  }
  const diagram: Diagram = { ...createEmptyDiagram("Робот"), blocks: [source, target], links: [link] }

  const json = serializeDiagram(diagram)
  assert.ok(json.endsWith("\n"))
  assert.ok(!json.includes("\r"))
  const result = parseDiagram(JSON.parse(json))
  assert.ok(result.ok)
  const canonical = result.diagram

  assert.equal(canonical.title, "Робот")
  assert.deepEqual(canonical.blocks.map(block => block.id), ["receiver", "source"])
  const canonicalSource = canonical.blocks[1]!
  assert.equal(canonicalSource.title, "Датчик")
  assert.equal(canonicalSource.x, 0)
  assert.equal(canonicalSource.y, 4.123)
  assert.ok(!Object.hasOwn(canonicalSource, "subtitle"))
  assert.deepEqual(canonicalSource.ports.right, source.ports.right)
  assert.deepEqual(canonical.links[0], {
    ...link,
    payload: "измерение:\n  ось: x\n    значение: 12  ",
    waypoints: [{ x: 240.123, y: 96, axisToNext: "x" }, { x: 160, y: 96 }],
  })
  assert.equal(serializeDiagram(canonical), json)
})
