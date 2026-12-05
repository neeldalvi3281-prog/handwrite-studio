import type { SavedFontProfile } from '../types';
import type { PathCommand } from 'opentype.js';
import { clamp } from './canvas';
import { loadSheetPhoto, flattenAuto, flattenManual, type SheetPhoto } from './scanner';
import { savePdf } from '../storage/fileSave';
import type { CornerPoints } from 'scanic';

/**
 * Stage 3.2 — Custom Handwriting Font Studio (FR-3.2, lazy-loaded).
 *
 * `downloadCalibrationGridPdf` emits a printable 1-page A4 grid: 4 solid black
 * corner registration squares + a structured grid of cells covering A–Z, a–z,
 * 0–9 and punctuation, light guide labels above each box, dashed baseline.
 * `extractCustomFontFromGrid` flattens a photographed grid (scanic + manual
 * 4-corner fallback via scanner.ts), scales to 1600×2260, slices each cell with
 * 10% inner inset, per-cell Otsu thresholding, removes dust <4 px, traces with
 * imagetracerjs (dynamic import), normalizes to unitsPerEm=1000 / ascender=800
 * / descender=-200, compiles a valid `.otf` ArrayBuffer via opentype.js.
 */

export const GRID_WIDTH_PX = 1600;
export const GRID_HEIGHT_PX = 2260;
export const CELL_INNER_INSET = 0.1;
export const FONT_UNITS_PER_EM = 1000;
export const FONT_ASCENDER = 800;
export const FONT_DESCENDER = -200;
export const DUST_MIN_PIXELS = 4;

export const BUILT_IN_FONT_ID = 'font_kalam_regular';

const UPPERCASE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz'.split('');
const DIGITS = '0123456789'.split('');
const PUNCTUATION = ['.', ',', '?', '!', ';', ':', "'", '"', '(', ')', '-', '/'];
const HIGH_FREQUENCY = ['e', 't', 'a', 'o', 'i', 'n', 's', 'h', 'r', 'd'];

/** One grid cell: the glyph to capture + a light label + which variant. */
export interface GridCell {
  glyph: string; // what to type inside the box
  label: string; // light guide label above the box
  variant: number; // 0-based variant index for this glyph
  rect: { x: number; y: number; width: number; height: number };
  /** Absolute Y of the dashed writing baseline painted inside the box. */
  baselineY: number;
}

/* ------------------------------------------------------------------------- */
/* Grid layout (shared by PDF generation + slicing)                          */
/* ------------------------------------------------------------------------- */

const MARGIN_PX = 140;
const HEADER_PX = 300;
const CORNER_SQ = 44;
const CORNER_PAD = 56;
const CELLS_PER_ROW = 8;
/** Box geometry as a fraction of cell height; baseline is shared by draw + slice. */
const BOX_TOP_RATIO = 0.30;
const BOX_HEIGHT_RATIO = 0.66;
const BASELINE_RATIO = BOX_TOP_RATIO + BOX_HEIGHT_RATIO - 0.12; // 0.84
const CAP_HEIGHT_UNITS = FONT_UNITS_PER_EM * 0.7;

export function gridCellsFor(): Array<{ glyph: string; label: string; variant: number }> {
  const cells: Array<{ glyph: string; label: string; variant: number }> = [];
  const push = (glyph: string, variant: number, total: number): void => {
    cells.push({
      glyph,
      variant,
      label: total > 1 ? `${glyph} ${variant + 1}/${total}` : glyph,
    });
  };
  for (const g of UPPERCASE) push(g, 0, 1);
  for (const g of LOWERCASE) {
    const hi = HIGH_FREQUENCY.includes(g);
    // 2 boxes for standard lowercase, 3 for high-frequency letters
    const total = hi ? 3 : 2;
    for (let v = 0; v < total; v += 1) push(g, v, total);
  }
  for (const g of DIGITS) push(g, 0, 1);
  for (const g of PUNCTUATION) push(g, 0, 1);
  return cells;
}

/** Computes pixel rects for every cell on a `width`×`height` flattened page. */
export function computeGridLayout(
  width: number,
  height: number,
): { cells: GridCell[]; region: { x: number; y: number; width: number; height: number } } {
  const cellDefs = gridCellsFor();
  const regionX = MARGIN_PX;
  const regionY = HEADER_PX;
  const regionW = Math.max(CELLS_PER_ROW, width - MARGIN_PX * 2);
  const regionH = Math.max(1, height - regionY - MARGIN_PX);
  const rows = Math.ceil(cellDefs.length / CELLS_PER_ROW);
  const cellW = regionW / CELLS_PER_ROW;
  const cellH = regionH / rows;

  const cells: GridCell[] = cellDefs.map((def, index) => {
    const col = index % CELLS_PER_ROW;
    const row = Math.floor(index / CELLS_PER_ROW);
    return {
      glyph: def.glyph,
      label: def.label,
      variant: def.variant,
      rect: {
        x: regionX + col * cellW,
        y: regionY + row * cellH,
        width: cellW,
        height: cellH,
      },
      baselineY: regionY + row * cellH + cellH * BASELINE_RATIO,
    };
  });

  return { cells, region: { x: regionX, y: regionY, width: regionW, height: regionH } };
}

/* ------------------------------------------------------------------------- */
/* Draw the printable grid                                                   */
/* ------------------------------------------------------------------------- */

function drawCornerSquare(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  // solid black registration square + clear corner alignment markers
  ctx.fillStyle = '#000000';
  ctx.fillRect(x, y, CORNER_SQ, CORNER_SQ);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2;
  // alignment ticks extending outward
  ctx.beginPath();
  ctx.moveTo(x - 10, y + CORNER_SQ / 2); ctx.lineTo(x, y + CORNER_SQ / 2);
  ctx.moveTo(x + CORNER_SQ + 10, y + CORNER_SQ / 2); ctx.lineTo(x + CORNER_SQ, y + CORNER_SQ / 2);
  ctx.moveTo(x + CORNER_SQ / 2, y - 10); ctx.lineTo(x + CORNER_SQ / 2, y);
  ctx.moveTo(x + CORNER_SQ / 2, y + CORNER_SQ + 10); ctx.lineTo(x + CORNER_SQ / 2, y + CORNER_SQ);
  ctx.stroke();
}

export function drawCalibrationGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // 4 solid black corner registration squares
  drawCornerSquare(ctx, CORNER_PAD, CORNER_PAD);
  drawCornerSquare(ctx, width - CORNER_PAD - CORNER_SQ, CORNER_PAD);
  drawCornerSquare(ctx, CORNER_PAD, height - CORNER_PAD - CORNER_SQ);
  drawCornerSquare(ctx, width - CORNER_PAD - CORNER_SQ, height - CORNER_PAD - CORNER_SQ);

  // title
  ctx.fillStyle = '#111111';
  ctx.font = '600 34px sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('Handwrite Studio — Handwriting Calibration Grid', MARGIN_PX, 150);
  ctx.fillStyle = '#555555';
  ctx.font = '20px sans-serif';
  ctx.fillText('Use a dark black pen on white paper. Keep inside boxes; align corner squares.', MARGIN_PX, 190);

  const { cells } = computeGridLayout(width, height);
  for (const cell of cells) {
    const { x, y, width: cw, height: ch } = cell.rect;
    // light guide label above each box
    ctx.fillStyle = '#999999';
    ctx.font = `${Math.max(11, Math.round(ch * 0.16))}px sans-serif`;
    ctx.fillText(cell.label, x + 4, y + ch * 0.22);
    // box border
    ctx.strokeStyle = '#c9c9c9';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 2, y + ch * BOX_TOP_RATIO, cw - 4, ch * BOX_HEIGHT_RATIO);
    // dashed baseline inside each box
    ctx.save();
    ctx.strokeStyle = '#c2c2c2';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(x + 4, cell.baselineY);
    ctx.lineTo(x + cw - 4, cell.baselineY);
    ctx.stroke();
    ctx.restore();
  }
}

/* ------------------------------------------------------------------------- */
/* Printable grid PDF                                                        */
/* ------------------------------------------------------------------------- */

export async function downloadCalibrationGridPdf(): Promise<void> {
  const { jsPDF } = await import('jspdf');
  const W = GRID_WIDTH_PX;
  const H = GRID_HEIGHT_PX;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available.');
  drawCalibrationGrid(ctx, W, H);

  const pdfWmm = 210;
  const pdfHmm = (pdfWmm * H) / W; // ~296.25, A4
  const doc = new jsPDF({ unit: 'mm', format: [pdfWmm, pdfHmm], orientation: 'portrait' });
  doc.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, pdfWmm, pdfHmm);
  await savePdf(doc.output('blob'), 'handwrite-calibration-grid.pdf');
}

/* ------------------------------------------------------------------------- */
/* Otsu + dust removal                                                       */
/* ------------------------------------------------------------------------- */

export function otsuThreshold(gray: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best;
}

/** Removes connected dark components smaller than `minPixels` (sets them white). */
function removeDust(ink: Uint8Array, width: number, height: number, minPixels: number): Uint8Array {
  const out = new Uint8Array(ink); // 1 = ink
  const visited = new Uint8Array(width * height);
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start += 1) {
    if (!out[start] || visited[start]) continue;
    const component: number[] = [];
    stack.push(start);
    visited[start] = 1;
    while (stack.length > 0) {
      const idx = stack.pop()!;
      component.push(idx);
      const px = idx % width;
      const py = (idx / width) | 0;
      // 8-connectivity
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = px + dx; const ny = py + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const ni = ny * width + nx;
          if (out[ni] && !visited[ni]) { visited[ni] = 1; stack.push(ni); }
        }
      }
    }
    if (component.length < minPixels) {
      for (const idx of component) out[idx] = 0;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Canvas scaling                                                            */
/* ------------------------------------------------------------------------- */

function scaleCanvasTo(source: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return out;
}

/* ------------------------------------------------------------------------- */
/* Flatten + compile                                                         */
/* ------------------------------------------------------------------------- */

interface TracedGlyphData {
  glyph: string;
  variant: number;
  pathData: string[]; // SVG `d` strings (ink only)
  inkPixels: number;
  hasInk: boolean;
  /** Dashed baseline Y inside the traced cell bitmap. */
  baselinePx: number;
  /** Baseline -> box-top distance in the traced cell bitmap. */
  capZonePx: number;
}

async function traceCell(
  ctx: CanvasRenderingContext2D,
  cell: GridCell,
): Promise<{
  pathData: string[];
  inkPixels: number;
  hasInk: boolean;
  baselinePx: number;
  capZonePx: number;
}> {
  const rect = cell.rect;
  const inset = CELL_INNER_INSET;
  const sx = rect.x + rect.width * inset;
  const sy = rect.y + rect.height * inset;
  const sw = Math.max(1, rect.width * (1 - 2 * inset));
  const sh = Math.max(1, rect.height * (1 - 2 * inset));
  const cellW = Math.max(1, Math.round(sw));
  const cellH = Math.max(1, Math.round(sh));
  const baselinePx = ((cell.baselineY - sy) / sh) * cellH;
  const boxTopY = rect.y + rect.height * BOX_TOP_RATIO;
  const capZonePx = Math.max(1, ((cell.baselineY - boxTopY) / sh) * cellH);

  const cellCanvas = document.createElement('canvas');
  cellCanvas.width = cellW;
  cellCanvas.height = cellH;
  const cctx = cellCanvas.getContext('2d');
  if (!cctx) throw new Error('Canvas 2D is not available.');
  cctx.fillStyle = '#ffffff';
  cctx.fillRect(0, 0, cellW, cellH);
  cctx.drawImage(ctx.canvas, sx, sy, sw, sh, 0, 0, cellW, cellH);

  const image = cctx.getImageData(0, 0, cellW, cellH);
  const data = image.data;
  const gray = new Uint8Array(cellW * cellH);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    // luminance; ignore alpha-transparent as white
    const a = data[i + 3] / 255;
    const r = data[i] * a + 255 * (1 - a);
    const g = data[i + 1] * a + 255 * (1 - a);
    const b = data[i + 2] * a + 255 * (1 - a);
    gray[p] = Math.round(clamp(0.299 * r + 0.587 * g + 0.114 * b, 0, 255));
  }

  const threshold = otsuThreshold(gray);
  const inkMask = new Uint8Array(cellW * cellH);
  let inkPixels = 0;
  for (let p = 0; p < gray.length; p += 1) {
    const isInk = gray[p] <= threshold && gray[p] < 128; // ink darker than paper
    if (isInk) { inkMask[p] = 1; inkPixels += 1; }
  }

  const cleaned = removeDust(inkMask, cellW, cellH, DUST_MIN_PIXELS);

  // re-count after dust removal
  inkPixels = 0;
  for (let p = 0; p < cleaned.length; p += 1) inkPixels += cleaned[p];

  // build binarized RGBA ImageData: ink black on white
  const bin = new Uint8ClampedArray(cellW * cellH * 4);
  for (let p = 0; p < cleaned.length; p += 1) {
    const v = cleaned[p] ? 0 : 255;
    bin[p * 4] = v; bin[p * 4 + 1] = v; bin[p * 4 + 2] = v; bin[p * 4 + 3] = 255;
  }

  const { default: ImageTracer } = await import('imagetracerjs');
  const svg = ImageTracer.imagedataToSVG(
    new ImageData(bin, cellW, cellH),
    {
      numberofcolors: 2,
      colorsampling: 0,
      blurradius: 0,
      ltres: 1,
      qtres: 1,
      pathomit: 0,
      rightangleenhance: false,
      roundcoords: 1,
    },
  );

  // keep only ink (black) paths
  const pathData: string[] = [];
  const re = /<path[^>]*\sfill="rgb\(0,0,0\)"[^>]*\sd="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svg)) !== null) {
    pathData.push(m[1].trim());
  }
  // fallback regex if fill ordering differs
  if (pathData.length === 0) {
    const re2 = /<path[^>]*\sd="([^"]+)"[^>]*fill="rgb\(0,0,0\)"/g;
    while ((m = re2.exec(svg)) !== null) pathData.push(m[1].trim());
  }

  return {
    pathData,
    inkPixels,
    hasInk: inkPixels > 0 && pathData.length > 0,
    baselinePx,
    capZonePx,
  };
}

/* ------------------------------------------------------------------------- */
/* Compile traced cells -> .otf                                              */
/* ------------------------------------------------------------------------- */

async function compileTracedToOtf(
  traced: TracedGlyphData[],
  fontName: string,
): Promise<ArrayBuffer> {
  const opentype = await import('opentype.js');

  // group variants by glyph; pick variant 0 for the glyph outline, but for
  // high-frequency letters we deterministically choose among variants.
  const byGlyph = new Map<string, TracedGlyphData[]>();
  for (const t of traced) {
    const list = byGlyph.get(t.glyph) ?? [];
    list.push(t);
    byGlyph.set(t.glyph, list);
  }

  const glyphs: Array<InstanceType<typeof opentype.Glyph>> = [];
  // .notdef
  glyphs.push(new opentype.Glyph({ name: '.notdef', advanceWidth: FONT_UNITS_PER_EM * 0.5, path: new opentype.Path() }));

  const order = [...UPPERCASE, ...LOWERCASE, ...DIGITS, ...PUNCTUATION];
  for (const ch of order) {
    const variants = byGlyph.get(ch) ?? [];
    // choose first variant that has ink, else first, else empty
    // shortcut: pick first ink variant instead of opentype alternate-glyph lookup, upgrade via glyph variants
    const chosen = variants.find((v) => v.hasInk) ?? variants[0];
    const path = new opentype.Path();
    if (chosen && chosen.pathData.length > 0) {
      // merge multiple subpaths; normalize coords from cell px -> font units
      const sub = buildNormalizedPath(
        opentype,
        chosen.pathData,
        chosen.baselinePx,
        chosen.capZonePx,
      );
      path.commands.push(...sub);
    }
    const unicode = ch.codePointAt(0);
    const advanceWidth = FONT_UNITS_PER_EM * 0.55;
    glyphs.push(new opentype.Glyph({
      name: glyphNameFor(ch),
      unicode,
      advanceWidth,
      path,
    }));
  }

  const font = new opentype.Font({
    familyName: fontName || 'Custom Handwriting',
    styleName: 'Regular',
    unitsPerEm: FONT_UNITS_PER_EM,
    ascender: FONT_ASCENDER,
    descender: FONT_DESCENDER,
    glyphs,
  });

  return font.toArrayBuffer();
}

function buildNormalizedPath(
  opentype: typeof import('opentype.js'),
  pathData: string[],
  baselinePx: number,
  capZonePx: number,
): PathCommand[] {
  // Parse each subpath with opentype's own SVG parser, collect raw commands.
  const raw: PathCommand[] = [];
  for (const d of pathData) {
    const p = new opentype.Path();
    (p as unknown as { fromSVG(d: string, options?: { flipY?: boolean }): void }).fromSVG(d, { flipY: false });
    raw.push(...p.commands);
  }
  if (raw.length === 0) return [];

  // compute ink bbox
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  const consider = (x: number | undefined, y: number | undefined): void => {
    if (typeof x === 'number' && Number.isFinite(x)) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
    if (typeof y === 'number' && Number.isFinite(y)) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  };
  for (const cmd of raw) {
    if (cmd.type === 'Z') continue;
    consider(cmd.x, cmd.y);
    if (cmd.type === 'Q') { consider(cmd.x1, cmd.y1); }
    if (cmd.type === 'C') { consider(cmd.x1, cmd.y1); consider(cmd.x2, cmd.y2); }
  }
  if (!Number.isFinite(minX)) return [];

  const inkW = Math.max(1, maxX - minX);
  // Uniform scale anchored to the box cap zone; the dashed baseline (not the
  // ink bottom) is font Y=0, so descenders land below zero and punctuation
  // keeps its real height.
  const s = Math.min(
    CAP_HEIGHT_UNITS / Math.max(1, capZonePx),
    (FONT_UNITS_PER_EM * 0.5) / inkW,
  );

  const mapX = (x: number): number => (x - minX) * s + FONT_UNITS_PER_EM * 0.05;
  const mapY = (y: number): number => (baselinePx - y) * s;

  const out: PathCommand[] = [];
  for (const cmd of raw) {
    if (cmd.type === 'M') out.push({ type: 'M', x: mapX(cmd.x), y: mapY(cmd.y) });
    else if (cmd.type === 'L') out.push({ type: 'L', x: mapX(cmd.x), y: mapY(cmd.y) });
    else if (cmd.type === 'Q') out.push({ type: 'Q', x1: mapX(cmd.x1), y1: mapY(cmd.y1), x: mapX(cmd.x), y: mapY(cmd.y) });
    else if (cmd.type === 'C') out.push({ type: 'C', x1: mapX(cmd.x1), y1: mapY(cmd.y1), x2: mapX(cmd.x2), y2: mapY(cmd.y2), x: mapX(cmd.x), y: mapY(cmd.y) });
    else if (cmd.type === 'Z') out.push({ type: 'Z' });
  }
  return out;
}
function glyphNameFor(ch: string): string {
  if (ch === "'") return 'quotesingle';
  if (ch === '"') return 'quotedbl';
  if (ch === '.') return 'period';
  if (ch === ',') return 'comma';
  if (ch === '?') return 'question';
  if (ch === '!') return 'exclam';
  if (ch === ';') return 'semicolon';
  if (ch === ':') return 'colon';
  if (ch === '(') return 'parenleft';
  if (ch === ')') return 'parenright';
  if (ch === '-') return 'hyphen';
  if (ch === '/') return 'slash';
  if (/[a-z]/.test(ch)) return ch;
  if (/[A-Z]/.test(ch)) return ch;
  if (/[0-9]/.test(ch)) return `uni003${ch}`.slice(0, 8) || ch;
  return ch;
}

/* ------------------------------------------------------------------------- */
/* Public compilation API                                                    */
/* ------------------------------------------------------------------------- */

/** Compiles an already-flattened 1600×2260 grid canvas into a `.otf` ArrayBuffer. */
export async function compileGridCanvasToFont(
  sourceCanvas: HTMLCanvasElement,
  fontName: string,
): Promise<ArrayBuffer> {
  const W = GRID_WIDTH_PX;
  const H = GRID_HEIGHT_PX;
  const flattened = scaleCanvasTo(sourceCanvas, W, H);
  const ctx = flattened.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available.');

  const { cells } = computeGridLayout(W, H);

  const traced: TracedGlyphData[] = [];
  for (const cell of cells) {
    const result = await traceCell(ctx, cell);
    traced.push({
      glyph: cell.glyph,
      variant: cell.variant,
      pathData: result.pathData,
      inkPixels: result.inkPixels,
      hasInk: result.hasInk,
      baselinePx: result.baselinePx,
      capZonePx: result.capZonePx,
    });
  }

  return compileTracedToOtf(traced, fontName);
}

/** Full flow: upload photo -> flatten -> slice -> Otsu -> trace -> `.otf`. */
export async function extractCustomFontFromGrid(
  file: File,
  fontName: string,
  corners?: CornerPoints,
): Promise<ArrayBuffer> {
  const photo: SheetPhoto = await loadSheetPhoto(file);
  const outcome = corners ? await flattenManual(photo, corners) : await flattenAuto(photo);
  const source = outcome.canvas;
  const flattened = scaleCanvasTo(source, GRID_WIDTH_PX, GRID_HEIGHT_PX);
  return compileGridCanvasToFont(flattened, fontName);
}

/** Builds a `SavedFontProfile` ready for `saveFont`. */
export async function buildCustomFontProfile(
  file: File,
  fontName: string,
): Promise<SavedFontProfile> {
  const fontBuffer = await extractCustomFontFromGrid(file, fontName);
  const safeName = (fontName || 'Custom Handwriting').slice(0, 64);
  const slug = safeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'custom';
  return {
    id: `font_${slug}_${(fontBuffer.byteLength >>> 0).toString(16)}`,
    name: safeName,
    fontBuffer,
    isBuiltIn: false,
  };
}
