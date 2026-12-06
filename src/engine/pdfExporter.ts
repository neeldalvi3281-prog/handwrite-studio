import type { PageCalibration, PageLayout, RealismConfig } from '../types';
import type { Font } from 'opentype.js';
import { renderPageComposite } from './inkCompositor';
import { applyCameraVarianceAndLut, type AnyCanvas } from './cameraVariance';
import { canvasToJpegBlob } from './canvas';
import { mulberry32 } from './prng';

/**
 * Stage 6 — streaming PDF export (FR-6).
 *
 * Wraps `workers/export.worker.ts` (dedicated worker + single reusable
 * OffscreenCanvas + lazily-imported jspdf) in a clean Promise + progress
 * callback. Falls back to an identical single-canvas streaming loop on the
 * main thread when OffscreenCanvas/Web Workers are unavailable. `jspdf` is
 * only ever imported dynamically (and inside the worker), keeping it out of
 * the initial bundle. `{ type: 'cancel' }` is forwarded to the worker.
 */

export interface PdfSheetPage {
  sheetBitmap: ImageBitmap;
  calibration: PageCalibration;
}

export interface PdfExportInput {
  /** Single-sheet convenience fields (backward compatible). */
  sheetBitmap?: ImageBitmap;
  calibration?: PageCalibration;
  /** Multi-page sheet set; page i uses sheetPages[i % sheetPages.length]. */
  sheetPages?: PdfSheetPage[];
  pages: PageLayout[];
  fontBuffer: ArrayBuffer;
  realism: RealismConfig;
}

/** Resolves the sheet set, accepting either the single-sheet or set form. */
function resolveSheetPages(input: PdfExportInput): PdfSheetPage[] {
  if (input.sheetPages && input.sheetPages.length > 0) {
    return input.sheetPages;
  }
  if (input.sheetBitmap && input.calibration) {
    return [{ sheetBitmap: input.sheetBitmap, calibration: input.calibration }];
  }
  return [];
}

export interface PdfExportProgress {
  current: number;
  total: number;
}

export type PdfProgressCallback = (progress: PdfExportProgress) => void;

let activeWorker: Worker | null = null;

function pageSeed(seed: number, pageIndex: number): number {
  const rng = mulberry32(((seed >>> 0) ^ 0x9e3779b9 ^ Math.imul(pageIndex + 1, 0x85ebca6b)) >>> 0);
  return Math.floor(rng() * 0xffffffff) >>> 0;
}

export function cancelPdfExport(): void {
  if (activeWorker) {
    activeWorker.postMessage({ type: 'cancel' });
  }
}

export async function exportPdf(
  input: PdfExportInput,
  onProgress?: PdfProgressCallback,
): Promise<Blob> {
  const canUseWorker =
    typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';

  if (canUseWorker) {
    try {
      return await exportViaWorker(input, onProgress);
    } catch (error) {
      // If the worker path itself is unavailable, fall back; otherwise rethrow.
      if (isWorkerUnavailable(error)) {
        return exportMainThread(input, onProgress);
      }
      throw error;
    }
  }
  return exportMainThread(input, onProgress);
}

function isWorkerUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /worker|offscreen/i.test(message);
}

function exportViaWorker(
  input: PdfExportInput,
  onProgress?: PdfProgressCallback,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    activeWorker = worker;

    const cleanup = (): void => {
      worker.terminate();
      if (activeWorker === worker) activeWorker = null;
    };

    worker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as
        | { type: 'progress'; current: number; total: number }
        | { type: 'done'; pdfBlob: Blob }
        | { type: 'error'; message: string };
      if (data.type === 'progress') {
        onProgress?.({ current: data.current, total: data.total });
      } else if (data.type === 'done') {
        cleanup();
        resolve(data.pdfBlob);
      } else if (data.type === 'error') {
        cleanup();
        reject(new Error(data.message));
      }
    });
    worker.addEventListener('error', (event) => {
      cleanup();
      reject(new Error(event.message || 'PDF export worker failed.'));
    });
    worker.addEventListener('messageerror', () => {
      cleanup();
      reject(new Error('PDF export worker message could not be deserialized.'));
    });

    // Transfer every sheet bitmap + the font buffer to the worker (no copy).
    const sheetPages = resolveSheetPages(input);
    const fontCopy = input.fontBuffer.slice(0);
    const transferList: Transferable[] = [fontCopy];
    for (const sheetPage of sheetPages) {
      transferList.push(sheetPage.sheetBitmap);
    }
    worker.postMessage(
      {
        type: 'export',
        sheetPages,
        pages: input.pages,
        fontBuffer: fontCopy,
        realism: input.realism,
      },
      transferList,
    );
  });
}

/* ------------------------------------------------------------------------- */
/* Main-thread fallback: identical single-canvas streaming loop              */
/* ------------------------------------------------------------------------- */

interface FallbackCanvas {
  canvas: AnyCanvas;
  toJpegBlob(quality: number): Promise<Blob>;
}

function createFallbackCanvas(width: number, height: number): FallbackCanvas {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return {
      canvas,
      toJpegBlob: (quality) => canvasToJpegBlob(canvas, quality),
    };
  }
  const canvas = new OffscreenCanvas(width, height);
  return {
    canvas,
    toJpegBlob: async (quality) => canvas.convertToBlob({ type: 'image/jpeg', quality }),
  };
}

async function exportMainThread(
  input: PdfExportInput,
  onProgress?: PdfProgressCallback,
): Promise<Blob> {
  const sheetPages = resolveSheetPages(input);
  const pages = input.pages;
  const total = Math.max(1, pages.length);
  const first = sheetPages[0];
  if (!first) {
    throw new Error('No sheet is available to export.');
  }

  const { jsPDF } = await import('jspdf');
  const opentype = await import('opentype.js');
  const font: Font = opentype.parse(input.fontBuffer);

  const aspect = first.calibration.imageWidth / first.calibration.imageHeight;
  const pageWidthMm = 210;
  const pageHeightMm = pageWidthMm / aspect;
  const doc = new jsPDF({ unit: 'mm', format: [pageWidthMm, pageHeightMm], orientation: 'portrait' });

  const quality = clamp01(input.realism.jpegQuality);
  let canvas: AnyCanvas | null = null;

  for (let pageIndex = 0; pageIndex < total; pageIndex += 1) {
    const sheetPage = sheetPages[pageIndex % sheetPages.length];
    const width = Math.max(1, Math.round(sheetPage.calibration.imageWidth));
    const height = Math.max(1, Math.round(sheetPage.calibration.imageHeight));
    if (!canvas) {
      canvas = createFallbackCanvas(width, height).canvas;
    } else if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    renderPageComposite({
      target: canvas,
      sheet: sheetPage.sheetBitmap,
      calibration: sheetPage.calibration,
      layout: pages[pageIndex] ?? { pageIndex, lines: [] },
      font,
      realism: input.realism,
      pageSeed: pageSeed(input.realism.seed, pageIndex),
    });

    const variedCanvas = applyCameraVarianceAndLut(canvas, pageIndex, input.realism);
    const blob = await jpegFromCanvas(variedCanvas, canvas, quality);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const dataUrl = bufferToDataUrl(bytes, 'image/jpeg');

    if (pageIndex > 0) doc.addPage([pageWidthMm, pageHeightMm], 'portrait');
    doc.addImage(dataUrl, 'JPEG', 0, 0, pageWidthMm, pageHeightMm);
    onProgress?.({ current: pageIndex + 1, total });
  }

  return doc.output('blob');
}

async function jpegFromCanvas(
  varied: AnyCanvas,
  reusable: AnyCanvas,
  quality: number,
): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined' && varied instanceof OffscreenCanvas) {
    return varied.convertToBlob({ type: 'image/jpeg', quality });
  }
  if (typeof document !== 'undefined' && varied instanceof HTMLCanvasElement) {
    return canvasToJpegBlob(varied, quality);
  }
  // fall back to the reusable canvas
  if (typeof OffscreenCanvas !== 'undefined' && reusable instanceof OffscreenCanvas) {
    return reusable.convertToBlob({ type: 'image/jpeg', quality });
  }
  return canvasToJpegBlob(reusable as HTMLCanvasElement, quality);
}

function bufferToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  // btoa exists in browsers and Web Workers; this helper is main-thread only.
  return `data:${mime};base64,${btoa(binary)}`;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0.1, value)) : 0.82;
}
