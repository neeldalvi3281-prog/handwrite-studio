<div align="center">

# Handwrite Studio

**Turn typed assignments into realistic handwritten PDFs — fully offline.**

<p>
  <img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Vite 8" src="https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite&logoColor=white">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri&logoColor=white">
  <img alt="Offline first" src="https://img.shields.io/badge/offline-first-2ea44f?style=flat-square">
  <img alt="No telemetry" src="https://img.shields.io/badge/telemetry-none-6e7781?style=flat-square">
</p>

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Benchmarks](#benchmarks) · [Desktop](#desktop-tauri)

<img src="docs/screenshot.png" alt="Handwrite Studio workspace with a calibrated college-ruled sheet and handwritten preview" width="100%" />

</div>

> A local-first writing studio: paste an assignment, pick real notebook paper, tune the pen and camera, then export a multi-page PDF that looks photographed on a desk rather than printed by a computer.

---

## Why it exists

Most "handwriting generators" produce clean, repetitive vector text that is obvious at a glance. Handwrite Studio starts from the paper — procedural ruled sheets or a photo of your own notebook — and composites ink onto that surface first. Every page gets deterministic pen pressure, baseline drift, camera tilt, scanner color grading and JPEG grain, so the result survives close inspection and never re-flows text off the ruled lines.

Everything runs in the browser or a Tauri desktop shell. No accounts, no uploads, no telemetry.

## Features

| | Feature | What it does |
|---|---|---|
| 📄 | **Procedural paper** | Three built-in A4 sheets (Classic College Ruled, Assignment, Lab) painted at 1240 × 1754 with seeded grain, rules and margins. |
| 📐 | **Photo calibration** | Upload a notebook photo; `scanic` flattens it automatically, with a draggable 4-corner fallback and live line/margin/header overlays. |
| ✍️ | **Handwriting engine** | `opentype.js` glyph metrics + seeded Bézier perturbation, micro-rotation, baseline jitter and word-spacing variance. |
| 🎥 | **Camera variance** | Per-page rotation (≤ ±0.75°), overscan zoom, pan and a soft-light hotspot — always at least 1.015× so no blank corner can appear. |
| 🎞️ | **Scanner filters** | 256-entry LUTs for `Natural` and `CamScanner Crisp` in a single linear ImageData pass. |
| 📚 | **50-page streaming export** | One reusable `OffscreenCanvas` in a Web Worker; per-page JPEG → `jsPDF`, progress events, cancel support, flat memory. |
| 🔤 | **Custom Font Studio** | Print a calibration grid, fill it with a dark pen, photograph it, and compile a real `.otf` with correct baselines and descenders. |
| 🎲 | **Deterministic** | One seed controls the whole document. Same text + same seed = same PDF, page for page. |
| 💾 | **Local storage** | Sheets and fonts live in IndexedDB; drafts persist too. The built-in font needs no download. |
| 🖥️ | **Desktop ready** | Tauri 2 configuration, native Save As dialog and release profile included. |
| 🖋️ | **Bold text** | Inline `**bold**` (and heading runs) render heavier: bold glyphs get fill + stroke, a 1.04× advance bump and a lighter ballpoint dry-skip pass; `Ctrl/Cmd+B` or the **B** button wraps/unwraps the selection. |
| 🧰 | **Font gallery** | Searchable preview grid with 14 verified Google Fonts (neat / cursive / print), favorites, custom fonts, lazy `@font-face` injection and IndexedDB caching. |

## Font gallery & bold text (v1.1)

### Font gallery

- 14 verified Google Fonts (OFL) are bundled in `public/fonts/`, grouped into neat (Patrick Hand, Handlee, Mali, Neucha, Short Stack), cursive (Homemade Apple, Cedarville Cursive, La Belle Aurore, Reenie Beanie, Marck Script) and print (Shadows Into Light, Indie Flower, Architects Daughter, Covered By Your Grace).
- The built-in default is **Kalam Regular** (`default-handwriting.ttf`) — the only font requested at cold boot. Catalog fonts are fetched lazily, validated with `opentype.js`, and cached in IndexedDB, so each one is downloaded at most once.
- The font picker (search, category / favorites / my-fonts pills, glyph previews) replaces the old `<select>`. `@font-face` rules are injected the first time the picker opens. Favorites live in `localStorage`.

### Bold text

- Inline `**bold**` (and `__bold__`) sets emphasis on the marked span; headings and list items are bold by default.
- Bold glyphs are rendered with a heavier fill and stroke and their advances get a 1.04× bump, so bold and regular passes share one cursor.
- Ballpoint pen: two passes (regular at a 0.11 dry-skip tile, bold at 0.03); gel: single pass with the existing blur.
- No literal `**` remains in the rendered text.

## Quick start

**Requirements:** Node.js 20+ and npm.

```bash
npm install
npm run dev
```

Open <http://localhost:5173>. The app seeds its built-in sheets on first launch.

Build and preview the production bundle:

```bash
npm run build
npm run preview
```

## Usage

1. **Pick a sheet** — start with *Classic College Ruled*, or calibrate/upload your own.
2. **Write** — paste or type an assignment. Headings, paragraphs, lists and margin tags such as `Q.1` / `Ans:` are parsed automatically. Inline `**bold**` spans render heavier (Ctrl/Cmd+B or the **B** button wraps the selection).
3. **Tune the realism drawer** — pen type, inks, font scale, messiness, baseline drift, scratch-outs, camera variance, scanner filter, seed.
4. **Export PDF** — watch per-page progress, then save through the browser or the native desktop dialog.
5. **Optional: Font Studio** — download the printable grid, fill it, upload a photo, preview every traced glyph and save the `.otf`.

## How it works

### Document → PDF

```mermaid
flowchart LR
    A[Markdown / plain text] --> B[Parser + wrapping]
    B --> C[Page layout]
    C --> D[Ink + paper composite]
    D --> E[Camera variance + 256-entry LUT]
    E --> F[JPEG encode]
    F --> G[jsPDF]
    G --> H[Worker stream / main-thread fallback]
    H --> I[PDF download or native Save As]
```

The **Composite-First Rule** is the core constraint: text is laid out on the sheet once, then the finished page is transformed. Camera tilt can never move handwriting off its ruled line.

### Custom font pipeline

```mermaid
flowchart LR
    A[Printable grid PDF] --> B[Filled grid photo]
    B --> C[scanic flatten]
    C --> D[Cell inset + Otsu + dust removal]
    D --> E[imagetracerjs]
    E --> F[opentype.js .otf]
```

Each cell is normalized against its own **dashed baseline**, so `g`, `p`, `y`, `j`, `q` and commas descend naturally below `y = 0`, while capitals sit in the cap-height zone. Font metrics: `unitsPerEm 1000`, `ascender 800`, `descender -200`.

### Project layout

```text
handwrite-studio/
├── src/
│   ├── engine/        # sheets, calibration, parser, glyphs, ink, scanner, PDF, font forge
│   ├── ui/            # Workspace, CalibrationModal, FontStudioModal
│   ├── workers/       # streaming PDF export worker
│   ├── storage/       # IndexedDB + browser/native file saving
│   ├── style.css
│   └── main.ts
├── public/fonts/      # bundled handwriting fonts (default + Google Fonts catalog)
├── scripts/           # synthetic line-detector checks
├── src-tauri/         # Tauri 2 desktop shell
├── docs/              # README screenshot
├── PRD.md
├── BRIEF.md
└── vite.config.ts
```

## Benchmarks

Measured on an Intel i5-13420H / 16 GB RAM in headless Chrome with software rasterization. A GPU-backed desktop WebView should be faster; treat these as a conservative baseline.

### 50-page export

| Metric | Worker export | Main-thread fallback |
|---|---:|---:|
| Pages exported | **50** | 50 |
| PDF size | **14.43 MB** | 14.43 MB |
| Average per page (steady) | **418 ms** | **348 ms** |
| First page (includes font + jsPDF load) | 705 ms | 493 ms |
| Main-thread JS heap across pages | **11.93 → 11.94 MB (flat)** | peak **48.46 MB** |
| Progress events | 50 | 50 |
| PDF header / page objects | `%PDF-1.3` / 50 | `%PDF-1.3` / 50 |

Per-page breakdown at 1240 × 1754: composite render **27–58 ms**, camera variance + LUT **218–260 ms**, JPEG encode **51–84 ms**. The PRD target is **< 100 ms/page**; software rasterization misses it, dominated by the full-canvas camera/LUT pass.

### Bundle budget

| Asset | Raw | Gzip |
|---|---:|---:|
| Initial entry `index-*.js` | 96.60 kB | **30.10 kB** |
| CSS | 26.08 kB | 5.86 kB |
| PDF export worker shell | 41.92 kB | 14.4 kB |
| `jspdf` (lazy) | 398.53 kB | 129.45 kB |
| `opentype.js` (lazy) | 236.49 kB | 67.67 kB |
| `scanic` (lazy) | 106.02 kB | 42.49 kB |
| Font Studio (lazy) | 14.46 kB | 5.51 kB |
| Parser chunk (lazy) | 67.96 kB | 21.39 kB |
| Ink compositor chunk (lazy) | 34.99 kB | 12.08 kB |

Initial boot stays under the 100 kB gzip budget; heavy engines are dynamically imported.

## Desktop (Tauri)

The Tauri 2 shell is configured to serve `dist/`, with a 1280 × 820 window (minimum 900 × 640), native **Save As** support and a size-optimized release profile (`lto`, `codegen-units = 1`, `panic = "abort"`, `strip`, `opt-level = "s"`).

Rust/Cargo is required to produce the installer:

```bat
npm.cmd install -D @tauri-apps/cli
npm.cmd run tauri build
```

Artifacts land in `src-tauri/target/release/`:

- `handwrite-studio.exe`
- `bundle/msi/*.msi`
- `bundle/nsis/*-setup.exe`

In the browser, Export PDF falls back to a normal Blob download. Inside Tauri it opens the OS Save As dialog and writes the PDF directly. See [`src-tauri/README.md`](src-tauri/README.md).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start the Vite dev server |
| `npm run build` | Create the production build in `dist/` |
| `npm run preview` | Serve the production build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test:detector` | 16 synthetic ruled-line / margin detector assertions |
| `npm run tauri` | Tauri CLI (after `@tauri-apps/cli` is installed) |

## Constraints & limitations

- **No network at runtime.** Sheets and drafts stay in IndexedDB; the built-in font is bundled. Catalog fonts are fetched once from the local static server and cached in IndexedDB.
- **Deterministic only.** `Math.random()` is banned in the rendering pipeline; all variation comes from seeded PRNGs.
- **No rich-text editor, diagrams, sketch slots, cloud sync or telemetry.**
- **GSUB alternates are not emitted yet.** Multi-variant cells are traced and aligned, but the compiler selects the first inked variant rather than registering OpenType alternates.
- **Headless timing caveat.** The 50-page benchmark above is CPU-rasterized; real GPU numbers will differ.
- **Installer size is unverified here.** The Tauri release profile targets < 20 MB, but the `.exe`/`.msi` was not built on this machine because Rust is not installed.

## Privacy

No accounts. No analytics. No external requests after the app loads. Everything you type, photograph or generate remains on your device.


---

## v1.4 - 3D Landing Page at / + Multi-Page /studio

Handwrite Studio is now a multi-page Vite app:

- **/** - self-contained 3D interactive landing page (index.html): Three.js (CDN) + 2D fallback, scroll-synced 4-step walkthrough, polished title + favicon + Open Graph (og:title, og:description). Every Launch Studio CTA navigates to /studio (STUDIO_URL = '/studio').
- **/studio** - the full Handwrite Studio workspace (studio.html, unchanged app + /src/main.ts, #app, all IDs). Hard reload on /studio returns HTTP 200. The top-left brand / Guide link goes back to /. Header stays a single sticky row; Realism stays scrollable.
- **Vite multi-page build**: build.rollupOptions.input = { main: index.html, studio: studio.html }; inline plugin rewrites /studio + /studio/ -> /studio.html for vite dev and vite preview.
- **Vercel**: vercel.json cleanUrls + /studio and /studio/ -> /studio.html; / serves index.html. Studio lazy chunks + /fonts/*.ttf still resolve. Studio entry stays under 100 KB gzipped.
- **Routes**: http://localhost:4173/ , .../studio , .../studio/ . Production: <url>/ , <url>/studio , <url>/studio/ .
- No v1.0-v1.3 regressions. Strict TypeScript, no any, no React/Vue, no Math.random() in src/engine/, no new runtime dependencies.

Note: the landing page intentionally uses CDN scripts (Three.js, Tailwind CDN) and Google Fonts; the Studio workspace itself remains offline/local-first. The landing Tailwind CDN emits a non-fatal "cdn.tailwindcss.com should not be used in production" warning (not an error) - switch to a local PostCSS/Tailwind build for a fully self-contained production page if desired.