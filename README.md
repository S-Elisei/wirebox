# Wirebox

Lightweight architecture diagram editor, viewer, exporter, and MCP server built for robotics, embedded, and software system diagrams.

**[Try live in browser (GitHub Pages)](https://s-elisei.github.io/wirebox/)** — full interactive editor in your browser (drag blocks, edit ports, wire shared trunks, attach EDA net labels, open/download `.wirebox.json`, export SVG/HTML) with zero backend or install.

![Wirebox interactive demo](docs/demo.gif)

Wirebox strips away UML/BPMN clutter and focuses on four primitives — **Blocks**, **Groups**, **Notes**, and **Orthogonal Links** — plus capabilities standard diagram tools miss:
- **Uniform per-side block ports**: assign any number of ports on `top`, `right`, `bottom`, and `left` with automatic even spacing and stable port IDs that preserve link attachments across edits and resizes.
- **Typed communication contracts**: attach interface presets (`CAN`, `ROS2`, `SHM`, `UART`, `GMSL`, `Ethernet`, `Modbus`, `Power`, `Signal`, or custom), coordinate `frame` (`map`, `odom`, `base_link`), `rate`, `msgType`, multiline `payload` schemas, and `notes` directly to links — inspected interactively on the canvas and exported as a clean specification table on PDF Page 2+.
- **Shared trunks with E3 junctions & EDA net labels**: multi-branch wires sharing a port and interface route along a common trunk with automatic E3 junction dots; cross-cutting signals (`e_stop`, `24V`, `move_permission`) collapse into compact directional net-label flags with paired highlighting across the whole diagram.

---

## Quick Start

```bash
git clone https://github.com/S-Elisei/wirebox.git
cd wirebox
npm ci
npm run build
```

### Use with AI Agents (MCP)

- **Antigravity (MCP App with interactive side pane)**:
  ```bash
  npm run deploy
  ```
  Deploys to `~/.gemini/config/plugins/wirebox` (Windows/Linux/macOS). Open Wirebox from the side pane (`+` menu) or ask the agent to create, diagnose, and export diagrams.
- **OpenAI Codex CLI**:
  ```bash
  mkdir -p ~/.codex/skills/wirebox
  cp -r plugin/skills/wirebox/* ~/.codex/skills/wirebox/
  codex mcp add wirebox -- node /abs/path/to/wirebox/dist/wirebox.cjs mcp --data-dir /abs/path/to/data
  ```
- **Claude Code / other stdio MCP clients**:
  ```bash
  claude mcp add wirebox -- node /abs/path/to/wirebox/dist/wirebox.cjs mcp --data-dir /abs/path/to/data
  ```
  (Copy `plugin/skills/wirebox/SKILL.md` into your skills folder if desired; view/edit interactively in any browser via `npm run serve`.)

### Local Browser Editor & CLI

- **Standalone local browser editor**:
  ```bash
  npm run serve -- examples/demo.wirebox.json
  ```
- **CLI exports (vector PDF with Page 2+ spec table, offline HTML, SVG)**:
  ```bash
  node dist/wirebox.cjs export examples/demo.wirebox.json --format pdf
  node dist/wirebox.cjs export examples/demo.wirebox.json --format html
  node dist/wirebox.cjs export examples/demo.wirebox.json --format svg
  ```
- **Deterministic layered auto-layout**:
  ```bash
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
