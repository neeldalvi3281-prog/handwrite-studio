# Product Requirements Document (PRD): Handwrite Studio v1.0

## 1. Overview & Target Users
* **Product Vision:** Deliver a fast, local-first assignment handwriting generator capable of producing multi-page PDFs that pass close visual inspection—on any desktop hardware, including older dual-core laptops with 4 GB RAM.
* **Target Users:** College students and educators on Windows, macOS, and Linux who need clean handwritten submissions formatted onto specific institutional assignment sheets or ruled notebook pages.

---

## 2. Functional Requirements

### FR-1: Sheet Templates, Photo Flattening & Auto-Calibration (Stage 1)
* **FR-1.1 Built-In Procedural Starter Sheets:** On first launch, generate 3 pre-calibrated A4 (`1240 × 1754` px) templates via Canvas 2D and seed them into IndexedDB via `idb-keyval` (`0 KB` static image assets):
  1. *Classic College Ruled Sheet:* Warm off-white paper grain noise, soft top-left ambient lighting gradient, crisp light-blue ruled lines (`44 px` spacing), double crimson left margin (`145 px`), and top header labels (`Name:`, `Roll No:`, `Subject:`, `Date:`).
  2. *A4 Assignment Sheet:* Cool white paper stock, crisp gray ruled lines (`46 px` spacing), single crimson left margin (`135 px`), and top-right date/page box.
  3. *Blank Practical / Lab Sheet:* Warm cream paper fiber texture, thin crimson border frame, and virtual ruled grid (`48 px` spacing).
* **FR-1.2 Custom Sheet Perspective Warp:** Allow users to upload a photo of any blank sheet. Dynamically import `scanic` (`mode: 'extract'`) to detect the 4 page corners and flatten the sheet while **preserving original RGB paper texture, ruled lines, and ambient camera shadows** (never binarize or bleach). Provide a draggable 4-corner manual perspective warp fallback if auto-detection misses a corner.
* **FR-1.3 Pure-TS Line, Margin & Header Auto-Detection (< 5 ms):** Draw the flattened sheet onto a hidden `height = 600` px grayscale canvas and compute:
  * Horizontal luminance projection minima across rows to extract `topOffsetPx`, `lineHeightPx`, and `lineCount`, scaled back to full resolution.
  * Left-25% redness projection (`R - (G + B) / 2`) across columns to detect vertical `marginXPx` (falling back to 12% of page width on unruled sheets).
  * Header exclusion boundary (`headerZoneBottomPx`) positioned directly above the first full ruled line.
* **FR-1.4 Interactive Calibration Overlay:** Render green horizontal ruled lines, a red vertical margin line, a shaded top header exclusion zone, and a right-padding guide over the sheet with 60 FPS sliders/numeric inputs before saving the template locally.

### FR-2: Smart Auto-Formatting & Incremental Pagination (Stage 2)
* **FR-2.1 Structured Text & Markdown Parsing:** Tokenize Markdown headings (`#`, `##`), lists (`-`, `*`), and paragraphs via `marked.lexer()`. Extract leading college prefixes (`Q.1`, `1.`, `(a)`, `Ans:`, `Sol:`) into `marginTag` so they render strictly to the left of `marginXPx`.
* **FR-2.2 Heading Styling:** Scale headings by `1.08x–1.15x`, switch ink color to `headingInkHex` (default black), and draw a procedural organic underline (`roughjs`) `5 px` below the baseline.
* **FR-2.3 Incremental Word-Wrapping & Pagination:** Wrap text between `marginXPx + 12` and `imageWidth - rightPaddingPx` using `canvas-txt` (`layoutText()`) padded for `opentype.js` glyph metrics. Cache wrapped lines per paragraph hash so editing one paragraph never re-wraps unchanged paragraphs. Automatically paginate overflow lines across `Page 1..N` using `calibration.lineCount`.

### FR-3: Anti-Cloned Handwriting & Custom Font Studio (Stage 3)
* **FR-3.1 Bézier Control-Point Perturbation:** Extract vector path commands (`M`, `L`, `Q`, `C`) for each character via `opentype.js`. Apply deterministic seeded offsets to curve handles (`±1.5%` to `±3.0%` of glyph height) and anchor points (`±0.8%` to `±1.5%`), paired with micro-rotation (`±1.8°`), baseline jitter (`±1.5 px`), and word-spacing variance (`±12%`).
* **FR-3.2 Custom Handwriting Font Studio (Lazy-Loaded):**
  1. Generate and download a printable 1-page A4 calibration grid PDF (`jspdf`) with 4 solid black corner registration squares and 2–3 boxes for high-frequency lowercase letters (`e, t, a, o, i, n, s, h, r, d`) to capture natural multi-glyph variants.
  2. Flatten uploaded grid photos via `scanic`, slice cells with a 10% inner inset, and isolate ink under uneven lighting via `image-filter-js` (Otsu / adaptive thresholding).
  3. Vectorize binarized cells via `vtracer-wasm` (with pure-JS `imagetracerjs` fallback), normalize baseline/cap-height metrics, compile into an installable `.otf` font via `opentype.js`, and save locally in IndexedDB.

### FR-4: Ink Realism & Human Imperfections (Stage 4)
* **FR-4.1 Pen Presets:**
  * *Ballpoint:* Thinner stroke masked with a pre-baked `128 × 128` `simplex-noise` tile via `destination-out` (`0.08–0.14` opacity) to simulate subtle dry pressure skips.
  * *Gel Pen:* Richer opacity with a subtle `0.35 px` soft blur and no dry-skip cutout.
* **FR-4.2 Paper-Shadow Bleed-Through:** Composite the rendered ink layer onto the flattened sheet photo using `ctx.globalCompositeOperation = 'multiply'` so paper grain, ruled lines, and ambient shadows bleed naturally through the ink.
* **FR-4.3 Organic Drift & Typo Scratch-Outs:** Modulate each line's baseline with low-frequency 1D `simplex-noise` slope drift. When enabled, procedurally insert a 3–4 character near-miss typo every few pages, cross it out with two organic `roughjs` diagonal strokes, and continue writing the intended word.

### FR-5: Multi-Page Camera Variance & Scanner LUT (Stage 5)
* **FR-5.1 Composite-First Rule:** Merge the flat paper sheet and `Multiply`-blended ink onto a single composite canvas *before* applying per-page camera transforms so handwriting never drifts off ruled lines.
* **FR-5.2 Overscan Tilt, Zoom & Lighting Shift:** Apply seeded per-page rotation (`±0.4°` to `±0.8°`), **overscan zoom strictly `>= 1.015x`** (`1.015x–1.035x` so rotated corners never expose blank triangles), pan shift (`±0.4%`), and a shifted `soft-light` radial lighting gradient (`6–10%` opacity). Setting **Camera Variance = 0%** disables transforms completely for physical printing.
* **FR-5.3 Optional Scanner Polish:** Support a single-pass 256-entry RGB Contrast/White-Balance Lookup Table (`none` | `natural` | `camscanner_crisp`) executing in `< 8 ms`.

### FR-6: Worker-Based Streaming PDF Export (Stage 6)
* Spawn a dedicated Web Worker holding one reusable `OffscreenCanvas` (full page resolution) and the blank sheet `ImageBitmap`.
* Loop `pageIndex` from `0` to `totalPages - 1`: render ink, composite (`multiply`), apply Stage 5 variance/LUT, encode to JPEG (`quality: 0.82`), append to lazy-loaded `jspdf`, and overwrite the single canvas buffer for the next page.
* Stream progress updates (`page / total`) to the main thread so UI remains at 60 FPS and RAM stays flat.

---

## 3. Explicit Non-Goals (v1.0 Out of Scope)
* **No Diagram or Sketch Slots:** `[DIAGRAM: N lines]` placeholders and image drop-ins are excluded from v1.0.
* **No Cloud Accounts, Sync, or Telemetry:** Everything runs 100% offline on local device storage.
* **No Heavy WYSIWYG Rich-Text Editor:** Text input uses lightweight plain-text / Markdown syntax.

---

## 4. Performance & Resource Budgets

| Metric | Target | Enforcement |
| :--- | :--- | :--- |
| **Desktop Installer Size** | `< 20 MB` | Tauri 2.x native OS WebView (no bundled Chromium) |
| **Initial Boot JS Bundle** | `< 100 KB` gzipped | Boot core limited to 6 micro-libraries |
| **Combined Lazy-Loaded Chunks** | `< 360 KB` gzipped | Dynamic `import()` for scanner, font studio, and PDF worker |
| **Peak Runtime RAM (50 pages)** | `40–60 MB` flat | Single reusable `OffscreenCanvas` streamed per page |
| **Export Speed (dual-core CPU)** | `< 100 ms` per page | Pure Canvas 2D, 600 px detection, 256-entry LUT |

---

## 5. Core TypeScript Data Contracts (`src/types.ts`)

```typescript
export interface PageCalibration {
  id: string;
  name: string;
  imageWidth: number;
  imageHeight: number;
  topOffsetPx: number;          // Y coordinate of first writable ruled line
  lineHeightPx: number;         // Average pixel spacing between ruled lines
  lineCount: number;            // Total writable lines per page
  marginXPx: number;            // Vertical margin X coordinate
  rightPaddingPx: number;       // Distance from right edge where wrapping stops
  headerZoneBottomPx: number;   // Y boundary above which text will not auto-flow
}

export interface SavedSheetTemplate {
  calibration: PageCalibration;
  imageBlob: Blob;
  isBuiltIn?: boolean;
}

export interface RealismConfig {
  seed: number;                 // Deterministic PRNG seed for entire document
  penType: 'ballpoint' | 'gel';
  primaryInkHex: string;        // Default '#1a367c'
  headingInkHex: string;        // Default '#1d1e22'
  fontScale: number;            // Default 1.0 (0.75 - 1.35)
  glyphPerturbStrength: number; // 0.0 - 1.0
  baselineDrift: number;        // 0.0 - 1.0
  scratchOutFrequency: number;  // 0.0 - 1.0
  cameraVariance: number;       // 0.0 (flat/print) - 1.0 (phone-scan tilt/zoom)
  scannerLutPreset: 'none' | 'natural' | 'camscanner_crisp';
  jpegQuality: number;          // Default 0.82
}

export type DocumentBlock =
  | { type: 'heading'; level: 1 | 2; marginTag?: string; text: string; underline: boolean }
  | { type: 'paragraph'; marginTag?: string; text: string; indentLevel: number };
```

---

## 6. UI / UX Screen Flows

1. **Split-Screen Workspace (`Workspace.ts`):**
   * **Top Bar:** Sheet Template dropdown (pre-seeded with *Classic College Ruled Sheet*), **Calibrate Sheet**, **Upload Sheet Photo**, **Font Studio**, and **Export PDF**.
   * **Left Panel (40% width):** Structured Markdown/text editor pre-filled with sample assignment content, quick-insert buttons (`+ Q.1`, `+ Ans:`, `+ Heading`), and a **Load `.ttf`/`.otf` Font** picker.
   * **Right Panel (60% width):** Live Canvas 2D page preview with `Prev / Next` page navigation (`Page 1 of N`), `Fit / 100%` zoom toggle, and debounced redraws (`~120 ms`).
   * **Collapsible Realism Drawer:** Controls for Pen Type, Primary/Heading Ink Colors, Font Scale, Messiness, Baseline Drift, Scratch-Outs, Camera Variance, Scanner Filter, and **Re-Roll Seed**.
2. **Sheet Calibration Modal (`CalibrationModal.ts`):** Upload photo, flatten via `scanic` (with manual 4-corner drag fallback), adjust green line / red margin / header overlays via 60 FPS sliders, and save template to IndexedDB.
3. **Custom Font Studio Modal (`FontStudioModal.ts`):** Download printable 1-page grid PDF, upload filled grid photo, preview traced glyphs (`image-filter-js` + `vtracer-wasm`/`imagetracerjs`), and compile/save `.otf` font locally.
4. **Export Progress Bar:** Non-blocking Worker-driven progress bar saving directly via browser download (dev) or Tauri native save dialog (desktop).

## v1.2 — Original-Photo Overlay Writing
- **FR-1.2:** Uploaded photos default to `renderMode: 'overlay'` — the original photo is kept and handwriting is warped into the detected page quad. `renderMode: 'crop'` (Crop & Flatten Scan) remains optional.
- **FR-1.4:** Calibration modal supports single or multiple photos; multi-photo templates persist `pages[]` and page i renders on `pages[i % pages.length]`.
- New `PageCalibration` fields: `renderMode`, `pageQuad`, `flatWidth`, `flatHeight`.
- New worker-safe homography engine and `detectPageBorders` scanner entry point.
- Default `cameraVariance = 0.5`.
## v1.4 - 3D Landing Page at / + Multi-Page /studio
- **index.html** is now the self-contained **3D interactive landing page** (Three.js CDN + 2D fallback, Tailwind CDN, Open Graph + favicon); every **Launch Studio** CTA navigates to /studio (STUDIO_URL = '/studio').
- Studio moved to **studio.html** (unchanged app markup + /src/main.ts, #app, all IDs); single-row sticky header; brand links back to /.
- **Vite multi-page build**: uild.rollupOptions.input { main: index.html, studio: studio.html }; inline plugin rewrites /studio + /studio/ -> /studio.html for ite dev + ite preview.
- **ercel.json**: cleanUrls + rewrites /studio//studio/ -> /studio.html; / serves index.html.
- Studio lazy chunks (scanic, jspdf, FontStudioModal, CalibrationModal, export.worker) + /fonts/*.ttf still resolve; initial Studio JS < 100 KB gzipped; no v1.0-v1.3 regressions.