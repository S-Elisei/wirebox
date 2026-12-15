# Wirebox

Lightweight architecture diagram editor, viewer, exporter, and Antigravity MCP App plugin built for robotics and embedded/software system diagrams.

Wirebox strips away UML/BPMN clutter and focuses on four primitives — **Blocks**, **Groups**, **Notes**, and **Orthogonal Links** — plus two capabilities standard diagram tools miss:
- **Uniform per-side block ports**: assign any number of ports on `top`, `right`, `bottom`, and `left` with automatic even spacing and stable port IDs that preserve link attachments across edits and resizes.
- **Typed communication contracts**: attach interface presets (`CAN`, `ROS2`, `SHM`, `UART`, `GMSL`, `Ethernet`, `Modbus`, `Power`, `Signal`, or custom), coordinate `frame` (`map`, `odom`, `base_link`), `rate`, `msgType`, multiline `payload` schemas, and `notes` directly to links — inspected interactively on the canvas and exported as a clean specification table on PDF Page 2+.

---

## Quick Start

```powershell
npm ci
npm run build
npm run deploy
```

- **Inside Antigravity**: once deployed to `%USERPROFILE%\.gemini\config\plugins\wirebox`, open Wirebox from the side pane (`+` menu) or left sidebar, or ask the assistant to draw/preview/export a diagram via the `wirebox` MCP tools.
- **Standalone local browser editor**:
  ```powershell
  npm run serve -- examples/demo.wirebox.json
  ```
- **CLI exports**:
  ```powershell
  node dist/wirebox.cjs export examples/demo.wirebox.json --format pdf
  node dist/wirebox.cjs export examples/demo.wirebox.json --format html
  node dist/wirebox.cjs export examples/demo.wirebox.json --format svg
  ```
- **Deterministic layered auto-layout**:
  ```powershell
  node dist/wirebox.cjs layout examples/demo.wirebox.json --direction left-right
  ```

---

## Interactive Features

- **Direct port editing**: click a block to use floating `− N +` controls centered on each side, drag from any port handle to connect, or reorder/rename ports in the inspector.
- **Shared trunks & E3 junctions**: connecting multiple links of the same interface to a shared port automatically routes them along a common trunk with E3 junction dots at branch points.
- **EDA net labels (`display: "label"`)**: turn high-fan-out or cross-cutting signals (`move_permission`, `e_stop`, `24V`, `/tf`) into compact directional port flags without dragging wires across the canvas; unpaired stub labels can be attached directly to ports and pair automatically once matching ports are added.
- **EDA-style net highlighting & calm inspection**: left-click highlights a net (including all paired net-label flags across the diagram) without forcing the inspector open; right-click or double-click opens full properties, while hover shows full untruncated tooltips (`T` toggles live hover tracing).
- **Interactive interface legend**: click an interface (`CAN`, `SHM`, `ROS2`, ...) to highlight or filter its links without altering the file.
- **Full-text search (`Ctrl+K`)**: searches block titles, link labels, coordinate frames, message types, notes, and individual lines inside multiline `payload` schemas.
- **Agent geometry assistant (`diagnose` & `layout --ports-only`)**: classifies crossings into avoidable vs layout-forced, detects safe single-block alignment jogs, port-order inversions, label overlaps with exact gap deltas, group-header hits, and truncated titles, plus automatic barycenter port ordering.
- **Antigravity chat context**: click **Send selection to chat** in the inspector to attach the selected component or link contract to the next conversation turn.

---

## Exports

- **Vector PDF (`pdfkit`)**: Page 1 renders a crisp vector diagram with auto-selected A4/A3/custom sizing, Cyrillic TTF typography, and used-interface legend. Page 2+ automatically emits the **Interface & Message Specification** (`[L1]..[Ln]`) and **Component Notes** (`[B1]..[Bm]`).
- **Standalone Interactive HTML**: single offline `.html` file with zero external dependencies — pan/zoom, click-to-inspect contracts, interface highlight/filter, and search.
- **Clean SVG**: standalone vector markup with white background and optional legend.

---

## Architecture & File Format

Documents are stored as canonical, Git-diff-friendly `.wirebox.json` files (`version: 1`):
- `src/core/` — pure TypeScript data model (Zod 4), stable port operations, canonical serializer, rectilinear visibility-graph A* orthogonal router, Tarjan SCC layered auto-layout, shared scene builder, and search.
- `src/export/` — shared-scene vector SVG, native `pdfkit` PDF with Cyrillic font validation, and single-file HTML packager.
- `src/server/` — revision-controlled atomic file storage, MCP stdio server (`ui://wirebox/app.html` MCP App), loopback HTTP server, and CLI.
- `src/ui/` — Vanilla TypeScript + native SVG editor/viewer bundled by `esbuild` into one self-contained `dist/app.html`.
- `plugin/` — Antigravity plugin manifest, `mcp_config.json`, SVG icon, and agent `SKILL.md`.
