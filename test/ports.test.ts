import assert from "node:assert/strict"
import test from "node:test"
import { createEmptyDiagram, insertPort, removePort, reorderPort, validateDiagram } from "../src/core/model.ts"
import type { Block, Link } from "../src/core/model.ts"

test("port edits preserve the identity of connected endpoints", () => {
  const block: Block = {
    id: "controller",
    x: 0,
    y: 0,
    w: 160,
    h: 96,
    title: "Controller",
    borderStyle: "solid",
    tone: "neutral",
    ports: {
      top: [],
      right: [
        { id: "telemetry", label: "Telemetry" },
        { id: "command", label: "Command" },
        { id: "status", label: "Status" },
      ],
      bottom: [],
      left: [],
    },
  }
  const endpoints = [["telemetry", "command"], ["command", "status"], ["status", "telemetry"]] as const
  const links: Link[] = endpoints.map(([from, to], index) => ({
    id: `link-${index}`,
    from: { blockId: block.id, portId: from },
    to: { blockId: block.id, portId: to },
    interfaceId: "can",
    direction: "one-way",
    lineStyle: "solid",
    label: "",
  }))
  const original = { ...createEmptyDiagram("Test"), blocks: [block], links }

  const inserted = insertPort(original, block.id, "right", 1)
  const insertedPort = inserted.blocks[0]!.ports.right[1]!
  const reordered = reorderPort(inserted, block.id, "right", 0, 3)
  const removed = removePort(reordered, block.id, insertedPort.id)
  assert.ok(removed.ok)

  const ports = removed.diagram.blocks[0]!.ports.right
  assert.deepEqual(ports.map(port => port.id), ["command", "status", "telemetry"])
  assert.equal(ports[0], block.ports.right[1])
  assert.equal(ports[1], block.ports.right[2])
  assert.equal(ports[2], block.ports.right[0])
  assert.deepEqual(removed.diagram.links.map(link => [link.from.portId, link.to.portId]), endpoints)
  assert.deepEqual(validateDiagram(removed.diagram), [])
})
