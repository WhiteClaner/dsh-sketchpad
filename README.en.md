# dsh-sketchpad

**Local release candidate 1.0.3-rc.1**. Back up `.dsh-sketch/`, disable the previous copy and load this extracted folder in DSH. GitHub installation points to upstream. See [Chinese repair notes](docs/Sketchpad-Repair.zh-CN.md).

> Let the model sketch in layers, edit it with your own hands, and send back exactly what changed.
>
> A collaborative multi-layer pure-vector sketchpad plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/DeepSeek-Harness).

[中文 README](README.md) · [License: MIT](LICENSE) · Requires `dsh >=0.3.0-rc.3` (one package compatible with DSH 0.3.x, 0.4.x and rc prereleases, and no longer version-gated for later releases; earlier 0.2.x is untested)

![dsh-sketchpad preview](docs/preview.svg)

## Why dsh-sketchpad?

Prompting a model back and forth to nudge a chair in a sketch is slow and imprecise. **dsh-sketchpad** turns sketching into a two-way loop:

1. **Model draws in layers** via the `sketch` tool (table on one layer, each chair on its own layer, composed of pure geometric vector shapes).
2. **You edit directly on the canvas**: move, scale, rotate layers or individual shapes, reorder z-stacking inside a layer, draw freehand strokes, copy/paste via a context menu, all with undo/redo.
3. **One-click exact Diff back to the model**: the model receives a structured report of **what you changed and what stayed untouched**, plus the layer summary and the path to the current JSON, and continues refining **without overwriting the layers you arranged**.

Written in plain JavaScript with **zero third-party runtime dependencies and no build step**.

## Features

- **Semantic layering**: `sketch` tool actions `draw`, `upsert_layer` (partial update preserving user edits on other layers), `remove_layer`, `read`, `clear`.
- **Transform tools**: move / scale / rotate layers or individual shapes (`Shift` snaps rotation to 15°), property inspector for position, scale, opacity, fill, stroke, and line width.
- **Layer panel ergonomics**: expand/collapse all, collapsible shape palette, resizable sidebars, smooth scrolling, auto-scroll to selected layer.
- **Z-order within a layer**: bring forward / send backward / bring to front / send to back (`[` and `]`), tracked by the diff engine.
- **Freehand brush**: strokes automatically group into a single "hand-drawn strokes" layer, customizable color and width.
- **Context menu & clipboard**: right-click menus tailored to shapes, layers, or empty canvas (copy, cut, paste at cursor, duplicate, insert shapes, fit view).
- **Safe persistence**: debounced auto-save, 1.6s polling sync, three-way `baseRev` field merging with explicit conflict handling, atomic file writes.
- **Multi-layer SVG export**: compatible with Inkscape (`inkscape:groupmode="layer"`) and Illustrator; also one-click copy SVG source.
- **Doubao / Seedream bundle export**: renders up to 2× resolution (8192 px per side and 16 MP maximum) and auto-copies a legend describing each layer's object, color, and position—ready to paste into Doubao for Seedream image-to-image refinement.

## Installation

### Option A: From DSH Plugin Manager (recommended)

In DSH, open **Plugins → Add plugin** and enter either:

- `github:WhiteClaner/dsh-sketchpad`
- or `https://github.com/WhiteClaner/dsh-sketchpad`

Then verify that **Sketchpad (`dsh-sketchpad`)** is enabled.

### Option B: Local directory / development

```bash
git clone https://github.com/WhiteClaner/dsh-sketchpad.git
```

Then choose the cloned `dsh-sketchpad` folder in **Plugins → Add plugin**.

## Quick Start

1. Ask the model naturally (no need to say "vector"):
   - *"Draw a sketch of a desk with two chairs."*
   - *"Draw a living room layout sketch."*
2. Open the **Sketchpad** panel via the conversation header button or the left sidebar icon.
3. Edit layers/shapes by hand; drafts auto-save locally (nothing is sent to the model until you click Send).
4. Click **Send to model** (optional note included). The model refines from your edits and the canvas refreshes automatically.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Esc` | Close context menu/dialog → dropdown → rename → active drawing tool → selection |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | Copy / cut / paste selected shape or layer |
| `Ctrl+D` | Duplicate selection without overwriting the clipboard |
| `Delete` / `Backspace` | Delete selected shape (or whole layer if selected) |
| `[` / `]` | Move shape one step down / up in layer z-order |
| `Ctrl+S` | Force save draft immediately |

## Data & Privacy

- Everything runs locally; no external drawing API is called.
- Draft JSON and multi-layer SVGs are saved in `<workspace>/.dsh-sketch/`. Uninstalling does not delete them.
- The HTTP route `/api/dsh-sketch` requires DSH authentication (`auth: 'required'`).

## License

[MIT](LICENSE) © WhiteClaner
