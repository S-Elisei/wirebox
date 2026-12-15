---
name: wirebox
description: Create, edit, inspect, visually explain, and export Wirebox system architecture diagrams with uniform per-side block ports and typed communication contracts (CAN, ROS2, SHM, UART, GMSL, Ethernet, Modbus, Power, Signal).
---

# Wirebox Architecture Diagrams

Use the `wirebox` MCP tools to draw, inspect, edit, and export clean engineering architecture diagrams without UML bloat.

## Document References (`ref`)

Every diagram operation takes a `ref`:
- Managed plugin workspace: `{ "root": "data", "path": "my_system.wirebox.json" }` (stored under `${PLUGIN_DATA}/diagrams/`).
- Project repository file: `{ "root": "file", "path": "C:/path/to/repo/docs/arch.wirebox.json" }` (must end with `.wirebox.json`).

## Workflow

1. **Discover or open**:
   - Call `list` to inspect managed diagrams.
   - Call `open` (optionally with `ref`) to open the interactive editor in the side pane or global view.
   - Call `preview` with `ref` (and optional `focusId`) to render a clean interactive diagram inline inside the conversation when explaining an architecture.

2. **Author a new diagram**:
   - Define components as `blocks` with descriptive stable IDs (`planner_big`, `rt_controller`, `can_driver`) and ordered per-side `ports` (`top`, `right`, `bottom`, `left`). Ports on each side distribute uniformly automatically.
   - Choose accurate `interfaceId` presets (`can`, `ros2`, `shm`, `uart`, `gmsl`, `ethernet`, `modbus`, `power`, `signal`) or add custom interfaces to `diagram.interfaces`.
   - Keep on-canvas `link.label` short and readable. Put exact engineering details into the link's contract fields:
     - `frame`: coordinate frame or domain when relevant (`map`, `odom`, `base_link`).
     - `rate`: update rate or trigger (`100 Hz`, `10 Hz`, `event`, `1 Mbps`).
     - `msgType`: message/packet type (`nav_msgs/DriveCmd`, `CAN 0x201`).
     - `payload`: multiline field/type/unit schema (rendered cleanly in the inspector and on PDF Page 2+ instead of cluttering the canvas).
     - `notes`: invariants, timeouts, failure semantics.
   - **Shared trunks & E3 junctions**: connecting multiple wire links of the same `interfaceId` to a shared port automatically routes them along a common trunk and draws E3 junction dots at branch points (no manual junction nodes needed).
   - **EDA net labels (`display: "label"`)**: for high-fan-out or cross-cutting signals (`move_permission`, `e_stop`, `24V`, `/tf`, `report`) that would otherwise clutter the canvas, set `display: "label"` on the `Link` to draw compact directional flags at the ports while keeping full search, net highlighting, and PDF specification entries. Unpaired stubs can also be placed on a port via `port.netLabel`.
   - Call `create` with `{ ref, diagram, layout: true }` to build and auto-lay out the graph, then add `groups` (visual subsystem frames) or `notes` via `edit` if helpful.

3. **Polish geometry before showing the user**:
   - `create`, `edit`, and `layout` report a one-line `Geometry:` summary automatically.
   - Whenever avoidable crossings, port-order hints, label overlaps, group-header hits, truncated titles, or minor jogs are reported, call `diagnose` to get exact coordinates and actionable fixes. Layout-forced crossings that cannot be removed without moving blocks are not flagged as defects.
   - Call `layout` with `{ portsOnly: true }` to reorder block ports by target barycenter without moving manually positioned blocks, then apply any remaining port-side, gap, width, or alignment fixes via `edit` until `diagnose` is clean before calling `open` or `preview`.

4. **Edit safely**:
   - Read current `revision` from `list`, `read`, `inspect`, or `create`.
   - Apply atomic batches via `edit` (`put`, `remove`, `title`) with `expectedRevision`. Preserve existing block and port IDs so existing links keep their meaning.
   - If `REVISION_CONFLICT` occurs (for example after user edits in the side pane), re-read before retrying.

5. **Inspect and search**:
   - Use `search` to locate blocks, topics, frames, or fields inside multiline `payload` schemas.
   - Use `inspect` on a specific entity ID to read its full contract and adjacent link IDs.

6. **Export deliverables**:
   - Call `export` with `format: "pdf"` (vector diagram + interface legend on Page 1; automatic Interface & Message Specification table on Page 2+), `"html"` (offline single-file interactive viewer with pan/zoom, contract inspection, interface filter, and search), or `"svg"`.
   - Report any export warnings and return clickable `file:///` links to the generated files.
