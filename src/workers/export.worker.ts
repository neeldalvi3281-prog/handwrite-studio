/// <reference lib="webworker" />
import type {
  PageCalibration,
  PageLayout,
  RealismConfig,
} from '../types';
import type { Font } from 'opentype.js';
import { renderPageComposite } from '../engine/inkCompositor';
import { applyCameraVarianceAndLut } from '../engine/cameraVariance';
import { mulberry32 } from '../engine/prng';

/**
 * Stage 6 — streaming PDF export Web Worker (FR-6).
 *
 * Holds ONE reusable full-resolution OffscreenCanvas + blank sheet ImageBitmap.
 * For each page: render ink + multiply composite, apply per-page camera
 * variance + scanner LUT, encode JPEG (quality realism.jpegQuality), append to
 * a lazily-imported jsPDF, post progress, and immediately reuse the canvas.
 * Single-canvas streaming keeps RAM flat (~40–60 MB even for 50 pages).
 */

export interface PdfWorkerSheetPage {
  sheetBitmap: ImageBitmap;
  calibration: PageCalibration;
}

export interface PdfWorkerExportRequest {
  type: 'export';
  /** Multi-page sheet set (preferred). */
  sheetPages?: PdfWorkerSheetPage[];
  /** Single-sheet backward-compatible fields. */
  sheetBitmap?: ImageBitmap;
  calibration?: PageCalibration;
  pages: PageLayout[];
  fontBuffer: ArrayBuffer;
  realism: RealismConfig;
}

export type PdfWorkerIncoming = PdfWorkerExportRequest | { type: 'cancel' };

export type PdfWorkerOutgoing =
  | { type: 'progress'; current: number; total: number }
  | { type: 'done'; pdfBlob: Blob }
  | { type: 'error'; message: string };

const ctx = self as unknown as Worker;

let cancelled = false;
let reusable: OffscreenCanvas | null = null;

function post(message: PdfWorkerOutgoing, transfer?: Transferable[]): void {
  ctx.postMessage(message, transfer ?? []);
}

function pageSeed(seed: number, pageIndex: number): number {
  const rng = mulberry32(((seed >>> 0) ^ 0x9e3779b9 ^ Math.imul(pageIndex + 1, 0x85ebca6b)) >>> 0);
  return Math.floor(rng() * 0xffffffff) >>> 0;
}

function bufferToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function ensureCanvas(width: number, height: number): OffscreenCanvas {
  if (!reusable) {
    reusable = new OffscreenCanvas(width, height);
  } else if (reusable.width !== width || reusable.height !== height) {
    reusable.width = width;
    reusable.height = height;
  }
  return reusable;
}

async function runExport(req: PdfWorkerExportRequest): Promise<void> {
  cancelled = false;
  const sheetPages: PdfWorkerSheetPage[] =
    req.sheetPages && req.sheetPages.length > 0
      ? req.sheetPages
      : req.sheetBitmap && req.calibration
        ? [{ sheetBitmap: req.sheetBitmap, calibration: req.calibration }]
        : [];
  const first = sheetPages[0];
  if (!first) {
    post({ type: 'error', message: 'No sheet is available to export.' });
    return;
  }

  const { pages, fontBuffer, realism } = req;
  const total = Math.max(1, pages.length);

  // lazily loaded inside the worker only
  const [{ jsPDF }, opentype] = await Promise.all([
    import('jspdf'),
    import('opentype.js'),
  ]);
  let font: Font;
  try {
    font = opentype.parse(fontBuffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    post({ type: 'error', message: `Could not parse the handwriting font: ${message}` });
    return;
  }

  // Match the first sheet's aspect ratio; A4-ish width 210mm.
  const aspect = first.calibration.imageWidth / first.calibration.imageHeight;
  const pageWidthMm = 210;
  const pageHeightMm = pageWidthMm / aspect;
  const doc = new jsPDF({ unit: 'mm', format: [pageWidthMm, pageHeightMm], orientation: 'portrait' });

  const quality = clamp01(realism.jpegQuality);

  for (let pageIndex = 0; pageIndex < total; pageIndex += 1) {
    if (cancelled) return;

    const sheetPage = sheetPages[pageIndex % sheetPages.length];
    const width = Math.max(1, Math.round(sheetPage.calibration.imageWidth));
    const height = Math.max(1, Math.round(sheetPage.calibration.imageHeight));
    const canvas = ensureCanvas(width, height);

    // 1. render composite onto the single reusable canvas
    renderPageComposite({
      target: canvas,
      sheet: sheetPage.sheetBitmap,
      calibration: sheetPage.calibration,
      layout: pages[pageIndex] ?? { pageIndex, lines: [] },
      font,
      realism,
      pageSeed: pageSeed(realism.seed, pageIndex),
    });

    // 2. per-page camera variance + scanner LUT (composite-first)
    const variedCanvas = applyCameraVarianceAndLut(canvas, pageIndex, realism);
    const outCanvas =
      typeof OffscreenCanvas !== 'undefined' && variedCanvas instanceof OffscreenCanvas
        ? variedCanvas
        : canvas;

    // 3. JPEG encode
    let blob: Blob;
    try {
      blob = await outCanvas.convertToBlob({ type: 'image/jpeg', quality });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      post({ type: 'error', message: `Could not encode page ${pageIndex + 1}: ${message}` });
      return;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const dataUrl = bufferToDataUrl(bytes, 'image/jpeg');

    if (pageIndex > 0) doc.addPage([pageWidthMm, pageHeightMm], 'portrait');
    doc.addImage(dataUrl, 'JPEG', 0, 0, pageWidthMm, pageHeightMm);

    // 4. stream progress, reuse canvas next iteration
    post({ type: 'progress', current: pageIndex + 1, total });

    if (cancelled) return;
  }

  if (cancelled) return;

  const out = doc.output('blob');
  post({ type: 'done', pdfBlob: out }, []);
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0.1, value)) : 0.82;
}

ctx.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as PdfWorkerIncoming;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'cancel') {
    cancelled = true;
    return;
  }
  if (data.type === 'export') {
    void runExport(data).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      post({ type: 'error', message });
    });
  }
});
