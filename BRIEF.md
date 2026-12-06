# Project Brief: Handwrite Studio

## 1. What We Are Building
**Handwrite Studio** is an offline-first, ultra-lightweight desktop and web application that converts long-form digital text into realistic multi-page handwritten PDFs rendered directly onto either built-in procedural college sheets or photographs of a user's actual notebook paper.

Instead of stamping identical font glyphs onto a flat PNG—or bloating the app with Electron, OpenCV, and neural networks—Handwrite Studio achieves scan-level realism using **deterministic vector geometry, HTML5 Canvas 2D compositing, and tiny, permissively licensed open-source micro-libraries**.

## 2. How It Beats Standard Text-to-Handwriting Tools
* **Real Paper Calibration:** Automatically flattens uploaded photos of institutional assignment sheets, detects ruled line spacing, locks onto the vertical red margin, and excludes top printed headers (`Name`, `Roll No`, `Date`).
* **Zero Repeated Letterforms:** Perturbs individual Bézier curve control points (`Q`, `C`) and anchors (`M`, `L`) per character using a deterministic seeded hash so every `e`, `a`, and `t` has a distinct physical shape.
* **True Ink & Camera Physics:** Blends ink onto paper using `Multiply` compositing so natural paper grain and camera shadows bleed through, adds ballpoint dry-skip noise or gel softness, and applies subtle overscan tilt/zoom/lighting variance per page so a 20-page PDF looks like 20 separate phone scans.
* **Custom Personal Handwriting:** Includes an optional Font Studio that turns a photographed 1-page handwritten character grid into a reusable `.otf` font locally in the browser.

## 3. Non-Negotiable Engineering Guardrails
1. **Zero Heavy Runtimes:** NO Electron, NO OpenCV, NO React/Vue/Angular, and NO ML/neural-network stroke models.
2. **Core Tech Stack:** Vite + Vanilla TypeScript (`strict: true`) + pure HTML5 Canvas 2D + Web Workers (`OffscreenCanvas`), wrapped in **Tauri 2.x** for desktop distribution.
3. **Aggressive Code-Splitting:** Keep initial boot JS **under 100 KB gzipped**. Lazy-load heavy modules (`scanic`, `vtracer-wasm`, `image-filter-js`, `jspdf`) via dynamic `import()` only when triggered.
4. **Flat Memory Ceiling:** Never buffer all high-res rendered pages in RAM at once. Stream pages sequentially through a single reusable `OffscreenCanvas` (`40–60 MB` peak RAM even on 50+ page exports).
5. **100% Deterministic Rendering:** Key all glyph jitter, baseline drift, scratch-outs, and camera transforms by a seeded PRNG (`Mulberry32` + `simplex-noise`) using `(documentSeed, pageIndex, lineIndex, charIndex)`—never `Math.random()`.
6. **No Stubs:** Implement real working math for every stage; never ship placeholder logic.

## 4. Locked-In Open-Source Stack

| Stage | Package (`npm`) | License | Loading Tier | Role |
| :--- | :--- | :--- | :--- | :--- |
| **Stage 1** | `scanic` | MIT | Lazy-Loaded | Rust/WASM corner detection, bilinear perspective warp, corner editor |
| **Stage 2** | `marked` | MIT | Boot Core | Markdown `.lexer()` tokenization |
| **Stage 2** | `canvas-txt` | MIT | Boot Core | Unicode (`Intl.Segmenter`) word-wrapping & cached `layoutText()` |
| **Stage 3** | `opentype.js` | MIT | Boot Core | Bézier glyph path extraction & custom `.otf` font compilation |
| **Stage 3** | `vtracer-wasm` *(fallback: `imagetracerjs`)* | MIT *(Unlicense)* | Lazy-Loaded | Bitmap-to-SVG glyph vectorization inside Font Studio |
| **Stage 4** | `roughjs` | MIT | Boot Core | Hand-drawn heading underlines & typo scratch-out strokes |
| **Stage 4** | `simplex-noise` | MIT | Boot Core | Deterministic baseline drift & ballpoint dry-skip tile noise |
| **Stage 3 & 5** | `image-filter-js` | MIT / OSS | Lazy-Loaded | Otsu & adaptive thresholding for Font Studio grid capture |
| **Stage 6** | `jspdf` | MIT | Lazy-Loaded (Worker) | Streaming JPEG-to-PDF assembly |
| **Storage** | `idb-keyval` | Apache-2.0 | Boot Core | Sub-kilobyte IndexedDB persistence for sheets, drafts & `.otf` fonts |

## 5. Repository Structure

```text
handwrite-studio/
├── BRIEF.md                      # Quick architectural context & hard guardrails
├── PRD.md                        # Full functional specs, schemas & acceptance criteria
├── public/fonts/
│   └── default-handwriting.ttf   # Bundled open-source handwriting font (e.g., Kalam)
├── src/
│   ├── types.ts                  # Shared TypeScript interfaces
│   ├── storage/db.ts             # idb-keyval wrapper + first-launch default sheet seeding
│   ├── engine/
│   │   ├── defaultSheets.ts      # 3 procedural A4 starter sheets (0 KB static assets)
│   │   ├── scanner.ts            # Lazy-loaded scanic wrapper + manual 4-corner fallback
│   │   ├── calibration.ts        # 600 px luminance & red-channel line/margin detector
│   │   ├── prng.ts               # Mulberry32 + simplex-noise deterministic generators
│   │   ├── parser.ts             # marked.lexer() + margin regex + canvas-txt cached wrap
│   │   ├── glyphRenderer.ts      # opentype.js Bézier perturbation + roughjs strokes
│   │   ├── inkCompositor.ts      # Dry-skip noise tile + Multiply paper blending
│   │   ├── cameraVariance.ts     # Overscan zoom/tilt/pan, lighting hotspot, 256-entry LUT
│   │   └── fontForge.ts          # Lazy-loaded grid PDF + image-filter-js + vtracer-wasm -> .otf
│   ├── workers/export.worker.ts  # OffscreenCanvas page streamer + lazy-loaded jsPDF
│   ├── ui/
│   │   ├── CalibrationModal.ts   # Green-line / red-margin drag & slider overlay
│   │   ├── FontStudioModal.ts    # Printable grid downloader + glyph capture modal
│   │   └── Workspace.ts          # Split editor, live preview canvas, realism drawer
│   ├── style.css
│   └── main.ts
└── src-tauri/                    # Added in Milestone 4 (Tauri 2.x native wrapper)
```

## 6. Build Milestones
* **Milestone 1:** Vite + TS scaffold, `idb-keyval` storage, 3 procedural default sheets, lazy-loaded `scanic` photo flattener + 4-corner fallback, 600 px auto line/margin/header detector, and Calibration Modal GUI.
* **Milestone 2:** `marked` + `canvas-txt` incremental parser/paginator, `opentype.js` Bézier perturbation, `simplex-noise` drift & dry-skip mask, `roughjs` underlines & scratch-outs, `Multiply` blending, and split-screen live preview workspace.
* **Milestone 3:** Composite-first overscan tilt/zoom/lighting variance, 256-entry scanner LUT, `OffscreenCanvas` Web Worker streaming `jspdf` export, and lazy-loaded Custom Font Studio (`image-filter-js` + `vtracer-wasm`/`imagetracerjs` + `opentype.js`).
* **Milestone 4:** Wrap `dist/` in Tauri 2.x with native file save dialogs and run a 50-page memory/speed stress test.

## v1.2 — Original-Photo Overlay Writing
- New `SheetRenderMode` ('overlay' | 'crop'). Uploaded photos default to **overlay**: the original photo (desk, borders, shadows) is preserved and flat handwriting is perspective-warped into the detected page quad via a pure-TS homography, then multiplied so paper grain bleeds through.
- **Crop & Flatten Scan** remains available as an optional mode that flattens the photo.
- Multi-page photo uploads: a `SavedSheetTemplate` may carry `pages[]` of `{ imageBlob, calibration }`; document page i maps to `pages[i % pages.length]`.
- FR-1.2 and FR-1.4 now document overlay as the default and multi-page uploads.
- Default `cameraVariance = 0.5`.
- New worker-safe homography module and `detectPageBorders` in the scanner.
## v1.4 - 3D Landing Page at / + Multi-Page /studio
- **index.html** is now the self-contained **3D interactive landing page** (Three.js CDN + 2D fallback, Tailwind CDN, Open Graph + favicon); every **Launch Studio** CTA navigates to /studio (STUDIO_URL = '/studio').
- Studio moved to **studio.html** (unchanged app markup + /src/main.ts, #app, all IDs); single-row sticky header; brand links back to /.
- **Vite multi-page build**: uild.rollupOptions.input { main: index.html, studio: studio.html }; inline plugin rewrites /studio + /studio/ -> /studio.html for ite dev + ite preview.
- **ercel.json**: cleanUrls + rewrites /studio//studio/ -> /studio.html; / serves index.html.
- Studio lazy chunks (scanic, jspdf, FontStudioModal, CalibrationModal, export.worker) + /fonts/*.ttf still resolve; initial Studio JS < 100 KB gzipped; no v1.0-v1.3 regressions.